//! papr — an agent-facing CLI over a local Papr RSS database.
//!
//! Reads, searches, triages and refreshes your feeds from the shell, emitting
//! token-efficient TOON on stdout. Designed to be driven by autonomous agents:
//! minimal default schemas, truncated long text with an escape hatch,
//! pre-computed aggregates, definitive empty states, idempotent mutations, and
//! structured errors (also on stdout). Diagnostics go to stderr.

mod setup;
mod toon;

use clap::{Parser, Subcommand};
use papr_core::ai;
use papr_core::triage;
use papr_core::db;
use papr_core::embeddings::{self, EmbeddingManager, EmbeddingSettings};
use papr_core::ingestion::{fetch, parse, refresh};
use papr_core::models::{ArticleQuery, ArticleSort, RuleCondition, RuleRewrite, TriageFilter};
use papr_core::search::{self, SearchMode};
use papr_core::sync;
use papr_core::topics;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use toon::Doc;

const APP_IDENTIFIER: &str = "com.thomas.papr";
const DESCRIPTION: &str = "Read, search and triage your Papr RSS feeds from the shell.";

/// Body truncation budget for a single `read`, and the tighter one when reading
/// several articles at once (keeping a batch affordable in tokens).
const READ_TRUNCATE: usize = 1500;
const BATCH_TRUNCATE: usize = 600;
/// Default rows for `list` / `search`.
const LIST_LIMIT: i64 = 30;
const SEARCH_LIMIT: i64 = 20;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            print!(
                "{}",
                render_error(&AxiError::runtime(format!("runtime: {e}")))
            );
            return ExitCode::FAILURE;
        }
    };
    match rt.block_on(run(cli)) {
        Ok(body) => {
            print!("{body}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            print!("{}", render_error(&err));
            err.exit_code()
        }
    }
}

// ───────────────────────────── CLI surface ─────────────────────────────

#[derive(Parser)]
#[command(name = "papr", version, about = DESCRIPTION, disable_help_subcommand = true)]
struct Cli {
    /// Path to the Papr SQLite database (defaults to the desktop app's data dir;
    /// override with the PAPR_DB env var).
    #[arg(long, global = true, env = "PAPR_DB", value_name = "PATH")]
    db: Option<PathBuf>,

    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// List subscribed feeds, grouped by folder, with per-feed unread counts.
    Feeds,
    /// List articles. Defaults to unread; combine filters freely.
    List(ListArgs),
    /// Read one or more articles as plain text (truncated unless --full).
    Read(ReadArgs),
    /// Full-text / semantic search across every article.
    Search {
        /// The search query.
        query: String,
        /// Retrieval mode: hybrid (default), exact (keyword only), semantic.
        #[arg(long, default_value = "hybrid", value_parser = ["hybrid", "exact", "semantic"])]
        mode: String,
        /// Maximum matches to return.
        #[arg(long, default_value_t = SEARCH_LIMIT)]
        limit: i64,
        /// Emit JSON instead of TOON.
        #[arg(long)]
        json: bool,
    },
    /// Related articles already in the library, from cached vectors.
    Related {
        /// The article id.
        id: i64,
        /// Maximum matches to return.
        #[arg(long, default_value_t = 5)]
        limit: i64,
        /// Emit JSON instead of TOON.
        #[arg(long)]
        json: bool,
    },
    /// Inspect or rebuild the local embedding index.
    Index {
        #[command(subcommand)]
        cmd: IndexCmd,
    },
    /// Change article state: read | unread | star | unstar | later | unlater.
    Mark {
        /// New state to apply.
        #[arg(value_parser = ["read", "unread", "star", "unstar", "later", "unlater"])]
        state: String,
        /// One or more article ids.
        #[arg(required = true, value_name = "ID")]
        ids: Vec<i64>,
    },
    /// List tags with their article counts.
    Tags,
    /// Topic swimlanes: list | create | health | timeline | pin.
    Topics {
        #[command(subcommand)]
        cmd: TopicsCmd,
    },
    /// AI triage: status | run | rescue (anti-FOMO, never auto-marks read).
    Triage {
        #[command(subcommand)]
        cmd: TriageCmd,
    },
    /// Subscribe to a feed by URL (auto-discovers the feed, then fetches it).
    Subscribe {
        /// A feed URL, or a site URL to auto-discover a feed from.
        url: String,
        /// Place the new feed in this folder id.
        #[arg(long, value_name = "ID")]
        folder: Option<i64>,
    },
    /// Fetch new articles over the network (RSS feeds and newsletter mailboxes).
    Refresh {
        /// Only refresh this feed id (default: all feeds).
        #[arg(long, value_name = "ID")]
        feed: Option<i64>,
        /// Only refresh feeds in this folder id.
        #[arg(long, value_name = "ID")]
        folder: Option<i64>,
    },
    /// Unsubscribe from a feed, deleting it and all its articles.
    Unsubscribe {
        /// The feed id to remove.
        id: i64,
        /// Confirm this destructive action.
        #[arg(long)]
        yes: bool,
    },
    /// Mark every article in a view as read.
    #[command(name = "mark-all")]
    MarkAll(FilterArgs),
    /// Fetch and store the cleaned full text of an article (network).
    Extract {
        /// The article id.
        id: i64,
    },
    /// List folders with their feed counts.
    Folders,
    /// Manage folders (create / move / rename / delete).
    Folder {
        #[command(subcommand)]
        cmd: FolderCmd,
    },
    /// Manage a feed's settings (rename / move / interval).
    Feed {
        #[command(subcommand)]
        cmd: FeedCmd,
    },
    /// Manage tags (create / rename / color / delete / attach / detach).
    Tag {
        #[command(subcommand)]
        cmd: TagCmd,
    },
    /// List auto-tagging / filter rules.
    Rules,
    /// Manage filter rules (create / delete / enable / disable).
    Rule {
        #[command(subcommand)]
        cmd: RuleCmd,
    },
    /// List highlights (optionally for one article).
    Highlights {
        /// Only highlights on this article id.
        #[arg(long, value_name = "ID")]
        article: Option<i64>,
    },
    /// Manage highlights (create / note / color / delete).
    Highlight {
        #[command(subcommand)]
        cmd: HighlightCmd,
    },
    /// List configured email-newsletter sources.
    Newsletters,
    /// Manage newsletter sources (add / remove).
    Newsletter {
        #[command(subcommand)]
        cmd: NewsletterCmd,
    },
    /// Import or export feeds as OPML.
    Opml {
        #[command(subcommand)]
        cmd: OpmlCmd,
    },
    /// Import the feeds of a shared Folo list.
    Folo {
        #[command(subcommand)]
        cmd: FoloCmd,
    },
    /// Read or change settings.
    Settings {
        #[command(subcommand)]
        cmd: SettingsCmd,
    },
    /// Show database storage statistics.
    Stats,
    /// Inspect AI routing, Ollama reachability and monthly budget.
    Ai {
        #[command(subcommand)]
        cmd: AiCmd,
    },
    /// Maintenance: retention cleanup, VACUUM, reset settings (destructive).
    Admin {
        #[command(subcommand)]
        cmd: AdminCmd,
    },
    /// Register a SessionStart integration so agents see your unread state at
    /// the start of every conversation (Claude Code / Codex / OpenCode).
    Setup {
        /// Which agent host to wire up.
        #[arg(long, default_value = "all", value_parser = ["all", "claude", "codex", "opencode"])]
        app: String,
    },
    /// FreshRSS / GReader sync (status / connect / disconnect / run).
    Sync {
        #[command(subcommand)]
        cmd: Option<SyncCmd>,
    },
}

#[derive(Subcommand)]
enum SyncCmd {
    /// Show the current sync connection (default).
    Status,
    /// Connect to a FreshRSS / Miniflux server (verifies credentials).
    Connect {
        #[arg(long)]
        url: String,
        #[arg(long)]
        user: String,
        #[arg(long)]
        password: String,
        #[arg(long, value_parser = ["freshrss", "miniflux"])]
        provider: Option<String>,
    },
    /// Forget the stored sync credentials.
    Disconnect {
        #[arg(long)]
        yes: bool,
    },
    /// Run a full sync now (push queued changes, pull subscriptions & state).
    Run,
}

/// A view selector shared by `mark-all` (and reusable by other bulk verbs).
#[derive(clap::Args)]
struct FilterArgs {
    #[arg(long, value_name = "ID")]
    feed: Option<i64>,
    #[arg(long, value_name = "ID")]
    folder: Option<i64>,
    #[arg(long, value_name = "ID")]
    tag: Option<i64>,
    #[arg(long)]
    starred: bool,
    #[arg(long)]
    later: bool,
}

#[derive(Subcommand)]
enum IndexCmd {
    /// Show engine, model readiness and indexed/eligible counts.
    Status,
    /// Delete this model's vectors and re-embed the eligible articles.
    Rebuild,
}

