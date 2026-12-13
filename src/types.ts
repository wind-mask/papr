// Type mirrors of the Rust domain model (see src-tauri/src/models.rs).

export type SourceType =
  | "rss"
  | "youtube"
  | "podcast"
  | "mastodon"
  | "bluesky"
  | "reddit"
  | "newsletter"
  /** An X (Twitter) user timeline served by the built-in X parser. */
  | "x"
  /** A Xiaohongshu (RED) blogger profile served by the built-in
   *  Xiaohongshu parser. */
  | "xiaohongshu"
  /** A Kuaishou creator profile served by the built-in Kuaishou parser. */
  | "kuaishou"
  /** An RSSHub route executed by the bundled local engine. */
  | "rsshub"
  /** The hidden per-folder / global virtual source that holds AI-deduplicated
   *  merged articles (never listed in the sidebar or refreshed). */
  | "ai_dedup";

/** ── RSSHub route marketplace (mirrors rsshub::catalog + db) ──────────
 *  The wire shape of the bundled catalog snapshot: one entry per namespace,
 *  routes keyed by their canonical full path (`/bilibili/user/video/:id`). */
export interface RsshubConfigItem {
  name: string;
  optional: boolean;
  description?: string | null;
}
/** `false` (nothing required) or the list of required env vars. */
export type RsshubRequireConfig = false | RsshubConfigItem[];
export interface RsshubRouteFeatures {
  requireConfig: RsshubRequireConfig;
  requirePuppeteer: boolean;
  antiCrawler: boolean;
  supportBT: boolean;
  supportPodcast: boolean;
  supportScihub: boolean;
}
export interface RsshubRoute {
  path: string;
  name: string;
  example?: string | null;
  parameters?: Record<string, string> | null;
  description?: string | null;
  features: RsshubRouteFeatures;
}
export interface RsshubNamespace {
  name: string;
  url?: string | null;
  description?: string | null;
  categories: string[];
  heat: number;
  routes: Record<string, RsshubRoute>;
}
export interface RsshubCatalog {
  generatedAt: string;
  namespaces: Record<string, RsshubNamespace>;
}
/** One installed route (mirrors db::RsshubRouteRow). `routePath` is the
 *  template; subscriptions instantiate it with concrete values. */
export interface RsshubRouteRow {
  routePath: string;
  enabled: boolean;
  /** JSON object of string environment variables. */
  envJson: string;
  installedAt: string;
}
/** What engine_status reports (mirrors rsshub::engine::EngineStatus). */
export interface RsshubEngineTool {
  name: string;
  version: string;
  path: string;
  bundled: boolean;
}
export interface RsshubEngineInfo {
  installer?: RsshubEngineTool | null;
  version: string;
  /** "standard" or "browser" (with patchright Chromium installed). */
  flavor: string;
  rsshubVersion: string;
  bunVersion: string;
  installedAt: string;
}
export interface RsshubEngineStatus {
  installed: boolean;
  running: boolean;
  port: number | null;
  info: RsshubEngineInfo | null;
  runtime: RsshubEngineTool | null;
  browser: RsshubEngineTool | null;
}
export interface RsshubEngineUpdateInfo {
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
}

/** A configured email-newsletter source (mirrors commands::NewsletterSource). */
export interface NewsletterSource {
  feedId: number;
  title: string;
  host: string;
  port: number;
  username: string;
  folder: string;
}

/** Payload for add_newsletter_source (mirrors commands::NewsletterInput). */
export interface NewsletterInput {
  title: string | null;
  host: string;
  port: number;
  username: string;
  password: string;
  folder: string;
}

/** Result of the settings "test connection" probe for one parser. */
export interface ParserTestResult {
  articleCount: number;
}

/** A feed-discovery result (mirrors discovery::DiscoveryResult). */
export interface DiscoveryResult {
  title: string;
  feedUrl: string;
  siteUrl: string | null;
  category: string | null;
  description: string | null;
  /** true → curated directory entry, false → live page scrape. */
  fromDirectory: boolean;
}

