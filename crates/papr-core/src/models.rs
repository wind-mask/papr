//! Domain types shared between the database layer, ingestion, and the frontend.
//! All structs use camelCase when serialized so the React side stays idiomatic.

use serde::{Deserialize, Serialize};

/// The kind of source a feed represents. Drives differentiated rendering in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceType {
    Rss,
    Youtube,
    Podcast,
    Mastodon,
    Bluesky,
    /// A subreddit consumed via Reddit's `.rss` endpoint.
    Reddit,
    /// An email newsletter polled from an IMAP mailbox (see ingestion::newsletter).
    Newsletter,
    /// An X (Twitter) user timeline fetched by the built-in X parser (see
    /// `ingestion::parsers::x`) instead of a feed document. The feed's URL is
    /// the profile URL itself; authentication lives in the `parsers` setting.
    X,
    /// A Xiaohongshu (RED) blogger profile fetched by the built-in parser (see
    /// `ingestion::parsers::xiaohongshu`). Works anonymously from the SSR
    /// profile page; an optional session cookie upgrades articles to full
    /// note detail. The feed's URL is the profile URL itself.
    Xiaohongshu,
    /// A Kuaishou creator profile fetched by the built-in parser (see
    /// `ingestion::parsers::kuaishou`). The web API is captcha-gated for
    /// anonymous traffic, so a pasted login cookie is effectively required.
    Kuaishou,
    /// An RSSHub route executed by the bundled local engine (see
    /// `ingestion::rsshub`). The feed's URL is the `rsshub://<route path>`
    /// short link the user subscribed with; which routes are installed and
    /// their environment variables live in the `rsshub_routes` table.
    Rsshub,
    /// A hidden per-folder / global virtual source holding AI-merged articles
    /// produced by the deduplication pipeline (`papr-internal://ai-dedup/…`).
    /// Never listed in the sidebar, never refreshed, never exported (see
    /// `db::NON_HTTP_SOURCE_TYPES` and `db::list_feeds`).
    #[serde(rename = "ai_dedup")]
    AiDedup,
}

impl SourceType {
    pub fn as_str(&self) -> &'static str {
        match self {
            SourceType::Rss => "rss",
            SourceType::Youtube => "youtube",
            SourceType::Podcast => "podcast",
            SourceType::Mastodon => "mastodon",
            SourceType::Bluesky => "bluesky",
            SourceType::Reddit => "reddit",
            SourceType::Newsletter => "newsletter",
            SourceType::X => "x",
            SourceType::Xiaohongshu => "xiaohongshu",
            SourceType::Kuaishou => "kuaishou",
            SourceType::Rsshub => "rsshub",
            SourceType::AiDedup => "ai_dedup",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: i64,
    pub name: String,
    pub position: i64,
    #[serde(default)]
    pub parent_id: Option<i64>,
    /// Unread articles across this folder and its descendants, including the
    /// hidden `ai_dedup` virtual source — computed directly in
    /// `db::list_folders`'s SQL so the sidebar keeps counting merged
    /// digests that live in a source `list_feeds` never shows.
    #[serde(default)]
    pub unread_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub id: i64,
    pub feed_url: String,
    pub site_url: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub favicon_url: Option<String>,
    pub folder_id: Option<i64>,
    pub source_type: String,
    pub last_fetched_at: Option<String>,
    pub fetch_error: Option<String>,
    pub unread_count: i64,
    /// Per-feed refresh interval in minutes. `None` follows the global
    /// `refresh_interval_min` setting; the `525_600` sentinel means "never".
    pub refresh_interval_min: Option<i64>,
    /// When `true`, opening an article from this feed automatically starts a
    /// translation into the configured target language. Off by default, so
    /// existing feeds keep showing the original text.
    pub auto_translate: bool,
    /// How articles from this feed open in the reader pane: `"reader"` (RSS
    /// content), `"extracted"` (auto-run full-text extraction) or `"web"`
    /// (embedded web view of the original page). `None` follows the default
    /// behaviour (reader view, honouring the global auto-extract preference).
    pub open_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Enclosure {
    pub url: String,
    pub mime_type: Option<String>,
    pub length: Option<i64>,
}

/// A user-defined label that can be attached to any number of articles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: i64,
    pub name: String,
    /// A palette key (resolved to a colour by the frontend).
    pub color: String,
    pub position: i64,
    /// How many articles currently carry this tag.
    pub article_count: i64,
}

/// One matching condition inside a rule's When-document: `value` tested
/// against one article `field` with one `operator` (see [`RULE_FIELDS`] /
/// [`RULE_OPERATORS`]). Stored as JSON — strings, not enums, so a hand-edited
/// database row with an unknown value degrades to "never matches" instead of
/// failing to load; writes are validated against the constants.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCondition {
    pub field: String,
    pub operator: String,
    pub value: String,
}

