//! Syntopica-style progressive topic swimlanes.
//!
//! Matching is 100% local and deterministic: seed-tag intersection, a literal
//! title fallback when an article carries no AI tags, and (when the PR-02
//! embedding engine has vectors for the same model) a cosine similarity check.
//! Nothing in this module calls a chat model — editing a topic, running the
//! health check, or pinning a milestone costs zero tokens.

use crate::db;
use crate::embeddings::{self, EmbeddingManager, EmbeddingSettings};
use crate::error::{AppError, AppResult};
use crate::models::*;
use crate::triage;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

/// Threshold bounds the UI slider / presets may use.
///
/// These are calibrated against the similarity distribution the bundled e5
/// engine actually produces, not against round numbers: a topic centroid is a
/// short query embedded against long passages, so *every* article scores high.
/// Measured on a 13,695-article library with one real "AI Agent" centroid, the
/// minimum cosine over the whole corpus was 0.725 and the median 0.846 — the
/// old 0.45–0.80 band sat entirely at or below that floor, so the slider could
/// not exclude anything (100% of the library matched at 0.45/0.60/0.70, still
/// 92.5% at the old 0.80 ceiling). The band below reaches into the
/// distribution: 0.84 keeps 58.7% of that library, 0.86 keeps 31.1%, 0.90
/// keeps 0.1%.
pub const MIN_THRESHOLD: f64 = 0.84;
pub const MAX_THRESHOLD: f64 = 0.90;
pub const DEFAULT_THRESHOLD: f64 = 0.86;
/// How far back a rematch scans. Bounds the cost on a very large library.
pub const REMATCH_WINDOW_DAYS: i64 = 90;
/// Recent window used by the zero-write preview.
pub const PREVIEW_WINDOW_DAYS: i64 = 30;
/// The score a tag / literal match contributes.
const TAG_SCORE_ONE: f64 = 0.82;
const TAG_SCORE_TWO: f64 = 1.00;
const LITERAL_SCORE: f64 = 0.72;
/// Both channels agreeing get a small, capped boost.
const BOTH_BOOST: f64 = 0.12;

/// A seed tag on at least this share of the tagged library is a library-wide
/// label (`ai`, `news`), not evidence for any one topic: 1668 of the 2131
/// articles in a real "Apple Intelligence" topic entered on the word `ai`
/// alone, none of them about Apple Intelligence. Such a seed may still
/// corroborate a vector hit, never admit an article by itself.
const BROAD_TAG_DF: f64 = 0.10;
/// Below this many carrying articles a ratio is noise, so a tag that shows up
/// on two of three tagged articles is not called broad.
const BROAD_TAG_MIN_COUNT: i64 = 5;

/// The vector channel is scored *relative to the topic's own window*, never by
/// an absolute cosine: e5 embeddings pack the whole library into a narrow cone
/// (measured: mean 0.841, sd 0.031 between two random articles), so 0.86 let
/// 70–91% of a real library into every topic. Admission is instead "this
/// article is Z standard deviations above the topic's own similarity band".
/// The sensitivity slider keeps its meaning by moving Z:
const Z_CUT_LOOSE: f64 = 1.5; // threshold 0.84
const Z_CUT_STRICT: f64 = 3.0; // threshold 0.90
/// A topic's centre is the articles that *name* it (title evidence), so fewer
/// than this many leaves the average too noisy to rank against.
const MIN_MODEL_SEEDS: usize = 3;
/// Window rows sampled to estimate the topic's similarity band.
const MODEL_SAMPLE: usize = 2000;
/// Titles this short (and titles equal to the author) are channel names or
/// empty CDATA, not headlines: 1,229 such rows measured on a real library, and
/// they sit near the corpus mean, so they pollute every vector score.
const MIN_VECTOR_TITLE_CHARS: usize = 9;
/// How long a built model is reused before the window is re-sampled.
const MODEL_TTL: std::time::Duration = std::time::Duration::from_secs(900);

/// Seeds whose library-wide document frequency makes them too common to admit
/// an article on their own.
fn broad_seeds(
    counts: &HashMap<String, i64>,
    tagged_articles: i64,
    seeds: &HashSet<String>,
) -> HashSet<String> {
    if tagged_articles <= 0 {
        return HashSet::new();
    }
    seeds
        .iter()
        .filter(|seed| {
            let n = counts.get(*seed).copied().unwrap_or(0);
            n >= BROAD_TAG_MIN_COUNT && (n as f64) / (tagged_articles as f64) >= BROAD_TAG_DF
        })
        .cloned()
        .collect()
}

/// A seed appearing in this share of the window's *headlines* is a category
/// word, whatever the tag table says: the tag table is sparse (a real library
/// had `apple` on 2 of 51 tagged articles), so tag DF alone misses exactly the
/// seeds that wreck recall by pulling in a whole brand's ecosystem news.
const BROAD_TITLE_DF: f64 = 0.012;
/// Below this many headline hits a ratio is noise.
const BROAD_TITLE_MIN_COUNT: usize = 20;

/// Seeds too common in the window's titles to define a vector centre.
fn broad_title_seeds(
    candidates: &[(i64, String, Option<String>)],
    seeds: &HashSet<String>,
) -> HashSet<String> {
    if candidates.is_empty() {
        return HashSet::new();
    }
    let titles: Vec<String> = candidates
        .iter()
        .map(|(_, title, _)| title.to_lowercase())
        .collect();
    seeds
        .iter()
        .filter(|seed| {
            let n = titles.iter().filter(|t| title_has_seed(t, seed)).count();
            n >= BROAD_TITLE_MIN_COUNT && (n as f64) / (titles.len() as f64) >= BROAD_TITLE_DF
        })
        .cloned()
        .collect()
}

/// Lowercased content tokens of a topic name.
///
/// A title only admits an article when it names the *topic*, not one generic
/// word of it: requiring every token is what keeps `Apple TV` or `Surge iOS`
/// out of "Apple Intelligence" while letting `Apple Intelligence completes…`
/// in. CJK names stay one token (no inter-word spaces) and match by substring.
fn topic_name_terms(name: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut current = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_alphanumeric() || matches!(ch, '+' | '#' | '.') {
            current.push(ch);
        } else if !current.is_empty() {
            terms.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        terms.push(current);
    }
    terms.retain(|term| term.chars().count() >= 2 || !term.is_ascii());
    terms
}

/// True for rows worth scoring by vector: a real headline, not a channel name
/// or an empty CDATA shell.
fn vector_eligible(title: &str, author: Option<&str>) -> bool {
    let title = title.trim();
    title.chars().count() >= MIN_VECTOR_TITLE_CHARS && Some(title) != author.map(str::trim)
}

/// How many standard deviations above the topic's own band a window article
/// must sit to join by vector. Mapped from the stored sensitivity so the
/// slider keeps working: 0.84 → 1.5, 0.86 → 2.0, 0.90 → 3.0.
fn vector_z_cut(threshold: f64) -> f64 {
    let t = if threshold.is_finite() {
        threshold.clamp(MIN_THRESHOLD, MAX_THRESHOLD)
    } else {
        DEFAULT_THRESHOLD
    };
    Z_CUT_LOOSE + (t - MIN_THRESHOLD) / (MAX_THRESHOLD - MIN_THRESHOLD) * (Z_CUT_STRICT - Z_CUT_LOOSE)
}

/// A topic's vector centre and the similarity band it is ranked against.
///
/// The centre is the set of *seed articles* — articles whose title names the
/// topic — not the mean of all of them. A single mean vector is what made a
/// 197-seed topic match nothing (its mean collapses onto the corpus mean), so
/// an article scores as the best similarity to any one seed.
struct TopicModel {
    seeds: Vec<Vec<f32>>,
    mean: f64,
    std: f64,
}

impl TopicModel {
    fn similarity(&self, v: &[f32]) -> Option<f64> {
        self.seeds
            .iter()
            .filter(|s| s.len() == v.len())
            .map(|s| f64::from(embeddings::dot_product(s, v)))
            .fold(None, |best: Option<f64>, s| Some(best.map_or(s, |b| b.max(s))))
    }

    /// The similarity when it clears `z_cut`, else `None`.
    fn admits(&self, v: &[f32], z_cut: f64) -> Option<f64> {
        let sim = self.similarity(v)?;
        (self.std > 0.0 && (sim - self.mean) / self.std >= z_cut).then_some(sim)
    }
}

/// Models are rebuilt at most every [`MODEL_TTL`] (and again when the topic
/// definition changes): the window scan is a few thousand vectors, far too
/// much to repeat for every ingested article.
type ModelKey = (i64, String, String);
type CachedModel = (Instant, Arc<TopicModel>);
static MODEL_CACHE: LazyLock<Mutex<HashMap<ModelKey, CachedModel>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn model_version(name: &str, seeds: &HashSet<String>, muted: &HashSet<String>, threshold: f64) -> String {
    let mut sorted: Vec<&String> = seeds.iter().collect();
    sorted.sort();
    let mut muted_sorted: Vec<&String> = muted.iter().collect();
    muted_sorted.sort();
    format!("{name}|{sorted:?}|{muted_sorted:?}|{threshold}")
}

fn unit(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        for x in &mut v {
            *x /= norm;
        }
    }
    v
}

/// Build one topic's model from the window rows. `fallback` is the stored
/// query-text centroid, used as the single seed when the titles name nothing.
fn build_topic_model(
    conn: &Connection,
    model_id: &str,
    name_terms: &[String],
    seeds: &HashSet<String>,
    broad: &HashSet<String>,
    fallback: Option<&[f32]>,
    candidates: &[(i64, String, Option<String>)],
) -> Option<TopicModel> {
    let eligible: Vec<&(i64, String, Option<String>)> = candidates
        .iter()
        .filter(|(_, title, author)| vector_eligible(title, author.as_deref()))
        .collect();
    // `broad` already carries both the tag-DF and title-DF exclusions, so a
    // category word (`apple`, `ios`, `ai`) never defines a vector centre: its
    // titles are the whole ecosystem, not the topic.
    // Seed articles: every specific seed tag contributes its own titles, and a
    // multi-word topic also contributes the articles that name it in full. The
    // union is the point — a topic like "AI 编程工具" spans several tool
    // clusters, and one centroid over the few full-name matches would sit
    // between the clusters and admit nothing.
    let specific_seed_in = |lower: &str| {
        seeds
            .iter()
            .any(|s| !broad.contains(s) && title_has_seed(lower, s))
    };
    let named_in_full = |lower: &str| {
        name_terms.len() >= 2 && name_terms.iter().all(|t| title_has_seed(lower, t))
    };
    let mut seed_ids: Vec<i64> = eligible
        .iter()
        .filter(|(_, title, _)| {
            let lower = title.to_lowercase();
            specific_seed_in(&lower) || named_in_full(&lower)
        })
        .map(|(id, _, _)| *id)
        .collect();
    seed_ids.sort_unstable();
    seed_ids.dedup();
    let mut seed_vecs: Vec<Vec<f32>> = if seed_ids.len() >= MIN_MODEL_SEEDS {
        db::load_embeddings_for_articles(conn, model_id, &seed_ids)
            .ok()?
            .into_iter()
            .map(|(_, v)| unit(v))
            .collect()
    } else {
        Vec::new()
    };
    if seed_vecs.is_empty() {
        seed_vecs = fallback.map(|v| vec![unit(v.to_vec())]).unwrap_or_default();
    }
    if seed_vecs.is_empty() {
        return None;
    }
    // Similarity band over a deterministic sample of the window (the row set
    // is ordered by id, so a stride is a stable spread across the window).
    let stride = (eligible.len() / MODEL_SAMPLE).max(1);
    let sample_ids: Vec<i64> = eligible
        .iter()
        .step_by(stride)
        .take(MODEL_SAMPLE)
        .map(|(id, _, _)| *id)
        .collect();
    let sample = db::load_embeddings_for_articles(conn, model_id, &sample_ids).ok()?;
    if sample.len() < 50 {
        return None;
    }
    let model = TopicModel {
        seeds: seed_vecs,
        mean: 0.0,
        std: 0.0,
    };
    let sims: Vec<f64> = sample
        .iter()
        .map(|(_, v)| model.similarity(v))
        .collect::<Option<Vec<f64>>>()?;
    let n = sims.len() as f64;
    let mean = sims.iter().sum::<f64>() / n;
    let var = sims.iter().map(|s| (s - mean).powi(2)).sum::<f64>() / n;
    Some(TopicModel {
        seeds: model.seeds,
        mean,
        std: var.sqrt(),
    })
}