#[derive(Subcommand)]
enum FolderCmd {
    /// Create a folder (idempotent among siblings).
    Create {
        name: String,
        #[arg(long, value_name = "ID")]
        parent: Option<i64>,
    },
    /// Move a folder and its contents (omit --parent to move to the root).
    Move {
        id: i64,
        #[arg(long, value_name = "ID")]
        parent: Option<i64>,
    },
    /// Rename a folder.
    Rename { id: i64, name: String },
    /// Delete a folder, promoting its children and feeds one level.
    Delete {
        id: i64,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum FeedCmd {
    /// Rename a feed.
    Rename { id: i64, title: String },
    /// Move a feed into a folder (omit --folder to make it folderless).
    Move {
        id: i64,
        #[arg(long, value_name = "ID")]
        folder: Option<i64>,
    },
    /// Set a feed's refresh interval in minutes (omit to follow the global one).
    Interval {
        id: i64,
        #[arg(long)]
        minutes: Option<i64>,
    },
}

#[derive(Subcommand)]
enum TagCmd {
    /// Create a tag.
    Create { name: String },
    /// Rename a tag.
    Rename { id: i64, name: String },
    /// Set a tag's palette colour.
    Color { id: i64, color: String },
    /// Delete a tag.
    Delete {
        id: i64,
        #[arg(long)]
        yes: bool,
    },
    /// Attach a tag to an article.
    Add {
        #[arg(value_name = "TAG_ID")]
        tag_id: i64,
        #[arg(value_name = "ARTICLE_ID")]
        article_id: i64,
    },
    /// Detach a tag from an article.
    Remove {
        #[arg(value_name = "TAG_ID")]
        tag_id: i64,
        #[arg(value_name = "ARTICLE_ID")]
        article_id: i64,
    },
}

#[derive(Subcommand)]
enum RuleCmd {
    /// Create a rule: match `query` keywords in `field`, then take `action`.
    Create {
        name: String,
        /// Comma-separated keywords (a match fires if any one is a substring).
        query: String,
        /// Which text to match.
        #[arg(long, default_value = "title", value_parser = ["title", "author", "content", "any", "url"])]
        field: String,
        /// What to do on a match. `skip` / `read` / `star` / `rewrite` act as
        /// articles are fetched; `translate` / `summarize` / `fulltext` /
        /// `open_original` are reader behaviours that take effect when a
        /// matching article is opened.
        #[arg(long, default_value = "skip", value_parser = ["skip", "read", "star", "rewrite", "translate", "summarize", "fulltext", "open_original"])]
        action: String,
        /// Scope the rule to one feed (default: all feeds).
        #[arg(long, value_name = "ID")]
        feed: Option<i64>,
        /// For `--action rewrite`: a literal `from::to` replacement to apply to
        /// a matched article's text. Repeatable; pairs apply in the order
        /// given. The FIRST `::` splits the pair, so the replacement text may
        /// itself contain `::` (the find text may not).
        #[arg(long = "rewrite", value_name = "FROM::TO")]
        rewrites: Vec<String>,
    },
    /// Delete a rule.
    Delete {
        id: i64,
        #[arg(long)]
        yes: bool,
    },
    /// Enable a rule.
    Enable { id: i64 },
    /// Disable a rule.
    Disable { id: i64 },
}

#[derive(Subcommand)]
enum HighlightCmd {
    /// Create a highlight on an article from a quote.
    Create {
        #[arg(value_name = "ARTICLE_ID")]
        article: i64,
        quote: String,
        #[arg(long, default_value = "")]
        note: String,
        #[arg(long, default_value = "yellow")]
        color: String,
    },
    /// Set or replace a highlight's note.
    Note { id: i64, note: String },
    /// Set a highlight's colour.
    Color { id: i64, color: String },
    /// Delete a highlight.
    Delete {
        id: i64,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum NewsletterCmd {
    /// Add a newsletter source polled over IMAP.
    Add {
        #[arg(long)]
        title: String,
        #[arg(long)]
        host: String,
        #[arg(long, default_value_t = 993)]
        port: u16,
        #[arg(long)]
        user: String,
        #[arg(long)]
        password: String,
        #[arg(long, default_value = "INBOX")]
        folder: String,
    },
    /// Remove a newsletter source (deletes the feed and its articles).
    Remove {
        #[arg(value_name = "FEED_ID")]
        feed_id: i64,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum OpmlCmd {
    /// Import feeds from an OPML file.
    Import { file: PathBuf },
    /// Export all feeds as OPML (to stdout, or to --out FILE).
    Export {
        #[arg(long, value_name = "FILE")]
        out: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum FoloCmd {
    /// Import a shared Folo list's feeds (share link or bare list id).
    ///
    /// Anonymous requests only see the list's first few feeds — pass a Folo
    /// access token (--token or the stored `folo_token` setting) to lift the
    /// cap.
    Import {
        /// The share link (https://app.folo.is/share/lists/<id>) or list id.
        url: String,
        /// Place the imported feeds in this folder id.
        #[arg(long, value_name = "ID")]
        folder: Option<i64>,
        /// Keep `rsshub://twitter/user/*` routes as RSSHub engine routes
        /// instead of rewriting them to the native X parser (default: rewrite).
        #[arg(long)]
        no_map_twitter: bool,
        /// A Folo access token, overriding the stored `folo_token` setting.
        #[arg(long, value_name = "TOKEN")]
        token: Option<String>,
    },
}

#[derive(Subcommand)]
enum SettingsCmd {
    /// Print a setting's value.
    Get { key: String },
    /// Set a setting's value.
    Set { key: String, value: String },
}

#[derive(Subcommand)]
enum AiCmd {
    /// Strong/Fast routing summary (keys masked), Ollama reachability and
    /// month-to-date cloud spend against the budget.
    Status,
    /// Token and estimated-cost usage broken down by task.
    Usage {
        /// Trailing window in days; 0 = the current calendar month.
        #[arg(long, default_value_t = 30)]
        days: i64,
        /// Emit raw JSON instead of TOON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum AdminCmd {
    /// Delete read articles older than N days (keeps starred / read-later).
    Cleanup {
        days: i64,
        #[arg(long)]
        yes: bool,
    },
    /// Compact the database file (VACUUM).
    Vacuum {
        #[arg(long)]
        yes: bool,
    },
    /// Reset all settings to defaults.
    Reset {
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum TopicsCmd {
    /// List topic swimlanes with their match counts.
    List,
    /// Create a topic (tag matching only; the desktop app adds vectors).
    Create {
        #[arg(long)]
        name: String,
        /// Comma-separated seed tags.
        #[arg(long)]
        tags: String,
        #[arg(long)]
        desc: Option<String>,
        #[arg(long, default_value_t = 0.60)]
        threshold: f64,
    },
    /// Show the top contributing tags and match distribution.
    Health {
        topic_id: i64,
        #[arg(long, default_value_t = 30)]
        days: i64,
    },
    /// Show matched articles grouped by day.
    Timeline {
        topic_id: i64,
        #[arg(long, default_value_t = 14)]
        days: i64,
    },
    /// Pin an article as a milestone.
    Pin {
        topic_id: i64,
        article_id: i64,
        #[arg(long)]
        note: Option<String>,
    },
}

#[derive(Subcommand)]
enum TriageCmd {
    /// Show triage counts and the strongest interest signals.
    Status,
    /// Triage pending articles with the configured AI model.
    Run {
        /// Maximum articles to triage (defaults to the app setting, cap 10000).
        #[arg(long)]
        limit: Option<i64>,
        /// Also retry articles whose last triage attempt failed.
        #[arg(long)]
        retry_failed: bool,
    },
    /// Rescue one low-score article and learn its tags as interests.
    Rescue {
        /// The article id.
        id: i64,
    },
}

#[derive(clap::Args)]
struct ListArgs {
    /// Only this feed id.
    #[arg(long, value_name = "ID")]
    feed: Option<i64>,
    /// Only feeds in this folder id.
    #[arg(long, value_name = "ID")]
    folder: Option<i64>,
    /// Only articles carrying this tag id.
    #[arg(long, value_name = "ID")]
    tag: Option<i64>,
    /// Only articles matched by this topic swimlane id.
    #[arg(long, value_name = "ID")]
    topic: Option<i64>,
    /// Only starred articles.
    #[arg(long)]
    starred: bool,
    /// Only read-later articles.
    #[arg(long)]
    later: bool,
    /// Include already-read articles (default shows unread only).
    #[arg(long)]
    all: bool,
    /// Maximum rows to return.
    #[arg(long, default_value_t = LIST_LIMIT)]
    limit: i64,
    /// Skip this many rows (pagination).
    #[arg(long, default_value_t = 0)]
    offset: i64,
    /// Extra columns beyond the default {id,feed,title,flags,date}, comma-
    /// separated: author, url, snippet, type, feed_id, published.
    #[arg(long, value_name = "F1,F2")]
    fields: Option<String>,
    /// AI triage slice: all (default; low rows hidden), pick, untriaged, low.
    #[arg(long, default_value = "all", value_parser = ["all", "pick", "untriaged", "low"])]
    triage: String,
}

#[derive(clap::Args)]
struct ReadArgs {
    /// Article ids to read. Omit to read by filter (--feed/--tag/...).
    ids: Vec<i64>,
    /// Show the complete body instead of a truncated preview.
    #[arg(long)]
    full: bool,
    /// Read the latest articles of this feed id.
    #[arg(long, value_name = "ID")]
    feed: Option<i64>,
    /// Read the latest articles in this folder id.
    #[arg(long, value_name = "ID")]
    folder: Option<i64>,
    /// Read the latest articles carrying this tag id.
    #[arg(long, value_name = "ID")]
    tag: Option<i64>,
    /// With a filter, restrict to unread articles.
    #[arg(long)]
    unread: bool,
    /// With a filter, how many articles to read.
    #[arg(long, default_value_t = 5)]
    limit: i64,
}

// ───────────────────────────── dispatch ─────────────────────────────

async fn run(cli: Cli) -> Result<String, AxiError> {
    // `setup` writes agent config files, never the database — dispatch it
    // before resolving the DB path so it still works in environments without
    // HOME/APPDATA (where `db_path` would otherwise fail first).
    if let Some(Cmd::Setup { app }) = &cli.cmd {
        return setup::run(app);
    }
    let path = db_path(&cli)?;
    match cli.cmd {
        None => cmd_home(&path),
        Some(Cmd::Feeds) => cmd_feeds(&path),
        Some(Cmd::List(args)) => cmd_list(&path, args),
        Some(Cmd::Read(args)) => cmd_read(&path, args),
        Some(Cmd::Search {
            query,
            mode,
            limit,
            json,
        }) => cmd_search(&path, &query, &mode, limit, json).await,
        Some(Cmd::Related { id, limit, json }) => cmd_related(&path, id, limit, json),
        Some(Cmd::Index { cmd }) => cmd_index(&path, cmd).await,
        Some(Cmd::Mark { state, ids }) => cmd_mark(&path, &state, &ids),
        Some(Cmd::Tags) => cmd_tags(&path),
        Some(Cmd::Topics { cmd }) => cmd_topics(&path, cmd),
        Some(Cmd::Triage { cmd }) => cmd_triage(&path, cmd).await,
        Some(Cmd::Subscribe { url, folder }) => cmd_subscribe(&path, &url, folder).await,
        Some(Cmd::Refresh { feed, folder }) => cmd_refresh(&path, feed, folder).await,
        Some(Cmd::Unsubscribe { id, yes }) => cmd_unsubscribe(&path, id, yes),
        Some(Cmd::MarkAll(f)) => cmd_mark_all(&path, &f),
        Some(Cmd::Extract { id }) => cmd_extract(&path, id).await,
        Some(Cmd::Folders) => cmd_folders(&path),
        Some(Cmd::Folder { cmd }) => cmd_folder(&path, cmd),
        Some(Cmd::Feed { cmd }) => cmd_feed(&path, cmd),
        Some(Cmd::Tag { cmd }) => cmd_tag(&path, cmd),
        Some(Cmd::Rules) => cmd_rules(&path),
        Some(Cmd::Rule { cmd }) => cmd_rule(&path, cmd),
        Some(Cmd::Highlights { article }) => cmd_highlights(&path, article),
        Some(Cmd::Highlight { cmd }) => cmd_highlight(&path, cmd),
        Some(Cmd::Newsletters) => cmd_newsletters(&path),
        Some(Cmd::Newsletter { cmd }) => cmd_newsletter(&path, cmd),
        Some(Cmd::Opml { cmd }) => cmd_opml(&path, cmd),
        Some(Cmd::Folo { cmd }) => cmd_folo_import(&path, cmd).await,
        Some(Cmd::Settings { cmd }) => cmd_settings(&path, cmd),
        Some(Cmd::Stats) => cmd_stats(&path),
        Some(Cmd::Ai { cmd }) => cmd_ai(&path, cmd).await,
        Some(Cmd::Admin { cmd }) => cmd_admin(&path, cmd),
        Some(Cmd::Setup { .. }) => unreachable!("setup is dispatched before db_path"),
        Some(Cmd::Sync { cmd }) => cmd_sync(&path, cmd.unwrap_or(SyncCmd::Status)).await,
    }
}

/// Guard a destructive action behind `--yes`, with a clear re-run hint.
fn require_yes(yes: bool, action: &str, rerun: &str) -> Result<(), AxiError> {
    if yes {
        return Ok(());
    }
    Err(AxiError::usage(
        format!("{action} is destructive and needs confirmation"),
        vec![format!("Run `{rerun} --yes` to proceed")],
    ))
}

/// Build an `ArticleQuery` from a bare view selector (no unread coupling).
fn filter_query(f: &FilterArgs) -> ArticleQuery {
    if let Some(id) = f.feed {
        ArticleQuery::Feed(id)
    } else if let Some(id) = f.folder {
        ArticleQuery::Folder(id)
    } else if let Some(id) = f.tag {
        ArticleQuery::Tag(id)
    } else if f.starred {
        ArticleQuery::Starred
    } else if f.later {
        ArticleQuery::ReadLater
    } else {
        ArticleQuery::All
    }
}

/// A SQLite `LIMIT` of a negative value means "no limit" and zero returns
/// nothing — both footguns for an agent that mistyped a flag. Clamp to `>= 1`.
fn clamp_limit(n: i64) -> i64 {
    n.max(1)
}

/// Pagination offsets below zero are meaningless; clamp to `>= 0`.
fn clamp_offset(n: i64) -> i64 {
    n.max(0)
}

/// The view selectors resolve to a single `ArticleQuery` via a first-match
/// chain, so passing several silently honours just one — broadening a `list`
/// and, worse, the set a `mark-all` mutates. Reject the ambiguity outright.
fn ensure_single_filter(selectors: &[(&str, bool)]) -> Result<(), AxiError> {
    let set: Vec<&str> = selectors
        .iter()
        .filter(|(_, on)| *on)
        .map(|(n, _)| *n)
        .collect();
    if set.len() > 1 {
        return Err(AxiError::usage(
            format!("filters {} cannot be combined", set.join(" + ")),
            vec!["Pass exactly one of --feed / --folder / --tag / --starred / --later".into()],
        ));
    }
    Ok(())
}

/// Whether a settings key holds a credential, so its value is masked in `get`
/// and not echoed back by `set` — keeping secrets out of agent transcripts and
/// terminal scrollback.
fn is_secret_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    ["api_key", "password", "secret", "token"]
        .iter()
        .any(|needle| k.contains(needle))
}

/// A masked preview of a secret: enough to confirm *which* value is set
/// without disclosing it.
fn mask_secret(value: &str) -> String {
    let n = value.chars().count();
    match n {
        0 => "(empty)".to_string(),
        1..=6 => format!("(set, {n} chars)"),
        _ => {
            let tail: String = value.chars().skip(n - 4).collect();
            format!("…{tail} (set, {n} chars)")
        }
    }
}

/// A single-line confirmation, carried in an `ok` field so an agent reads the
/// outcome from a stable key; idempotent mutations acknowledge and exit 0.
fn ok_line(text: String) -> Result<String, AxiError> {
    Ok(Doc::new().set("ok", text).into_toon())
}

// ───────────────────────────── commands ─────────────────────────────

/// No-args home view: identify the tool, then show live unread state so an
/// agent can act immediately (content first: live state, not a manual).
fn cmd_home(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let (unread, starred, later, _ai_dedup) = db::smart_counts(&conn).map_err(db_err)?;
    let feeds = db::list_feeds(&conn).map_err(db_err)?;

    // Most recent unread first. Low-score rows are folded into the review
    // drawer, so an empty list does not mean the inbox is clear. A pre-triage
    // (v28) database has no article_triage table, so fall back to the plain
    // query exactly like `cmd_list`.
    let has_triage = table_exists(&conn, "article_triage");
    let visible_unread = if has_triage {
        db::list_articles_with_triage(&conn, &ArticleQuery::All, true, None, ArticleSort::Newest, 10, 0, TriageFilter::All).map_err(db_err)?
    } else {
        db::list_articles(&conn, &ArticleQuery::All, true, None, false, 10, 0).map_err(db_err)?
    };
    let inbox_clear = unread == 0;
    let recent = if inbox_clear {
        if has_triage {
            db::list_articles_with_triage(&conn, &ArticleQuery::All, false, None, ArticleSort::Newest, 10, 0, TriageFilter::All).map_err(db_err)?
        } else {
            db::list_articles(&conn, &ArticleQuery::All, false, None, false, 10, 0).map_err(db_err)?
        }
    } else {
        visible_unread
    };

    let mut d = Doc::new();
    d.set("bin", collapse_home(&current_exe_path()));
    d.set("description", DESCRIPTION);
    d.set("db", collapse_home(&path.display().to_string()));
    d.set("unread", unread);
    d.set("starred", starred);
    d.set("later", later);
    d.set("feeds", feeds.len());
    if inbox_clear {
        d.set("inbox", "0 unread — all caught up");
        d.set("recent", article_rows(&recent, &[]));
    } else {
        d.set("articles", article_rows(&recent, &[]));
    }
    let mut help = Vec::new();
    // The home view shows only the most recent unread; if more exist, tell the
    // agent how to see the rest instead of leaving the count ambiguous.
    if !inbox_clear && unread > recent.len() as i64 {
        help.push(format!("Run `papr list` to see all {unread} unread"));
    }
    if !inbox_clear && recent.is_empty() && has_triage {
        help.push(
            "All unread articles are in the low-score review drawer; \
             run `papr list --triage low` to review them"
                .into(),
        );
    }
    help.extend([
        "Run `papr read <id>` to read an article's full text".into(),
        "Run `papr list --feed <id>` to list one feed's articles".into(),
        "Run `papr search \"<query>\"` to search every article".into(),
        "Run `papr refresh` to fetch new articles".into(),
    ]);
    d.help(help);
    Ok(d.into_toon())
}

fn cmd_feeds(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let feeds = db::list_feeds(&conn).map_err(db_err)?;
    let folders = db::folder_paths(&conn).map_err(db_err)?;

    if feeds.is_empty() {
        let mut d = Doc::new();
        d.set("feeds", json!([]));
        d.help(vec![
            "Run `papr subscribe <url>` to add your first feed".into()
        ]);
        return Ok(d.into_toon());
    }

    let total_unread: i64 = feeds.iter().map(|f| f.unread_count).sum();
    let mut d = Doc::new();
    d.set("feeds", feeds.len());
    d.set("unread", total_unread);

    // Group by folder so an agent sees the organisation; folderless feeds last.
    let mut groups = serde_json::Map::new();
    for folder in &folders {
        let group: Vec<_> = feeds
            .iter()
            .filter(|f| f.folder_id == Some(folder.id))
            .collect();
        if !group.is_empty() {
            groups.insert(display_folder_path(&folder.components), feed_rows(&group));
        }
    }
    let loose: Vec<_> = feeds
        .iter()
        .filter(|f| {
            f.folder_id
                .is_none_or(|id| !folders.iter().any(|f| f.id == id))
        })
        .collect();
    if !loose.is_empty() {
        groups.insert("(no folder)".to_string(), feed_rows(&loose));
    }
    d.set("by_folder", Value::Object(groups));

    d.help(vec![
        "Run `papr list --feed <id>` to list a feed's articles".into(),
        "Run `papr refresh --feed <id>` to fetch one feed".into(),
        "Run `papr subscribe <url>` to add a feed".into(),
    ]);
    Ok(d.into_toon())
}

fn cmd_list(path: &Path, args: ListArgs) -> Result<String, AxiError> {
    ensure_single_filter(&[
        ("--feed", args.feed.is_some()),
        ("--folder", args.folder.is_some()),
        ("--tag", args.tag.is_some()),
        ("--topic", args.topic.is_some()),
        ("--starred", args.starred),
        ("--later", args.later),
    ])?;
    let extra = match &args.fields {
        Some(spec) => parse_fields(spec)?,
        None => Vec::new(),
    };
    let conn = open_ro(path)?;
    let (query, unread_only) = resolve_query(&args);
    let limit = clamp_limit(args.limit);
    let offset = clamp_offset(args.offset);
    let triage_filter = match args.triage.as_str() {
        "pick" => TriageFilter::Pick,
        "untriaged" => TriageFilter::Untriaged,
        "low" => TriageFilter::Low,
        _ => TriageFilter::All,
    };
    let has_triage = table_exists(&conn, "article_triage");
    if !has_triage && triage_filter != TriageFilter::All {
        // A pre-triage (v28) database has no article_triage table. Keep plain
        // `papr list` working, but say why a slice cannot be served rather
        // than surfacing a raw "no such table" error.
        return Err(AxiError::runtime_help(
            "this database has not been migrated for AI triage (no article_triage table)",
            vec![
                "Launch the Papr desktop app once to run migrations, then retry".into(),
                "Or drop `--triage` / use `--triage all` to list without a slice".into(),
            ],
        ));
    }
    let (rows, total) = if has_triage {
        let rows = db::list_articles_with_triage(
            &conn,
            &query,
            unread_only,
            None,
            ArticleSort::Newest,
            limit,
            offset,
            triage_filter,
        )
        .map_err(db_err)?;
        let total = db::count_articles_with_triage(&conn, &query, unread_only, triage_filter)
            .map_err(db_err)?;
        (rows, total)
    } else {
        // Pre-triage schema: list without the triage join, using the plain
        // unfiltered count (there is no low drawer to fold).
        let rows = db::list_articles(&conn, &query, unread_only, None, false, limit, offset)
            .map_err(db_err)?;
        let total = count_articles(&conn, &query, unread_only).map_err(db_err)?;
        (rows, total)
    };

    let shown = rows.len();
    let mut d = Doc::new();
    d.set(
        "count",
        format!("{shown} of {total} {}", scope_label(&query, unread_only)),
    );
    d.set("articles", article_rows(&rows, &extra));

    let help = if rows.is_empty() {
        vec!["Run `papr refresh` to fetch new articles".into()]
    } else {
        let mut help = vec![
            "Run `papr read <id>` to read an article's full text".into(),
            "Run `papr mark read <id>` to mark an article read".into(),
        ];
        if offset + (shown as i64) < total {
            let next = offset + limit;
            let filters = replay_filters(&args);
            let cmd = if filters.is_empty() {
                format!("papr list --offset {next}")
            } else {
                format!("papr list --offset {next} {filters}")
            };
            help.push(format!("Run `{cmd}` for the next page"));
        }
        help
    };
    d.help(help);
    Ok(d.into_toon())
}

fn cmd_read(path: &Path, args: ReadArgs) -> Result<String, AxiError> {
    ensure_single_filter(&[
        ("--feed", args.feed.is_some()),
        ("--folder", args.folder.is_some()),
        ("--tag", args.tag.is_some()),
    ])?;
    let conn = open_ro(path)?;

    // Resolve the id set: explicit ids win; otherwise pull the latest by filter.
    let ids: Vec<i64> = if !args.ids.is_empty() {
        args.ids.clone()
    } else if args.feed.is_some() || args.folder.is_some() || args.tag.is_some() {
        let query = if let Some(f) = args.feed {
            ArticleQuery::Feed(f)
        } else if let Some(f) = args.folder {
            ArticleQuery::Folder(f)
        } else {
            ArticleQuery::Tag(args.tag.unwrap())
        };
        // Use the non-folding entry: `--feed`/`--limit` must return the truly
        // latest articles, even when their triage status is `low`.
        db::list_articles(
            &conn,
            &query,
            args.unread,
            None,
            false,
            clamp_limit(args.limit),
            0,
        )
        .map_err(db_err)?
        .into_iter()
        .map(|a| a.id)
        .collect()
    } else {
        return Err(AxiError::usage(
            "read needs an article id or a filter",
            vec![
                "Run `papr read <id> [<id>...]` to read by id".into(),
                "Run `papr read --feed <id> --limit 5` to read a feed's latest".into(),
            ],
        ));
    };

    if ids.is_empty() {
        let mut d = Doc::new();
        d.set("articles", json!([]));
        d.help(vec!["Run `papr list` to find article ids".into()]);
        return Ok(d.into_toon());
    }

    let batch = ids.len() > 1;
    let budget = if batch { BATCH_TRUNCATE } else { READ_TRUNCATE };
    let mut any_truncated = false;
    let mut articles: Vec<Value> = Vec::new();
    for id in &ids {
        let detail = match db::get_article(&conn, *id) {
            Ok(d) => d,
            Err(_) => {
                // `tags` as an array (here empty) keeps every element non-tabular
                // so the encoder renders an expanded block, not a one-row table.
                articles.push(json!({ "id": id, "error": "not found", "tags": [] }));
                continue;
            }
        };
        let (_title, text) = db::article_text(&conn, *id).map_err(db_err)?;
        let (shown, total_chars, truncated) =
            truncate(&text, if args.full { usize::MAX } else { budget });
        any_truncated |= truncated;
        let body = if truncated {
            format!("{shown}\n... (truncated, {total_chars} chars total)")
        } else {
            shown
        };
        let tags: Vec<String> = detail.tags.iter().map(|t| t.name.clone()).collect();
        articles.push(json!({
            "id": detail.id,
            "feed": detail.feed_title,
            "title": detail.title,
            "author": detail.author,
            "url": detail.url,
            "published": detail.published_at,
            "state": detail_flags(&detail),
            "tags": tags,
            "text": body,
        }));
    }

    let mut d = Doc::new();
    if batch {
        d.set("count", ids.len());
    }
    d.set("articles", Value::Array(articles));
    if any_truncated && !args.full {
        d.help(vec![
            "Run `papr read <id> --full` to see the complete text".into()
        ]);
    }
    Ok(d.into_toon())
}

async fn cmd_search(
    path: &Path,
    query: &str,
    mode: &str,
    limit: i64,
    json: bool,
) -> Result<String, AxiError> {
    let mode = match mode {
        "hybrid" => SearchMode::Hybrid,
        "exact" => SearchMode::Exact,
        "semantic" => SearchMode::Semantic,
        other => {
            return Err(AxiError::usage(
                format!("unknown search mode `{other}`"),
                vec!["Use --mode hybrid|exact|semantic".into()],
            ))
        }
    };
    let limit = clamp_limit(limit) as usize;
    let conn = open_ro(path)?;
    let settings = EmbeddingSettings::from_conn(&conn);
    // A reader opened before the app upgraded is still schema v27: skip the
    // vector leg rather than querying a missing table. Lexical search falls
    // back to the Porter index inside `lexical_search_ranked`.
    let want_vector = mode != SearchMode::Exact && table_exists(&conn, "article_embeddings");
    let query_vec = if want_vector {
        let manager = EmbeddingManager::new(models_dir(), http_client()?);
        manager.embed_query(&settings, query).await
    } else {
        None
    };
    // Snapshot: candidate ids and hydrated summaries must describe the same
    // rows even if another process writes mid-search.
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AxiError::runtime(format!("db: {e}")))?;
    let lexical = if mode != SearchMode::Semantic {
        search::lexical_search_ranked(&tx, query, limit * 2).map_err(db_err)?
    } else {
        Vec::new()
    };
    let vector_ranks = match query_vec {
        Some(query_vec) => {
            let min_similarity = if mode == SearchMode::Semantic {
                search::SEMANTIC_VECTOR_MIN_SIMILARITY
            } else {
                search::HYBRID_VECTOR_MIN_SIMILARITY
            };
            search::vector_ranks_from_index(
                &tx,
                &settings.model_id(),
                &query_vec,
                limit * 2,
                min_similarity,
            )
            .map_err(db_err)?
        }
        None => Vec::new(),
    };
    let exact = if mode != SearchMode::Semantic {
        db::exact_title_article_ids(&tx, query).map_err(db_err)?
    } else {
        std::collections::HashSet::new()
    };
    let lexical_active = mode != SearchMode::Semantic;
    let hits = search::build_hits(&tx, &lexical, &vector_ranks, &exact, lexical_active, limit)
        .map_err(db_err)?;
    if json {
        return serde_json::to_string_pretty(&hits)
            .map(|s| format!("{s}\n"))
            .map_err(|e| AxiError::runtime(format!("json: {e}")));
    }
    let mut d = Doc::new();
    d.set("query", query);
    d.set("mode", mode_str(mode));
    d.set("count", hits.len());
    let rows: Vec<Value> = hits
        .iter()
        .map(|hit| {
            let mut row = serde_json::Map::new();
            row.insert("id".into(), json!(hit.article.id));
            row.insert("feed".into(), json!(hit.article.feed_title));
            row.insert("title".into(), json!(cap(&hit.article.title, 80)));
            row.insert("match".into(), json!(hit.match_source));
            if let Some(pct) = hit.similarity_pct {
                row.insert("similarity".into(), json!(pct));
            }
            Value::Object(row)
        })
        .collect();
    d.set("matches", Value::Array(rows));
    d.help(vec![if hits.is_empty() {
        "No matches: try --mode exact, or run `papr refresh` for new articles".into()
    } else {
        "Run `papr read <id>` or `papr related <id>` to continue".into()
    }]);
    Ok(d.into_toon())
}

fn mode_str(mode: SearchMode) -> &'static str {
    match mode {
        SearchMode::Hybrid => "hybrid",
        SearchMode::Exact => "exact",
        SearchMode::Semantic => "semantic",
    }
}

fn cmd_related(path: &Path, id: i64, limit: i64, json: bool) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let settings = EmbeddingSettings::from_conn(&conn);
    let limit = clamp_limit(limit) as usize;
    // Old (pre-v28) or disabled index: there are no stored vectors to compare.
    let related = if settings.engine == "disabled" || !table_exists(&conn, "article_embeddings") {
        Vec::new()
    } else {
        search::related_articles(&conn, &settings.model_id(), id, limit).map_err(db_err)?
    };
    if json {
        return serde_json::to_string_pretty(&related)
            .map(|s| format!("{s}\n"))
            .map_err(|e| AxiError::runtime(format!("json: {e}")));
    }
    let mut d = Doc::new();
    d.set("article", id);
    d.set("count", related.len());
    let rows: Vec<Value> = related
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "feed": r.feed_title,
                "title": cap(&r.title, 80),
                "similarity": r.similarity_pct,
                "read": r.is_read,
            })
        })
        .collect();
    d.set("related", Value::Array(rows));
    d.help(vec![if related.is_empty() {
        "No related articles yet — run `papr index rebuild` after downloading the model".into()
    } else {
        "Run `papr read <id>` to open a related article".into()
    }]);
    Ok(d.into_toon())
}

async fn cmd_index(path: &Path, cmd: IndexCmd) -> Result<String, AxiError> {
    match cmd {
        IndexCmd::Status => {
            let conn = open_ro(path)?;
            let settings = EmbeddingSettings::from_conn(&conn);
            // An old (pre-v28) reader has no vector table yet; report zero
            // indexed instead of failing the command.
            let (indexed, total) = if table_exists(&conn, "article_embeddings") {
                db::embedding_counts(&conn, &settings.model_id(), settings.scope_days)
                    .map_err(db_err)?
            } else {
                // Same scope window as `embedding_counts`: the eligible total
                // must describe the articles this model would index.
                let cutoff = format!("-{} days", settings.scope_days.max(0));
                let total = conn
                    .query_row(
                        "SELECT COUNT(*) FROM articles
                         WHERE ?1 <= 0 OR fetched_at >= datetime('now', ?2)",
                        params![settings.scope_days, cutoff],
                        |r| r.get(0),
                    )
                    .map_err(|e| AxiError::runtime(format!("db: {e}")))?;
                (0, total)
            };
            let ready = match settings.engine.as_str() {
                "builtin" => embeddings::builtin_model_files_ready(&models_dir()),
                "ollama" => true,
                _ => false,
            };
            let mut d = Doc::new();
            d.set("engine", settings.engine.clone());
            d.set("model", settings.model_id());
            d.set("ready", ready);
            d.set("indexed", indexed);
            d.set("eligible", total);
            d.set("scopeDays", settings.scope_days);
            d.help(vec![match settings.engine.as_str() {
                "builtin" if !ready => "Download the built-in model in Settings → AI → Local semantic index",
                "disabled" => "Choose an available engine in Settings → AI → Local semantic index",
                _ => "Run `papr search <query>` to use the vectors",
            }.into()]);
            Ok(d.into_toon())
        }
        IndexCmd::Rebuild => {
            let conn = open_rw(path)?;
            let settings = EmbeddingSettings::from_conn(&conn);
            if settings.engine == "disabled" {
                return Err(AxiError::runtime(
                    "semantic index is disabled in Settings → AI",
                ));
            }
            // Resolve the embedder BEFORE clearing the index: if the model is
            // missing we must not destroy vectors that still power `related`.
            let manager = EmbeddingManager::new(models_dir(), http_client()?);
            manager.embedder(&settings).ok_or_else(|| {
                AxiError::runtime("embedding model is not ready (download it in Settings → AI)")
            })?;
            // Ollama's client is created without a round trip, so embed the
            // first batch before deleting anything: an endpoint that is down
            // must not cost the user the vectors they already have.
            let mut batch = db::list_articles_needing_embedding(
                &conn,
                &settings.model_id(),
                settings.scope_days,
                16,
            )
            .map_err(db_err)?;
            let mut vectors = if batch.is_empty() {
                Vec::new()
            } else {
                let passages: Vec<String> = batch
                    .iter()
                    .map(|(_, title, feed_title, body)| {
                        embeddings::build_passage_input(
                            title,
                            feed_title,
                            body,
                            settings.uses_e5_prefix(),
                        )
                    })
                    .collect();
                manager
                    .embed_passages(&settings, &passages)
                    .await
                    .map_err(db_err)?
            };
            db::delete_embeddings_for_model(&conn, &settings.model_id()).map_err(db_err)?;
            let mut indexed = 0usize;
            let mut stalls = 0u32;
            loop {
                if batch.is_empty() {
                    break;
                }
                let mut wrote = 0usize;
                for ((id, title, feed_title, body), vector) in batch.iter().zip(vectors) {
                    // Empty vectors mark passages that failed on their own; they
                    // stay pending and are retried by a later batch.
                    if vector.is_empty() {
                        continue;
                    }
                    let hash = embeddings::content_hash_for_embedding(title, feed_title, body);
                    wrote += db::upsert_article_embedding(
                        &conn,
                        *id,
                        &settings.model_id(),
                        vector.len(),
                        &hash,
                        &embeddings::encode_f32_le(&vector),
                    )
                    .map_err(db_err)?;
                }
                indexed += wrote;
                if wrote == 0 {
                    // Everything was skipped (changed or deleted during
                    // inference). Re-query with fresh hashes; give up after a
                    // few stalls rather than re-fetching the same batch forever.
                    stalls += 1;
                    if stalls >= 3 {
                        return Err(AxiError::runtime(
                            "index rebuild made no progress (articles kept changing); rerun `papr index rebuild`",
                        ));
                    }
                } else {
                    stalls = 0;
                }
                batch = db::list_articles_needing_embedding(
                    &conn,
                    &settings.model_id(),
                    settings.scope_days,
                    16,
                )
                .map_err(db_err)?;
                if batch.is_empty() {
                    break;
                }
                let passages: Vec<String> = batch
                    .iter()
                    .map(|(_, title, feed_title, body)| {
                        embeddings::build_passage_input(
                            title,
                            feed_title,
                            body,
                            settings.uses_e5_prefix(),
                        )
                    })
                    .collect();
                vectors = manager
                    .embed_passages(&settings, &passages)
                    .await
                    .map_err(db_err)?;
            }
            let mut d = Doc::new();
            d.set("model", settings.model_id());
            d.set("indexed", indexed);
            d.help(vec!["Run `papr search <query>` to use the vectors".into()]);
            Ok(d.into_toon())
        }
    }
}

/// The model directory shared with the desktop app.
fn models_dir() -> PathBuf {
    app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(APP_IDENTIFIER)
        .join("models")
}

fn cmd_mark(path: &Path, state: &str, ids: &[i64]) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    let mut rows: Vec<Value> = Vec::new();
    for &id in ids {
        // Read current state for idempotency: an already-applied change is a
        // no-op with exit 0, not an error.
        let current = match db::get_article(&conn, id) {
            Ok(d) => d,
            Err(_) => {
                rows.push(json!({ "id": id, "result": "not found" }));
                continue;
            }
        };
        let (already, result) = match state {
            "read" => (current.is_read, db::set_read(&conn, id, true)),
            "unread" => (!current.is_read, db::set_read(&conn, id, false)),
            "star" => (current.is_starred, db::set_starred(&conn, id, true)),
            "unstar" => (!current.is_starred, db::set_starred(&conn, id, false)),
            "later" => (current.read_later, db::set_read_later(&conn, id, true)),
            "unlater" => (!current.read_later, db::set_read_later(&conn, id, false)),
            _ => unreachable!("clap restricts the state value"),
        };
        result.map_err(db_err)?;
        let outcome = if already {
            format!("already {state} (no-op)")
        } else {
            state.to_string()
        };
        rows.push(json!({ "id": id, "result": outcome }));
    }
    Ok(Doc::new().set("marked", Value::Array(rows)).into_toon())
}

fn cmd_topics(path: &Path, cmd: TopicsCmd) -> Result<String, AxiError> {
    match cmd {
        TopicsCmd::List => {
            let conn = open_ro(path)?;
            let list = db::list_topics(&conn).map_err(db_err)?;
            let mut d = Doc::new();
            let rows: Vec<Value> = list
                .iter()
                .map(|t| {
                    json!({
                        "id": t.id,
                        "name": t.name,
                        "articles": t.article_count,
                        "unread": t.unread_count,
                        "milestones": t.milestone_count,
                        "seeds": t.seed_tags,
                    })
                })
                .collect();
            d.set("topics", Value::Array(rows));
            if !list.is_empty() {
                d.help(vec![
                    "Run `papr list --topic <id>` to list a topic's articles".into(),
                    "Run `papr topics health <id>` to inspect its contributing tags".into(),
                ]);
            }
            Ok(d.into_toon())
        }
        TopicsCmd::Create {
            name,
            tags,
            desc,
            threshold,
        } => {
            let conn = open_rw(path)?;
            let input = papr_core::models::TopicInput {
                name,
                description: desc.unwrap_or_default(),
                color: "clay".into(),
                seed_tags: tags
                    .split(',')
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty())
                    .collect(),
                muted_tags: Vec::new(),
                threshold,
                pinned: true,
            };
            let normalized = topics::normalize_input(&input).map_err(db_err)?;
            // One transaction for the insert, the rematch and the re-score: a
            // failure in a later step rolls the topic back too, so a retry
            // cannot leave a half-built or duplicated topic.
            let tx = conn.unchecked_transaction().map_err(papr_core::error::AppError::Db).map_err(db_err)?;
            let id = db::create_topic(
                &tx,
                &db::TopicWrite {
                    name: &normalized.name,
                    description: &normalized.description,
                    color: &normalized.color,
                    seed_tags: &normalized.seed_tags,
                    muted_tags: &normalized.muted_tags,
                    threshold: normalized.threshold,
                    pinned: normalized.pinned,
                },
            )
            .map_err(db_err)?;
            let matched =
                topics::rematch_topic(&tx, id, topics::REMATCH_WINDOW_DAYS).map_err(db_err)?;
            triage::recompute_unread_triage_scores(&tx).map_err(db_err)?;
            tx.commit().map_err(papr_core::error::AppError::Db).map_err(db_err)?;
            let mut d = Doc::new();
            d.set("created", json!({ "id": id, "name": normalized.name, "matches": matched }));
            Ok(d.into_toon())
        }
        TopicsCmd::Health { topic_id, days } => {
            let conn = open_ro(path)?;
            let report = topics::compute_health(&conn, topic_id, days).map_err(db_err)?;
            let mut d = Doc::new();
            d.set(
                "topic",
                json!({
                    "id": report.topic_id,
                    "matches": report.total_matches,
                    "tagMatches": report.tag_matches,
                    "vectorOnlyMatches": report.vector_only_matches,
                    "milestones": report.milestone_count,
                }),
            );
            let rows: Vec<Value> = report
                .top_tags
                .iter()
                .map(|t| {
                    json!({
                        "tag": t.tag_norm,
                        "hits": t.hit_count,
                        "vectorOnly": t.vector_only_count,
                        "avgScore": (t.avg_score * 100.0).round() / 100.0,
                        "role": t.role,
                    })
                })
                .collect();
            d.set("topTags", Value::Array(rows));
            Ok(d.into_toon())
        }
        TopicsCmd::Timeline { topic_id, days } => {
            let conn = open_ro(path)?;
            let timeline = topics::timeline(&conn, topic_id, days).map_err(db_err)?;
            let mut d = Doc::new();
            let rows: Vec<Value> = timeline
                .iter()
                .map(|day| {
                    let items: Vec<Value> = day
                        .items
                        .iter()
                        .map(|i| {
                            json!({
                                "id": i.article.id,
                                "title": i.article.title,
                                "score": (i.match_score * 100.0).round() / 100.0,
                                "source": i.match_source,
                                "milestone": i.milestone.as_ref().map(|m| m.note.clone()),
                            })
                        })
                        .collect();
                    json!({ "date": day.date, "articles": items })
                })
                .collect();
            d.set("days", Value::Array(rows));
            Ok(d.into_toon())
        }
        TopicsCmd::Pin {
            topic_id,
            article_id,
            note,
        } => {
            let conn = open_rw(path)?;
            let note = note.unwrap_or_default();
            let note: String = note.trim().chars().take(100).collect();
            let m = db::upsert_topic_milestone(&conn, topic_id, article_id, &note)
                .map_err(db_err)?;
            let mut d = Doc::new();
            d.set(
                "pinned",
                json!({ "topicId": m.topic_id, "articleId": m.article_id, "note": m.note }),
            );
            Ok(d.into_toon())
        }
    }
}

fn cmd_tags(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let tags = db::list_tags(&conn).map_err(db_err)?;
    let mut d = Doc::new();
    let rows: Vec<Value> = tags
        .iter()
        .map(|t| json!({ "id": t.id, "name": t.name, "articles": t.article_count }))
        .collect();
    d.set("tags", Value::Array(rows));
    if !tags.is_empty() {
        d.help(vec![
            "Run `papr list --tag <id>` to list a tag's articles".into()
        ]);
    }
    Ok(d.into_toon())
}

async fn cmd_subscribe(path: &Path, url: &str, folder: Option<i64>) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    let client = http_client()?;