/// A literal `from` → `to` replacement applied to an article's text by a rule
/// with the `rewrite` action. Deliberately *literal* (no regex): the Rust
/// ingestion path and the SQL backfill path must replace identically, and
/// SQLite's `REPLACE()` is literal — regex replacement would need two
/// implementations kept in lockstep for no real gain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleRewrite {
    pub from: String,
    pub to: String,
}

/// A user-defined filter rule. Ingestion-time actions apply the moment an
/// article lands; open-time actions take effect when a matching article is
/// opened in the reader (see [`RULE_ACTIONS`]).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    /// `None` applies the rule to every feed; otherwise scoped to one feed.
    pub feed_id: Option<i64>,
    /// The When-document: groups of [`RuleCondition`]s, ANDed within a group,
    /// ORed across groups — the rule fires when *every* condition of *any one*
    /// group matches. Legacy rules (v≤23) had no stored document; `row_to_rule`
    /// synthesises one from their `field`/`query` keyword columns.
    pub conditions: Vec<Vec<RuleCondition>>,
    /// What to do on a match: an ingestion-time action (`skip` | `read` |
    /// `star` | `rewrite`) or an open-time one (`translate` | `summarize` |
    /// `fulltext` | `open_original`).
    pub action: String,
    /// Literal from→to replacements applied when `action` is `rewrite`.
    pub rewrites: Vec<RuleRewrite>,
    pub position: i64,
}

/// The article fields a [`RuleCondition`] can test.
pub const RULE_FIELDS: &[&str] = &["title", "author", "content", "any", "url"];

/// The operators a [`RuleCondition`] can use. `contains` / `eq` /
/// `not_contains` / `not_eq` fold case (Unicode-aware, like ingestion's
/// `to_lowercase()`); `regex` matches the raw text — case-insensitivity is the
/// pattern's own `(?i)` flag, since lowercasing a pattern would rewrite
/// classes like `\D`.
pub const RULE_OPERATORS: &[&str] =
    &["contains", "not_contains", "eq", "not_eq", "regex"];

/// What a rule can do when it fires. Two timing classes: the ingestion-time
/// actions (`skip` drops the article, `read` / `star` pre-set its flags,
/// `rewrite` replaces text) apply once, as the article lands; the open-time
/// actions (`translate` / `summarize` / `fulltext` / `open_original`) are
/// reader behaviours that take effect when a matching article is opened —
/// see [`RULE_OPEN_ACTIONS`]. Open-time actions need no backfill: evaluating
/// the stored rules against the row at open time (SQL side:
/// `rule_match_where`) covers existing articles automatically, and nothing is
/// spent (network / LLM calls) until the reader actually opens the article.
pub const RULE_ACTIONS: &[&str] = &[
    "skip",
    "read",
    "star",
    "rewrite",
    "translate",
    "summarize",
    "fulltext",
    "open_original",
];

/// The open-time subset of [`RULE_ACTIONS`]: the actions
/// `db::rule_actions_for_article` collects when the reader opens an article.
/// Ingestion-time actions are not listed here — by the time a row exists they
/// have already acted (or dropped it), so there is nothing left to re-derive.
pub const RULE_OPEN_ACTIONS: &[&str] = &["translate", "summarize", "fulltext", "open_original"];