/** One feed of a Folo list, as the import preview renders it (mirrors
 * commands::FoloPreviewFeed). */
export interface FoloPreviewFeed {
  /** The URL an import would store — possibly rewritten to the native X
   * parser's form, else Folo's original. */
  url: string;
  title: string;
  /** true → the URL was rewritten to the native X parser's form. */
  mapped: boolean;
  /** true → no papr equivalent; an import skips this feed. */
  unsupported: boolean;
}

/** A Folo shared list fetched for preview (mirrors commands::FoloListPreview).
 * Anonymous requests embed only the list's first few feeds — `truncated`
 * says when Folo's backend cap hid part of it. */
export interface FoloListPreview {
  listId: string;
  title: string;
  description: string | null;
  image: string | null;
  ownerName: string | null;
  subscriptionCount: number;
  /** Total feeds in the list per Folo's own counter. */
  feedCount: number;
  /** How many of the embedded feeds an import would take. */
  importable: number;
  /** How many embedded feeds have no papr equivalent. */
  unsupported: number;
  truncated: boolean;
  feeds: FoloPreviewFeed[];
}

/** Result of importing a Folo list (mirrors commands::FoloImportReport). */
export interface FoloImportReport {
  listTitle: string;
  imported: number;
  skipped: number;
  unsupported: number;
  /** The list's total size when Folo only embedded part of it, null when
   * everything arrived. */
  truncatedTotal: number | null;
}

export interface Folder {
  id: number;
  name: string;
  position: number;
  parentId: number | null;
  /** Computed by `list_folders` in SQL across the whole subtree —
   *  including the hidden `ai_dedup` virtual sources, whose unread merged
   *  articles would otherwise vanish from the sidebar badge. Optional for
   *  backward compatibility with cached fixtures. */
  unreadCount?: number;
}

export interface Feed {
  id: number;
  feedUrl: string;
  siteUrl: string | null;
  title: string;
  description: string | null;
  faviconUrl: string | null;
  folderId: number | null;
  sourceType: SourceType;
  lastFetchedAt: string | null;
  fetchError: string | null;
  unreadCount: number;
  /** Per-feed refresh interval in minutes. `null` follows the global
   *  setting; the `525600` sentinel means "never". */
  refreshIntervalMin: number | null;
  /** When true, opening an article from this feed auto-translates it into the
   *  configured target language. Defaults to false (show the original). */
  autoTranslate: boolean;
  /** How articles from this feed open: reader view, auto-extracted full text,
   *  or the embedded web view of the original page. `null` follows the default
   *  behaviour (reader view, honouring the global auto-extract preference). */
  openMode: "reader" | "extracted" | "web" | null;
}

export interface Enclosure {
  url: string;
  mimeType: string | null;
  length: number | null;
}

export interface Tag {
  id: number;
  name: string;
  color: string;
  position: number;
  articleCount: number;
}

export type RuleField = "title" | "author" | "content" | "any" | "url";
export type RuleOperator =
  | "contains"
  | "not_contains"
  | "eq"
  | "not_eq"
  | "regex";
/** What a rule does when it fires. Ingestion-time actions act once as the
 *  article lands (`skip` / `read` / `star` / `rewrite`); open-time actions are
 *  reader behaviours resolved when a matching article is opened — see
 *  RULE_OPEN_ACTIONS below. */
export type RuleAction =
  | "skip"
  | "read"
  | "star"
  | "rewrite"
  | "translate"
  | "summarize"
  | "fulltext"
  | "open_original";

/** The open-time subset of RULE_ACTIONS: resolved per article by the
 *  rule_actions_for_article command as the reader opens it, so editing a rule
 *  affects every matching article (old or new) with no backfill. */
export type RuleOpenAction = "translate" | "summarize" | "fulltext" | "open_original";
export const RULE_OPEN_ACTIONS: RuleOpenAction[] = [
  "translate",
  "summarize",
  "fulltext",
  "open_original",
];

