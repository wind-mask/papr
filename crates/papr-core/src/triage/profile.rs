//! Local interest matching. The reader's profile and learned weights never
//! need to be included in a model prompt.
use super::{normalize_tag, preferences::Preferences, round1};
use crate::{
    db,
    embeddings::{self, EmbeddingManager, EmbeddingSettings, BUILTIN_E5_MODEL_ID},
    error::AppResult,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{BTreeSet, HashMap};

pub struct Profile {
    prefs: Preferences,
    signals: HashMap<String, (f64, String, f64)>,
    aliases: HashMap<String, Vec<String>>,
    manual: Vec<(String, Vec<f32>)>,
    matches: HashMap<String, Option<String>>,
}

fn vector(conn: &Connection, tag: &str) -> AppResult<Option<Vec<f32>>> {
    let data: Option<Vec<u8>> = conn
        .prepare_cached("SELECT vector FROM triage_tag_vectors WHERE tag_norm=?1 AND model_id=?2")?
        .query_row(params![tag, BUILTIN_E5_MODEL_ID], |r| r.get(0))
        .optional()?;
    Ok(data.and_then(|b| embeddings::decode_f32_le(&b)))
}

impl Profile {
    pub fn load(conn: &Connection) -> AppResult<Self> {
        let prefs = Preferences::load(conn)?;
        let mut signals = db::interest_signal_map(conn)?;
        if !prefs.use_learned {
            signals.retain(|_, (_, src, _)| src == "manual");
        }
        let aliases = if prefs.semantic {
            prefs.alias_groups()?
        } else {
            HashMap::new()
        };
        let mut manual = Vec::new();
        if prefs.semantic && EmbeddingSettings::from_conn(conn).engine == "builtin" {
            for (key, (_, source, _)) in &signals {
                if source == "manual" {
                    if let Some(vec) = vector(conn, key)? {
                        manual.push((key.clone(), vec));
                    }
                }
            }
            manual.sort_by(|a, b| a.0.cmp(&b.0));
        }
        Ok(Self {
            prefs,
            signals,
            aliases,
            manual,
            matches: HashMap::new(),
        })
    }

    fn resolve(&self, conn: &Connection, tag: &str) -> AppResult<Option<String>> {
        let group = self.aliases.get(tag);
        // Manual aliases outrank learned spellings. A direct manual match
        // always wins even if another interest is extremely similar.
        for kind in ["manual", "learned"] {
            for key in std::iter::once(tag).chain(group.into_iter().flatten().map(String::as_str)) {
                if self
                    .signals
                    .get(key)
                    .is_some_and(|(_, source, _)| source == kind)
                {
                    return Ok(Some(key.to_owned()));
                }
            }
        }
        if !self.manual.is_empty() {
            if let Some(v) = vector(conn, tag)? {
                let mut best = None;
                let mut score = self.prefs.similarity as f32;
                for (key, ref_vec) in &self.manual {
                    let sim = embeddings::dot_product(&v, ref_vec);
                    if sim >= score {
                        best = Some(key.clone());
                        score = sim;
                    }
                }
                return Ok(best);
            }
        }
        Ok(None)
    }

    pub fn score(
        &mut self,
        conn: &Connection,
        base: f64,
        tags: &[String],
        feed: f64,
        topic: f64,
    ) -> AppResult<(f64, f64)> {
        let mut keys = Vec::new();
        for tag in tags {
            let Some((norm, _)) = normalize_tag(tag) else {
                continue;
            };
            if !self.matches.contains_key(&norm) {
                let key = self.resolve(conn, &norm)?;
                self.matches.insert(norm.clone(), key);
            }
            if let Some(Some(key)) = self.matches.get(&norm) {
                if !keys.contains(key) {
                    keys.push(key.clone());
                }
            }
        }
        let feed = if self.prefs.learn_stars && self.prefs.use_learned {
            feed
        } else {
            0.0
        };
        Ok(weighted_score(
            base,
            &keys,
            &self.signals,
            feed,
            topic,
            self.prefs.strength,
            self.prefs.half_life_days,
        ))
    }
}

pub(super) fn weighted_score(
    base: f64,
    keys: &[String],
    signals: &HashMap<String, (f64, String, f64)>,
    feed: f64,
    topic: f64,
    strength: f64,
    half_life: u32,
) -> (f64, f64) {
    let mut sum = 0.;
    let mut matched = 0usize;
    for key in keys {
        let Some((weight, source, days)) = signals.get(key) else {
            continue;
        };
        sum += if source == "manual" {
            *weight
        } else {
            *weight * 0.5_f64.powf(*days / half_life.max(1) as f64)
        };
        matched += 1;
    }
    let delta = (strength * sum / matched.max(1) as f64).clamp(-2.5, 2.5);
    (delta, round1((base + delta + feed + topic).clamp(0., 10.)))
}

/// Use only the built-in E5 engine for private interests. Never send them to
/// an Ollama URL or a cloud endpoint. No database lock during inference.
pub fn missing_vectors(conn: &Connection, new_tags: Option<&[String]>) -> AppResult<Vec<String>> {
    if !Preferences::load(conn)?.semantic || EmbeddingSettings::from_conn(conn).engine != "builtin"
    {
        return Ok(Vec::new());
    }
    let mut tags = BTreeSet::new();
    {
        let mut stmt =
            conn.prepare("SELECT tag_norm FROM user_interest_signals WHERE source='manual'")?;
        for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
            tags.insert(row?);
        }
    }
    if tags.is_empty() {
        return Ok(Vec::new());
    }
    if let Some(new_tags) = new_tags {
        tags.extend(
            new_tags
                .iter()
                .filter_map(|s| normalize_tag(s).map(|t| t.0)),
        );
    } else {
        let mut stmt=conn.prepare("SELECT DISTINCT t.tag_norm FROM article_ai_tags t JOIN articles a ON a.id=t.article_id WHERE a.is_read=0")?;
        for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
            tags.insert(row?);
        }
    }
    let mut missing = Vec::new();
    let mut stmt =
        conn.prepare_cached("SELECT 1 FROM triage_tag_vectors WHERE tag_norm=?1 AND model_id=?2")?;
    for key in tags {
        if !stmt.exists(params![key, BUILTIN_E5_MODEL_ID])? {
            missing.push(key);
        }
    }
    Ok(missing)
}