impl RuleCondition {
    /// True when the condition is well-formed enough to save: a known field
    /// and operator, a non-empty value (an empty needle would either match
    /// everything — `contains` — or be meaningless), and, for `regex`, a
    /// pattern that compiles.
    pub fn is_valid(&self) -> bool {
        if !RULE_FIELDS.contains(&self.field.as_str())
            || !RULE_OPERATORS.contains(&self.operator.as_str())
            || self.value.trim().is_empty()
        {
            return false;
        }
        if self.operator == "regex" {
            return RuleCondition::compile(&self.value).is_some();
        }
        true
    }

    /// Compile `pattern`, memoised — the same patterns are re-tested for every
    /// incoming article, and the SQL `regexp()` helper shares this cache so
    /// both sides of the match see identical semantics.
    pub fn compile(pattern: &str) -> Option<regex::Regex> {
        use std::collections::HashMap;
        use std::sync::{LazyLock, Mutex};
        static CACHE: LazyLock<Mutex<HashMap<String, Option<regex::Regex>>>> =
            LazyLock::new(|| Mutex::new(HashMap::new()));
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        // The cache is keyed by raw pattern; rules carry a handful at most.
        // Preview typing can flood it with one-off patterns, so the cache is
        // capped — the cap is generous (1024) because a clear costs one
        // recompile per live rule pattern, and entries are tiny.
        if cache.len() > 1024 {
            cache.clear();
        }
        cache
            .entry(pattern.to_string())
            .or_insert_with(|| regex::Regex::new(pattern).ok())
            .clone()
    }
}

impl RuleRewrite {
    /// True when the replacement is saveable: a non-empty `from` (an empty
    /// needle would rewrite every character boundary).
    pub fn is_valid(&self) -> bool {
        !self.from.trim().is_empty()
    }
}

/// Validate a draft rule's When-document. Returns the first problem found as a
/// stable error code the frontend localises.
pub fn validate_conditions(
    conditions: &[Vec<RuleCondition>],
) -> Result<(), &'static str> {
    // At least one condition somewhere, and no group left empty: an empty
    // group is vacuously true to `all()`, so `[[valid], []]` would otherwise
    // match *everything* at ingestion while the SQL side (which skips empty
    // groups) previews a far smaller set.
    if conditions.iter().any(|g| g.is_empty()) || conditions.is_empty() {
        return Err("emptyRuleCondition");
    }
    if conditions.len() > 32 || conditions.iter().any(|g| g.len() > 32) {
        return Err("tooManyRuleConditions");
    }
    for group in conditions {
        for c in group {
            if !c.is_valid() {
                return Err("badRuleCondition");
            }
        }
    }
    Ok(())
}

/// Validate a draft rule's full Then-parts (action + rewrites) on top of its
/// When-document. Open-time actions carry no Then-extras — their effect lives
/// in the action name itself, resolved against the reader at open time.
pub fn validate_rule_parts(
    conditions: &[Vec<RuleCondition>],
    action: &str,
    rewrites: &[RuleRewrite],
) -> Result<(), &'static str> {
    validate_conditions(conditions)?;
    if !RULE_ACTIONS.contains(&action) {
        return Err("badRuleAction");
    }
    if action == "rewrite" && rewrites.is_empty() {
        return Err("needRuleRewrite");
    }
    if rewrites.len() > 32 {
        return Err("tooManyRuleRewrites");
    }
    if rewrites.iter().any(|r| !r.is_valid()) {
        return Err("emptyRuleRewrite");
    }
    Ok(())
}

/// A row in the article list pane. Keeps the payload small (no full HTML body).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleSummary {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub source_type: String,
    pub title: String,
    pub author: Option<String>,
    pub snippet: Option<String>,
    pub image_url: Option<String>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub read_later: bool,
    /// `"standard"` or `"ai_merged"`.
    pub article_kind: String,
    /// Number of source articles merged into this item (0 for standard articles).
    pub merged_source_count: i64,
    /// AI triage metadata, or `None` when the article has not been triaged.
    #[serde(default)]
    pub triage: Option<ArticleTriageMeta>,
}