fn cached_model(
    conn: &Connection,
    key: &ModelKey,
    build: impl FnOnce(&[(i64, String, Option<String>)]) -> Option<TopicModel>,
) -> Option<Arc<TopicModel>> {
    {
        let cache = MODEL_CACHE.lock().ok()?;
        if let Some((at, model)) = cache.get(key) {
            if at.elapsed() < MODEL_TTL {
                return Some(model.clone());
            }
        }
    }
    let candidates = db::topic_candidate_rows(conn, REMATCH_WINDOW_DAYS).ok()?;
    let model = Arc::new(build(&candidates)?);
    let mut cache = MODEL_CACHE.lock().ok()?;
    // Keep the cache from growing without bound as topics are edited/deleted.
    if cache.len() > 64 {
        let now = Instant::now();
        cache.retain(|_, (at, _)| now.duration_since(*at) < MODEL_TTL);
    }
    cache.insert(key.clone(), (Instant::now(), model.clone()));
    Some(model)
}
/// Recent window the health check aggregates over by default.
pub const HEALTH_WINDOW_DAYS: i64 = 30;

/// A normalized topic input, ready to write.
pub struct NormalizedTopic {
    pub name: String,
    pub description: String,
    pub color: String,
    pub seed_tags: Vec<String>,
    pub muted_tags: Vec<String>,
    pub threshold: f64,
    pub pinned: bool,
}

/// Validate and normalize a topic definition. Seed and muted tags go through
/// the same `normalize_tag` as `article_ai_tags.tag_norm` so equality holds.
pub fn normalize_input(input: &TopicInput) -> AppResult<NormalizedTopic> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::code("emptyTopicName"));
    }
    if !input.threshold.is_finite() {
        return Err(AppError::code("invalidTopicThreshold"));
    }
    let threshold = input.threshold.clamp(MIN_THRESHOLD, MAX_THRESHOLD);
    let seeds = normalize_tag_list(&input.seed_tags)?;
    let muted = normalize_tag_list(&input.muted_tags)?;
    Ok(NormalizedTopic {
        name: name.to_string(),
        description: input.description.trim().to_string(),
        color: normalize_color(&input.color),
        seed_tags: seeds,
        muted_tags: muted,
        threshold,
        pinned: input.pinned,
    })
}

/// `terracotta` is a historical alias of the `clay` palette entry.
fn normalize_color(raw: &str) -> String {
    const PALETTE: &[&str] = &["clay", "amber", "pine", "teal", "indigo", "violet", "rose", "slate"];
    let color = raw.trim().to_ascii_lowercase();
    if color == "terracotta" {
        return "clay".into();
    }
    if PALETTE.contains(&color.as_str()) {
        color
    } else {
        "clay".into()
    }
}

fn normalize_tag_list(raw: &[String]) -> AppResult<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tag in raw {
        if tag.trim().is_empty() {
            continue;
        }
        let Some((norm, _)) = triage::normalize_tag(tag) else {
            return Err(AppError::code("emptyTag"));
        };
        if seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    Ok(out)
}

/// Deterministic attention score for the library overview: a match in the last
/// three days counts 1.0, an unread high-signal article (triage `high`, or a
/// pinned milestone) counts 0.5. Kept here, not in SQL, so the formula has one
/// home and one test.
pub fn attention_score(recent_3d: i64, unread_high_or_pinned: i64) -> f64 {
    let raw = recent_3d as f64 + unread_high_or_pinned as f64 * 0.5;
    (raw * 10.0).round() / 10.0
}

/// Text the topic centroid is embedded from.
pub fn build_topic_embed_text(name: &str, description: &str, seed_tags: &[String]) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let name = name.trim();
    if !name.is_empty() {
        parts.push(name);
    }
    let description = description.trim();
    if !description.is_empty() {
        parts.push(description);
    }
    let seed_text = seed_tags.join(", ");
    if !seed_text.is_empty() {
        parts.push(&seed_text);
    }
    // Avoid a dangling `. ` between empty parts while keeping readable prose.
    let joined = parts.join(". ");
    if joined.is_empty() {
        String::new()
    } else {
        format!("{joined}.")
    }
}

/// Compute and normalize a topic centroid, if the embedding engine is ready.
pub async fn compute_centroid(
    manager: &EmbeddingManager,
    settings: &EmbeddingSettings,
    name: &str,
    description: &str,
    seed_tags: &[String],
) -> Option<(Vec<u8>, String, i64)> {
    let text = build_topic_embed_text(name, description, seed_tags);
    if text.is_empty() {
        return None;
    }
    let mut vec = manager.embed_query(settings, &text).await?;
    embeddings::l2_normalize(&mut vec);
    let blob = embeddings::encode_f32_le(&vec);
    Some((blob, settings.model_id(), vec.len() as i64))
}

/// A centroid recomputed for the current embedding model, ready to be
/// persisted and rematched. Produced by the command layer (which owns the
/// async `EmbeddingManager`) and applied under a single write lock.
pub struct RecomputedCentroid {
    pub topic_id: i64,
    pub blob: Vec<u8>,
    pub model: String,
    pub dim: i64,
    /// The definition text this centroid was embedded from. Re-checked at
    /// write time so a concurrent edit is never overwritten by a stale one.
    pub embed_text: String,
}

/// Whether a topic's cached centroid cannot be used with `current_model`.
///
/// A topic is stale when its stored model differs from the current one, no
/// centroid was stored (it was created while the engine was off), or the
/// stored blob/dim no longer decode to a consistent vector. Comparing the
/// model id is what prevents a 384-dim centroids being dotted with 768-dim
/// article vectors after the user switches engines.
pub fn centroid_is_stale(
    conn: &Connection,
    topic_id: i64,
    current_model: &str,
) -> AppResult<bool> {
    if current_model.is_empty() || current_model == "disabled" {
        return Ok(false);
    }
    let Some((blob, model, dim)) = db::topic_centroid(conn, topic_id)? else {
        return Ok(true);
    };
    if model.as_deref() != Some(current_model) {
        return Ok(true);
    }
    let Some(dim) = dim else {
        return Ok(true);
    };
    let Some(vec) = embeddings::decode_f32_le(&blob) else {
        return Ok(true);
    };
    Ok(dim <= 0 || dim as usize != vec.len())
}

/// True when this topic's centroid matches `current_model` and decodes, i.e.
/// vector recall can actually run for it right now.
pub fn centroid_usable(
    conn: &Connection,
    topic_id: i64,
    current_model: &str,
) -> AppResult<bool> {
    // A turned-off engine has no usable vector at all — `centroid_is_stale`
    // deliberately reports "not stale" for it (there is no model to drift
    // from), which must not be read as "usable".
    if current_model.is_empty() || current_model == "disabled" {
        return Ok(false);
    }
    Ok(!centroid_is_stale(conn, topic_id, current_model)?)
}

/// The embedding model whose vectors may be scored right now, or `None` when
/// the engine is off. Every matching entry point gates vector recall on this so
/// a centroid cached for another (or a disabled) model can never contribute.
pub fn active_embedding_model(conn: &Connection) -> Option<String> {
    let settings = EmbeddingSettings::from_conn(conn);
    if settings.engine == "disabled" {
        None
    } else {
        Some(settings.model_id())
    }
}

/// Topics whose centroid must be recomputed before their next match pass.
pub fn stale_centroid_topics(
    conn: &Connection,
    current_model: &str,
) -> AppResult<Vec<Topic>> {
    let mut out = Vec::new();
    for topic in db::list_topics(conn)? {
        if centroid_is_stale(conn, topic.id, current_model)? {
            out.push(topic);
        }
    }
    Ok(out)
}

/// Persist recomputed centroids and rematch each topic immediately, so vector
/// recall recovers in the same call. Returns `(centroids applied, matches
/// rebuilt)`; a topic edited or deleted while inference ran is skipped.
///
/// The caller owns the transaction: centroid, rematch and any score rescue
/// writes must commit together, so a failure cannot leave a centroid the drift
/// check trusts next to stale matches.
pub fn apply_recomputed_centroids(
    conn: &Connection,
    items: &[RecomputedCentroid],
    window_days: i64,
) -> AppResult<(usize, usize)> {
    let mut applied = 0usize;
    let mut total = 0usize;
    for item in items {
        // Inference ran outside the lock, so the topic may have been edited or
        // deleted meanwhile. Only write a centroid that still describes the
        // saved definition.
        if !centroid_write_is_current(conn, item.topic_id, &item.embed_text, &item.model)? {
            continue;
        }
        db::set_topic_centroid(
            conn,
            item.topic_id,
            Some(&item.blob),
            Some(&item.model),
            Some(item.dim),
        )?;
        total += rematch_topic(conn, item.topic_id, window_days)?;
        applied += 1;
    }
    Ok((applied, total))
}

/// Whether a centroid computed outside the lock may still be written. Inference
/// is slow, so re-read the definition and the live model at write time: the
/// same guard serves the background refresh and the tag-rule toggle, so a stale
/// result can never overwrite a newer definition's centroid.
pub fn centroid_write_is_current(
    conn: &Connection,
    topic_id: i64,
    embed_text: &str,
    model: &str,
) -> AppResult<bool> {
    let Some(topic) = db::get_topic(conn, topic_id)? else {
        return Ok(false);
    };
    Ok(build_topic_embed_text(&topic.name, &topic.description, &topic.seed_tags) == embed_text
        && active_embedding_model(conn).as_deref() == Some(model))
}

/// Topics whose centroid could not be recomputed (model not downloaded, engine
/// unavailable) must still drop the old model's vector and rebuild their
/// matches from tags/titles only. Otherwise stale memberships — and the `+1.0`
/// triage bonus they feed — survive the model switch.
pub fn drop_unusable_centroids_and_rematch(
    conn: &Connection,
    topic_ids: &[i64],
    current_model: Option<&str>,
) -> AppResult<(usize, usize)> {
    let mut cleared = 0usize;
    let mut rebuilt = 0usize;
    for &id in topic_ids {
        // Deleted while inference ran: nothing to clear, and rematch would
        // abort the whole batch with `topicNotFound`.
        if db::get_topic(conn, id)?.is_none() {
            continue;
        }
        // Re-checked under the write lock: a concurrent refresh may have saved a
        // usable centroid for the live model while we were giving up.
        let usable = match current_model {
            Some(model) => !centroid_is_stale(conn, id, model)?,
            None => false,
        };
        if usable {
            continue;
        }
        db::set_topic_centroid(conn, id, None, None, None)?;
        rebuilt += rematch_topic(conn, id, REMATCH_WINDOW_DAYS)?;
        cleared += 1;
    }
    Ok((cleared, rebuilt))
}

/// `(match_score, match_source, matched_tag)` for one article/topic pair.
pub type TopicScore = (f64, &'static str, Option<String>);

/// True when `seed` occurs in `title_lower` as a standalone token.
///
/// A plain `contains` is why short latin seeds flood a lane: measured on a real
/// 13,695-article library, `ai` matched 2,370 titles by substring but only
/// 1,702 at a word boundary (13% of the drops were inside `openai`, arguably
/// relevant, the rest `email`/`detail`/`tailor`); `pm` fell from 26 hits to 1,
/// `ux` from 67 to 2, `app` from 639 to 147, `llm` from 100 to 41. CJK seeds
/// keep substring semantics — CJK text has no inter-word spaces, so a
/// boundary rule would reject every legitimate occurrence.
fn title_has_seed(title_lower: &str, seed: &str) -> bool {
    if seed.chars().count() < 2 {
        return false;
    }
    let latin = seed.chars().all(|c| {
        c.is_ascii() && (c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '.' | '#'))
    });
    if !latin {
        return title_lower.contains(seed);
    }
    let bytes = title_lower.as_bytes();
    let mut offset = 0;
    while let Some(pos) = title_lower[offset..].find(seed) {
        let start = offset + pos;
        let end = start + seed.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        // `seed` is pure ASCII here and `start` came from `find`, so `start + 1`
        // is still a char boundary.
        offset = start + 1;
    }
    false
}