pub async fn embed_tags(manager: &EmbeddingManager, tags: &[String]) -> AppResult<Vec<Vec<f32>>> {
    let inputs: Vec<_> = tags
        .iter()
        .map(|s| embeddings::build_query_input(s, true))
        .collect();
    let settings = EmbeddingSettings {
        engine: "builtin".into(),
        ..Default::default()
    };
    manager.embed_passages(&settings, &inputs).await
}

pub fn cache_vectors(conn: &Connection, tags: &[String], vectors: Vec<Vec<f32>>) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    for (tag, mut vector) in tags.iter().zip(vectors) {
        if vector.is_empty() {
            continue;
        }
        embeddings::l2_normalize(&mut vector);
        tx.execute(
            "INSERT OR REPLACE INTO triage_tag_vectors(tag_norm,model_id,vector) VALUES(?1,?2,?3)",
            params![tag, BUILTIN_E5_MODEL_ID, embeddings::encode_f32_le(&vector)],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// A source may contribute a particular tag at most once per article.
/// Covers a star or a label added before the AI tags have been extracted.
pub fn learn_article(conn: &Connection, id: i64, stars: bool, labels: bool) -> AppResult<usize> {
    let prefs = Preferences::load(conn)?;
    let starred = stars
        && prefs.learn_stars
        && conn
            .query_row("SELECT is_starred FROM articles WHERE id=?1", [id], |r| {
                r.get::<_, bool>(0)
            })
            .optional()?
            .unwrap_or(false);
    let attached = if labels && prefs.learn_tags {
        db::tags_for_article(conn, id)?
    } else {
        vec![]
    };
    if !starred && attached.is_empty() {
        return Ok(0);
    }
    // Store the feedback marker and weight together, including when a caller
    // already owns a transaction for a history import.
    let tx = conn
        .is_autocommit()
        .then(|| conn.unchecked_transaction())
        .transpose()?;
    let ai = db::article_ai_tags(conn, id)?;
    let mut count = 0;
    for (source, delta) in [("star", 0.9), ("label", 0.6)] {
        if (source == "star" && !starred) || (source == "label" && attached.is_empty()) {
            continue;
        }
        let mut tags = ai.clone();
        if source == "label" {
            tags.extend(attached.iter().filter_map(|t| normalize_tag(&t.name)));
        }
        for (key, display) in tags {
            let added = conn.execute(
                "INSERT OR IGNORE INTO triage_feedback(article_id,source,tag_norm)
                 SELECT ?1,?2,?3 WHERE NOT EXISTS
                    (SELECT 1 FROM user_interest_signals WHERE tag_norm=?3 AND source='manual')",
                params![id, source, key],
            )?;
            if added == 1 {
                db::bump_interest_signal(conn, &key, &display, delta, "learned", -3., 3.)?;
                count += 1;
            }
        }
    }
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(count)
}

pub fn learn_history(conn: &Connection) -> AppResult<usize> {
    let prefs = Preferences::load(conn)?;
    let mut stmt = conn.prepare(
        "SELECT id FROM articles WHERE (?1 AND is_starred=1)
        OR (?2 AND id IN (SELECT article_id FROM article_tags))",
    )?;
    let ids = stmt
        .query_map(params![prefs.learn_stars, prefs.learn_tags], |r| {
            r.get::<_, i64>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut changed = 0;
    for id in ids {
        if learn_article(conn, id, true, true)? > 0 {
            changed += 1;
        }
    }
    Ok(changed)
}