/// One original article folded into an AI-merged digest, in list order.
/// `article_id` is `None` when the original was later deleted or
/// unsubscribed — the snapshot fields below then degrade the reader's
/// citation link to an external `url` open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedSourceRef {
    pub position: i64,
    /// `None` if the original article was later deleted or unsubscribed.
    pub article_id: Option<i64>,
    pub title: String,
    pub feed_title: String,
    pub url: Option<String>,
    pub published_at: Option<String>,
}

/// The full article shown in the reading pane.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleDetail {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub source_type: String,
    pub title: String,
    pub author: Option<String>,
    pub url: Option<String>,
    /// Sanitized HTML from the feed itself.
    pub content_html: Option<String>,
    /// Sanitized HTML from full-text extraction (dom_smoothie), if performed.
    pub extracted_html: Option<String>,
    pub image_url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub read_later: bool,
    pub ai_summary: Option<String>,
    /// Cached translated body HTML, if a translation has been generated.
    pub translated_html: Option<String>,
    /// The target language code the cached translation was produced for.
    pub translated_lang: Option<String>,
    /// Cached translated title, produced by the same translation run as
    /// `translated_html`. `None` on rows cached before title translation —
    /// the reader then keeps the original title.
    pub translated_title: Option<String>,
    pub enclosures: Vec<Enclosure>,
    /// Tags currently attached to this article.
    pub tags: Vec<Tag>,
    /// `"standard"` or `"ai_merged"`.
    pub article_kind: String,
    /// Non-empty when `article_kind == "ai_merged"`.
    pub merged_sources: Vec<MergedSourceRef>,
    /// AI triage metadata, or `None` when the article has not been triaged.
    #[serde(default)]
    pub triage: Option<ArticleTriageMeta>,
}

/// A user highlight / annotation pinned to a span of an article's rendered
/// plain text (feature F7). `text_offset` plus `prefix` / `suffix` form a
/// resilient anchor: the offset is tried first, the context window second.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: i64,
    pub article_id: i64,
    /// The highlighted text itself.
    pub quote: String,
    /// A short window of text immediately before the quote (for re-anchoring).
    pub prefix: String,
    /// A short window of text immediately after the quote (for re-anchoring).
    pub suffix: String,
    /// Character offset of the quote within the article's plain-text render.
    pub text_offset: i64,
    /// Palette key resolved to a colour by the frontend.
    pub color: String,
    /// Optional user note; an empty string means no note.
    pub note: String,
    pub created_at: String,
}

/// Filters for the article list. Mirrors the sidebar selection in the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum ArticleQuery {
    All,
    Unread,
    Starred,
    ReadLater,
    Feed(i64),
    Folder(i64),
    Tag(i64),
    /// One topic swimlane's matched articles (materialized in `topic_articles`).
    Topic(i64),
    /// Every AI-merged digest, wherever it lives (the sidebar's "AI Dedup"
    /// view). Read/unread state comes from the rows themselves, so the list's
    /// unread filter and the read dots work unchanged.
    AiDedup,
}

/// Live progress for a refresh run, streamed to the frontend over an ipc::Channel.
//
// `rename_all_fields` is required in addition to `rename_all`: the latter only
// camelCases the variant names, not the fields inside struct variants — so
// without it `feed_id` / `new_articles` would reach the frontend snake-cased,
// mismatching the camelCase RefreshProgress type in src/types.ts.
#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "event",
    content = "data"
)]
pub enum RefreshProgress {
    Started {
        total: usize,
    },
    FeedDone {
        feed_id: i64,
        new_articles: usize,
        error: Option<String>,
    },
    Finished {
        new_articles: usize,
    },
}

/// A persisted global AI chat session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatSession {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
}