/// The hybrid score for one article against one topic.
///
/// Returns a [`TopicScore`] or `None` when the article does not belong to the
/// topic.
///
/// An article belongs to a topic on one of three kinds of evidence: a
/// *specific* seed tag, a title that names the topic (every content token of
/// its name), or a vector similarity the caller already checked against the
/// topic's relative cut. Broad seeds ([`broad_seeds`]) are corroboration only,
/// and a title that carries just one seed word is not a title match.
pub fn score_article_for_topic(
    article_tags: &HashSet<String>,
    article_title_lower: &str,
    // Similarity already checked against the topic's relative cut: `Some` only
    // when the article is far enough above the topic's own similarity band.
    vector_similarity: Option<f64>,
    topic_seeds: &HashSet<String>,
    topic_muted: &HashSet<String>,
    topic_broad: &HashSet<String>,
    topic_name_terms: &[String],
) -> Option<TopicScore> {
    // 1. Hard mute wins even over a strong vector similarity.
    if article_tags.iter().any(|t| topic_muted.contains(t)) {
        return None;
    }

    // Deterministic order so the reported `matched_tag` never flip-flops.
    let mut ordered_seeds: Vec<&String> = topic_seeds.iter().collect();
    ordered_seeds.sort();

    let matching_seeds: Vec<&String> = ordered_seeds
        .iter()
        .copied()
        .filter(|seed| article_tags.contains(*seed))
        .collect();
    let specific_matches = matching_seeds
        .iter()
        .filter(|seed| !topic_broad.contains(**seed))
        .count();
    // A broad seed alone says nothing; it only helps once a vector agrees.
    let broad_tag_hit = matching_seeds.iter().any(|seed| topic_broad.contains(*seed));

    let tag_score = match specific_matches {
        0 => 0.0,
        1 => TAG_SCORE_ONE,
        _ => TAG_SCORE_TWO,
    };
    // A one-word topic is named by its seeds (`Articles` ← `article`), so the
    // old single-seed title match stays. A multi-word topic must be named in
    // full: `apple` or `ios` alone is a fragment of "Apple Intelligence".
    let name_hit = if topic_name_terms.len() <= 1 {
        ordered_seeds
            .iter()
            .any(|seed| title_has_seed(article_title_lower, seed))
            || topic_name_terms
                .iter()
                .any(|term| title_has_seed(article_title_lower, term))
    } else {
        topic_name_terms
            .iter()
            .all(|term| title_has_seed(article_title_lower, term))
    };
    // A specific seed anywhere in the title is the weakest lexical trace that
    // still says "this article is about the topic".
    let seed_in_title = ordered_seeds
        .iter()
        .any(|seed| !topic_broad.contains(*seed) && title_has_seed(article_title_lower, seed));
    let evidence_score = tag_score.max(if name_hit { LITERAL_SCORE } else { 0.0 });

    let tag_hit = specific_matches > 0 || name_hit;
    // A vector hit arrives already cleared against the topic's own z cut, so
    // it stands on its own: that is the lane that rescues a paraphrase or a
    // cross-language story the words would miss. The exception is a topic whose
    // every seed is broad (`apple`, `ios`, `ai`): there is no lexical anchor to
    // tell the topic from its whole ecosystem, and embeddings cannot either, so
    // such a topic admits only what names it or carries a specific tag.
    let broad_only = !topic_seeds.is_empty() && topic_seeds.iter().all(|s| topic_broad.contains(s));
    let vector_hit = vector_similarity.is_some() && !broad_only;
    if !tag_hit && !vector_hit {
        return None;
    }

    let similarity = vector_similarity.unwrap_or(0.0);
    let base = evidence_score.max(similarity);
    let corroborated = tag_hit || broad_tag_hit || seed_in_title;
    let boosted = if corroborated && vector_hit {
        base + BOTH_BOOST
    } else {
        base
    };
    let score = boosted.clamp(0.0, 1.0);
    let matched = matching_seeds
        .iter()
        .find(|seed| !topic_broad.contains(**seed))
        .map(|s| (*s).clone())
        .or_else(|| matching_seeds.first().map(|s| (*s).clone()))
        .or_else(|| topic_name_terms.first().cloned());
    let (source, matched_tag) = if corroborated && vector_hit {
        ("both", matched)
    } else if tag_hit {
        ("tag", matched)
    } else {
        ("vector", None)
    };
    Some((score, source, matched_tag))
}

struct TopicDef {
    id: i64,
    seeds: HashSet<String>,
    muted: HashSet<String>,
    broad: HashSet<String>,
    name_terms: Vec<String>,
    pinned: bool,
    /// Relative cut for this topic's sensitivity (see [`vector_z_cut`]).
    z_cut: f64,
    /// The stored query-text centroid, kept as the last-resort model seed.
    centroid: Option<Vec<f32>>,
    centroid_model: Option<String>,
    model: Option<Arc<TopicModel>>,
}

fn load_defs(conn: &Connection) -> AppResult<Vec<TopicDef>> {
    let active = active_embedding_model(conn);
    let (tag_counts, tagged_articles) = db::tag_document_frequencies(conn)?;
    let mut defs = Vec::new();
    for topic in db::list_topics(conn)? {
        let centroid = db::topic_centroid(conn, topic.id)?;
        let (blob, model, dim) = match centroid {
            Some((blob, model, dim)) => (Some(blob), model, dim),
            None => (None, None, None),
        };
        // Only a centroid embedded by the engine that is active *now* may be
        // scored; a cached vector from a disabled or replaced model would
        // otherwise keep injecting vector hits after the switch.
        let scoreable = model.is_some() && model.as_deref() == active.as_deref();
        let vec = if scoreable {
            blob.as_ref()
                .and_then(|b| embeddings::decode_f32_le(b))
                .filter(|v| dim.map(|d| d as usize == v.len()).unwrap_or(true))
        } else {
            None
        };
        let seeds: HashSet<String> = topic.seed_tags.into_iter().collect();
        let muted: HashSet<String> = topic.muted_tags.into_iter().collect();
        let broad = broad_seeds(&tag_counts, tagged_articles, &seeds);
        let name_terms = topic_name_terms(&topic.name);
        let (model_id, vector_model) = match active.as_deref() {
            Some(model_id) => {
                let key = (
                    topic.id,
                    model_id.to_string(),
                    model_version(&topic.name, &seeds, &muted, topic.threshold),
                );
                let built = cached_model(conn, &key, |candidates| {
                    build_topic_model(
                        conn,
                        model_id,
                        &name_terms,
                        &seeds,
                        &broad,
                        vec.as_deref(),
                        candidates,
                    )
                });
                (Some(model_id.to_string()), built)
            }
            None => (None, None),
        };
        defs.push(TopicDef {
            id: topic.id,
            broad,
            name_terms,
            seeds,
            muted,
            pinned: topic.pinned,
            z_cut: vector_z_cut(topic.threshold),
            centroid: vec,
            centroid_model: model_id,
            model: vector_model,
        });
    }
    Ok(defs)
}

/// The one age gate both the incremental matcher and the triage `+1.0` bonus
/// share. An article outside `window_days` must never gain (or keep) a topic
/// membership: the next full rematch would drop it again, flipping the score.
fn article_in_window(conn: &Connection, article_id: i64, window_days: i64) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT datetime(COALESCE(published_at, fetched_at)) >= datetime('now', ?1)
         FROM articles WHERE id = ?2",
        params![format!("-{window_days} days"), article_id],
        |r| r.get(0),
    )?)
}

fn article_row(conn: &Connection, article_id: i64) -> AppResult<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT article_kind, title FROM articles WHERE id = ?1",
            params![article_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?)
}

fn article_tags(conn: &Connection, article_id: i64) -> AppResult<HashSet<String>> {
    Ok(db::article_ai_tags(conn, article_id)?
        .into_iter()
        .map(|(norm, _)| norm)
        .collect())
}

/// Per-article vector lookup cached across the call. Keyed by article *and*
/// model: two topics may legitimately carry centroids from different models
/// (a partial refresh), and reusing one model's lookup for the other would
/// silently skip available vectors.
type VectorCache = HashMap<(i64, String), Option<(i64, Vec<f32>)>>;

struct ArticleVectors<'a> {
    conn: &'a Connection,
    cache: VectorCache,
}

impl<'a> ArticleVectors<'a> {
    fn new(conn: &'a Connection) -> Self {
        Self {
            conn,
            cache: HashMap::new(),
        }
    }

    /// `Ok(None)` means the article has no vector for this model; a database
    /// failure is returned, not folded into "no vector", because that would
    /// silently demote the article from every vector-matched topic.
    fn get(
        &mut self,
        article_id: i64,
        model: Option<&str>,
    ) -> AppResult<Option<(&[f32], String, i64)>> {
        let Some(model) = model else {
            return Ok(None);
        };
        let key = (article_id, model.to_string());
        if !self.cache.contains_key(&key) {
            let value = db::article_embedding_for_model(self.conn, article_id, model)?
                .and_then(|(dim, blob)| {
                    embeddings::decode_f32_le(&blob).map(|v| (dim as i64, v))
                });
            self.cache.insert(key.clone(), value);
        }
        let model_owned = key.1.clone();
        Ok(self
            .cache
            .get(&key)
            .and_then(|entry| entry.as_ref())
            .map(|(dim, v)| (v.as_slice(), model_owned, *dim)))
    }
}

/// Re-score one article against every topic and update the cache. Returns the
/// number of topics the article now belongs to.
pub fn match_single_article_all_topics(conn: &Connection, article_id: i64) -> AppResult<usize> {
    let Some((kind, title)) = article_row(conn, article_id)? else {
        return Ok(0);
    };
    if kind != "standard" {
        return Ok(0);
    }
    // Same age window as `rematch_topic`, which replaces the topic's whole
    // cache: an incremental hit outside it would silently vanish on the next
    // full rematch, so it must not be written (and an existing row is dropped).
    let in_window = article_in_window(conn, article_id, REMATCH_WINDOW_DAYS)?;
    if !in_window {
        for topic in db::list_topics(conn)? {
            db::delete_topic_match(conn, topic.id, article_id)?;
        }
        return Ok(0);
    }
    let tags = article_tags(conn, article_id)?;
    match_with_tags(conn, article_id, &title, &tags)
}

fn match_with_tags(
    conn: &Connection,
    article_id: i64,
    title: &str,
    tags: &HashSet<String>,
) -> AppResult<usize> {
    let defs = load_defs(conn)?;
    let mut vectors = ArticleVectors::new(conn);
    let title_lower = title.to_lowercase();
    // Score every topic before writing any of them: a lookup error half-way
    // must leave the article's existing memberships untouched instead of
    // demoting it from the topics that were already rewritten.
    let mut decisions: Vec<(i64, Option<TopicScore>)> = Vec::with_capacity(defs.len());
    for def in &defs {
        let vector = match (&def.model, def.centroid_model.as_deref()) {
            (Some(m), Some(model_id)) => vectors
                .get(article_id, Some(model_id))?
                .and_then(|(v, _, _)| m.admits(v, def.z_cut)),
            _ => None,
        };
        decisions.push((
            def.id,
            score_article_for_topic(
                tags,
                &title_lower,
                vector,
                &def.seeds,
                &def.muted,
                &def.broad,
                &def.name_terms,
            ),
        ));
    }
    db::savepoint(conn, "match_with_tags", || {
        let mut hits = 0usize;
        for (topic_id, scored) in &decisions {
            match scored {
                Some((score, source, tag)) => {
                    db::upsert_topic_match(
                        conn,
                        *topic_id,
                        article_id,
                        *score,
                        source,
                        tag.as_deref(),
                    )?;
                    hits += 1;
                }
                None => db::delete_topic_match(conn, *topic_id, article_id)?,
            }
        }
        Ok(hits)
    })
}

/// The `+1.0` triage bonus for an article, judged against the tags the caller
/// is about to write (so a new seed tag counts immediately).
pub fn pinned_topic_bonus_for_tags(
    conn: &Connection,
    article_id: i64,
    tags: &HashSet<String>,
) -> f64 {
    let Some((kind, title)) = article_row(conn, article_id).ok().flatten() else {
        return 0.0;
    };
    if kind != "standard" {
        return 0.0;
    }
    // Same age window as the matcher: bonuses outside it would appear now and
    // vanish on the next recompute (which reads the persisted memberships).
    if !article_in_window(conn, article_id, REMATCH_WINDOW_DAYS).unwrap_or(false) {
        return 0.0;
    }
    let Ok(defs) = load_defs(conn) else {
        return 0.0;
    };
    let mut vectors = ArticleVectors::new(conn);
    for def in defs.iter().filter(|d| d.pinned) {
        // Best effort: the bonus is a heuristic, so a failed vector read just
        // means no bonus here; the caller's own write path reports errors.
        let vector = match (&def.model, def.centroid_model.as_deref()) {
            (Some(m), Some(model_id)) => vectors
                .get(article_id, Some(model_id))
                .ok()
                .flatten()
                .and_then(|(v, _, _)| m.admits(v, def.z_cut)),
            _ => None,
        };
        if score_article_for_topic(
            tags,
            &title.to_lowercase(),
            vector,
            &def.seeds,
            &def.muted,
            &def.broad,
            &def.name_terms,
        )
        .is_some()
        {
            return 1.0;
        }
    }
    0.0
}