    // Fetch the target. If it parses as a feed, use it directly; otherwise treat
    // it as an HTML page and auto-discover the feed link.
    let (bytes, _etag, final_url) = fetch::get(&client, url)
        .await
        .map_err(|e| clean_err(&format!("could not fetch {url}"), e))?;

    let (feed_url, parsed) = match parse::parse_feed(&bytes, &final_url) {
        Ok(parsed) => (final_url.clone(), parsed),
        Err(_) => {
            // Not a feed document — look for <link rel=alternate> feeds.
            let html = String::from_utf8_lossy(&bytes);
            let candidates = parse::discover_feeds(&html, &final_url);
            let Some(candidate) = candidates.into_iter().next() else {
                return Err(AxiError::runtime_help(
                    format!("no feed found at {url}"),
                    vec!["Pass the feed URL directly if you have it".into()],
                ));
            };
            let (fbytes, _e, furl) = fetch::get(&client, &candidate)
                .await
                .map_err(|e| clean_err(&format!("could not fetch {candidate}"), e))?;
            let parsed = parse::parse_feed(&fbytes, &furl)
                .map_err(|e| AxiError::runtime(format!("discovered feed did not parse: {e}")))?;
            (furl, parsed)
        }
    };

    // Idempotent: re-subscribing to a known feed is a no-op, not an error.
    if let Some(existing) = db::find_feed_by_url(&conn, &feed_url).map_err(db_err)? {
        let mut d = Doc::new();
        d.set("ok", format!("feed #{existing} already subscribed (no-op)"));
        d.help(vec![format!(
            "Run `papr list --feed {existing}` to read it"
        )]);
        return Ok(d.into_toon());
    }