/// One persisted message in a global AI chat session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessageRow {
    pub id: i64,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub contexts_json: Option<String>,
    pub tools_json: Option<String>,
    pub created_at: String,
}

/// Compact article hit returned to the AI assistant's read-only retrieval tools.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolArticleHit {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub title: String,
    pub author: Option<String>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub is_read: bool,
    pub is_starred: bool,
    pub snippet: String,
}

/// Highlight + parent article info returned to the AI assistant's highlight search tool.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolHighlightHit {
    pub id: i64,
    pub article_id: i64,
    pub article_title: String,
    pub feed_title: String,
    pub quote: String,
    pub note: String,
    pub created_at: String,
}

/// A persisted AI daily/periodic briefing generated from recent articles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiBriefing {
    pub id: i64,
    pub title: String,
    pub scope_label: String,
    pub days: i64,
    pub article_count: i64,
    pub content: String,
    pub created_at: String,
}

/// Live progress events streamed to the frontend over an `ipc::Channel`
/// during an AI deduplication run.
//
// `rename_all_fields` is required in addition to `rename_all`: the latter only
// camelCases the variant names, not the fields inside struct variants (see
// `RefreshProgress` above for the same trap). `index` in `ClusterStarted` /
// `ClusterMerged` / `ClusterFailed` is strictly **1-based (`1..=total`)** so
// UI strings (`{{current}}/{{total}}`) match directly without off-by-one
// conversion.
#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type",
    content = "data"
)]
pub enum DedupEvent {
    Scanning {
        run_id: String,
        candidate_count: usize,
    },
    ClustersFound {
        run_id: String,
        cluster_count: usize,
        total_sources: usize,
    },
    ClusterStarted {
        run_id: String,
        index: usize,
        total: usize,
        topic: String,
    },
    ClusterMerged {
        run_id: String,
        index: usize,
        total: usize,
        merged_article_id: i64,
        title: String,
        source_article_ids: Vec<i64>,
    },
    ClusterFailed {
        run_id: String,
        index: usize,
        total: usize,
        topic: String,
        error: String,
    },
    Done {
        run_id: String,
        candidate_count: usize,
        merged_count: usize,
        source_count: usize,
        failed_count: usize,
        cancelled: bool,
        first_merged_article_id: Option<i64>,
    },
}

/// What an undo (single merge or a whole dedup run) restored, so the caller
/// can reselect a restored original and toast the count.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoDedupResult {
    pub removed_merged_count: usize,
    pub restored_article_ids: Vec<i64>,
}

// ─────────────────────────── AI routing / budget ───────────────────────────

/// Which of the two configured model slots a task is routed to. `Fast` is the
/// optional cheap slot (summaries, translation, triage, dedup clustering);
/// `Strong` is the main slot that also backs every task when `Fast` is off or
/// incomplete.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTier {
    Fast,
    Strong,
}

impl AiTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Strong => "strong",
        }
    }

    /// Parse a stored tier string; anything unrecognised reads as `Strong` so a
    /// corrupted setting degrades to the safe main model rather than erroring.
    pub fn parse(s: &str) -> Self {
        match s {
            "fast" => Self::Fast,
            _ => Self::Strong,
        }
    }
}

/// Every AI capability, so routing and the usage ledger speak one vocabulary.
/// The variants beyond this PR's own features are reserved so later PRs reuse
/// the same identifiers without a schema change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTaskKind {
    Summary,
    Translate,
    Triage,
    DedupCluster,
    DedupMerge,
    Chat,
    Briefing,
    TopicSynthesize,
    CompileNote,
}

impl AiTaskKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Translate => "translate",
            Self::Triage => "triage",
            Self::DedupCluster => "dedup_cluster",
            Self::DedupMerge => "dedup_merge",
            Self::Chat => "chat",
            Self::Briefing => "briefing",
            Self::TopicSynthesize => "topic_synthesize",
            Self::CompileNote => "compile_note",
        }
    }

    /// The built-in routing table: cheap, high-volume work on `Fast`; the
    /// deep-reasoning, long-form work on `Strong`.
    pub fn default_tier(self) -> AiTier {
        match self {
            Self::Summary | Self::Translate | Self::Triage | Self::DedupCluster => AiTier::Fast,
            Self::DedupMerge
            | Self::Chat
            | Self::Briefing
            | Self::TopicSynthesize
            | Self::CompileNote => AiTier::Strong,
        }
    }
}