/** Runtime mirrors of models.rs's RULE_* constants — the Select options for
 *  the rule editor are built from these so the two sides stay in lockstep. */
export const RULE_FIELDS: RuleField[] = [
  "title",
  "author",
  "content",
  "any",
  "url",
];
export const RULE_OPERATORS: RuleOperator[] = [
  "contains",
  "not_contains",
  "eq",
  "not_eq",
  "regex",
];
export const RULE_ACTIONS: RuleAction[] = [
  "skip",
  "read",
  "star",
  "rewrite",
  "translate",
  "summarize",
  "fulltext",
  "open_original",
];

/** One When-condition: `value` tested against one `field` with one `operator`.
 *  Mirrors models::RuleCondition. */
export interface RuleCondition {
  field: RuleField;
  operator: RuleOperator;
  value: string;
}

/** A literal from→to replacement applied by a `rewrite` rule. */
export interface RuleRewrite {
  from: string;
  to: string;
}

/** Dry-run result for a draft filter rule (see preview_rule command). */
export interface RulePreview {
  count: number;
  samples: string[];
}

export interface Rule {
  id: number;
  name: string;
  enabled: boolean;
  feedId: number | null;
  /** When-document: conditions are ANDed within a group, groups ORed across —
   *  the rule fires when every condition of any one group matches. */
  conditions: RuleCondition[][];
  action: RuleAction;
  /** Literal replacements, only used when `action` is "rewrite". */
  rewrites: RuleRewrite[];
  position: number;
}

export interface ArticlePreviewTranslation {
  articleId: number;
  title: string;
  snippet: string;
  lang: string;
  engine: string;
}

export interface ArticleSummary {
  id: number;
  feedId: number;
  feedTitle: string;
  sourceType: SourceType;
  title: string;
  author: string | null;
  snippet: string | null;
  imageUrl: string | null;
  url: string | null;
  publishedAt: string | null;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  /** `"standard"` (ingested) or `"ai_merged"` (AI dedup synthesis). */
  articleKind: "standard" | "ai_merged";
  /** Number of source articles merged into this item (0 for standard ones). */
  mergedSourceCount: number;
  /** AI triage metadata, or null when the article has not been triaged. */
  triage?: ArticleTriageMeta | null;
}

/** One original article merged into an AI-deduplicated digest (mirrors
 *  models::MergedSourceRef). `articleId` is null when the original was later
 *  deleted or unsubscribed — the snapshot fields still render, and the
 *  `url` fallback opens it externally. */
export interface MergedSourceRef {
  position: number;
  articleId: number | null;
  title: string;
  feedTitle: string;
  url: string | null;
  publishedAt: string | null;
}

export interface ArticleDetail {
  id: number;
  feedId: number;
  feedTitle: string;
  sourceType: SourceType;
  title: string;
  author: string | null;
  url: string | null;
  contentHtml: string | null;
  extractedHtml: string | null;
  imageUrl: string | null;
  publishedAt: string | null;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  aiSummary: string | null;
  /** Cached translated body HTML, if a translation has been generated. */
  translatedHtml: string | null;
  /** The target language code the cached translation was produced for. */
  translatedLang: string | null;
  /** Cached translated title, produced by the same translation run as
   *  `translatedHtml`. `null` on rows cached before title translation. */
  translatedTitle: string | null;
  enclosures: Enclosure[];
  tags: Tag[];
  /** `"standard"` or `"ai_merged"`. */
  articleKind: "standard" | "ai_merged";
  /** Non-empty when `articleKind === "ai_merged"`. */
  mergedSources: MergedSourceRef[];
  /** AI triage metadata, or null when the article has not been triaged. */
  triage?: ArticleTriageMeta | null;
}

export interface SmartCounts {
  unread: number;
  starred: number;
  readLater: number;
  aiDedup: number;
}