    let source_type =
        parse::refine_source_type(papr_core::models::SourceType::Rss, &parsed, &feed_url);
    let title = parsed.title.clone().unwrap_or_else(|| feed_url.clone());
    let feed_id = db::insert_feed(
        &conn,
        &feed_url,
        parsed.site_url.as_deref(),
        &title,
        parsed.description.as_deref(),
        source_type,
        folder,
    )
    .map_err(db_err)?;

    // Initial population: ingest the articles we already parsed.
    // A failure to load rules is a real DB error — surface it rather than
    // silently ingesting with no rules applied.
    let rules = db::active_rules(&conn).map_err(db_err)?;
    let dedup = db::setting_flag(&conn, "dedup_enabled", false);
    let mut new_count = 0usize;
    let mut failed = 0usize;
    for article in &parsed.articles {
        // A single malformed item shouldn't abort the whole subscription, but
        // its failure is counted and reported, not hidden behind a clean total.
        match db::upsert_article(&conn, feed_id, article, dedup, &rules) {
            Ok(true) => new_count += 1,
            Ok(false) => {}
            Err(_) => failed += 1,
        }
    }
    let _ = db::touch_feed(&conn, feed_id);

    let mut d = Doc::new();
    let mut feed = serde_json::Map::new();
    feed.insert("id".into(), json!(feed_id));
    feed.insert("title".into(), json!(title));
    feed.insert("url".into(), json!(feed_url));
    feed.insert("type".into(), json!(source_type.as_str()));
    feed.insert("articles".into(), json!(new_count));
    if failed > 0 {
        feed.insert("failed".into(), json!(failed));
    }
    d.set("feed", Value::Object(feed));
    d.help(vec![
        format!("Run `papr list --feed {feed_id}` to read it"),
        format!("Run `papr refresh --feed {feed_id}` to fetch more later"),
    ]);
    Ok(d.into_toon())
}