/// One locally installed Ollama model, as `/api/tags` reports it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelInfo {
    pub name: String,
    pub size_bytes: u64,
    pub parameter_size: Option<String>,
    pub family: Option<String>,
}

/// Per-task slice of the usage ledger (the AI settings panel's breakdown bars).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageByTask {
    pub task_kind: String,
    pub request_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub estimated_usd: f64,
    pub local_count: i64,
}

/// The month-to-date usage summary the ledger card renders.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageSummary {
    pub period_label: String,
    pub total_requests: i64,
    pub local_requests: i64,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub cloud_estimated_usd: f64,
    pub monthly_limit_usd: f64,
    pub warn_pct: u32,
    pub exceeded_policy: String,
    pub by_task: Vec<AiUsageByTask>,
}

/// One ledger row, for the CSV export and CLI table.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageRecord {
    pub id: i64,
    pub task_kind: String,
    pub tier: String,
    pub provider: String,
    pub model: String,
    pub is_local: bool,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub estimated_usd: f64,
    pub is_estimated: bool,
    pub latency_ms: i64,
    pub status: String,
    pub created_at: String,
}

/// The budget gate's verdict for one AI call, mirrored to the frontend over the
/// `ai:budget-status` event and rendered by `BudgetGuardBanner`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetStatus {
    /// `"ok" | "warning" | "exceeded_fallback" | "exceeded_blocked"`.
    pub state: String,
    pub used_usd: f64,
    pub limit_usd: f64,
    pub pct: f64,
    pub fallback_model: Option<String>,
}

impl BudgetStatus {
    /// A neutral "nothing to report" status for calls that never consulted the
    /// gate (local-only, or no limit configured).
    pub fn ok(used_usd: f64, limit_usd: f64) -> Self {
        let pct = if limit_usd > 0.0 {
            (used_usd / limit_usd * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        Self {
            state: "ok".to_string(),
            used_usd,
            limit_usd,
            pct,
            fallback_model: None,
        }
    }
}

/// Per-slot budgets in tokens, including both input and output in the window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiTokenLimits {
    pub context_tokens: u32,
    pub max_output_tokens: u32,
}

impl Default for AiTokenLimits {
    fn default() -> Self {
        Self {
            context_tokens: 65_536,
            max_output_tokens: 8_192,
        }
    }
}

/// One model slot as the settings panel exchanges it with the backend.
/// Deliberately NOT `Debug` — it carries the API key.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSlotConfig {
    pub provider: String,
    pub api_key: String,
    pub model: String,
    pub base_url: String,
    #[serde(flatten)]
    pub limits: AiTokenLimits,
}

/// The full routing/budget configuration exchanged by
/// `ai_get_routing_config` / `ai_save_routing_config`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRoutingConfigDto {
    pub strong: AiSlotConfig,
    pub fast_enabled: bool,
    pub fast: AiSlotConfig,
    /// Only the user's overrides; unlisted tasks use the default table.
    pub task_routes: std::collections::BTreeMap<String, String>,
    pub monthly_limit_usd: f64,
    pub warn_pct: u32,
    pub exceeded_policy: String,
}

// ─────────────────────────── AI triage (PR-03) ───────────────────────────

/// Global ordering applied before paging the article list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ArticleSort {
    #[default]
    Newest,
    Oldest,
    TriageDesc,
    TriageAsc,
}

/// Which slice of the article list a view is showing, mirroring the frontend
/// filter pills. `All` folds `low` rows into the bottom review drawer; the
/// other three are explicit filters. Every starred / read-later / AI-dedup
/// view ignores the fold so it can never hide a saved article.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum TriageFilter {
    #[default]
    All,
    Pick,
    Untriaged,
    Low,
}