/** A user highlight / annotation (mirrors models::Highlight). */
export interface Highlight {
  id: number;
  articleId: number;
  quote: string;
  prefix: string;
  suffix: string;
  textOffset: number;
  color: string;
  note: string;
  createdAt: string;
}

export type ArticleSort = "newest" | "oldest" | "triageDesc" | "triageAsc";

/** The list filter pill. `all` folds low-score rows into the drawer. */
export type TriageFilter = "all" | "pick" | "untriaged" | "low";

export interface ArticleTriageMeta {
  /** "high" | "normal" | "low" | "rescued" | "failed" */
  status: string;
  baseScore: number | null;
  interestDelta: number;
  finalScore: number | null;
  aiTags: string[];
  reason: string;
  userRescued: boolean;
}

export interface TriagePreferences {
  prompt: string;
  folderPrompts: Record<string, string>;
  semantic: boolean;
  similarity: number;
  aliases: string;
  learnStars: boolean;
  learnTags: boolean;
  learnHighlights: boolean;
  learnRescues: boolean;
  learnDismissals: boolean;
  useLearned: boolean;
  halfLifeDays: number;
  strength: number;
}

export interface TriagePreferencesView {
  config: TriagePreferences;
  defaultPrompt: string;
  artPrompt: string;
  localVectors: boolean;
}

export interface InterestSignal {
  tagNorm: string;
  tagDisplay: string;
  weight: number;
  /** "learned" | "manual" */
  source: string;
  hitCount: number;
  updatedAt: string;
}

export interface TriageBreakdown {
  total: number;
  scored: number;
  pending: number;
  failed: number;
}

export interface TriageCounts {
  read: TriageBreakdown;
  unread: TriageBreakdown;
  allVisible: number;
  pick: number;
  untriaged: number;
  lowReview: number;
  failed: number;
}

export interface TriageRequest {
  query: ArticleQuery;
  unreadOnly: boolean;
  mode: "batch" | "retry" | "all";
  limit?: number;
}

export interface TriageProgress {
  total: number;
  done: number;
  high: number;
  low: number;
  failed: number;
  cancelled: boolean;
  budgetPaused: boolean;
  imagesSent: number;
  textFallback: boolean;
}

// Mirrors the adjacently-tagged Rust `ArticleQuery` enum.
export type ArticleQuery =
  | { kind: "all" }
  | { kind: "unread" }
  | { kind: "starred" }
  | { kind: "readLater" }
  | { kind: "aiDedup" }
  | { kind: "feed"; value: number }
  | { kind: "folder"; value: number }
  | { kind: "tag"; value: number }
  | { kind: "topic"; value: number };

export type AiEvent =
  | { type: "delta"; data: string }
  | { type: "toolCall"; data: { id: string; name: string; args: string } }
  | { type: "toolResult"; data: { id: string; name: string; summary: string } }
  | { type: "done" }
  | { type: "error"; data: string };

export type AiContextRef =
  | { kind: "article"; articleId: number; title: string }
  | { kind: "selection"; articleId: number; title: string; quote: string }
  | { kind: "feed"; feedId: number; title: string }
  | { kind: "folder"; folderId: number; name: string }
  | { kind: "tag"; tagId: number; name: string }
  | { kind: "view"; query: ArticleQuery; label: string }
  | { kind: "topic"; topicId: number; name: string }
  | { kind: "briefing"; briefingId: number; title: string; content: string };

export interface AiToolTrace {
  id: string;
  name: string;
  args: string;
  summary?: string;
}

export interface AiChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiChatMessageRow {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  contextsJson: string | null;
  toolsJson: string | null;
  createdAt: string;
}

export interface AiBriefing {
  id: number;
  title: string;
  scopeLabel: string;
  days: number;
  articleCount: number;
  content: string;
  createdAt: string;
}