async fn cmd_refresh(
    path: &Path,
    feed: Option<i64>,
    folder: Option<i64>,
) -> Result<String, AxiError> {
    ensure_single_filter(&[("--feed", feed.is_some()), ("--folder", folder.is_some())])?;
    let conn = db::open(path).map_err(db_err)?;
    let dbm = tokio::sync::Mutex::new(conn);
    let client = http_client()?;
    let (scope, label) = match (feed, folder) {
        (Some(id), _) => (refresh::RefreshScope::Feed(id), format!("feed {id}")),
        (_, Some(id)) => (refresh::RefreshScope::Folder(id), format!("folder {id}")),
        _ => (refresh::RefreshScope::All, "all".to_string()),
    };

    // Progress is diagnostic — it goes to stderr so stdout stays pure data.
    // The agent CLI has no bundled engine, so rsshub feeds report their
    // actionable `rsshubEngineMissing` error instead of fetching.
    let summary = refresh::refresh_core(&dbm, &client, None, scope, |event| {
        use papr_core::models::RefreshProgress::*;
        match event {
            Started { total } => eprintln!("refreshing {total} feed(s)…"),
            FeedDone {
                feed_id,
                new_articles,
                error,
            } => {
                if let Some(e) = error {
                    eprintln!("  feed {feed_id}: error — {e}");
                } else if new_articles > 0 {
                    eprintln!("  feed {feed_id}: {new_articles} new");
                }
            }
            Finished { new_articles } => eprintln!("done — {new_articles} new article(s)"),
        }
    })
    .await
    .map_err(db_err)?;

    let mut d = Doc::new();
    d.set(
        "refresh",
        json!({
            "scope": label,
            "new": summary.new_articles,
        }),
    );
    if summary.new_articles > 0 {
        d.help(vec!["Run `papr list` to see what's new".into()]);
    }
    Ok(d.into_toon())
}

// ─────────────────────────────── sync ───────────────────────────────

async fn cmd_sync(path: &Path, cmd: SyncCmd) -> Result<String, AxiError> {
    let conn = db::open(path).map_err(db_err)?;
    let dbm = tokio::sync::Mutex::new(conn);
    let client = http_client()?;
    match cmd {
        SyncCmd::Status => {
            let info = sync::connected_url(&dbm)
                .await
                .map_err(|e| clean_err("sync status", e))?;
            let mut d = Doc::new();
            match info {
                Some((url, provider)) => {
                    d.set(
                        "sync",
                        json!({ "connected": true, "provider": provider, "url": url }),
                    );
                    d.help(vec!["Run `papr sync run` to reconcile now".into()]);
                }
                None => {
                    d.set("sync", json!({ "connected": false }));
                    d.help(vec![
                        "Run `papr sync connect --url <u> --user <u> --password <p>` to connect"
                            .into(),
                    ]);
                }
            }
            Ok(d.into_toon())
        }
        SyncCmd::Connect {
            url,
            user,
            password,
            provider,
        } => {
            sync::connect(&dbm, &client, &url, &user, &password, provider.as_deref())
                .await
                .map_err(|e| clean_err("sync connect failed", e))?;
            let mut d = Doc::new();
            d.set("ok", format!("connected to {url}"));
            d.help(vec!["Run `papr sync run` to reconcile now".into()]);
            Ok(d.into_toon())
        }
        SyncCmd::Disconnect { yes } => {
            require_yes(yes, "sync disconnect", "papr sync disconnect")?;
            sync::disconnect(&dbm).await.map_err(db_err)?;
            ok_line("sync: disconnected".into())
        }
        SyncCmd::Run => {
            let connected = sync::connected_url(&dbm).await.map_err(db_err)?.is_some();
            if !connected {
                let mut d = Doc::new();
                d.set("ok", "not connected (no-op)");
                d.help(vec!["Run `papr sync connect ...` first".into()]);
                return Ok(d.into_toon());
            }
            eprintln!("syncing…");
            let n = sync::sync_now(&dbm, &client)
                .await
                .map_err(|e| clean_err("sync failed", e))?;
            Ok(Doc::new()
                .set("sync", json!({ "reconciled": n }))
                .into_toon())
        }
    }
}

// ─────────────────────── feeds / folders management ───────────────────────

fn feed_title(conn: &Connection, id: i64) -> Option<String> {
    conn.query_row("SELECT title FROM feeds WHERE id = ?1", [id], |r| r.get(0))
        .ok()
}

fn cmd_unsubscribe(path: &Path, id: i64, yes: bool) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    let Some(title) = feed_title(&conn, id) else {
        return ok_line(format!("feed: #{id} not found (no-op)"));
    };
    require_yes(yes, "unsubscribe", &format!("papr unsubscribe {id}"))?;
    db::delete_feed(&conn, id).map_err(db_err)?;
    ok_line(format!("unsubscribed: #{id} {title}"))
}

fn cmd_mark_all(path: &Path, f: &FilterArgs) -> Result<String, AxiError> {
    ensure_single_filter(&[
        ("--feed", f.feed.is_some()),
        ("--folder", f.folder.is_some()),
        ("--tag", f.tag.is_some()),
        ("--starred", f.starred),
        ("--later", f.later),
    ])?;
    let conn = open_rw(path)?;
    let query = filter_query(f);
    let n = db::mark_all_read(&conn, &query, true).map_err(db_err)?;
    ok_line(format!("marked {n} article(s) read"))
}

async fn cmd_extract(path: &Path, id: i64) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    let detail = db::get_article(&conn, id)
        .map_err(|_| AxiError::runtime(format!("article #{id} not found")))?;
    let Some(url) = detail.url.clone() else {
        return Err(AxiError::runtime(format!(
            "article #{id} has no URL to extract"
        )));
    };
    let client = http_client()?;
    let (bytes, _e, final_url) = fetch::get(&client, &url)
        .await
        .map_err(|e| clean_err(&format!("could not fetch {url}"), e))?;
    let html = String::from_utf8_lossy(&bytes);
    let cleaned = papr_core::extraction::extract_article(&html, &final_url)
        .map_err(|e| AxiError::runtime(format!("extraction failed: {e}")))?;
    let image = papr_core::extraction::lead_image(&html, &final_url);
    db::set_extracted_html(&conn, id, &cleaned, image.as_deref()).map_err(db_err)?;
    let chars = papr_core::sanitize::html_to_text(&cleaned).chars().count();
    let mut d = Doc::new();
    d.set("extracted", json!({ "id": id, "chars": chars }));
    d.help(vec![format!(
        "Run `papr read {id} --full` to read the extracted text"
    )]);
    Ok(d.into_toon())
}

/// Escape literal separators so one folder named "A/B" cannot overwrite
/// the nested path "A" → "B" in the by_folder map.
fn display_folder_path(components: &[String]) -> String {
    components
        .iter()
        .map(|s| s.replace('\\', "\\\\").replace('/', "\\/"))
        .collect::<Vec<_>>()
        .join("/")
}

fn cmd_folders(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let folders = db::folder_paths(&conn).map_err(db_err)?;
    let feeds = db::list_feeds(&conn).map_err(db_err)?;
    let rows: Vec<Value> = folders
        .iter()
        .map(|f| {
            let n = feeds.iter().filter(|x| x.folder_id == Some(f.id)).count();
            json!({
                "id": f.id, "name": f.components.last(), "parent_id": f.parent_id,
                "path": display_folder_path(&f.components), "feeds": n
            })
        })
        .collect();
    let mut d = Doc::new();
    d.set("folders", Value::Array(rows));
    if !folders.is_empty() {
        d.help(vec![
            "Run `papr list --folder <id>` to list a folder's articles".into(),
        ]);
    }
    Ok(d.into_toon())
}

fn cmd_folder(path: &Path, cmd: FolderCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        FolderCmd::Create { name, parent } => {
            let id = db::create_folder(&conn, &name, parent).map_err(db_err)?;
            ok_line(format!("folder: #{id} {name}"))
        }
        FolderCmd::Move { id, parent } => {
            db::move_folder(&conn, id, parent).map_err(db_err)?;
            match parent {
                Some(pid) => ok_line(format!("folder: #{id} moved to folder {pid}")),
                None => ok_line(format!("folder: #{id} moved to root")),
            }
        }
        FolderCmd::Rename { id, name } => {
            db::rename_folder(&conn, id, &name).map_err(db_err)?;
            ok_line(format!("folder: #{id} renamed to {name}"))
        }
        FolderCmd::Delete { id, yes } => {
            require_yes(yes, "folder delete", &format!("papr folder delete {id}"))?;
            db::delete_folder(&conn, id).map_err(db_err)?;
            ok_line(format!("folder: #{id} deleted"))
        }
    }
}

fn cmd_feed(path: &Path, cmd: FeedCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        FeedCmd::Rename { id, title } => {
            db::rename_feed(&conn, id, &title).map_err(db_err)?;
            ok_line(format!("feed: #{id} renamed to {title}"))
        }
        FeedCmd::Move { id, folder } => {
            db::move_feed(&conn, id, folder).map_err(db_err)?;
            match folder {
                Some(f) => ok_line(format!("feed: #{id} moved to folder {f}")),
                None => ok_line(format!("feed: #{id} moved out of any folder")),
            }
        }
        FeedCmd::Interval { id, minutes } => {
            db::set_feed_refresh_interval(&conn, id, minutes).map_err(db_err)?;
            match minutes {
                Some(m) => ok_line(format!("feed: #{id} refresh interval set to {m} min")),
                None => ok_line(format!("feed: #{id} now follows the global interval")),
            }
        }
    }
}

// ─────────────────────────────── tags ───────────────────────────────

fn cmd_tag(path: &Path, cmd: TagCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        TagCmd::Create { name } => {
            let id = db::create_tag(&conn, &name).map_err(db_err)?;
            ok_line(format!("tag: #{id} {name}"))
        }
        TagCmd::Rename { id, name } => {
            db::rename_tag(&conn, id, &name).map_err(db_err)?;
            ok_line(format!("tag: #{id} renamed to {name}"))
        }
        TagCmd::Color { id, color } => {
            db::set_tag_color(&conn, id, &color).map_err(db_err)?;
            ok_line(format!("tag: #{id} colour {color}"))
        }
        TagCmd::Delete { id, yes } => {
            require_yes(yes, "tag delete", &format!("papr tag delete {id}"))?;
            db::delete_tag(&conn, id).map_err(db_err)?;
            ok_line(format!("tag: #{id} deleted"))
        }
        TagCmd::Add { tag_id, article_id } => {
            db::set_article_tag(&conn, article_id, tag_id, true).map_err(db_err)?;
            ok_line(format!("tagged: article {article_id} += tag {tag_id}"))
        }
        TagCmd::Remove { tag_id, article_id } => {
            db::set_article_tag(&conn, article_id, tag_id, false).map_err(db_err)?;
            ok_line(format!("untagged: article {article_id} -= tag {tag_id}"))
        }
    }
}

// ─────────────────────────────── rules ───────────────────────────────

/// Compact When-document summary for one rule, e.g.
/// `title~a && author=b || content~c`.
fn rule_when_summary(r: &papr_core::models::Rule) -> String {
    rule_when_summary_conditions(&r.conditions)
}

fn rule_when_summary_conditions(conditions: &[Vec<RuleCondition>]) -> String {
    conditions
        .iter()
        .filter(|g| !g.is_empty())
        .map(|group| {
            group
                .iter()
                .map(|c| {
                    let op = match c.operator.as_str() {
                        "contains" => "~",
                        "not_contains" => "!~",
                        "eq" => "=",
                        "not_eq" => "!=",
                        _ => "re",
                    };
                    format!("{}{}{}", c.field, op, c.value)
                })
                .collect::<Vec<_>>()
                .join(" && ")
        })
        .collect::<Vec<_>>()
        .join(" || ")
}

/// Parse `--rewrite FROM::TO` arguments into rewrite pairs.
fn parse_rewrites(args: &[String]) -> Result<Vec<RuleRewrite>, String> {
    args.iter()
        .map(|a| {
            let (from, to) = a
                .split_once("::")
                .ok_or_else(|| format!("--rewrite expects FROM::TO, got `{a}`"))?;
            Ok(RuleRewrite {
                from: from.to_string(),
                to: to.to_string(),
            })
        })
        .collect()
}

fn cmd_rules(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let rules = db::list_rules(&conn).map_err(db_err)?;
    let rows: Vec<Value> = rules
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "name": r.name,
                "enabled": r.enabled,
                "when": rule_when_summary(r),
                "action": r.action,
                "feed": r.feed_id.map(|f| f.to_string()).unwrap_or_else(|| "all".into()),
            })
        })
        .collect();
    let mut d = Doc::new();
    d.set("rules", Value::Array(rows));
    d.help(vec![if rules.is_empty() {
        "Run `papr rule create <name> <keywords>` to add one".into()
    } else {
        "Run `papr rule disable <id>` to turn a rule off".into()
    }]);
    Ok(d.into_toon())
}

fn cmd_rule(path: &Path, cmd: RuleCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        RuleCmd::Create {
            name,
            query,
            field,
            action,
            feed,
            rewrites,
        } => {
            // Keyword mode: each comma-separated keyword becomes its own
            // single-condition group — same "any keyword fires" OR semantics
            // the GUI's legacy rules had, now expressed in the When-document.
            let conditions: Vec<Vec<RuleCondition>> = query
                .split(',')
                .map(|t| t.trim())
                .filter(|t| !t.is_empty())
                .map(|term| {
                    vec![RuleCondition {
                        field: field.clone(),
                        operator: "contains".into(),
                        value: term.into(),
                    }]
                })
                .collect();
            let pairs = parse_rewrites(&rewrites).map_err(AxiError::runtime)?;
            papr_core::models::validate_rule_parts(&conditions, &action, &pairs)
                .map_err(AxiError::runtime)?;
            let id = db::create_rule(&conn, &name, feed, &conditions, &action, &pairs)
                .map_err(db_err)?;
            ok_line(format!(
                "rule: #{id} {name} ({} → {action})",
                rule_when_summary_conditions(&conditions)
            ))
        }
        RuleCmd::Delete { id, yes } => {
            require_yes(yes, "rule delete", &format!("papr rule delete {id}"))?;
            db::delete_rule(&conn, id).map_err(db_err)?;
            ok_line(format!("rule: #{id} deleted"))
        }
        RuleCmd::Enable { id } => set_rule_enabled(&conn, id, true),
        RuleCmd::Disable { id } => set_rule_enabled(&conn, id, false),
    }
}