/// Per-article triage metadata, shared by the list and reader panes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleTriageMeta {
    /// "high" | "normal" | "low" | "rescued" | "failed"
    pub status: String,
    pub base_score: Option<f64>,
    pub interest_delta: f64,
    pub final_score: Option<f64>,
    pub ai_tags: Vec<String>,
    pub reason: String,
    pub user_rescued: bool,
}

/// One learned or manually edited interest tag and its weight.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterestSignal {
    pub tag_norm: String,
    pub tag_display: String,
    pub weight: f64,
    /// "learned" | "manual"
    pub source: String,
    pub hit_count: i64,
    pub updated_at: String,
}

/// Exclusive counts for one reading state, including low-score articles.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageBreakdown {
    pub total: i64,
    pub scored: i64,
    pub pending: i64,
    pub failed: i64,
}

/// Counts for the four filter pills, computed with the same visibility rules
/// the list query uses.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageCounts {
    pub read: TriageBreakdown,
    pub unread: TriageBreakdown,
    pub all_visible: i64,
    pub pick: i64,
    pub untriaged: i64,
    pub low_review: i64,
    pub failed: i64,
}

/// Live snapshot sent after each committed batch and returned on completion.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageProgress {
    pub total: usize,
    pub done: usize,
    pub high: usize,
    pub low: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub budget_paused: bool,
    pub images_sent: usize,
    pub text_fallback: bool,
}

/// One article's prompt-sized text, as the triage batch hands it to the model.
#[derive(Debug, Clone)]
pub struct TriageArticleInput {
    pub folder_id: Option<i64>,
    pub id: i64,
    pub feed_title: String,
    pub title: String,
    pub snippet: String,
}

// ────────────────────── topic swimlanes (PR-04) ──────────────────────

/// One progressive topic swimlane. `seed_tags` / `muted_tags` are normalized
/// lowercase strings (`triage::normalize_tag`) so they compare equal to
/// `article_ai_tags.tag_norm`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Topic {
    pub id: i64,
    pub name: String,
    pub description: String,
    pub color: String,
    pub seed_tags: Vec<String>,
    pub muted_tags: Vec<String>,
    pub threshold: f64,
    pub pinned: bool,
    pub position: i64,
    pub article_count: i64,
    pub unread_count: i64,
    pub milestone_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Create / update payload for a topic.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_topic_color")]
    pub color: String,
    #[serde(default)]
    pub seed_tags: Vec<String>,
    #[serde(default)]
    pub muted_tags: Vec<String>,
    #[serde(default = "default_topic_threshold")]
    pub threshold: f64,
    #[serde(default = "default_topic_pinned")]
    pub pinned: bool,
}

fn default_topic_color() -> String {
    "clay".into()
}
fn default_topic_threshold() -> f64 {
    // Keep in step with `topics::DEFAULT_THRESHOLD`; a payload that omits the
    // field must land on the calibrated default, not the old 0.60 floor.
    crate::topics::DEFAULT_THRESHOLD
}
fn default_topic_pinned() -> bool {
    true
}

/// One existing AI tag offered when picking a lane's seed tags, aggregated from
/// `article_ai_tags`. `co_occurring_count` is the number of articles that carry
/// this tag together with at least one already-picked tag.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSuggestion {
    pub tag_norm: String,
    pub tag_display: String,
    pub article_count: i64,
    /// Most recent article carrying the tag, `YYYY-MM-DDTHH:MM:SSZ` (UTC).
    pub last_used_at: String,
    pub co_occurring_count: i64,
}