/** Batch-level translation progress (mirrors commands::TranslateEvent). */
export type TranslateEvent =
  | { type: "start"; data: { total: number } }
  | { type: "title"; data: { title: string } }
  | { type: "batch"; data: { html: string; done: number } }
  | { type: "done"; data: { html: string } }
  | { type: "discarded" };

export type RefreshProgress =
  | { event: "started"; data: { total: number } }
  | {
      event: "feedDone";
      data: { feedId: number; newArticles: number; error: string | null };
    }
  | { event: "finished"; data: { newArticles: number } };

/** Live progress events streamed from `ai_dedup_articles` over an IPC Channel
 *  (mirrors models::DedupEvent — `tag = "type"`, `content = "data"`, camelCase
 *  field names). `index` is strictly 1-based (`1..=total`). */
export type DedupEvent =
  | { type: "scanning"; data: { runId: string; candidateCount: number } }
  | { type: "clustersFound"; data: { runId: string; clusterCount: number; totalSources: number } }
  | { type: "clusterStarted"; data: { runId: string; index: number; total: number; topic: string } }
  | {
      type: "clusterMerged";
      data: {
        runId: string;
        index: number;
        total: number;
        mergedArticleId: number;
        title: string;
        sourceArticleIds: number[];
      };
    }
  | { type: "clusterFailed"; data: { runId: string; index: number; total: number; topic: string; error: string } }
  | {
      type: "done";
      data: {
        runId: string;
        candidateCount: number;
        mergedCount: number;
        sourceCount: number;
        failedCount: number;
        cancelled: boolean;
        firstMergedArticleId: number | null;
      };
    };

/** Result of the undo commands (mirrors models::UndoDedupResult). */
export interface UndoDedupResult {
  removedMergedCount: number;
  restoredArticleIds: number[];
}

// ── AI routing, budget & usage (mirrors models::{AiSlotConfig, AiRoutingConfigDto, …}) ──

export type AiProvider = "anthropic" | "openai" | "deepseek" | "ollama";
export type AiTier = "fast" | "strong";
export type AiTaskKind =
  | "summary"
  | "translate"
  | "triage"
  | "dedup_cluster"
  | "dedup_merge"
  | "chat"
  | "briefing"
  | "topic_synthesize"
  | "compile_note";

export interface AiSlotConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl: string;
  contextTokens: number;
  maxOutputTokens: number;
}

export interface AiRoutingConfig {
  strong: AiSlotConfig;
  fastEnabled: boolean;
  fast: AiSlotConfig;
  taskRoutes: Partial<Record<AiTaskKind, AiTier>>;
  monthlyLimitUsd: number;
  warnPct: number;
  exceededPolicy: "block" | "fallback_local";
}

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  parameterSize?: string | null;
  family?: string | null;
}

export interface AiUsageByTask {
  taskKind: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  localCount: number;
}

export interface AiUsageSummary {
  periodLabel: string;
  totalRequests: number;
  localRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cloudEstimatedUsd: number;
  monthlyLimitUsd: number;
  warnPct: number;
  exceededPolicy: "block" | "fallback_local";
  byTask: AiUsageByTask[];
}

export interface BudgetStatus {
  state: "ok" | "warning" | "exceeded_fallback" | "exceeded_blocked";
  usedUsd: number;
  limitUsd: number;
  pct: number;
  fallbackModel?: string | null;
}

export type SearchMode = "hybrid" | "exact" | "semantic";

export interface HybridSearchHit {
  article: ArticleSummary;
  matchSource: "both" | "lexical" | "semantic";
  similarityPct?: number | null;
  score: number;
}

export interface RelatedArticle {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  publishedAt?: string | null;
  isRead: boolean;
  isStarred: boolean;
  similarityPct: number;
}

export interface EmbeddingIndexStatus {
  engine: "builtin" | "ollama" | "disabled";
  modelId: string;
  /** False on builds/platforms without the ONNX runtime. */
  builtinSupported: boolean;
  modelReady: boolean;
  downloading: boolean;
  downloadPct: number;
  indexedCount: number;
  totalEligible: number;
  paused: boolean;
  lastError?: string | null;
}