fn set_rule_enabled(conn: &Connection, id: i64, on: bool) -> Result<String, AxiError> {
    let rules = db::list_rules(conn).map_err(db_err)?;
    let Some(r) = rules.into_iter().find(|r| r.id == id) else {
        return Err(AxiError::runtime(format!("rule #{id} not found")));
    };
    if r.enabled == on {
        return ok_line(format!(
            "rule: #{id} already {} (no-op)",
            if on { "enabled" } else { "disabled" }
        ));
    }
    db::update_rule(
        conn,
        id,
        &r.name,
        on,
        r.feed_id,
        &r.conditions,
        &r.action,
        &r.rewrites,
    )
    .map_err(db_err)?;
    ok_line(format!(
        "rule: #{id} {}",
        if on { "enabled" } else { "disabled" }
    ))
}

// ───────────────────────────── highlights ─────────────────────────────

fn cmd_highlights(path: &Path, article: Option<i64>) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let items = match article {
        Some(id) => db::list_highlights(&conn, id).map_err(db_err)?,
        None => db::list_all_highlights(&conn).map_err(db_err)?,
    };
    let rows: Vec<Value> = items
        .iter()
        .map(|h| {
            json!({
                "id": h.id,
                "article": h.article_id,
                "quote": cap(&h.quote, 60),
                "color": h.color,
                "note": cap(&h.note, 40),
            })
        })
        .collect();
    Ok(Doc::new().set("highlights", Value::Array(rows)).into_toon())
}

fn cmd_highlight(path: &Path, cmd: HighlightCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        HighlightCmd::Create {
            article,
            quote,
            note,
            color,
        } => {
            let h = db::NewHighlight {
                article_id: article,
                quote: &quote,
                prefix: "",
                suffix: "",
                text_offset: 0,
                color: &color,
                note: &note,
            };
            let id = db::insert_highlight(&conn, &h).map_err(db_err)?;
            ok_line(format!("highlight: #{id} on article {article}"))
        }
        HighlightCmd::Note { id, note } => {
            db::update_highlight_note(&conn, id, &note).map_err(db_err)?;
            ok_line(format!("highlight: #{id} note updated"))
        }
        HighlightCmd::Color { id, color } => {
            db::set_highlight_color(&conn, id, &color).map_err(db_err)?;
            ok_line(format!("highlight: #{id} colour {color}"))
        }
        HighlightCmd::Delete { id, yes } => {
            require_yes(
                yes,
                "highlight delete",
                &format!("papr highlight delete {id}"),
            )?;
            db::delete_highlight(&conn, id).map_err(db_err)?;
            ok_line(format!("highlight: #{id} deleted"))
        }
    }
}

// ──────────────────────────── newsletters ────────────────────────────

fn cmd_newsletters(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let rows = db::list_newsletter_sources(&conn).map_err(db_err)?;
    let table: Vec<Value> = rows
        .iter()
        .map(|n| {
            json!({
                "feed": n.feed_id,
                "title": cap(&n.title, 32),
                "host": format!("{}:{}", n.host, n.port),
                "user": n.username,
                "folder": n.folder,
            })
        })
        .collect();
    let mut d = Doc::new();
    d.set("newsletters", Value::Array(table));
    if rows.is_empty() {
        d.help(vec![
            "Run `papr newsletter add --title .. --host .. --user .. --password ..` to add one"
                .into(),
        ]);
    }
    Ok(d.into_toon())
}

fn cmd_newsletter(path: &Path, cmd: NewsletterCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        NewsletterCmd::Add {
            title,
            host,
            port,
            user,
            password,
            folder,
        } => {
            let cfg = papr_core::ingestion::newsletter::NewsletterConfig {
                host: host.clone(),
                port,
                username: user.clone(),
                password,
                folder: folder.clone(),
            };
            // Synthetic, stable feed URL so the source de-dupes like an RSS feed.
            let feed_url = format!("newsletter://{user}@{host}/{folder}");
            if let Some(existing) = db::find_feed_by_url(&conn, &feed_url).map_err(db_err)? {
                return ok_line(format!(
                    "newsletter: #{existing} already configured (no-op)"
                ));
            }
            let id =
                db::insert_newsletter_source(&conn, &feed_url, &title, &cfg).map_err(db_err)?;
            let mut d = Doc::new();
            d.set(
                "newsletter",
                json!({ "feed": id, "title": title, "host": format!("{host}:{port}") }),
            );
            d.help(vec![format!(
                "Run `papr refresh --feed {id}` to poll it now"
            )]);
            Ok(d.into_toon())
        }
        NewsletterCmd::Remove { feed_id, yes } => {
            require_yes(
                yes,
                "newsletter remove",
                &format!("papr newsletter remove {feed_id}"),
            )?;
            db::delete_newsletter_source(&conn, feed_id).map_err(db_err)?;
            db::delete_feed(&conn, feed_id).map_err(db_err)?;
            ok_line(format!("newsletter: #{feed_id} removed"))
        }
    }
}

// ──────────────────────── opml / settings / admin ────────────────────────

fn cmd_opml(path: &Path, cmd: OpmlCmd) -> Result<String, AxiError> {
    match cmd {
        OpmlCmd::Import { file } => {
            let conn = open_rw(path)?;
            let content = std::fs::read_to_string(&file).map_err(|e| {
                AxiError::runtime(format!("could not read {}: {e}", file.display()))
            })?;
            let imported = papr_core::opml::parse(&content)
                .map_err(|e| AxiError::runtime(format!("invalid OPML: {e}")))?;
            let (added, skipped) =
                papr_core::opml::import_feeds(&conn, &imported, None).map_err(db_err)?;
            let mut d = Doc::new();
            d.set("import", json!({ "added": added, "skipped": skipped }));
            if added > 0 {
                d.help(vec!["Run `papr refresh` to fetch the imported feeds".into()]);
            }
            Ok(d.into_toon())
        }
        OpmlCmd::Export { out } => {
            let conn = open_ro(path)?;
            let feeds = db::feeds_for_export(&conn).map_err(db_err)?;
            let xml = papr_core::opml::build(&feeds)
                .map_err(|e| AxiError::runtime(format!("OPML build failed: {e}")))?;
            match out {
                Some(file) => {
                    std::fs::write(&file, &xml).map_err(|e| {
                        AxiError::runtime(format!("could not write {}: {e}", file.display()))
                    })?;
                    ok_line(format!(
                        "exported {} feeds to {}",
                        feeds.len(),
                        file.display()
                    ))
                }
                None => Ok(xml),
            }
        }
    }
}

/// Import the feeds of a shared Folo list — the CLI twin of the desktop's
/// Folo import tab. Anonymous requests carry Folo's backend cap (only the
/// first few feeds of a list are embedded); a stored or `--token` Folo token
/// lifts it.
async fn cmd_folo_import(path: &Path, cmd: FoloCmd) -> Result<String, AxiError> {
    let FoloCmd::Import {
        url,
        folder,
        no_map_twitter,
        token,
    } = cmd;
    let conn = open_rw(path)?;
    // Token precedence: --token wins, then the stored folo_token setting,
    // then anonymous. `token_from_arg` feeds the rejection help — an invalid
    // stored token needs "clear the setting" as the next step, an invalid
    // --token needs "fix or drop the flag", and dropping --token alone would
    // just re-read the same broken stored value.
    let token_from_arg = token.as_ref().is_some_and(|t| !t.trim().is_empty());
    let token = match token {
        Some(t) if !t.trim().is_empty() => Some(t),
        _ => db::get_setting(&conn, "folo_token")
            .map_err(db_err)?
            .filter(|t| !t.trim().is_empty()),
    };
    let client = http_client()?;
    let list = papr_core::folo::fetch_list(&client, &url, token.as_deref())
        .await
        .map_err(|e| folo_err(e, token_from_arg))?;
    let (rows, unsupported) = papr_core::folo::to_imported(&list, !no_map_twitter, None);
    let (added, skipped) =
        papr_core::folo::import_feeds(&conn, &rows, folder).map_err(db_err)?;

    let mut d = Doc::new();
    let mut import = serde_json::Map::new();
    import.insert("list".into(), json!(list.title));
    import.insert("imported".into(), json!(added));
    import.insert("skipped".into(), json!(skipped));
    import.insert("unsupported".into(), json!(unsupported));
    if list.truncated() {
        import.insert("feedsVisible".into(), json!(list.feeds.len()));
        import.insert("feedCount".into(), json!(list.feed_count));
    }
    d.set("import", Value::Object(import));
    let mut help = Vec::new();
    if list.truncated() {
        help.push(format!(
            "Folo embeds only {} of {} feeds for anonymous access — set a Folo token \
(`papr settings set folo_token <token>` or --token) to import the rest",
            list.feeds.len(),
            list.feed_count
        ));
    }
    if added > 0 {
        help.push("Run `papr refresh` to fetch the imported feeds".into());
    }
    // Only promise the engine leg when the import actually kept engine
    // routes — a fully Twitter-mapped list has none to speak of.
    let kept_engine_routes = rows.iter().any(|r| {
        r.feed_url
            .get(..9)
            .is_some_and(|s| s.eq_ignore_ascii_case("rsshub://"))
    });
    if kept_engine_routes {
        help.push(
            "`rsshub://` feeds fetch through the desktop app's local RSSHub engine".into(),
        );
    }
    if !help.is_empty() {
        d.help(help);
    }
    Ok(d.into_toon())
}

/// Translate Folo-fetch failures into actionable CLI messages — coded core
/// errors render as bare codes otherwise. `from_arg` says whether the
/// rejected token came from `--token` (vs the stored `folo_token` setting),
/// so the help names the source the user actually has to fix.
fn folo_err(e: papr_core::error::AppError, from_arg: bool) -> AxiError {
    use papr_core::error::AppError;
    match &e {
        AppError::Coded("foloInvalidRef") => AxiError::runtime_help(
            "not a Folo list reference",
            vec![
                "Pass a share link like https://app.folo.is/share/lists/<id> \
(or the bare list id)".into(),
            ],
        ),
        AppError::Coded("foloListNotFound") => AxiError::runtime(
            "Folo returned no such list (the link may be wrong, or the list was deleted)",
        ),
        AppError::Coded("foloTokenRejected") => AxiError::runtime_help(
            "Folo rejected the access token",
            if from_arg {
                vec![
                    "Check the --token value".into(),
                    "Drop --token to fall back to the stored folo_token setting \
(or anonymous access when none is stored)".into(),
                ]
            } else {
                vec![
                    "The stored folo_token setting was rejected — clear it with \
`papr settings set folo_token \"\"` and retry without --token".into(),
                    "Or set a fresh token with `papr settings set folo_token <token>`".into(),
                ]
            },
        ),
        _ => clean_err("could not fetch the Folo list", e),
    }
}

fn cmd_settings(path: &Path, cmd: SettingsCmd) -> Result<String, AxiError> {
    match cmd {
        SettingsCmd::Get { key } => {
            let conn = open_ro(path)?;
            let value = db::get_setting(&conn, &key).map_err(db_err)?;
            let mut d = Doc::new();
            match value {
                // Mask credential values so a `get` never spills a key into the
                // agent's transcript or the terminal scrollback.
                Some(v) if is_secret_key(&key) => d.set(&key, mask_secret(&v)),
                Some(v) => d.set(&key, v),
                None => d.set(&key, Value::Null),
            };
            Ok(d.into_toon())
        }
        SettingsCmd::Set { key, value } => {
            let conn = open_rw(path)?;
            db::set_setting(&conn, &key, &value).map_err(db_err)?;
            // Don't echo a secret back; confirm the write without disclosing it.
            if is_secret_key(&key) {
                ok_line(format!("{key}: {}", mask_secret(&value)))
            } else {
                ok_line(format!("{key}: {value}"))
            }
        }
    }
}

/// Build the main AI slot config from settings, mirroring the desktop's
/// Strong slot. The CLI has no task router; triage uses this one slot.
fn triage_ai_config(conn: &Connection) -> Result<ai::AiConfig, AxiError> {
    let get = |name: &str| {
        db::get_setting(conn, name)
            .map_err(db_err)
            .map(|v| v.unwrap_or_default())
    };
    let mut cfg = ai::AiConfig::new(
        Some(get("ai_provider")?),
        Some(get("ai_api_key")?),
        Some(get("ai_model")?),
        Some(get("ai_base_url")?),
    )
    .map_err(|e| AxiError::runtime(format!("AI is not configured: {e}")))?;
    cfg.limits = papr_core::models::AiTokenLimits::from_settings(conn, "");
    Ok(cfg)
}

fn triage_run_status(conn: &Connection) -> Result<String, AxiError> {
    let counts = db::get_triage_counts(conn, &ArticleQuery::All, true).map_err(db_err)?;
    let signals = db::list_interest_signals(conn, 10).map_err(db_err)?;
    let mut d = Doc::new();
    d.set("visible", counts.all_visible);
    d.set("pick", counts.pick);
    d.set("untriaged", counts.untriaged);
    d.set("low_review", counts.low_review);
    d.set("failed", counts.failed);
    d.set(
        "interest_signals",
        serde_json::Value::Array(
            signals
                .iter()
                .map(|s| {
                    json!({
                        "tag": s.tag_display,
                        "weight": (s.weight * 10.0).round() / 10.0,
                        "source": s.source,
                        "hits": s.hit_count,
                    })
                })
                .collect(),
        ),
    );
    d.help(vec![
        "Run `papr triage run --limit 40` to triage pending articles".into(),
        "Run `papr triage rescue <id>` to rescue a low-score article".into(),
    ]);
    Ok(d.into_toon())
}