/// One lane row in the library's topic overview: the base `Topic` plus real
/// 14-day aggregates. Nothing is invented — a lane with no matches reports
/// zeroes, and no briefing state is implied.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicOverview {
    #[serde(flatten)]
    pub topic: Topic,
    /// 14 entries, `[today-13 .. today]` ascending (UTC day buckets).
    pub daily_counts_14d: Vec<i64>,
    pub today_count: i64,
    pub recent_3d_count: i64,
    pub prev_3d_count: i64,
    /// `(recent - prev) / prev * 100`, one decimal; `None` when the previous
    /// three days were empty (the UI shows "new" rather than a bogus +∞).
    pub delta_pct: Option<f64>,
    pub attention_score: f64,
    /// Top 3 tag displays among the lane's matches in the same 14 days.
    pub top_tags: Vec<String>,
    pub milestones_14d: Vec<TopicOverviewMilestone>,
}

/// A user-pinned milestone that falls inside the overview's 14-day window.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicOverviewMilestone {
    pub article_id: i64,
    pub title: String,
    /// `YYYY-MM-DD` of the article — the day cell the dot sits on.
    pub date: String,
    pub note: String,
}

/// One tag's contribution to a topic's recent matches.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHealthTag {
    pub tag_norm: String,
    pub tag_display: String,
    pub hit_count: i64,
    pub vector_only_count: i64,
    pub avg_score: f64,
    /// "seed" | "organic" | "suspect_noise"
    pub role: String,
    /// Too common in the window's titles/tags to be a reliable seed alone.
    pub broad: bool,
}

/// Top-15 tag health report for the "topic health check" dialog.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicHealthReport {
    pub topic_id: i64,
    pub total_matches: i64,
    pub tag_matches: i64,
    pub vector_only_matches: i64,
    pub milestone_count: i64,
    pub has_vector_engine: bool,
    pub top_tags: Vec<TopicHealthTag>,
    pub muted_tags: Vec<String>,
}

/// A user-pinned timeline milestone. Never auto-inserted.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMilestone {
    pub id: i64,
    pub topic_id: i64,
    pub article_id: i64,
    pub note: String,
    pub pinned_at: String,
}

/// One matched article in a topic timeline, with its match explanation and any
/// pinned milestone.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicTimelineItem {
    pub article: ArticleSummary,
    pub match_score: f64,
    pub match_source: String,
    pub matched_tag: Option<String>,
    pub milestone: Option<TopicMilestone>,
}

/// A day bucket in a topic timeline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicTimelineDay {
    pub date: String,
    pub items: Vec<TopicTimelineItem>,
}

/// One AI tag on a matched article, flagged when it is a seed tag of the lane.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicEvidenceTag {
    pub tag_norm: String,
    pub tag_display: String,
    pub is_seed: bool,
}

/// One row of the topic detail list: the article plus why it matched and
/// whether a recent AI briefing already cited it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicArticleRow {
    pub article: ArticleSummary,
    pub match_score: f64,
    pub match_source: String,
    pub matched_tag: Option<String>,
    /// Seed tags first, then the article's other AI tags.
    pub evidence_tags: Vec<TopicEvidenceTag>,
    pub is_milestone: bool,
    pub in_briefing: bool,
}

/// Topic-wide composition shown in the detail header. Counted over every
/// match, independent of the active filters.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetailStats {
    pub total: i64,
    pub tag_matched: i64,
    pub vector_only: i64,
    pub weak: i64,
    pub unread: i64,
    pub milestones: i64,
    pub in_briefing: i64,
    pub not_in_briefing: i64,
}

/// One page of the topic detail list plus the unfiltered stats.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicArticlePage {
    pub items: Vec<TopicArticleRow>,
    pub stats: TopicDetailStats,
    /// Rows matching the active filters, before paging.
    pub total_filtered: i64,
}

/// Zero-write preview of how many recent articles a topic definition would
/// match. `sample_titles` is `(article_id, title, feed_title)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicPreviewResult {
    pub total_matches: usize,
    pub tag_matches: usize,
    pub vector_only_matches: usize,
    pub has_vector_engine: bool,
    pub sample_titles: Vec<(i64, String, String)>,
}

/// A topic an article belongs to, as shown as a chip in the reader.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicMatch {
    pub topic_id: i64,
    pub topic_name: String,
    pub color: String,
    pub match_score: f64,
    pub match_source: String,
}