// ────────────────────── topic swimlanes (PR-04) ──────────────────────

export type TopicColor =
  | "clay"
  | "amber"
  | "pine"
  | "teal"
  | "indigo"
  | "violet"
  | "rose"
  | "slate";

export interface Topic {
  id: number;
  name: string;
  description: string;
  color: TopicColor;
  /** Normalized lowercase tag norms. */
  seedTags: string[];
  mutedTags: string[];
  threshold: number;
  pinned: boolean;
  position: number;
  articleCount: number;
  unreadCount: number;
  milestoneCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TopicInput {
  name: string;
  description: string;
  color: TopicColor;
  seedTags: string[];
  mutedTags: string[];
  threshold: number;
  pinned: boolean;
}



/** One existing AI tag offered when picking a lane's seed tags. */
export interface TagSuggestion {
  tagNorm: string;
  tagDisplay: string;
  articleCount: number;
  /** `YYYY-MM-DDTHH:MM:SSZ` (UTC), empty when the article has no date. */
  lastUsedAt: string;
  /** Articles carrying this tag together with an already-picked tag. */
  coOccurringCount: number;
}

export interface TopicHealthTag {
  tagNorm: string;
  tagDisplay: string;
  hitCount: number;
  vectorOnlyCount: number;
  avgScore: number;
  role: "seed" | "organic" | "suspect_noise";
  broad: boolean;
}

export interface TopicHealthReport {
  topicId: number;
  totalMatches: number;
  tagMatches: number;
  vectorOnlyMatches: number;
  milestoneCount: number;
  hasVectorEngine: boolean;
  topTags: TopicHealthTag[];
  mutedTags: string[];
}

export interface TopicMilestone {
  id: number;
  topicId: number;
  articleId: number;
  note: string;
  pinnedAt: string;
}

export interface TopicTimelineItem {
  article: ArticleSummary;
  matchScore: number;
  matchSource: "tag" | "vector" | "both";
  matchedTag: string | null;
  milestone: TopicMilestone | null;
}

export interface TopicTimelineDay {
  date: string;
  items: TopicTimelineItem[];
}

/** One AI tag on a matched article, flagged when it is a lane seed tag. */
export interface TopicEvidenceTag {
  tagNorm: string;
  tagDisplay: string;
  isSeed: boolean;
}

/** One row of the topic detail list (mirrors models::TopicArticleRow). */
export interface TopicArticleRow {
  article: ArticleSummary;
  matchScore: number;
  matchSource: "tag" | "vector" | "both" | "milestone";
  matchedTag: string | null;
  /** Seed tags first, then the article's other AI tags. */
  evidenceTags: TopicEvidenceTag[];
  isMilestone: boolean;
  inBriefing: boolean;
}

export interface TopicDetailStats {
  total: number;
  tagMatched: number;
  vectorOnly: number;
  weak: number;
  unread: number;
  milestones: number;
  inBriefing: number;
  notInBriefing: number;
}

export interface TopicArticlePage {
  items: TopicArticleRow[];
  stats: TopicDetailStats;
  /** Rows matching the active filters, before paging. */
  totalFiltered: number;
}

export type TopicEvidenceFilter = "all" | "tag" | "weak" | "unread";
export type TopicBriefingFilter = "all" | "in_briefing" | "not_in_briefing";
export type TopicArticleSort = "score" | ArticleSort;

export interface TopicPreviewResult {
  totalMatches: number;
  tagMatches: number;
  vectorOnlyMatches: number;
  hasVectorEngine: boolean;
  sampleTitles: [number, string, string][];
}

/** A topic an article belongs to (reader chip). */
export interface TopicMatch {
  topicId: number;
  topicName: string;
  color: TopicColor;
  matchScore: number;
  matchSource: "tag" | "vector" | "both";
}