async fn cmd_triage(path: &Path, cmd: TriageCmd) -> Result<String, AxiError> {
    match cmd {
        TriageCmd::Status => {
            let conn = open_ro(path)?;
            triage_run_status(&conn)
        }
        TriageCmd::Rescue { id } => {
            let conn = open_rw(path)?;
            let (high_th, _) = triage::triage_thresholds(&conn);
            let tags = db::rescue_article_triage(&conn, id, high_th).map_err(db_err)?;
            if let Err(e) = triage::recompute_unread_triage_scores(&conn) {
                eprintln!("warning: triage recompute after rescue failed: {e}");
            }
            let mut d = Doc::new();
            d.set("rescued", id);
            d.set("tags", serde_json::Value::Array(tags.into_iter().map(Value::String).collect()));
            Ok(d.into_toon())
        }
        TriageCmd::Run { limit, retry_failed } => {
            let conn = open_rw(path)?;
            let cfg = triage_ai_config(&conn)?;
            // A failed ledger read must abort the budget decision, never count
            // as zero spend (which would let a capped run overspend freely).
            let check_budget = |conn: &Connection| -> Result<(), AxiError> {
                if cfg.is_local() {
                    return Ok(());
                }
                let budget_limit =
                    db::setting_parsed::<f64>(conn, "ai_budget_monthly_usd", 0.0);
                if budget_limit <= 0.0 {
                    return Ok(());
                }
                let used = db::current_month_cloud_usd(conn).map_err(db_err)?;
                if used >= budget_limit {
                    return Err(AxiError::usage(
                        "monthly AI budget reached; raise it in settings or use a local model",
                        vec!["Run `papr settings set ai_budget_monthly_usd <usd>`".into()],
                    ));
                }
                Ok(())
            };
            check_budget(&conn)?;
            let limit = limit.unwrap_or_else(|| triage::run_limit(&conn)).clamp(1, triage::MAX_TRIAGE_LIMIT);
            let candidates = if retry_failed { db::TriageCandidates::Both } else { db::TriageCandidates::Pending };
            let ids = db::pending_triage_ids(&conn, &ArticleQuery::All, true, candidates, Some(limit))
                .map_err(db_err)?;
            if ids.is_empty() {
                return ok_line("no pending articles to triage".into());
            }
            let mut queue = triage::TriageQueue::new(ids, true);
            let tag_manager = EmbeddingManager::new(models_dir(), http_client()?);
            let client = http_client()?;
            let model = cfg.model().to_string();
            let mut done = 0usize;
            let mut high = 0usize;
            let mut low = 0usize;
            let mut failed = 0usize;
            while queue.remaining() > 0 {
                let batch = queue.next_batch(&conn).map_err(db_err)?;
                if batch.is_empty() {
                    break;
                }
                check_budget(&conn)?;
                let started = std::time::Instant::now();
                let outcome = match triage::request_triage(&client, &cfg, &batch, &queue.prompt, &[], None).await {
                    Err(e) if e.code_str() == "aiContextExceeded" && queue.split_retry(&batch) => continue,
                    result => result.map_err(|e| AxiError::runtime(format!("AI request failed: {e}")))?,
                };
                let usage = outcome.usage;
                let cost = ai::estimate_cost_usd(
                    &model,
                    cfg.is_local(),
                    usage.input_tokens,
                    usage.output_tokens,
                );
                db::record_ai_usage(
                    &conn,
                    &db::NewAiUsageLog {
                        task_kind: "triage",
                        tier: cfg.tier().as_str(),
                        provider: cfg.provider_str(),
                        model: &model,
                        is_local: cfg.is_local(),
                        input_tokens: usage.input_tokens as i64,
                        output_tokens: usage.output_tokens as i64,
                        estimated_usd: cost,
                        is_estimated: usage.is_estimated,
                        latency_ms: started.elapsed().as_millis() as i64,
                        status: if outcome.completed { "ok" } else { "error" },
                    },
                )
                .map_err(db_err)?;
                if outcome.truncated && queue.split_retry(&batch) {
                    continue;
                }
                if !outcome.completed && !outcome.truncated {
                    return Err(AxiError::runtime("AI triage response interrupted"));
                }
                let expected = batch.iter().map(|a| a.id).collect();
                let parsed = if outcome.completed {
                    triage::parse_triage_llm_json(&outcome.text, &expected)
                } else {
                    Default::default()
                };
                let tags: Vec<_> = parsed.values().flat_map(|item| item.tags.iter().cloned()).collect();
                let missing = triage::profile::missing_vectors(&conn, Some(&tags)).map_err(db_err)?;
                for chunk in missing.chunks(32) {
                    let Ok(vectors) = triage::profile::embed_tags(&tag_manager, chunk).await else { break };
                    triage::profile::cache_vectors(&conn, chunk, vectors).map_err(db_err)?;
                }
                // Read thresholds at commit time: the user may have changed
                // them while this batch was in flight.
                let (high_th, low_th) = triage::triage_thresholds(&conn);
                let stats = triage::apply_triage_results(
                    &conn, &batch, &parsed, &model, high_th, low_th,
                )
                .map_err(db_err)?;
                done += batch.len();
                high += stats.high;
                low += stats.low;
                failed += stats.failed;
            }
            let mut d = Doc::new();
            d.set("done", done);
            d.set("high", high);
            d.set("low", low);
            d.set("failed", failed);
            d.set("model", model);
            if low > 0 {
                d.help(vec![
                    "Run `papr list --triage low` to review low-score articles".into(),
                    "Run `papr triage rescue <id>` to rescue one".into(),
                ]);
            }
            Ok(d.into_toon())
        }
    }
}

/// One configured AI slot, key omitted — only whether one is set.
fn ai_slot_summary(conn: &Connection, prefix: &str) -> Result<Value, AxiError> {
    let get = |name: &str| {
        db::get_setting(conn, &format!("{prefix}{name}"))
            .map_err(db_err)
            .map(|v| v.unwrap_or_default())
    };
    let provider = get("ai_provider")?;
    let provider = if provider.trim().is_empty() {
        "anthropic".to_string()
    } else {
        provider
    };
    let base_url = get("ai_base_url")?;
    let is_local = provider == "ollama"
        || (!base_url.trim().is_empty() && ai::AiConfig::is_loopback_url(&base_url));
    Ok(json!({
        "provider": provider,
        "model": get("ai_model")?,
        "base_url": base_url,
        "key_set": !get("ai_api_key")?.trim().is_empty(),
        "local": is_local,
    }))
}

async fn cmd_ai(path: &Path, cmd: AiCmd) -> Result<String, AxiError> {
    match cmd {
        AiCmd::Status => {
            let conn = open_ro(path)?;
            let strong = ai_slot_summary(&conn, "")?;
            let fast = ai_slot_summary(&conn, "ai_fast_")?;
            let fast_enabled = db::setting_flag(&conn, "ai_fast_enabled", false);

            // Ollama reachability: probe the configured Ollama base URL (or the
            // default). A down server is reported, never fatal — the rest of
            // the status is still useful.
            let ollama_base = [&strong, &fast]
                .iter()
                .find(|slot| slot["provider"] == "ollama")
                .and_then(|slot| slot["base_url"].as_str())
                .map(str::to_string);
            let ollama = match http_client() {
                Ok(client) => match ai::detect_ollama_models(
                    &client,
                    ollama_base.as_deref(),
                    false,
                )
                .await
                {
                    Ok(models) => json!({
                        "reachable": true,
                        "base_url": ollama_base.unwrap_or_else(|| "http://127.0.0.1:11434".into()),
                        "model_count": models.len(),
                    }),
                    Err(e) => json!({
                        "reachable": false,
                        "base_url": ollama_base.unwrap_or_else(|| "http://127.0.0.1:11434".into()),
                        "error": e.to_string(),
                    }),
                },
                Err(e) => json!({ "reachable": false, "error": e.message }),
            };

            let used = db::current_month_cloud_usd(&conn).map_err(db_err)?;
            let limit = db::setting_parsed::<f64>(&conn, "ai_budget_monthly_usd", 0.0);
            let policy = db::get_setting(&conn, "ai_budget_exceeded_policy")
                .map_err(db_err)?
                .unwrap_or_else(|| "block".into());

            Ok(Doc::new()
                .set("strong", strong)
                .set("fast_enabled", fast_enabled)
                .set("fast", fast)
                .set("ollama", ollama)
                .set(
                    "budget",
                    json!({
                        "month_to_date_usd": round6(used),
                        "monthly_limit_usd": round6(limit),
                        "remaining_usd": if limit > 0.0 { json!(round6((limit - used).max(0.0))) } else { Value::Null },
                        "exceeded_policy": policy,
                    }),
                )
                .into_toon())
        }
        AiCmd::Usage { days, json } => {
            let conn = open_ro(path)?;
            let summary = db::get_ai_usage_summary(&conn, days).map_err(db_err)?;
            if json {
                return serde_json::to_string_pretty(&summary)
                    .map(|s| format!("{s}\n"))
                    .map_err(|e| AxiError::runtime(format!("json: {e}")));
            }
            let tasks: Vec<Value> = summary
                .by_task
                .iter()
                .map(|t| {
                    json!({
                        "task": t.task_kind,
                        "requests": t.request_count,
                        "local": t.local_count,
                        "input_tokens": t.input_tokens,
                        "output_tokens": t.output_tokens,
                        "est_usd": round6(t.estimated_usd),
                    })
                })
                .collect();
            Ok(Doc::new()
                .set("period", summary.period_label)
                .set("requests", summary.total_requests)
                .set("local_requests", summary.local_requests)
                .set("input_tokens", summary.total_input_tokens)
                .set("output_tokens", summary.total_output_tokens)
                .set("est_usd", round6(summary.cloud_estimated_usd))
                .set("monthly_limit_usd", round6(summary.monthly_limit_usd))
                .set("by_task", Value::from(tasks))
                .into_toon())
        }
    }
}

/// Round to the same 6 decimals the ledger stores, so output matches the DB.
fn round6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

fn cmd_stats(path: &Path) -> Result<String, AxiError> {
    let conn = open_ro(path)?;
    let (bytes, articles, feeds) = db::storage_stats(&conn).map_err(db_err)?;
    let (unread, starred, later, _ai_dedup) = db::smart_counts(&conn).map_err(db_err)?;
    Ok(Doc::new()
        .set(
            "stats",
            json!({
                "db_size": human_bytes(bytes),
                "articles": articles,
                "feeds": feeds,
                "unread": unread,
                "starred": starred,
                "read_later": later,
            }),
        )
        .into_toon())
}

fn cmd_admin(path: &Path, cmd: AdminCmd) -> Result<String, AxiError> {
    let conn = open_rw(path)?;
    match cmd {
        AdminCmd::Cleanup { days, yes } => {
            if days < 0 {
                return Err(AxiError::usage(
                    format!("cleanup window must be >= 0 days, got {days}"),
                    vec!["Run `papr admin cleanup <days>` with a non-negative day count".into()],
                ));
            }
            require_yes(yes, "cleanup", &format!("papr admin cleanup {days}"))?;
            let n = db::cleanup_old_articles(&conn, days).map_err(db_err)?;
            ok_line(format!(
                "cleanup: removed {n} article(s) older than {days} days"
            ))
        }
        AdminCmd::Vacuum { yes } => {
            require_yes(yes, "vacuum", "papr admin vacuum")?;
            conn.execute_batch("VACUUM")
                .map_err(|e| AxiError::runtime(format!("vacuum: {e}")))?;
            ok_line("vacuum: database compacted".into())
        }
        AdminCmd::Reset { yes } => {
            require_yes(yes, "settings reset", "papr admin reset")?;
            db::reset_settings(&conn).map_err(db_err)?;
            ok_line("settings: reset to defaults".into())
        }
    }
}

fn human_bytes(n: i64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut v = n as f64;
    let mut u = 0;
    while v >= 1024.0 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", UNITS[u])
    }
}

// ───────────────────────────── rendering helpers ─────────────────────────────

/// An optional column an agent can request with `--fields` beyond the default
/// `{id,feed,title,flags,date}` schema.
#[derive(Clone, Copy)]
enum ExtraField {
    Author,
    Url,
    Snippet,
    Type,
    FeedId,
    Published,
}

/// Parse a `--fields a,b,c` value into extra columns, rejecting unknown names
/// with the valid set so the agent can correct in one step.
fn parse_fields(spec: &str) -> Result<Vec<ExtraField>, AxiError> {
    spec.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| match s {
            "author" => Ok(ExtraField::Author),
            "url" => Ok(ExtraField::Url),
            "snippet" => Ok(ExtraField::Snippet),
            "type" => Ok(ExtraField::Type),
            "feed_id" => Ok(ExtraField::FeedId),
            "published" => Ok(ExtraField::Published),
            other => Err(AxiError::usage(
                format!("unknown field `{other}`"),
                vec!["Valid --fields: author, url, snippet, type, feed_id, published".into()],
            )),
        })
        .collect()
}

/// `{id,feed,title,flags,date}` — the minimal schema an agent needs to pick a
/// next action without a follow-up call — plus any `extra` columns requested
/// via `--fields`. Returns a JSON array the encoder lays out as a tabular TOON
/// array (uniform keys across rows keep it tabular).
fn article_rows(rows: &[papr_core::models::ArticleSummary], extra: &[ExtraField]) -> Value {
    Value::Array(
        rows.iter()
            .map(|a| {
                let mut o = serde_json::Map::new();
                o.insert("id".into(), json!(a.id));
                o.insert("feed".into(), json!(cap(&a.feed_title, 28)));
                o.insert("title".into(), json!(cap(&a.title, 80)));
                o.insert("flags".into(), json!(summary_flags(a)));
                o.insert("date".into(), json!(short_date(a.published_at.as_deref())));
                for f in extra {
                    let (k, v) = match f {
                        ExtraField::Author => ("author", json!(a.author)),
                        ExtraField::Url => ("url", json!(a.url)),
                        ExtraField::Snippet => {
                            ("snippet", json!(a.snippet.as_deref().map(|s| cap(s, 120))))
                        }
                        ExtraField::Type => ("type", json!(a.source_type)),
                        ExtraField::FeedId => ("feed_id", json!(a.feed_id)),
                        ExtraField::Published => ("published", json!(a.published_at)),
                    };
                    o.insert(k.into(), v);
                }
                Value::Object(o)
            })
            .collect(),
    )
}