/// Zero-write preview of a topic definition: how many recent articles it would
/// match, split by channel, plus three sample titles.
pub fn preview_matches(
    conn: &Connection,
    input: &NormalizedTopic,
    centroid: Option<(&[f32], &str, i64)>,
) -> AppResult<TopicPreviewResult> {
    let seeds: HashSet<String> = input.seed_tags.iter().cloned().collect();
    let muted: HashSet<String> = input.muted_tags.iter().cloned().collect();
    let (tag_counts, tagged_articles) = db::tag_document_frequencies(conn)?;
    let mut broad = broad_seeds(&tag_counts, tagged_articles, &seeds);
    let name_terms = topic_name_terms(&input.name);
    let candidates = db::topic_candidate_rows(conn, PREVIEW_WINDOW_DAYS)?;
    broad.extend(broad_title_seeds(&candidates, &seeds));
    let ids: Vec<i64> = candidates.iter().map(|(id, _, _)| *id).collect();
    let tag_map = db::article_tag_map(conn, &ids)?;
    let topic_vec = centroid.map(|(v, _, _)| v);
    // Same relative model the matcher will build, so the preview count is the
    // number the user will actually get.
    let model = centroid.and_then(|(_, model_id, _)| {
        build_topic_model(
            conn,
            model_id,
            &name_terms,
            &seeds,
            &broad,
            topic_vec,
            &candidates,
        )
    });
    let stored = match centroid {
        Some((_, model_id, _)) => db::load_embeddings_for_articles(conn, model_id, &ids)?
            .into_iter()
            .collect::<HashMap<i64, Vec<f32>>>(),
        None => HashMap::new(),
    };
    let empty = HashSet::new();
    let mut result = TopicPreviewResult {
        total_matches: 0,
        tag_matches: 0,
        vector_only_matches: 0,
        has_vector_engine: centroid.is_some(),
        sample_titles: Vec::new(),
    };
    // Keep the strongest few samples even though the candidate scan is not
    // pre-sorted. Source titles are only needed for the survivors.
    let mut samples: Vec<(f64, i64, String)> = Vec::new();
    let z_cut = vector_z_cut(input.threshold);
    for (article_id, title, author) in &candidates {
        let tags = tag_map.get(article_id).unwrap_or(&empty);
        let vector = match (&model, stored.get(article_id)) {
            (Some(m), Some(v)) if vector_eligible(title, author.as_deref()) => {
                m.admits(v, z_cut)
            }
            _ => None,
        };
        if let Some((score, source, _)) = score_article_for_topic(
            tags,
            &title.to_lowercase(),
            vector,
            &seeds,
            &muted,
            &broad,
            &name_terms,
        ) {
            result.total_matches += 1;
            if source == "vector" {
                result.vector_only_matches += 1;
            } else {
                result.tag_matches += 1;
            }
            samples.push((score, *article_id, title.clone()));
        }
    }
    samples.sort_by(|a, b| b.0.total_cmp(&a.0));
    result.sample_titles = samples
        .into_iter()
        .take(3)
        .map(|(_, id, title)| {
            let feed: String = conn
                .query_row(
                    "SELECT f.title FROM articles a JOIN feeds f ON f.id = a.feed_id
                     WHERE a.id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            (id, title, feed)
        })
        .collect();
    Ok(result)
}

/// Rebuild one topic's match cache over the recent window.
pub fn rematch_topic(conn: &Connection, topic_id: i64, window_days: i64) -> AppResult<usize> {
    let Some(topic) = db::get_topic(conn, topic_id)? else {
        return Err(AppError::code("topicNotFound"));
    };
    let active = active_embedding_model(conn);
    let (tag_counts, tagged_articles) = db::tag_document_frequencies(conn)?;
    let mut def = {
        let centroid = db::topic_centroid(conn, topic_id)?;
        let (blob, model, dim) = centroid
            .as_ref()
            .map(|(b, m, d)| (Some(b), m.clone(), *d))
            .unwrap_or((None, None, None));
        // Same gate as `load_defs`: never score vectors from a model that is
        // not the active one (disabled engine or a switch mid-refresh).
        let scoreable = model.is_some() && model.as_deref() == active.as_deref();
        let vec = if scoreable {
            blob
                .and_then(|b| embeddings::decode_f32_le(b))
                .filter(|v| dim.map(|d| d as usize == v.len()).unwrap_or(true))
        } else {
            None
        };
        let model = if scoreable { model } else { None };
        let seeds: HashSet<String> = topic.seed_tags.into_iter().collect();
        let muted: HashSet<String> = topic.muted_tags.into_iter().collect();
        let broad = broad_seeds(&tag_counts, tagged_articles, &seeds);
        let name_terms = topic_name_terms(&topic.name);
        TopicDef {
            id: topic.id,
            broad,
            name_terms,
            seeds,
            muted,
            pinned: topic.pinned,
            z_cut: vector_z_cut(topic.threshold),
            centroid: vec,
            centroid_model: model,
            model: None,
        }
    };
    let candidates = db::topic_candidate_rows(conn, window_days)?;
    // Same title-DF exclusion the model applies, so the gate and the model
    // agree on which seeds are too broad to carry a topic.
    def.broad.extend(broad_title_seeds(&candidates, &def.seeds));
    let ids: Vec<i64> = candidates.iter().map(|(id, _, _)| *id).collect();
    let tag_map = db::article_tag_map(conn, &ids)?;
    // Load this model's vectors for the window candidates only, then score in
    // memory. Reading the whole model index would hash the body of every
    // article in the library for each topic rematch.
    // The vector lane needs the active engine, not a stored centroid: a new
    // topic has no centroid yet and must still be matchable by its title seeds.
    // A stale centroid is never scored, and only a centroid embedded by the
    // active model is allowed in as the fallback seed.
    let stored = match active.as_deref() {
        Some(model) => db::load_embeddings_for_articles(conn, model, &ids)?
            .into_iter()
            .collect::<HashMap<i64, Vec<f32>>>(),
        None => HashMap::new(),
    };
    let model = active.as_deref().and_then(|model_id| {
        build_topic_model(
            conn,
            model_id,
            &def.name_terms,
            &def.seeds,
            &def.broad,
            def.centroid.as_deref(),
            &candidates,
        )
    });
    let mut rows: Vec<(i64, f64, &'static str, Option<String>)> = Vec::new();
    for (article_id, title, author) in &candidates {
        let empty = HashSet::new();
        let tags = tag_map.get(article_id).unwrap_or(&empty);
        let vector = match (&model, stored.get(article_id)) {
            (Some(m), Some(v)) if vector_eligible(title, author.as_deref()) => {
                m.admits(v, def.z_cut)
            }
            _ => None,
        };
        if let Some((score, source, tag)) = score_article_for_topic(
            tags,
            &title.to_lowercase(),
            vector,
            &def.seeds,
            &def.muted,
            &def.broad,
            &def.name_terms,
        ) {
            rows.push((*article_id, score, source, tag));
        }
    }
    let count = rows.len();
    db::replace_topic_matches(conn, topic_id, &rows)?;
    Ok(count)
}

/// Rematch every topic. Returns the total number of matches written.
pub fn rematch_all(conn: &Connection) -> AppResult<usize> {
    let mut total = 0;
    for topic in db::list_topics(conn)? {
        total += rematch_topic(conn, topic.id, REMATCH_WINDOW_DAYS)?;
    }
    Ok(total)
}

/// Top-15 tag health report.
pub fn compute_health(
    conn: &Connection,
    topic_id: i64,
    window_days: i64,
) -> AppResult<TopicHealthReport> {
    // One read snapshot for the definition, its milestone count (read by
    // `get_topic`) and the match statistics: a seed edit landing between two
    // reads could otherwise classify a tag as "seed" after its matches were
    // already rebuilt without it.
    let tx = conn.unchecked_transaction()?;
    // Vector availability comes from the same snapshot, and is per topic: a
    // cached centroid from another model means vector recall is dead until it
    // is recomputed, so an engine being "on" is not enough.
    let model = EmbeddingSettings::from_conn(&tx).model_id();
    let has_vector_engine = centroid_usable(&tx, topic_id, &model)?;
    let Some(topic) = db::get_topic(&tx, topic_id)? else {
        return Err(AppError::code("topicNotFound"));
    };
    let window = window_days.clamp(1, 3650);
    let (total_matches, tag_matches, vector_only_matches, rows) =
        db::topic_health_rows(&tx, topic_id, window, 15)?;
    let seed_set: HashSet<String> = topic.seed_tags.iter().cloned().collect();
    let seeds: HashSet<&str> = seed_set.iter().map(|s| s.as_str()).collect();
    // A seed can be too common in the window's headlines without ever being
    // common in the sparse tag table; the dialog must warn about both.
    let candidates = db::topic_candidate_rows(&tx, window)?;
    let mut broad_seed_sets = broad_title_seeds(&candidates, &seed_set);
    let (tag_counts, tagged_articles) = db::tag_document_frequencies(&tx)?;
    broad_seed_sets.extend(broad_seeds(&tag_counts, tagged_articles, &seed_set));
    let top_tags = rows
        .into_iter()
        .map(|(tag_norm, tag_display, hit_count, vector_only_count, avg_score)| {
            let role = if seeds.contains(tag_norm.as_str()) {
                "seed"
            } else {
                let vector_ratio = if hit_count > 0 {
                    vector_only_count as f64 / hit_count as f64
                } else {
                    0.0
                };
                if vector_ratio >= 0.80 && avg_score < topic.threshold + 0.06 {
                    "suspect_noise"
                } else {
                    "organic"
                }
            };
            TopicHealthTag {
                broad: broad_seed_sets.contains(&tag_norm),
                tag_norm,
                tag_display,
                hit_count,
                vector_only_count,
                avg_score,
                role: role.to_string(),
            }
        })
        .collect();
    let report = TopicHealthReport {
        topic_id,
        total_matches,
        tag_matches,
        vector_only_matches,
        milestone_count: topic.milestone_count,
        has_vector_engine,
        top_tags,
        muted_tags: topic.muted_tags,
    };
    tx.commit()?;
    Ok(report)
}

/// The definition one tag rule would produce, computed without writing
/// anything. The toggle command builds its centroid from this outside the
/// lock, then persists it together with the rule in one transaction.
pub fn planned_tag_rule(topic: &Topic, tag: &str, action: &str) -> AppResult<NormalizedTopic> {
    let Some((norm, _)) = triage::normalize_tag(tag) else {
        return Err(AppError::code("emptyTag"));
    };
    let mut seeds = topic.seed_tags.clone();
    let mut muted = topic.muted_tags.clone();
    let remove = |list: &mut Vec<String>, value: &str| list.retain(|t| t != value);
    let add = |list: &mut Vec<String>, value: &str| {
        if !list.iter().any(|t| t == value) {
            list.push(value.to_string());
        }
    };
    match action {
        "promote_seed" => {
            add(&mut seeds, &norm);
            remove(&mut muted, &norm);
        }
        "remove_seed" => remove(&mut seeds, &norm),
        "mute" => {
            remove(&mut seeds, &norm);
            add(&mut muted, &norm);
        }
        "unmute" => remove(&mut muted, &norm),
        _ => return Err(AppError::other(format!("unknown tag action: {action}"))),
    }
    let input = TopicInput {
        name: topic.name.clone(),
        description: topic.description.clone(),
        color: topic.color.clone(),
        seed_tags: seeds,
        muted_tags: muted,
        threshold: topic.threshold,
        pinned: topic.pinned,
    };
    normalize_input(&input)
}

/// Persist an already-computed tag rule (definition only; the caller rematches
/// in the same transaction).
pub fn write_tag_rule(
    conn: &Connection,
    topic_id: i64,
    planned: &NormalizedTopic,
) -> AppResult<()> {
    let write = db::TopicWrite {
        name: &planned.name,
        description: &planned.description,
        color: &planned.color,
        seed_tags: &planned.seed_tags,
        muted_tags: &planned.muted_tags,
        threshold: planned.threshold,
        pinned: planned.pinned,
    };
    db::update_topic(conn, topic_id, &write)
}

/// Apply one tag rule from the health dialog, then rematch the topic.
pub fn toggle_tag_rule(
    conn: &Connection,
    topic_id: i64,
    tag: &str,
    action: &str,
) -> AppResult<()> {
    // The rule and the rebuilt matches move together: a rematch failing after
    // the rule is saved would leave the just-muted articles in the lane.
    db::savepoint(conn, "toggle_tag_rule", || {
        let Some(topic) = db::get_topic(conn, topic_id)? else {
            return Err(AppError::code("topicNotFound"));
        };
        let planned = planned_tag_rule(&topic, tag, action)?;
        write_tag_rule(conn, topic_id, &planned)?;
        rematch_topic(conn, topic_id, REMATCH_WINDOW_DAYS)?;
        Ok(())
    })
}

/// Group a topic's recent matches by day, descending, attaching milestones.
pub fn timeline(conn: &Connection, topic_id: i64, days: i64) -> AppResult<Vec<TopicTimelineDay>> {
    let days = days.clamp(1, 3650);
    // One read snapshot: a pin committed between the two reads must show up
    // together with its entry, never as one without the other.
    let tx = conn.unchecked_transaction()?;
    let milestones: HashMap<i64, TopicMilestone> = db::topic_milestones(&tx, topic_id)?
        .into_iter()
        .map(|m| (m.article_id, m))
        .collect();
    let mut out: Vec<TopicTimelineDay> = Vec::new();
    for (article, score, source, tag, day) in db::topic_timeline_rows(&tx, topic_id, days)? {
        let milestone = milestones.get(&article.id).cloned();
        let item = TopicTimelineItem {
            article,
            match_score: score,
            match_source: source,
            matched_tag: tag,
            milestone,
        };
        match out.last_mut() {
            Some(bucket) if bucket.date == day => bucket.items.push(item),
            _ => out.push(TopicTimelineDay {
                date: day,
                items: vec![item],
            }),
        }
    }
    Ok(out)
}

/// A vector-only match below this score is shown as "weak evidence".
pub const WEAK_SCORE: f64 = 0.65;

/// One page of a topic's detail list. Filters combine with AND: evidence
/// (`all` / `tag` / `weak` / `unread`) × briefing (`all` / `in_briefing` /
/// `not_in_briefing`). `stats` always describes the whole topic so the header
/// stays stable while filters narrow the list.
pub fn list_articles(
    conn: &Connection,
    topic_id: i64,
    evidence_filter: &str,
    briefing_filter: &str,
    sort_by: &str,
    limit: usize,
    offset: usize,
) -> AppResult<TopicArticlePage> {
    // One read snapshot: a mark-read or tag change committed between the
    // filter read and the summary read must not show an article that the
    // filter selected on stale state with a summary that contradicts it.
    let tx = conn.unchecked_transaction()?;
    let Some(topic) = db::get_topic(&tx, topic_id)? else {
        return Err(AppError::code("topicNotFound"));
    };
    let seed: HashSet<String> = topic.seed_tags.into_iter().collect();
    let briefed = db::briefed_article_ids(&tx)?;
    let matches = db::topic_match_rows(&tx, topic_id, sort_by)?;

    let is_weak = |m: &db::TopicMatchRow| m.match_source == "vector" && m.match_score < WEAK_SCORE;

    let mut stats = TopicDetailStats::default();
    for m in &matches {
        stats.total += 1;
        match m.match_source.as_str() {
            "tag" | "both" => stats.tag_matched += 1,
            "vector" => {
                stats.vector_only += 1;
                if is_weak(m) {
                    stats.weak += 1;
                }
            }
            _ => {}
        }
        if !m.is_read {
            stats.unread += 1;
        }
        if m.is_milestone {
            stats.milestones += 1;
        }
        if briefed.contains(&m.article_id) {
            stats.in_briefing += 1;
        }
    }
    stats.not_in_briefing = stats.total - stats.in_briefing;

    let evidence = evidence_filter.trim();
    let briefing = briefing_filter.trim();
    let filtered: Vec<&db::TopicMatchRow> = matches
        .iter()
        .filter(|m| {
            let ev_ok = match evidence {
                "tag" => m.match_source == "tag" || m.match_source == "both",
                "weak" => is_weak(m),
                "unread" => !m.is_read,
                _ => true,
            };
            let br_ok = match briefing {
                "in_briefing" => briefed.contains(&m.article_id),
                "not_in_briefing" => !briefed.contains(&m.article_id),
                _ => true,
            };
            ev_ok && br_ok
        })
        .collect();
    let total_filtered = filtered.len() as i64;

    let page: Vec<&db::TopicMatchRow> = filtered
        .into_iter()
        .skip(offset)
        .take(limit.clamp(1, 200))
        .collect();
    let ids: Vec<i64> = page.iter().map(|m| m.article_id).collect();
    let by_id: HashMap<i64, ArticleSummary> = db::article_summaries_by_ids(&tx, &ids)?
        .into_iter()
        .map(|a| (a.id, a))
        .collect();

    let mut items = Vec::with_capacity(page.len());
    for m in page {
        let Some(article) = by_id.get(&m.article_id).cloned() else {
            continue;
        };
        let mut evidence_tags: Vec<TopicEvidenceTag> = db::article_ai_tags(&tx, m.article_id)?
            .into_iter()
            .map(|(tag_norm, tag_display)| TopicEvidenceTag {
                is_seed: seed.contains(&tag_norm),
                tag_norm,
                tag_display,
            })
            .collect();
        // Seed tags first, keeping the extraction order otherwise.
        evidence_tags.sort_by_key(|t| !t.is_seed);
        items.push(TopicArticleRow {
            article,
            match_score: m.match_score,
            match_source: m.match_source.clone(),
            matched_tag: m.matched_tag.clone(),
            evidence_tags,
            is_milestone: m.is_milestone,
            in_briefing: briefed.contains(&m.article_id),
        });
    }

    Ok(TopicArticlePage {
        items,
        stats,
        total_filtered,
    })
}

/// Build the structured "summarize the last 14 days" prompt handed to the AI
/// assistant. Deterministic and LLM-free — the chat model only runs when the
/// user presses send.
pub fn build_timeline_summary_prompt(
    conn: &Connection,
    topic_id: i64,
    days: i64,
) -> AppResult<String> {
    let Some(topic) = db::get_topic(conn, topic_id)? else {
        return Err(AppError::code("topicNotFound"));
    };
    let days = days.clamp(1, 3650);
    let lang = db::get_setting(conn, "language")?.unwrap_or_else(|| "en".into());
    let rows = db::topic_summary_rows(conn, topic_id, days, 18)?;

    // Only pins whose article is inside the window, by the same date test as
    // the article rows: a year-old pin is history, not progress in the period
    // under review, and must not steer the summary.
    let milestones = db::topic_milestones_in_window(conn, topic_id, days, 12)?;
    let mut milestone_lines = String::new();
    for m in &milestones {
        let title: String = conn
            .query_row(
                "SELECT title FROM articles WHERE id = ?1",
                params![m.article_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| m.article_id.to_string());
        let note = if m.note.is_empty() {
            String::new()
        } else {
            format!(" — {}", m.note)
        };
        milestone_lines.push_str(&format!(
            "- [{}](papr://article/{}){} ({})\n",
            title, m.article_id, note, m.pinned_at
        ));
    }
    if milestone_lines.is_empty() {
        milestone_lines.push_str("- (none pinned)\n");
    }

    let mut article_lines = String::new();
    for (id, title, day, snippet, score) in &rows {
        article_lines.push_str(&format!(
            "- [{}](papr://article/{}) ({day}, score {:.2}): {}\n",
            title, id, score, snippet
        ));
    }
    if article_lines.is_empty() {
        article_lines.push_str("- (no matched articles in this window)\n");
    }

    let (intro, sections) = match lang.as_str() {
        "zh" => (
            "你是我长期关注的「{name}」主题研究助手。下面是我近 {days} 天的阅读材料与关键线索，请做一次双周复盘。".to_string(),
            "请严格输出三段：\n1. 这段时间的演进脉络（按时间顺序，指出转折与加速点）；\n2. 核心共识与主要分歧（区分证据强度）；\n3. 下一阶段值得追踪的信号（3–5 条，可执行）。\n每条结论都必须带引用，格式为 [标题](papr://article/<id>)，不要编造未出现在材料里的链接。".to_string(),
        ),
        "ja" => (
            "あなたは私が継続的に追っている「{name}」というテーマのリサーチ補助です。以下は直近 {days} 日間の読書メモと重要な手がかりです。隔週の振り返りを作成してください。".to_string(),
            "必ず3つのセクションで出力してください：\n1. この期間の進展の流れ（時系列で転換点と加速点を示す）\n2. 中核となる合意と主な対立点（根拠の強さを区別する）\n3. 次の段階で追跡すべきシグナル（実行可能な3〜5項目）\nすべての結論には [タイトル](papr://article/<id>) 形式の引用を付けてください。資料にないリンクを捏造しないでください。".to_string(),
        ),
        _ => (
            "You are my research assistant for the topic \"{name}\", which I have been tracking. Below are my reading materials and pinned clues from the last {days} days; write a two-week review.".to_string(),
            "Return exactly three sections:\n1. How the topic evolved over this period (chronological, naming turning points and accelerations);\n2. Core consensus and main disagreements (distinguish evidence strength);\n3. Signals worth tracking next (3–5 actionable items).\nCite every conclusion as [Title](papr://article/<id>) and never invent links absent from the material.".to_string(),
        ),
    };

    let intro = intro
        .replace("{name}", &topic.name)
        .replace("{days}", &days.to_string());

    Ok(format!(
        "{intro}\n\n## Pinned milestones\n{milestone_lines}\n## Matched articles\n{article_lines}\n## Instructions\n{sections}\n",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attention_score_weights_recent_hits_and_unread_signal() {
        assert_eq!(attention_score(0, 0), 0.0);
        assert_eq!(attention_score(3, 0), 3.0);
        assert_eq!(attention_score(0, 2), 1.0);
        assert_eq!(attention_score(1, 1), 1.5);
        assert_eq!(attention_score(4, 3), 5.5);
    }

    fn conn() -> Connection {
        db::test_conn()
    }

    fn match_article(conn: &Connection, topic: i64, id: i64, score: f64, source: &str) {
        conn.execute(
            "INSERT INTO topic_articles(topic_id, article_id, match_score, match_source)
             VALUES(?1, ?2, ?3, ?4)",
            params![topic, id, score, source],
        )
        .unwrap();
    }

    #[test]
    fn topic_triage_order_is_distinct_from_match_strength() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.6);
        let strong = seed_article(&conn, "strong", "Closest", 1);
        let best = seed_article(&conn, "best", "Best", 1);
        let pending = seed_article(&conn, "pending", "Pending", 0);
        match_article(&conn, topic, strong, 0.95, "tag");
        match_article(&conn, topic, best, 0.8, "tag");
        match_article(&conn, topic, pending, 0.9, "tag");
        conn.execute(
            "INSERT INTO article_triage(article_id, status, final_score)
             VALUES (?1, 'normal', 5.5), (?2, 'high', 8.5)",
            params![strong, best],
        ).unwrap();
        let page = |sort, offset| {
            list_articles(&conn, topic, "all", "all", sort, 1, offset)
                .unwrap().items[0].article.id
        };
        assert_eq!(page("score", 0), strong);
        assert_eq!(page("triageDesc", 0), best);
        assert_eq!(page("triageAsc", 0), strong);
        assert_eq!(page("triageAsc", 2), pending);
        assert_eq!(page("triageDesc", 2), pending);
    }

    #[test]
    fn topic_detail_newest_sort_compares_dates_not_raw_text() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.6);
        // The older article carries a feed date in `T…Z` form, the newer one
        // only the `YYYY-MM-DD HH:MM:SS` fetch stamp: as raw text the older
        // one would sort first.
        let older = seed_article(&conn, "s-older", "AI older", 1);
        let newer = seed_article(&conn, "s-newer", "AI newer", 1);
        conn.execute(
            "UPDATE articles SET published_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')
             WHERE id = ?1",
            params![older],
        )
        .unwrap();
        conn.execute(
            "UPDATE articles SET published_at = NULL,
                    fetched_at = datetime('now')
             WHERE id = ?1",
            params![newer],
        )
        .unwrap();
        match_article(&conn, topic, older, 0.9, "tag");
        match_article(&conn, topic, newer, 0.9, "tag");
        let page = list_articles(&conn, topic, "all", "all", "newest", 50, 0).unwrap();
        let ids: Vec<i64> = page.items.iter().map(|r| r.article.id).collect();
        assert_eq!(ids, vec![newer, older]);
    }

    #[test]
    fn topic_briefing_status_reflects_saved_briefings_without_fake_hits() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.6);
        let a1 = seed_article(&conn, "briefed", "Briefed agent", 0);
        let a2 = seed_article(&conn, "loose", "Unbriefed agent", 0);
        set_tags(&conn, a1, &["ai"]);
        set_tags(&conn, a2, &["ai"]);
        match_article(&conn, topic, a1, 0.9, "tag");
        match_article(&conn, topic, a2, 0.9, "tag");

        // No briefings yet: honest zeros, never invented hits.
        let page = list_articles(&conn, topic, "all", "all", "score", 50, 0).unwrap();
        assert_eq!(page.stats.in_briefing, 0);
        assert_eq!(page.stats.not_in_briefing, 2);
        assert!(page.items.iter().all(|r| !r.in_briefing));

        db::save_ai_briefing(
            &conn,
            "Daily",
            "all",
            1,
            1,
            &format!("[A](papr://article/{a1})"),
        )
        .unwrap();

        let page = list_articles(&conn, topic, "all", "all", "score", 50, 0).unwrap();
        assert_eq!(page.stats.in_briefing, 1);
        assert_eq!(page.stats.not_in_briefing, 1);
        let briefed = |id: i64| {
            page.items
                .iter()
                .find(|r| r.article.id == id)
                .unwrap()
                .in_briefing
        };
        assert!(briefed(a1));
        assert!(!briefed(a2));

        let in_briefing =
            list_articles(&conn, topic, "all", "in_briefing", "score", 50, 0).unwrap();
        assert_eq!(in_briefing.total_filtered, 1);
        assert_eq!(in_briefing.items[0].article.id, a1);
        let not_in_briefing =
            list_articles(&conn, topic, "all", "not_in_briefing", "score", 50, 0).unwrap();
        assert_eq!(not_in_briefing.total_filtered, 1);
        assert_eq!(not_in_briefing.items[0].article.id, a2);

        // Only a Markdown link whose whole target is the id is a citation.
        db::save_ai_briefing(
            &conn,
            "Prose",
            "all",
            1,
            1,
            &format!(
                "See papr://article/{a2} and [x](papr://article/{a2}/extra) or [y](papr://article/{a2}x)"
            ),
        )
        .unwrap();
        let page = list_articles(&conn, topic, "all", "all", "score", 50, 0).unwrap();
        let briefed = |id: i64| {
            page.items
                .iter()
                .find(|r| r.article.id == id)
                .unwrap()
                .in_briefing
        };
        assert!(!briefed(a2));

        // A citation of a deleted article must not follow its row id into the
        // article that takes the id over later.
        let reused = a2 + 500;
        conn.execute(
            "INSERT INTO ai_briefings(title, content, created_at)
             VALUES ('Old', ?1, datetime('now', '-1 day'))",
            params![format!("[A](papr://article/{reused})")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id, feed_id, guid, title, body_text, published_at)
             SELECT ?1, feed_id, 'reused', 'Reused id', 'body text',
                    strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
               FROM articles WHERE id = ?2",
            params![reused, a1],
        )
        .unwrap();
        set_tags(&conn, reused, &["ai"]);
        match_article(&conn, topic, reused, 0.9, "tag");
        let page = list_articles(&conn, topic, "all", "all", "score", 50, 0).unwrap();
        let briefed = |id: i64| {
            page.items
                .iter()
                .find(|r| r.article.id == id)
                .unwrap()
                .in_briefing
        };
        assert!(!briefed(reused));
    }

    #[test]
    fn topic_orthogonal_filters_combine_evidence_and_briefing() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.6);
        let tag_loose = seed_article(&conn, "tag-loose", "Tag loose", 0);
        let tag_briefed = seed_article(&conn, "tag-briefed", "Tag briefed", 1);
        let weak = seed_article(&conn, "weak", "Weak recall", 2);
        let strong_vec = seed_article(&conn, "vec", "Strong recall", 3);
        set_tags(&conn, tag_loose, &["ai"]);
        set_tags(&conn, tag_briefed, &["ai"]);
        match_article(&conn, topic, tag_loose, 0.9, "tag");
        match_article(&conn, topic, tag_briefed, 0.9, "tag");
        match_article(&conn, topic, weak, 0.5, "vector");
        match_article(&conn, topic, strong_vec, 0.8, "vector");

        db::save_ai_briefing(
            &conn,
            "Daily",
            "all",
            1,
            2,
            &format!(
                "[A](papr://article/{tag_briefed}) [B](papr://article/{strong_vec})"
            ),
        )
        .unwrap();

        let page = list_articles(&conn, topic, "tag", "not_in_briefing", "score", 50, 0).unwrap();
        assert_eq!(page.total_filtered, 1);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].article.id, tag_loose);
        assert_eq!(page.stats.total, 4);
        assert_eq!(page.stats.tag_matched, 2);
        assert_eq!(page.stats.vector_only, 2);
        assert_eq!(page.stats.weak, 1);
        assert_eq!(page.stats.in_briefing, 2);
        assert_eq!(page.stats.not_in_briefing, 2);

        let weak_page = list_articles(&conn, topic, "weak", "all", "score", 50, 0).unwrap();
        assert_eq!(weak_page.total_filtered, 1);
        assert_eq!(weak_page.items[0].article.id, weak);
        assert_eq!(weak_page.items[0].match_source, "vector");
    }

    fn seed_article(conn: &Connection, id_hint: &str, title: &str, days_ago: i64) -> i64 {
        conn.execute(
            "INSERT INTO feeds(feed_url,title,source_type) VALUES(?1,'Feed','rss')",
            params![format!("https://example.com/{id_hint}")],
        )
        .unwrap();
        let feed_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO articles(feed_id,guid,title,body_text,published_at,article_kind)
             VALUES(?1,?2,?3,'body text',
                    strftime('%Y-%m-%dT%H:%M:%SZ','now','-' || ?4 || ' days'),'standard')",
            params![feed_id, id_hint, title, days_ago],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn set_tags(conn: &Connection, id: i64, tags: &[&str]) {
        for tag in tags {
            conn.execute(
                "INSERT OR REPLACE INTO article_ai_tags(article_id,tag_norm,tag_display)
                 VALUES(?1,?2,?2)",
                params![id, tag],
            )
            .unwrap();
        }
    }

    fn new_topic(conn: &Connection, seeds: &[&str], threshold: f64) -> i64 {
        let input = TopicInput {
            name: "AI Agents".into(),
            description: "agentic systems".into(),
            color: "clay".into(),
            seed_tags: seeds.iter().map(|s| s.to_string()).collect(),
            muted_tags: vec![],
            threshold,
            pinned: true,
        };
        let n = normalize_input(&input).unwrap();
        db::create_topic(
            conn,
            &db::TopicWrite {
                name: &n.name,
                description: &n.description,
                color: &n.color,
                seed_tags: &n.seed_tags,
                muted_tags: &n.muted_tags,
                threshold: n.threshold,
                pinned: n.pinned,
            },
        )
        .unwrap()
    }

    fn set_vec(conn: &Connection, id: i64, model: &str, vec: &[f32]) {
        // `upsert_article_embedding` is content-hash guarded, so the synthetic
        // test row is written directly — with the *real* hash, because the
        // topic matchers only score vectors that still match the content.
        let (title, feed_title, body): (String, String, String) = conn
            .query_row(
                "SELECT a.title, f.title, COALESCE(fts.body, a.body_text, '')
                 FROM articles a
                 JOIN feeds f ON f.id = a.feed_id
                 LEFT JOIN articles_fts fts ON fts.rowid = a.id
                 WHERE a.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let hash = embeddings::content_hash_for_embedding(&title, &feed_title, &body);
        conn.execute(
            "INSERT OR REPLACE INTO article_embeddings(article_id,model_id,dim,content_hash,vector)
             VALUES(?1,?2,?3,?4,?5)",
            params![
                id,
                model,
                vec.len() as i64,
                hash,
                embeddings::encode_f32_le(vec)
            ],
        )
        .unwrap();
    }

    /// The topic model estimates its similarity band from the corpus (it needs
    /// ≥50 vectors), so small fixtures must supply a background population.
    /// These vectors sit far from `[1, 0]`, so none of them joins the topic.
    fn seed_filler_vectors(conn: &Connection, model: &str, n: usize) {
        for i in 0..n {
            let id = seed_article(conn, &format!("filler-{i}"), &format!("filler story {i}"), 1);
            set_tags(conn, id, &["filler"]);
            let tilt = (i as f32) * 0.001 - 0.03;
            set_vec(conn, id, model, &[tilt, 1.0]);
        }
    }

    fn approx(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-6, "{a} != {b}");
    }

    #[test]
    fn topic_muted_tag_overrides_high_vector_similarity() {
        let mut tags = HashSet::new();
        tags.insert("spam".to_string());
        let seeds: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let muted: HashSet<String> = ["spam"].iter().map(|s| s.to_string()).collect();
        assert!(score_article_for_topic(
            &tags,
            "spam post",
            Some(0.99),
            &seeds,
            &muted,
            &HashSet::new(),
            &["ai".to_string()],
        )
        .is_none());
    }

    /// The vector lane admits on its own once the caller has cleared the topic's
    /// relative cut — this is what rescues a cross-language or paraphrased
    /// story whose title carries none of the seed words.
    #[test]
    fn topic_cross_language_vector_recall_without_tag_overlap() {
        let seeds: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let muted = HashSet::new();
        let (score, source, tag) = score_article_for_topic(
            &HashSet::new(),
            "标题不同",
            Some(0.88),
            &seeds,
            &muted,
            &HashSet::new(),
            &["ai".to_string()],
        )
        .expect("vector recall");
        approx(score, 0.88);
        assert_eq!(source, "vector");
        assert!(tag.is_none());
    }

    /// Absolute cosines cannot separate topics: the whole library sits in one
    /// cone (mean 0.8406, sd 0.0311), so 0.88 is ordinary. Admission is
    /// relative to the topic's own band instead, with the stored threshold
    /// mapping onto a z cut.
    #[test]
    fn vector_admission_is_relative_to_the_topic_band() {
        let model = TopicModel {
            seeds: vec![vec![1.0, 0.0]],
            mean: 0.84,
            std: 0.03,
        };
        // 0.88 is +1.33σ — inside the band every generic story occupies.
        assert!(model.admits(&[0.88, 0.475], 2.0).is_none());
        // 0.94 is +3.33σ — outside everything but the topic's own stories.
        let admitted = model.admits(&[0.94, 0.341], 2.0).expect("+3.3σ admits");
        assert!(admitted > 0.93);
        approx(vector_z_cut(DEFAULT_THRESHOLD), 2.0);
        approx(vector_z_cut(MIN_THRESHOLD), Z_CUT_LOOSE);
        approx(vector_z_cut(MAX_THRESHOLD), Z_CUT_STRICT);
    }

    #[test]
    fn topic_threshold_band_is_calibrated_above_the_corpus_floor() {
        // A stored threshold from the old band (or the DB default) is clamped
        // up to the new floor, so a topic saved before the recalibration stops
        // matching everything on its next rematch.
        let input = TopicInput {
            name: "AI Agents".into(),
            description: String::new(),
            color: "clay".into(),
            seed_tags: vec![],
            muted_tags: vec![],
            threshold: 0.60,
            pinned: false,
        };
        approx(normalize_input(&input).unwrap().threshold, MIN_THRESHOLD);
        // Ordering is checked against the normalized value at runtime so this
        // still guards the band if the constants move; a bare `const > const`
        // is folded away and asserted by clippy.
        let clamped = normalize_input(&input).unwrap().threshold;
        assert!(clamped <= DEFAULT_THRESHOLD);
        let default_input = TopicInput { threshold: DEFAULT_THRESHOLD, ..input };
        approx(
            normalize_input(&default_input).unwrap().threshold,
            DEFAULT_THRESHOLD,
        );
    }

    #[test]
    fn topic_literal_title_match_respects_word_boundaries() {
        let tags = HashSet::new();
        let seeds: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let muted = HashSet::new();
        // Callers pass the lowercase title (see `match_article`); the helper
        // is a boundary test on that exact string.
        let hit = |title: &str| {
            let lower = title.to_lowercase();
            score_article_for_topic(
                &tags,
                &lower,
                None,
                &seeds,
                &muted,
                &HashSet::new(),
                &["ai".to_string()],
            )
            .is_some()
        };
        assert!(hit("new ai agents are here"));
        assert!(hit("AI 智能体"));
        assert!(!hit("check your email"), "`ai` inside `email` is not a match");
        assert!(!hit("openai ships a model"), "`ai` inside `openai` is not a match");
        assert!(!hit("the detail page"));
        // CJK seeds keep substring semantics: the text has no word spaces.
        let cjk_seeds: HashSet<String> = ["模型".to_string()].into_iter().collect();
        assert!(score_article_for_topic(
            &tags,
            "e5 模型发布",
            None,
            &cjk_seeds,
            &muted,
            &HashSet::new(),
            &["模型".to_string()],
        )
        .is_some());
        // Multi-word seeds keep matching across punctuation.
        let rust_seeds: HashSet<String> = ["node".to_string()].into_iter().collect();
        assert!(score_article_for_topic(
            &tags,
            "node.js 20 released",
            None,
            &rust_seeds,
            &muted,
            &HashSet::new(),
            &["node".to_string()],
        )
        .is_some());
    }

    #[test]
    fn both_match_boosts_and_clamps() {
        let mut tags = HashSet::new();
        tags.insert("ai".to_string());
        let seeds: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let muted = HashSet::new();
        let (score, source, tag) = score_article_for_topic(
            &tags,
            "ai",
            Some(0.93),
            &seeds,
            &muted,
            &HashSet::new(),
            &["ai".to_string()],
        )
        .unwrap();
        approx(score, 1.0);
        assert_eq!(source, "both");
        assert_eq!(tag.as_deref(), Some("ai"));
    }

    #[test]
    fn topic_fallback_literal_match_when_no_embeddings_present() {
        let tags = HashSet::new();
        let seeds: HashSet<String> = ["rust"].iter().map(|s| s.to_string()).collect();
        let muted = HashSet::new();
        let (score, source, _) = score_article_for_topic(
            &tags,
            "why rust is great",
            None,
            &seeds,
            &muted,
            &HashSet::new(),
            &["rust".to_string()],
        )
        .unwrap();
        approx(score, LITERAL_SCORE);
        assert_eq!(source, "tag");
    }

    /// A library-wide seed (`ai`, `news`) is not evidence on its own: it may
    /// not pull an article into a topic, only corroborate a vector hit.
    #[test]
    fn broad_seed_cannot_admit_an_article_alone() {
        let mut tags = HashSet::new();
        tags.insert("ai".to_string());
        let seeds: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let broad: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let muted = HashSet::new();
        let name_terms = vec!["apple".to_string(), "intelligence".to_string()];
        assert!(
            score_article_for_topic(
                &tags,
                "a story about the weather",
                None,
                &seeds,
                &muted,
                &broad,
                &name_terms,
            )
            .is_none(),
            "the broad `ai` tag must not admit an unrelated article"
        );

        // A broad tag still counts as corroboration for a vector hit once the
        // topic has at least one specific seed to anchor it.
        let seeds: HashSet<String> = ["apple", "ai"].iter().map(|s| s.to_string()).collect();
        let cosine = 0.88f64;
        let (score, source, tag) = score_article_for_topic(
            &tags,
            "a story about the weather",
            Some(cosine),
            &seeds,
            &muted,
            &broad,
            &name_terms,
        )
        .expect("vector hit with tag corroboration");
        approx(score, cosine + BOTH_BOOST);
        assert_eq!(source, "both");
        assert_eq!(tag.as_deref(), Some("ai"));

        // When *every* seed is broad there is no lexical anchor left, so the
        // vector may not admit on its own: such a topic admits only what names
        // it. This is what stops `apple`/`ios` from pulling in the whole
        // ecosystem.
        let broad_only: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        assert!(
            score_article_for_topic(
                &tags,
                "a story about the weather",
                Some(cosine),
                &broad_only,
                &muted,
                &broad_only,
                &name_terms,
            )
            .is_none(),
            "a broad-only topic must not admit on a vector hit alone"
        );
    }

    /// A seed frequent in the window's headlines is broad even when the sparse
    /// tag table never saw it (measured: `apple` on 2 of 51 tagged rows, but 410
    /// of 13,538 headlines).
    #[test]
    fn title_document_frequency_flags_brand_seeds_as_broad() {
        let mut candidates: Vec<(i64, String, Option<String>)> = Vec::new();
        for i in 0..400 {
            let title = if i < 30 { format!("Apple news {i}") } else { format!("story {i}") };
            candidates.push((i as i64, title, None));
        }
        let seeds: HashSet<String> = ["apple", "rust"].iter().map(|s| s.to_string()).collect();
        let broad = broad_title_seeds(&candidates, &seeds);
        assert!(broad.contains("apple"));
        assert!(!broad.contains("rust"));
    }

    /// A title admits an article only when it names the topic: a single seed
    /// word (`apple`, `ios`) is a fragment of "Apple Intelligence", not the
    /// topic. Measured on a real library, 370 `apple` and 169 `ios` titles came
    /// from this lane, none of them about Apple Intelligence.
    #[test]
    fn title_must_name_the_topic_not_a_single_seed() {
        let tags = HashSet::new();
        let seeds: HashSet<String> = ["ai", "apple", "ios"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let muted = HashSet::new();
        let broad: HashSet<String> = ["ai"].iter().map(|s| s.to_string()).collect();
        let name_terms = vec!["apple".to_string(), "intelligence".to_string()];
        let hits = |title: &str| {
            score_article_for_topic(
                &tags,
                &title.to_lowercase(),
                None,
                &seeds,
                &muted,
                &broad,
                &name_terms,
            )
            .is_some()
        };
        assert!(hits("Apple Intelligence completes regulatory registration in China"));
        assert!(!hits("Apple TV earns 15 Critics Choice Awards nominations"));
        assert!(!hits("Surge iOS"), "a seed outside the name is not the topic");
        assert!(!hits("Deals: Rare MacBook Neo discounts from $650"));

        // A specific seed tag still admits on its own, as the review asked.
        let mut tagged = HashSet::new();
        tagged.insert("apple".to_string());
        assert!(score_article_for_topic(
            &tagged,
            "some unrelated title",
            None,
            &seeds,
            &muted,
            &broad,
            &name_terms,
        )
        .is_some());
    }

    #[test]
    fn topic_name_terms_splits_latin_and_keeps_cjk_whole() {
        assert_eq!(topic_name_terms("Apple Intelligence"), ["apple", "intelligence"]);
        assert_eq!(topic_name_terms("AI 智能体"), ["ai", "智能体"]);
        assert_eq!(topic_name_terms("C++"), ["c++"]);
    }

    #[test]
    fn topic_health_identifies_top_tags_and_instant_mute_removes_articles() {
        let conn = conn();
        let a1 = seed_article(&conn, "a1", "AI agents", 2);
        let a2 = seed_article(&conn, "a2", "More agents", 1);
        set_tags(&conn, a1, &["ai", "noise"]);
        set_tags(&conn, a2, &["ai", "noise"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        let report = compute_health(&conn, topic, HEALTH_WINDOW_DAYS).unwrap();
        assert_eq!(report.total_matches, 2);
        assert_eq!(report.top_tags[0].tag_norm, "ai");
        assert_eq!(report.top_tags[0].role, "seed");
        toggle_tag_rule(&conn, topic, "noise", "mute").unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id=?1",
                params![topic],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "muting a tag removes the matching articles");
    }

    #[test]
    fn timeline_groups_by_day_and_attaches_milestones() {
        let conn = conn();
        let a1 = seed_article(&conn, "t1", "AI one", 1);
        let a2 = seed_article(&conn, "t2", "AI two", 1);
        set_tags(&conn, a1, &["ai"]);
        set_tags(&conn, a2, &["ai"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        db::upsert_topic_milestone(&conn, topic, a1, "first").unwrap();
        let days = timeline(&conn, topic, 3650).unwrap();
        let day = days.first().expect("day");
        assert_eq!(day.items.len(), 2);
        assert!(day.items.iter().any(|i| i.milestone.is_some()));
        // A one-day window still includes the pinned milestone.
        db::upsert_topic_milestone(&conn, topic, a1, "updated").unwrap();
        let days = timeline(&conn, topic, 3650).unwrap();
        let item = days[0]
            .items
            .iter()
            .find(|i| i.article.id == a1)
            .unwrap();
        assert_eq!(item.milestone.as_ref().unwrap().note, "updated");
    }

    #[test]
    fn topic_delete_cascades_matches_and_milestones_without_touching_articles() {
        let conn = conn();
        let a = seed_article(&conn, "d1", "AI", 1);
        set_tags(&conn, a, &["ai"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        db::upsert_topic_milestone(&conn, topic, a, "").unwrap();
        db::delete_topic(&conn, topic).unwrap();
        let matches: i64 = conn
            .query_row("SELECT COUNT(*) FROM topic_articles", [], |r| r.get(0))
            .unwrap();
        let milestones: i64 = conn
            .query_row("SELECT COUNT(*) FROM topic_milestones", [], |r| r.get(0))
            .unwrap();
        let articles: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles", [], |r| r.get(0))
            .unwrap();
        assert_eq!((matches, milestones, articles), (0, 0, 1));
    }

    #[test]
    fn triage_bonus_only_for_pinned_topics() {
        let conn = conn();
        let a = seed_article(&conn, "b1", "AI", 1);
        set_tags(&conn, a, &["ai"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        let tags: HashSet<String> = ["ai".to_string()].into_iter().collect();
        approx(pinned_topic_bonus_for_tags(&conn, a, &tags), 1.0);
        conn.execute("UPDATE topics SET pinned=0 WHERE id=?1", params![topic])
            .unwrap();
        approx(pinned_topic_bonus_for_tags(&conn, a, &tags), 0.0);
    }

    #[test]
    fn tag_rule_and_its_rematch_roll_back_together() {
        let conn = conn();
        let a = seed_article(&conn, "r1", "AI", 1);
        set_tags(&conn, a, &["ai"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        let before: Vec<(i64, String)> = conn
            .prepare("SELECT article_id, match_source FROM topic_articles WHERE topic_id = ?1")
            .unwrap()
            .query_map(params![topic], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(!before.is_empty());

        // Break only the rematch's cache replacement: the table and its rows
        // stay, so `get_topic` succeeds and the rule is written before the
        // DELETE fails. Without the savepoint the rule would stay saved.
        conn.execute_batch(
            "CREATE TRIGGER abort_match_delete BEFORE DELETE ON topic_articles
             BEGIN SELECT RAISE(ABORT, 'rematch failed'); END;",
        )
        .unwrap();
        assert!(toggle_tag_rule(&conn, topic, "noise", "mute").is_err());
        let muted: String = conn
            .query_row(
                "SELECT muted_tags_json FROM topics WHERE id = ?1",
                params![topic],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(muted, "[]");
        let after: Vec<(i64, String)> = conn
            .prepare("SELECT article_id, match_source FROM topic_articles WHERE topic_id = ?1")
            .unwrap()
            .query_map(params![topic], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(after, before);
    }

    #[test]
    fn summary_prompt_only_lists_milestones_inside_the_window() {
        let conn = conn();
        let recent = seed_article(&conn, "m-recent", "AI recent", 1);
        let old = seed_article(&conn, "m-old", "AI ancient", 400);
        set_tags(&conn, recent, &["ai"]);
        set_tags(&conn, old, &["ai"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        db::upsert_topic_milestone(&conn, topic, recent, "fresh").unwrap();
        db::upsert_topic_milestone(&conn, topic, old, "ancient").unwrap();
        let prompt = build_timeline_summary_prompt(&conn, topic, 14).unwrap();
        assert!(prompt.contains("fresh"));
        assert!(!prompt.contains("ancient"), "an old pin is not recent progress");
    }

    #[test]
    fn triage_topic_bonus_honours_the_rematch_window() {
        let conn = conn();
        let fresh = seed_article(&conn, "fresh-bonus", "AI news", 1);
        let old = seed_article(&conn, "old-bonus", "AI history", REMATCH_WINDOW_DAYS + 10);
        set_tags(&conn, fresh, &["ai"]);
        set_tags(&conn, old, &["ai"]);
        new_topic(&conn, &["ai"], 0.60);
        let tags: HashSet<String> = ["ai".to_string()].into_iter().collect();
        approx(pinned_topic_bonus_for_tags(&conn, fresh, &tags), 1.0);
        // Outside the rematch window the matcher writes no membership, so the
        // initial score must not invent one: the later recompute (which reads
        // persisted memberships) would clobber it and flip the status.
        approx(pinned_topic_bonus_for_tags(&conn, old, &tags), 0.0);
        assert_eq!(match_single_article_all_topics(&conn, old).unwrap(), 0);
        approx(pinned_topic_bonus_for_tags(&conn, old, &tags), 0.0);
    }

    #[test]
    fn read_rule_premarked_insert_is_still_matched_at_ingest() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        db::create_rule(
            &conn,
            "mark-read",
            None,
            &[vec![RuleCondition {
                field: "title".into(),
                operator: "contains".into(),
                value: "Sponsored".into(),
            }]],
            "read",
            &[],
        )
        .unwrap();
        let feed = db::insert_feed(
            &conn,
            "https://e.com/f",
            None,
            "F",
            None,
            SourceType::Rss,
            None,
        )
        .unwrap();
        let article = db::NewArticle {
            guid: "sponsored".into(),
            url: None,
            title: "Sponsored AI Agents picks".into(),
            author: None,
            summary: None,
            content_html: None,
            body_text: "body".into(),
            image_url: None,
            published_at: None,
            enclosures: Vec::new(),
        };
        let rules = db::active_rules(&conn).unwrap();
        // The read rule pre-marks it, so it must not count as "new unread"…
        assert!(!db::upsert_article(&conn, feed, &article, false, &rules).unwrap());
        // …but the row landed, so ingest must still place it in its swimlane.
        let id: i64 = conn
            .query_row(
                "SELECT id FROM articles WHERE feed_id = ?1 AND guid = 'sponsored'",
                params![feed],
                |r| r.get(0),
            )
            .unwrap();
        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1 AND article_id = ?2",
                params![topic, id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);
    }

    fn set_embedding_engine(conn: &Connection, engine: &str, ollama_model: &str) {
        db::set_setting(conn, crate::embeddings::SETTING_ENGINE, engine).unwrap();
        db::set_setting(conn, crate::embeddings::SETTING_OLLAMA_MODEL, ollama_model).unwrap();
        db::set_setting(
            conn,
            crate::embeddings::SETTING_OLLAMA_URL,
            "http://localhost:11434",
        )
        .unwrap();
    }

    #[test]
    fn unavailable_model_drops_old_centroid_and_rematches_from_tags() {
        let conn = conn();
        let tagged = seed_article(&conn, "tagged", "AI roundup", 1);
        set_tags(&conn, tagged, &["ai"]);
        let vector_only = seed_article(&conn, "vector-only", "完全不同标题的深度报道", 1);
        set_tags(&conn, vector_only, &["unrelated"]);
        let topic = new_topic(&conn, &["ai"], 0.60);

        // Old engine: one tag match, plus one vector-only match.
        set_embedding_engine(&conn, "ollama", "old-model");
        let old_model = EmbeddingSettings::from_conn(&conn).model_id();
        db::set_topic_centroid(
            &conn,
            topic,
            Some(&embeddings::encode_f32_le(&[1.0, 0.0])),
            Some(&old_model),
            Some(2),
        )
        .unwrap();
        set_vec(&conn, tagged, &old_model, &[1.0, 0.0]);
        set_vec(&conn, vector_only, &old_model, &[1.0, 0.0]);
        seed_filler_vectors(&conn, &old_model, 60);
        assert_eq!(rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap(), 2);

        // The new model cannot embed here, so the refresh gives up before
        // writing a vector. The old model's centroid must still be retired and
        // the matches rebuilt from tags/titles only.
        set_embedding_engine(&conn, "ollama", "new-model");
        let new_model = EmbeddingSettings::from_conn(&conn).model_id();
        assert_ne!(old_model, new_model);
        assert_eq!(
            drop_unusable_centroids_and_rematch(&conn, &[topic], Some(&new_model)).unwrap(),
            (1, 1)
        );
        assert!(db::topic_centroid(&conn, topic).unwrap().is_none());
        let mut stmt = conn
            .prepare("SELECT article_id FROM topic_articles WHERE topic_id = ?1 ORDER BY article_id")
            .unwrap();
        let hits: Vec<i64> = stmt
            .query_map(params![topic], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(hits, vec![tagged]);
    }

    #[test]
    fn centroid_write_guard_rejects_a_result_for_an_older_definition() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        set_embedding_engine(&conn, "ollama", "live-model");
        let live_model = EmbeddingSettings::from_conn(&conn).model_id();
        let topics_own = db::get_topic(&conn, topic).unwrap().unwrap();
        let asked_text = build_topic_embed_text(
            &topics_own.name,
            &topics_own.description,
            &topics_own.seed_tags,
        );
        assert!(centroid_write_is_current(&conn, topic, &asked_text, &live_model).unwrap());

        // A concurrent `update_topic` replaced the definition while inference
        // ran: our vector describes the old text and must be discarded.
        conn.execute("UPDATE topics SET name='AI Infra' WHERE id=?1", params![topic])
            .unwrap();
        assert!(!centroid_write_is_current(&conn, topic, &asked_text, &live_model).unwrap());
        let current_text = db::get_topic(&conn, topic)
            .unwrap()
            .map(|t| build_topic_embed_text(&t.name, &t.description, &t.seed_tags))
            .unwrap();
        // A vector from a model that is no longer live is discarded too.
        assert!(
            !centroid_write_is_current(&conn, topic, &current_text, "ollama:other@http://x")
                .unwrap()
        );
        assert!(centroid_write_is_current(&conn, topic, &current_text, &live_model).unwrap());
    }

    #[test]
    fn centroid_staleness_tracks_embedding_model_drift() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        let vec = [1.0f32, 0.0];
        db::set_topic_centroid(
            &conn,
            topic,
            Some(&embeddings::encode_f32_le(&vec)),
            Some("builtin:old"),
            Some(2),
        )
        .unwrap();

        assert!(centroid_is_stale(&conn, topic, "builtin:new").unwrap());
        assert!(!centroid_is_stale(&conn, topic, "builtin:old").unwrap());
        assert!(!centroid_usable(&conn, topic, "builtin:new").unwrap());
        assert!(centroid_usable(&conn, topic, "builtin:old").unwrap());

        let stale = stale_centroid_topics(&conn, "builtin:new").unwrap();
        assert_eq!(stale.len(), 1);
        assert_eq!(stale[0].id, topic);
        assert!(stale_centroid_topics(&conn, "builtin:old").unwrap().is_empty());
    }

    #[test]
    fn recomputed_centroid_restores_vector_recall_and_rematches() {
        let conn = conn();
        // Vector recall only runs for the *active* engine's model, so give the
        // test a real active engine and use its model id.
        set_embedding_engine(&conn, "ollama", "test-model");
        let active = EmbeddingSettings::from_conn(&conn).model_id();
        let article = seed_article(&conn, "drift", "Totally different headline", 1);
        set_tags(&conn, article, &["unrelated"]);
        let topic = new_topic(&conn, &["ai"], 0.60);

        // Cached centroid belongs to the old model, so vector recall is dead.
        db::set_topic_centroid(
            &conn,
            topic,
            Some(&embeddings::encode_f32_le(&[0.0, 1.0])),
            Some("builtin:old"),
            Some(2),
        )
        .unwrap();
        set_vec(&conn, article, &active, &[1.0, 0.0]);
        seed_filler_vectors(&conn, &active, 60);
        rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap();
        let before: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id=?1",
                params![topic],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(before, 0);

        // Current-model centroid computed, persisted and rematched in one pass.
        let items = [RecomputedCentroid {
            topic_id: topic,
            blob: embeddings::encode_f32_le(&[1.0, 0.0]),
            model: active.clone(),
            dim: 2,
            embed_text: build_topic_embed_text(
                "AI Agents",
                "agentic systems",
                &["ai".to_string()],
            ),
        }];
        let (applied, rebuilt) =
            apply_recomputed_centroids(&conn, &items, REMATCH_WINDOW_DAYS).unwrap();
        assert_eq!((applied, rebuilt), (1, 1));

        let stored = db::topic_centroid(&conn, topic).unwrap().unwrap();
        assert_eq!(stored.1.as_deref(), Some(active.as_str()));
        assert_eq!(stored.2, Some(2));
        assert!(!centroid_is_stale(&conn, topic, &active).unwrap());

        let (source, score): (String, f64) = conn
            .query_row(
                "SELECT match_source, match_score FROM topic_articles
                 WHERE topic_id=?1 AND article_id=?2",
                params![topic, article],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(source, "vector");
        approx(score, 1.0);
    }

    #[test]
    fn set_vec_helper_compiles() {
        let conn = conn();
        let a = seed_article(&conn, "v1", "AI", 1);
        set_vec(&conn, a, "m", &[1.0, 0.0]);
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM article_embeddings WHERE article_id=?1",
                params![a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn centroid_usable_is_false_without_an_engine() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        db::set_topic_centroid(
            &conn,
            topic,
            Some(&embeddings::encode_f32_le(&[1.0, 0.0])),
            Some("builtin:model"),
            Some(2),
        )
        .unwrap();
        // No engine (or an empty id) can never vector-recall, even though the
        // cached centroid itself is not "stale" (nothing to drift from).
        assert!(!centroid_usable(&conn, topic, "disabled").unwrap());
        assert!(!centroid_usable(&conn, topic, "").unwrap());
        assert!(centroid_usable(&conn, topic, "builtin:model").unwrap());
    }

    #[test]
    fn disabled_engine_never_scores_cached_vectors() {
        let conn = conn();
        db::set_setting(&conn, crate::embeddings::SETTING_ENGINE, "disabled").unwrap();
        let article = seed_article(&conn, "off", "Totally different headline", 1);
        set_tags(&conn, article, &["unrelated"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        db::set_topic_centroid(
            &conn,
            topic,
            Some(&embeddings::encode_f32_le(&[1.0, 0.0])),
            Some("builtin:model"),
            Some(2),
        )
        .unwrap();
        set_vec(&conn, article, "builtin:model", &[1.0, 0.0]);
        // Identical vectors, but the engine is off: tag/title only.
        assert_eq!(rematch_topic(&conn, topic, REMATCH_WINDOW_DAYS).unwrap(), 0);
    }

    #[test]
    fn apply_recomputed_centroid_skips_changed_definition() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        let items = [RecomputedCentroid {
            topic_id: topic,
            blob: embeddings::encode_f32_le(&[1.0, 0.0]),
            model: "builtin:model".into(),
            dim: 2,
            embed_text: "an older definition".into(),
        }];
        // The saved name/description/seeds no longer produce this text, so the
        // stale computation must be dropped, not written.
        assert_eq!(
            apply_recomputed_centroids(&conn, &items, REMATCH_WINDOW_DAYS).unwrap(),
            (0, 0)
        );
        assert!(db::topic_centroid(&conn, topic).unwrap().is_none());
    }

    #[test]
    fn single_article_matching_uses_the_rematch_window() {
        let conn = conn();
        let topic = new_topic(&conn, &["ai"], 0.60);
        let fresh = seed_article(&conn, "fresh", "AI news", 1);
        let old = seed_article(&conn, "old", "AI history", REMATCH_WINDOW_DAYS + 10);
        set_tags(&conn, fresh, &["ai"]);
        set_tags(&conn, old, &["ai"]);
        assert_eq!(match_single_article_all_topics(&conn, fresh).unwrap(), 1);
        // Outside the rematch window: no membership, because a full rematch
        // would drop it again.
        assert_eq!(match_single_article_all_topics(&conn, old).unwrap(), 0);
        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM topic_articles WHERE topic_id = ?1",
                params![topic],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);
    }

    #[test]
    fn timeline_keeps_pinned_milestone_that_no_longer_matches() {
        let conn = conn();
        // Outside the 14-day window and matching no seed: only the pin keeps it.
        let article = seed_article(&conn, "pin", "An older post", 200);
        set_tags(&conn, article, &["unrelated"]);
        let topic = new_topic(&conn, &["ai"], 0.60);
        db::upsert_topic_milestone(&conn, topic, article, "kept").unwrap();

        let days = timeline(&conn, topic, 14).unwrap();
        let items: Vec<&TopicTimelineItem> = days.iter().flat_map(|d| d.items.iter()).collect();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].article.id, article);
        assert!(items[0].milestone.is_some());
    }
}