fn feed_rows(feeds: &[&papr_core::models::Feed]) -> Value {
    Value::Array(
        feeds
            .iter()
            .map(|f| {
                json!({
                    "id": f.id,
                    "title": cap(&f.title, 40),
                    "unread": f.unread_count,
                    "type": f.source_type,
                })
            })
            .collect(),
    )
}

fn summary_flags(a: &papr_core::models::ArticleSummary) -> String {
    let mut v = vec![if a.is_read { "read" } else { "unread" }];
    if a.is_starred {
        v.push("star");
    }
    if a.read_later {
        v.push("later");
    }
    v.join(".")
}

fn detail_flags(a: &papr_core::models::ArticleDetail) -> String {
    let mut v = vec![if a.is_read { "read" } else { "unread" }];
    if a.is_starred {
        v.push("star");
    }
    if a.read_later {
        v.push("later");
    }
    v.join(".")
}

/// Map list/read filter flags to a `(query, unread_only)` pair.
fn resolve_query(args: &ListArgs) -> (ArticleQuery, bool) {
    let query = if let Some(f) = args.feed {
        ArticleQuery::Feed(f)
    } else if let Some(f) = args.folder {
        ArticleQuery::Folder(f)
    } else if let Some(t) = args.tag {
        ArticleQuery::Tag(t)
    } else if let Some(t) = args.topic {
        ArticleQuery::Topic(t)
    } else if args.starred {
        ArticleQuery::Starred
    } else if args.later {
        ArticleQuery::ReadLater
    } else {
        ArticleQuery::All
    };
    // Starred / read-later views show regardless of read state; everything else
    // defaults to unread unless --all is given.
    let unread_only = !args.all && !args.starred && !args.later;
    (query, unread_only)
}

fn scope_label(query: &ArticleQuery, unread_only: bool) -> String {
    let base = match query {
        ArticleQuery::Starred => "starred",
        ArticleQuery::ReadLater => "read-later",
        ArticleQuery::Feed(_) => "in feed",
        ArticleQuery::Folder(_) => "in folder",
        ArticleQuery::Tag(_) => "tagged",
        ArticleQuery::Topic(_) => "in topic",
        _ => "articles",
    };
    if unread_only {
        format!("unread {base}").replace("unread articles", "unread")
    } else {
        base.to_string()
    }
}

/// A count(*) mirroring a list query + the unread filter, so the list header can
/// state a definitive total instead of forcing the agent to paginate to find out.
fn count_articles(
    conn: &Connection,
    query: &ArticleQuery,
    unread_only: bool,
) -> papr_core::error::AppResult<i64> {
    let unread = if unread_only { " AND is_read = 0" } else { "" };
    let (sql, param): (String, Option<i64>) = match query {
        ArticleQuery::All | ArticleQuery::Unread => (
            format!("SELECT count(*) FROM articles WHERE 1=1{unread}"),
            None,
        ),
        ArticleQuery::Starred => (
            format!("SELECT count(*) FROM articles WHERE is_starred = 1{unread}"),
            None,
        ),
        ArticleQuery::ReadLater => (
            format!("SELECT count(*) FROM articles WHERE read_later = 1{unread}"),
            None,
        ),
        ArticleQuery::Feed(id) => (
            format!("SELECT count(*) FROM articles WHERE feed_id = ?1{unread}"),
            Some(*id),
        ),
        ArticleQuery::Folder(id) => (
            format!(
                "SELECT count(*) FROM articles WHERE feed_id IN \
                 (SELECT id FROM feeds WHERE folder_id IN ({})){unread}",
                db::FOLDER_SUBTREE_SQL
            ),
            Some(*id),
        ),
        ArticleQuery::Tag(id) => (
            format!(
                "SELECT count(*) FROM articles WHERE id IN \
                 (SELECT article_id FROM article_tags WHERE tag_id = ?1){unread}"
            ),
            Some(*id),
        ),
        ArticleQuery::Topic(id) => (
            format!(
                "SELECT count(*) FROM articles WHERE id IN \
                 (SELECT article_id FROM topic_articles WHERE topic_id = ?1){unread}"
            ),
            Some(*id),
        ),
        ArticleQuery::AiDedup => (
            format!("SELECT count(*) FROM articles WHERE article_kind = 'ai_merged'{unread}"),
            None,
        ),
    };
    let count = match param {
        Some(p) => conn.query_row(&sql, [p], |r| r.get::<_, i64>(0))?,
        None => conn.query_row(&sql, [], |r| r.get::<_, i64>(0))?,
    };
    Ok(count)
}

/// Reproduce the active filter flags so a pagination hint carries them forward.
fn replay_filters(args: &ListArgs) -> String {
    let mut parts = Vec::new();
    if let Some(f) = args.feed {
        parts.push(format!("--feed {f}"));
    }
    if let Some(f) = args.folder {
        parts.push(format!("--folder {f}"));
    }
    if let Some(t) = args.tag {
        parts.push(format!("--tag {t}"));
    }
    if let Some(t) = args.topic {
        parts.push(format!("--topic {t}"));
    }
    if args.starred {
        parts.push("--starred".into());
    }
    if args.later {
        parts.push("--later".into());
    }
    if args.all {
        parts.push("--all".into());
    }
    if args.triage != "all" {
        parts.push(format!("--triage {}", args.triage));
    }
    parts.join(" ")
}

/// Truncate on a char boundary, returning `(shown, total_chars, was_truncated)`.
fn truncate(text: &str, budget: usize) -> (String, usize, bool) {
    let total = text.chars().count();
    if total <= budget {
        return (text.to_string(), total, false);
    }
    let shown: String = text.chars().take(budget).collect();
    (shown, total, true)
}

/// Cap a single-line cell, appending an ellipsis when shortened.
fn cap(s: &str, n: usize) -> String {
    let one_line = s.replace(['\n', '\r'], " ");
    if one_line.chars().count() <= n {
        return one_line;
    }
    let mut t: String = one_line.chars().take(n.saturating_sub(1)).collect();
    t.push('…');
    t
}

fn short_date(published: Option<&str>) -> String {
    match published {
        Some(s) if s.len() >= 10 => s[..10].to_string(),
        Some(s) => s.to_string(),
        None => "-".to_string(),
    }
}

// ───────────────────────────── infrastructure ─────────────────────────────

fn http_client() -> Result<reqwest::Client, AxiError> {
    use std::time::Duration;
    reqwest::Client::builder()
        // The same browser UA the desktop feed client sends (`fetch::USER_AGENT`):
        // feed hosts gate automated clients on the UA alone — feed.xyzfm.space's
        // Tengine edge denies product-name UAs outright — so the CLI's own
        // product string would fail where the app succeeds.
        .user_agent(fetch::USER_AGENT)
        // rustls for the same TLS-reachability reasons as the feed client (see
        // `fetch::build_client_inner`): hosts that drop or reject the platform
        // TLS stack's handshake.
        .use_rustls_tls()
        // Bound network waits so a stalled connection or unresponsive server
        // can't hang the CLI forever. The total budget stays generous for a slow
        // feed or article fetch while still failing eventually.
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| AxiError::runtime(format!("http client: {e}")))
}

fn open_ro(path: &Path) -> Result<Connection, AxiError> {
    ensure_db(path)?;
    db::open_reader(path).map_err(db_err)
}

fn open_rw(path: &Path) -> Result<Connection, AxiError> {
    ensure_db(path)?;
    db::open(path).map_err(db_err)
}

/// Whether a schema-v28 table exists. `open_ro` never migrates, so a reader may
/// be pointed at a database written by an older release.
fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n != 0)
    .unwrap_or(false)
}

fn ensure_db(path: &Path) -> Result<(), AxiError> {
    if path.exists() {
        return Ok(());
    }
    Err(AxiError::runtime_help(
        format!(
            "no Papr database at {}",
            collapse_home(&path.display().to_string())
        ),
        vec![
            "Install and launch Papr to create it, or".into(),
            "Run any papr command with `--db <path>` / set PAPR_DB to point at one".into(),
        ],
    ))
}

fn db_path(cli: &Cli) -> Result<PathBuf, AxiError> {
    if let Some(p) = &cli.db {
        return Ok(p.clone());
    }
    Ok(app_data_dir()?.join(APP_IDENTIFIER).join("papr.db"))
}

/// The platform application-data directory Tauri stores the DB under.
fn app_data_dir() -> Result<PathBuf, AxiError> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| home_err())?;
        Ok(PathBuf::from(home).join("Library/Application Support"))
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var("APPDATA").map_err(|_| home_err())?;
        Ok(PathBuf::from(appdata))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(x) = std::env::var("XDG_DATA_HOME") {
            if !x.is_empty() {
                return Ok(PathBuf::from(x));
            }
        }
        let home = std::env::var("HOME").map_err(|_| home_err())?;
        Ok(PathBuf::from(home).join(".local/share"))
    }
}

fn home_err() -> AxiError {
    AxiError::runtime_help(
        "could not resolve the home directory",
        vec!["Set PAPR_DB or pass --db <path> to the database".into()],
    )
}

fn current_exe_path() -> String {
    std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "papr".into())
}

/// Collapse the user's home prefix to `~` for compact, portable display.
fn collapse_home(p: &str) -> String {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            if let Some(rest) = p.strip_prefix(&home) {
                return format!("~{rest}");
            }
        }
    }
    p.to_string()
}

// ───────────────────────────── errors ─────────────────────────────

/// A structured, agent-readable error. Rendered to **stdout** in TOON (same
/// channel as success) so the agent can read and act on it; exit code conveys
/// the class (1 = runtime, 2 = usage).
struct AxiError {
    message: String,
    help: Vec<String>,
    usage: bool,
}

impl AxiError {
    fn runtime(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            help: Vec::new(),
            usage: false,
        }
    }
    fn runtime_help(message: impl Into<String>, help: Vec<String>) -> Self {
        Self {
            message: message.into(),
            help,
            usage: false,
        }
    }
    fn usage(message: impl Into<String>, help: Vec<String>) -> Self {
        Self {
            message: message.into(),
            help,
            usage: true,
        }
    }
    fn exit_code(&self) -> ExitCode {
        if self.usage {
            ExitCode::from(2)
        } else {
            ExitCode::FAILURE
        }
    }
}

/// Translate a database/core error into a runtime AxiError, discarding noisy
/// internals — the agent gets actionable meaning, not a stack trace.
fn db_err(e: papr_core::error::AppError) -> AxiError {
    AxiError::runtime(format!("{e}"))
}

/// Translate a network-facing core error into a clean, actionable message,
/// `context` describing the operation. Raw `reqwest` failures (which embed the
/// internal endpoint URL and a verbose chain) collapse to a short phrase, so no
/// dependency name or internal path leaks into the agent's output.
fn clean_err(context: &str, e: papr_core::error::AppError) -> AxiError {
    use papr_core::error::AppError;
    let detail = match &e {
        AppError::Http(h) => {
            if h.is_timeout() {
                "the request timed out".to_string()
            } else if h.is_connect() {
                "could not reach the server".to_string()
            } else if let Some(s) = h.status() {
                format!("the server returned HTTP {}", s.as_u16())
            } else {
                "the network request failed".to_string()
            }
        }
        // Our own typed errors (coded, parse, db) are already clean.
        other => other.to_string(),
    };
    AxiError::runtime(format!("{context}: {detail}"))
}

fn render_error(e: &AxiError) -> String {
    let mut d = Doc::new();
    d.set("error", e.message.clone());
    d.help(e.help.clone());
    d.into_toon()
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn folder_commands_accept_optional_parent_and_paths_escape_separators() {
        let cli = Cli::try_parse_from(["papr", "folder", "create", "A", "--parent", "4"]).unwrap();
        assert!(matches!(
            cli.cmd,
            Some(Cmd::Folder {
                cmd: FolderCmd::Create {
                    parent: Some(4),
                    ..
                }
            })
        ));
        let cli = Cli::try_parse_from(["papr", "folder", "move", "5", "--parent", "4"]).unwrap();
        assert!(matches!(
            cli.cmd,
            Some(Cmd::Folder {
                cmd: FolderCmd::Move {
                    id: 5,
                    parent: Some(4)
                }
            })
        ));
        let cli = Cli::try_parse_from(["papr", "folder", "move", "5"]).unwrap();
        assert!(matches!(
            cli.cmd,
            Some(Cmd::Folder {
                cmd: FolderCmd::Move {
                    id: 5,
                    parent: None
                }
            })
        ));
        assert_eq!(display_folder_path(&["A".into(), "B".into()]), "A/B");
        assert_eq!(display_folder_path(&["A/B".into()]), r"A\/B");
    }

    /// CI guard against the installable skill drifting from the actual CLI
    /// surface: every command must be documented as a `papr <name>` example, and
    /// every `papr <name>` the doc references must be a real command (so a
    /// removed command left behind in the skill fails the build).
    #[test]
    fn skill_doc_matches_cli_commands() {
        let names: std::collections::HashSet<String> = Cli::command()
            .get_subcommands()
            .map(|c| c.get_name().to_string())
            .collect();
        let skill = include_str!("../../../skills/papr-rss/SKILL.md");

        // Forward: every subcommand appears as a `papr <name>` invocation.
        for n in &names {
            assert!(
                skill.contains(&format!("papr {n}")),
                "SKILL.md has no `papr {n}` example — command is undocumented"
            );
        }
        // Reverse: every `papr <token>` the doc shows is a real command.
        for span in skill.split("papr ").skip(1) {
            let token: String = span
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect();
            // Skip bare `papr` (the home view) and any `papr --flag` usage.
            if token.is_empty() || token.starts_with('-') {
                continue;
            }
            assert!(
                names.contains(&token),
                "SKILL.md references `papr {token}`, which is not a CLI command"
            );
        }
    }
}
