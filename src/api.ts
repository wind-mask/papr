// Thin typed wrappers over the Tauri command surface (src-tauri/src/commands.rs).

import { invoke, Channel } from "@tauri-apps/api/core";
import { imageBytes, type ImageBytesResponse } from "./lib/imageBytes";
import type {
  AiBriefing,
  AiChatMessageRow,
  AiChatSession,
  AiContextRef,
  AiEvent,
  AiRoutingConfig,
  AiUsageSummary,
  ArticleDetail,
  ArticlePreviewTranslation,
  ArticleQuery,
  ArticleSummary,
  DedupEvent,
  DiscoveryResult,
  EmbeddingIndexStatus,
  Feed,
  FoloImportReport,
  FoloListPreview,
  Folder,
  Highlight,
  HybridSearchHit,
  NewsletterInput,
  NewsletterSource,
  OllamaModelInfo,
  ParserTestResult,
  RefreshProgress,
  RelatedArticle,
  Rule,
  RuleAction,
  RuleCondition,
  RulePreview,
  RuleRewrite,
  RsshubCatalog,
  RsshubEngineInfo,
  RsshubEngineStatus,
  RsshubEngineUpdateInfo,
  RsshubRouteRow,
  SearchMode,
  SmartCounts,
  Tag,
  TranslateEvent,
  UndoDedupResult,
  TriageCounts,
  TriageFilter,
  InterestSignal,
  TagSuggestion,
  TriageRequest,
  TriagePreferences,
  TriagePreferencesView,
  TriageProgress,
  Topic,
  TopicHealthReport,
  TopicInput,
  TopicMatch,
  TopicMilestone,
  TopicPreviewResult,
  TopicTimelineDay,
  TopicArticlePage,
  TopicArticleSort,
  TopicBriefingFilter,
  TopicEvidenceFilter,
} from "./types";

// ── folders ──
export const listFolders = () => invoke<Folder[]>("list_folders");
export const createFolder = (name: string, parentId: number | null = null) =>
  invoke<number>("create_folder", { name, parentId });
export const moveFolder = (id: number, parentId: number | null) =>
  invoke<void>("move_folder", { id, parentId });
export const renameFolder = (id: number, name: string) =>
  invoke<void>("rename_folder", { id, name });
export const deleteFolder = (id: number) =>
  invoke<void>("delete_folder", { id });

// ── images ──
/** Fetch an image's raw bytes via the backend, which walks Referer fallbacks
 *  (none → image origin → article URL) until the host serves it — hotlink
 *  protection demands different Referers on different hosts. Used by the
 *  reader's "Save image" action and to retry images the webview itself failed
 *  to load. `pageUrl` is the embedding article's link. */
export const fetchImage = (url: string, pageUrl?: string | null) =>
  invoke<ImageBytesResponse>("fetch_image", { url, pageUrl: pageUrl ?? null }).then(
    imageBytes,
  );

/** "Save image" via a native save dialog, entirely in Rust (fetch → dialog →
 *  write). Returns whether a file was actually written — false when the user
 *  cancels. Kept in Rust so a large image never round-trips the JSON IPC
 *  channel as a number array. */
export const saveImage = (url: string, pageUrl?: string | null) =>
  invoke<boolean>("save_image", { url, pageUrl: pageUrl ?? null });

// ── feeds ──
export const listFeeds = () => invoke<Feed[]>("list_feeds");
export const addFeed = (url: string, folderId: number | null) =>
  invoke<Feed>("add_feed", { url, folderId });
/**
 * Discover feeds matching a query — curated directory + live page scrape.
 * `lang` is the UI language; the curated directory is scoped to it so the
 * recommendations are in a language the user reads.
 */
export const searchFeedDirectory = (query: string, lang: string) =>
  invoke<DiscoveryResult[]>("search_feed_directory", { query, lang });
export const deleteFeed = (id: number) => invoke<void>("delete_feed", { id });
export const moveFeed = (id: number, folderId: number | null) =>
  invoke<void>("move_feed", { id, folderId });
export const renameFeed = (id: number, title: string) =>
  invoke<void>("rename_feed", { id, title });
/** Re-point a subscription at a new feed URL (the edit-feed dialog). The
 *  backend validates the new address (fetch + parse, like adding a feed)
 *  before writing; the feed keeps its id, articles and per-feed settings. */
export const editFeedUrl = (id: number, url: string) =>
  invoke<Feed>("edit_feed_url", { id, url });
/** Set a feed's refresh interval (minutes). `null` follows the global
 *  setting; `525600` opts the feed out of automatic refresh. */
export const setFeedRefreshInterval = (id: number, minutes: number | null) =>
  invoke<void>("set_feed_refresh_interval", { id, minutes });
/** Toggle a feed's auto-translate flag. When on, opening an article from the
 *  feed translates it into the configured target language straight away. */
export const setFeedAutoTranslate = (id: number, enabled: boolean) =>
  invoke<void>("set_feed_auto_translate", { id, enabled });
/** Set a feed's per-feed open mode. `null` reverts to the default behaviour
 *  (reader view, honouring the global auto-extract preference). */
export const setFeedOpenMode = (
  id: number,
  mode: "reader" | "extracted" | "web" | null,
) => invoke<void>("set_feed_open_mode", { id, mode });

/** Refresh feeds, reporting progress through the supplied callback. With no
 *  `scope` this refreshes every feed; pass `{ feedId }` for a single feed or
 *  `{ folderId }` for every feed in one folder. */
export function refreshFeeds(
  onProgress?: (p: RefreshProgress) => void,
  scope?: { feedId?: number; folderId?: number },
): Promise<number> {
  const channel = new Channel<RefreshProgress>();
  if (onProgress) channel.onmessage = onProgress;
  return invoke<number>("refresh_feeds", {
    onProgress: channel,
    feedId: scope?.feedId ?? null,
    folderId: scope?.folderId ?? null,
  });
}

// ── articles ──
export const listArticles = (
  query: ArticleQuery,
  unreadOnly: boolean,
  search: string | null,
  oldestFirst: boolean,
  limit: number,
  offset: number,
  triageFilter: TriageFilter = "all",
) =>
  invoke<ArticleSummary[]>("list_articles", {
    query,
    unreadOnly,
    search,
    oldestFirst,
    limit,
    offset,
    triageFilter,
  });

// ── AI triage (PR-03) ──
export function triageRunBatch(
  runId: string,
  request: TriageRequest,
  onProgress: (progress: TriageProgress) => void,
): Promise<TriageProgress> {
  const channel = new Channel<TriageProgress>();
  channel.onmessage = onProgress;
  return invoke<TriageProgress>("triage_run_batch", { runId, ...request, onEvent: channel });
}

export const triageCancelRun = (runId: string) =>
  invoke<void>("triage_cancel_run", { runId });

export const triageRunOne = (articleId: number) =>
  invoke<TriageProgress>("triage_run_one", { articleId });

export const triageGetCounts = (query: ArticleQuery, unreadOnly: boolean) =>
  invoke<TriageCounts>("triage_get_counts", { query, unreadOnly });

export const triageListLowReview = (
  query: ArticleQuery,
  unreadOnly: boolean,
  limit = 100,
) => invoke<ArticleSummary[]>("triage_list_low_review", { query, unreadOnly, limit });

export const triageRescueArticle = (articleId: number) =>
  invoke<string[]>("triage_rescue_article", { articleId });

export const triageDismissLowBatch = (articleIds: number[]) =>
  invoke<number>("triage_dismiss_low_batch", { articleIds });

export const triagePreferences = () =>
  invoke<TriagePreferencesView>("triage_preferences");
export const triageSavePreferences = (config: TriagePreferences) =>
  invoke<void>("triage_save_preferences", { config });
export const triageLearnHistory = () =>
  invoke<number>("triage_learn_history");

export const triageListInterestSignals = () =>
  invoke<InterestSignal[]>("triage_list_interest_signals");

export const triageUpsertInterestSignal = (tag: string, weight: number) =>
  invoke<void>("triage_upsert_interest_signal", { tag, weight });

export const triageDeleteInterestSignal = (tagNorm: string) =>
  invoke<void>("triage_delete_interest_signal", { tagNorm });

export const triageClearInterestSignals = (learnedOnly = false) =>
  invoke<void>("triage_clear_interest_signals", { learnedOnly });

/** Hybrid / keyword / semantic search: returns article summaries with the leg
 *  that surfaced each hit, so ⌘K can label it. Empty query → empty list. */
export const searchArticlesHybrid = (
  query: string,
  mode: SearchMode,
  limit = 10,
) => invoke<HybridSearchHit[]>("search_articles_hybrid", { query, mode, limit });

/** Related older articles from cached vectors (empty until the index is warm). */
export const getRelatedArticles = (articleId: number, limit = 5) =>
  invoke<RelatedArticle[]>("get_related_articles", { articleId, limit });

export const embeddingGetStatus = () =>
  invoke<EmbeddingIndexStatus>("embedding_get_status");
export const embeddingDownloadModel = () =>
  invoke<void>("embedding_download_model");
export const embeddingDeleteModel = () => invoke<void>("embedding_delete_model");
export const embeddingSetPaused = (paused: boolean) =>
  invoke<void>("embedding_set_paused", { paused });
export const embeddingRebuildIndex = () =>
  invoke<void>("embedding_rebuild_index");

/** 0-based position of `articleId` in the list these filters produce, or null
 *  when it isn't in that list (filtered out / different feed). Drives paging the
 *  middle pane down to an article opened from search. */
export const articleIndex = (
  query: ArticleQuery,
  unreadOnly: boolean,
  oldestFirst: boolean,
  articleId: number,
  triageFilter: TriageFilter = "all",
) =>
  invoke<number | null>("article_index", {
    query,
    unreadOnly,
    oldestFirst,
    articleId,
    triageFilter,
  });

export const getArticle = (id: number) =>
  invoke<ArticleDetail>("get_article", { id });
export const markRead = (id: number, read: boolean) =>
  invoke<void>("mark_read", { id, read });
export const markStarred = (id: number, starred: boolean) =>
  invoke<void>("mark_starred", { id, starred });
export const markReadLater = (id: number, value: boolean) =>
  invoke<void>("mark_read_later", { id, value });
export const markAllRead = (query: ArticleQuery) =>
  invoke<number>("mark_all_read", { query });
export const smartCounts = () => invoke<SmartCounts>("smart_counts");

// ── full-text extraction ──
export const extractFulltext = (articleId: number) =>
  invoke<string>("extract_fulltext", { articleId });

// ── OPML ──
export const importOpml = (content: string) =>
  invoke<number>("import_opml", { content });
export const exportOpml = () => invoke<string>("export_opml");

// ── Folo lists ──
/** Fetch a Folo shared list for the import tab's preview. `mapTwitter`
 *  mirrors the import checkbox so the preview shows the same rewrite the
 *  import would apply. The stored `folo_token` setting (if any) is applied
 *  backend-side. */
export const fetchFoloList = (url: string, mapTwitter: boolean) =>
  invoke<FoloListPreview>("preview_folo_list", {
    url,
    mapTwitter,
    token: null,
  });
/** Import a Folo shared list's feeds into the chosen folder. */
export const importFoloList = (
  url: string,
  folderId: number | null,
  mapTwitter: boolean,
) =>
  invoke<FoloImportReport>("import_folo_list", {
    url,
    folderId,
    mapTwitter,
    token: null,
  });

// ── AI (streaming over a Channel) ──
export function aiSummarize(
  articleId: number,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_summarize", {
    articleId,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

export function aiAsk(
  question: string,
  onToken: (e: AiEvent) => void,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_ask", { question, onToken: channel });
}

/** One prior turn of the article-chat conversation (`role` is `"user"` or
 *  `"assistant"`); mirrors the backend's `ChatTurn`. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

/** Stream an answer to `question` about one article — the reader's AI-chat
 *  sidebar. `history` carries the conversation so far (oldest first); the
 *  answer streams over `onToken` as `{type:"delta"}` events. */
export function aiArticleChat(
  articleId: number,
  history: ChatTurn[],
  question: string,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_article_chat", {
    articleId,
    history,
    question,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

export function aiDigest(
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_digest", {
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

export function aiGlobalChat(
  runId: string,
  sessionId: string | null,
  contexts: AiContextRef[],
  history: ChatTurn[],
  question: string,
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<void>("ai_global_chat", {
    runId,
    sessionId,
    contexts,
    history,
    question,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
    onToken: channel,
  });
}

export const aiChatAbort = (runId: string) =>
  invoke<void>("ai_chat_abort", { runId });
export const aiChatListSessions = () =>
  invoke<AiChatSession[]>("ai_chat_list_sessions");
export const aiChatCreateSession = (id: string, title?: string) =>
  invoke<AiChatSession>("ai_chat_create_session", { id, title: title ?? null });
export const aiChatRenameSession = (id: string, title: string) =>
  invoke<void>("ai_chat_rename_session", { id, title });
export const aiChatDeleteSession = (id: string) =>
  invoke<void>("ai_chat_delete_session", { id });
export const aiChatGetMessages = (sessionId: string) =>
  invoke<AiChatMessageRow[]>("ai_chat_get_messages", { sessionId });

/** One article handed to the importance scorer — summary fields only. */
export interface AiRateInput {
  id: number;
  title: string;
  feedTitle: string;
  snippet: string;
}
/** One returned importance score (0-10). `null` marks an id the model never
 *  actually scored — the backend still covers every input id exactly once,
 *  and the reader's `?? -1` fallback ranks unrated rows below real scores. */
export interface AiRating {
  id: number;
  score: number | null;
}
/** Score article importance for the reader's empty-state "sort by
 *  importance" quick action. One one-shot completion; the strict-JSON reply
 *  is parsed backend-side so callers get clean typed data. */
export const aiRateArticles = (articles: AiRateInput[], bypassBudgetOnce?: boolean) =>
  invoke<AiRating[]>("ai_rate_articles", { articles, bypassBudgetOnce: bypassBudgetOnce ?? null });

export const aiListBriefings = () =>
  invoke<AiBriefing[]>("ai_list_briefings");
export const aiDeleteBriefing = (id: number) =>
  invoke<void>("ai_delete_briefing", { id });
export function aiGenerateBriefing(
  args: {
    runId: string;
    days: number;
    folderId: number | null;
    feedId: number | null;
    unreadOnly: boolean;
    starredOnly: boolean;
    scopeLabel: string;
  },
  onToken: (e: AiEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<AiBriefing | null> {
  const channel = new Channel<AiEvent>();
  channel.onmessage = onToken;
  return invoke<AiBriefing | null>("ai_generate_briefing", {
    ...args,
    onToken: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

// ── AI dedup & merge (streamed progress over a Channel) ──
/** Merge similar unread articles of `query` into consolidated long-form
 *  digests. Progress streams over `onEvent` (scanning → clustersFound →
 *  clusterStarted/clusterMerged/clusterFailed* → done); the command resolves
 *  when the run finishes. Scoped server-side to the last `windowHours` and
 *  capped at 100 candidates / 8 sources per cluster. */
export function aiDedupArticles(
  args: {
    runId: string;
    query: ArticleQuery;
    windowHours?: number;
    bypassBudgetOnce?: boolean;
  },
  onEvent: (ev: DedupEvent) => void,
): Promise<void> {
  const ch = new Channel<DedupEvent>();
  ch.onmessage = onEvent;
  return invoke("ai_dedup_articles", {
    runId: args.runId,
    query: args.query,
    windowHours: args.windowHours ?? 72,
    bypassBudgetOnce: args.bypassBudgetOnce ?? null,
    onEvent: ch,
  });
}

/** Undo one AI-dedup merge: delete the merged article and restore its original
 *  sources to unread. */
export function dedupUndoMerge(mergedArticleId: number): Promise<UndoDedupResult> {
  return invoke("dedup_undo_merge", { mergedArticleId });
}

/** Undo a whole AI-dedup run: delete every article the run merged and restore
 *  all of their original sources to unread. */
export function dedupUndoRun(runId: string): Promise<UndoDedupResult> {
  return invoke("dedup_undo_run", { runId });
}

/** Translate the article body into `lang` using `engine` (`llm` / `google` /
 *  `deepl` / `bing`). Progress is reported per batch over `onEvent` (start →
 *  batch* → done); the full result is also persisted and returned via the final
 *  `done` event. */
export function aiTranslate(
  articleId: number,
  lang: string,
  engine: string,
  onEvent: (e: TranslateEvent) => void,
  bypassBudgetOnce?: boolean,
): Promise<void> {
  const channel = new Channel<TranslateEvent>();
  channel.onmessage = onEvent;
  return invoke<void>("ai_translate", {
    articleId,
    lang,
    engine,
    onEvent: channel,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });
}

/** Translate only the list preview fields for an article and persist them in the
 *  preview cache. */
export const translateArticlePreview = (
  articleId: number,
  lang: string,
  engine: string,
  bypassBudgetOnce?: boolean,
) =>
  invoke<ArticlePreviewTranslation>("translate_article_preview", {
    articleId,
    lang,
    engine,
    bypassBudgetOnce: bypassBudgetOnce ?? null,
  });

// ── RSSHub route marketplace ──
/** The whole bundled route catalog (slim JSON). Cached for the session —
 *  it is a compile-time snapshot, so it never goes stale. */
export const rsshubMarketplaceCatalog = () =>
  invoke<RsshubCatalog>("rsshub_marketplace_catalog");
export const rsshubRoutesInstalled = () =>
  invoke<RsshubRouteRow[]>("rsshub_routes_installed");
/** Install a route template from the catalog (keeps config on re-install). */
export const rsshubRouteInstall = (path: string) =>
  invoke<void>("rsshub_route_install", { path });
/** Uninstall a route template. Subscriptions stay but stop refreshing. */
export const rsshubRouteUninstall = (path: string) =>
  invoke<void>("rsshub_route_uninstall", { path });
export const rsshubRouteSetEnabled = (path: string, enabled: boolean) =>
  invoke<void>("rsshub_route_set_enabled", { path, enabled });
/** Replace a route's environment variables. */
export const rsshubRouteSetEnv = (path: string, env: Record<string, string>) =>
  invoke<void>("rsshub_route_set_env", { path, env });
/** Probe one route through the local engine (the marketplace "test" button).
 *  Throws a coded error the caller localises. */
export const rsshubTestRoute = (path: string) =>
  invoke<ParserTestResult>("rsshub_test_route", { path });

export const engineStatus = () =>
  invoke<RsshubEngineStatus>("engine_status");
export const engineCheckUpdate = (useCnMirror: boolean) =>
  invoke<RsshubEngineUpdateInfo>("engine_check_update", { useCnMirror });
export const engineInstallOrUpdate = (useCnMirror: boolean, targetVersion?: string) =>
  invoke<RsshubEngineInfo>("engine_install_or_update", {
    useCnMirror,
    targetVersion: targetVersion ?? null,
  });
export const engineInstallBrowser = () =>
  invoke<RsshubEngineInfo>("engine_install_browser");
export const engineUninstallBrowser = () =>
  invoke<RsshubEngineInfo>("engine_uninstall_browser");
export const engineUninstall = () => invoke<void>("engine_uninstall");

// ── settings ──
export const getSetting = (key: string) =>
  invoke<string | null>("get_setting", { key });
export const setSetting = (key: string, value: string) =>
  invoke<void>("set_setting", { key, value });

/** Probe one parser's configuration with a real upstream round-trip
 *  (`test_parser`). Throws a coded error the caller localises. */
export const testParser = (id: string, handle: string) =>
  invoke<ParserTestResult>("test_parser", { id, handle });

/** The built-in article-summary system prompt — the prompt editor's
 *  placeholder, so the user can see (and start from) the default. */
export const defaultSummaryPrompt = () =>
  invoke<string>("default_summary_prompt");

// ── AI ──
/** What a successful `testAi` round trip saw (mirrors `ai::TestOutcome`). */
export interface AiTestOutcome {
  model: string;
  baseUrl: string;
  latencyMs: number;
  reply: string;
}

/**
 * Send one minimal request to the configured provider and report what came
 * back. Takes the values currently in the settings form so the test works
 * before saving; empty model/URL fields use provider defaults.
 */
export const testAi = (args: {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  /** `"fast"` tests the Fast slot's stored values as its fallback. */
  slot?: "fast" | "strong";
}) => invoke<AiTestOutcome>("ai_test", { slot: null, ...args });

// ── AI routing, budget & usage ledger ──
/** Probe a local Ollama server for its installed models (3s timeout). */
export const detectOllamaModels = (baseUrl?: string) =>
  invoke<OllamaModelInfo[]>("ai_detect_ollama_models", {
    baseUrl: baseUrl ?? null,
    includeEmbeddings: false,
  });

/** The routing/budget configuration. The only call that returns API keys —
 *  the backend never logs or exports them. */
export const getAiRoutingConfig = () =>
  invoke<AiRoutingConfig>("ai_get_routing_config");

export const saveAiRoutingConfig = (config: AiRoutingConfig) =>
  invoke<void>("ai_save_routing_config", { config });

/** Usage ledger summary: `days` of 0 = the current calendar month. */
export const getAiUsageSummary = (days = 0) =>
  invoke<AiUsageSummary>("ai_get_usage_summary", { days });

export const clearAiUsageLogs = () => invoke<number>("ai_clear_usage_logs");

/** The ledger as CSV text, ready for `saveTextFile`. */
export const exportAiUsageCsv = (days = 0) =>
  invoke<string>("ai_export_usage_csv", { days });

// ── storage ──
export interface StorageStats {
  dbBytes: number;
  articleCount: number;
  feedCount: number;
}
export const storageStats = () => invoke<StorageStats>("storage_stats");
export const cleanupArticles = (days: number) =>
  invoke<number>("cleanup_articles", { days });
export const vacuumDb = () => invoke<void>("vacuum_db");
export const resetSettings = () => invoke<void>("reset_settings");
export const clearAllData = () => invoke<void>("clear_all_data");

// ── network ──
export const applyNetworkSettings = () =>
  invoke<void>("apply_network_settings");

// ── GReader sync (FreshRSS / Miniflux) ──
export type GReaderProvider = "freshrss" | "miniflux";
export interface FreshRssStatus {
  connected: boolean;
  url: string | null;
  provider: GReaderProvider;
}
export const freshrssStatus = () => invoke<FreshRssStatus>("freshrss_status");
export const freshrssConnect = (
  url: string,
  username: string,
  password: string,
  provider: GReaderProvider = "freshrss",
) => invoke<void>("freshrss_connect", { url, username, password, provider });
export const freshrssDisconnect = () => invoke<void>("freshrss_disconnect");
export const freshrssSync = () => invoke<number>("freshrss_sync");

// ── tray ──
export const refreshTray = () => invoke<void>("refresh_tray");

// ── deep links ──
/** Drain a `papr://subscribe` URL delivered before the webview could receive
 *  the `deep-link-subscribe` event (a cold-start launch). */
export const takePendingDeepLink = () =>
  invoke<string | null>("take_pending_deep_link");

// ── tags ──
export const listTags = () => invoke<Tag[]>("list_tags");
export const createTag = (name: string) =>
  invoke<number>("create_tag", { name });
export const renameTag = (id: number, name: string) =>
  invoke<void>("rename_tag", { id, name });
export const setTagColor = (id: number, color: string) =>
  invoke<void>("set_tag_color", { id, color });
export const deleteTag = (id: number) => invoke<void>("delete_tag", { id });
export const reorderTags = (ids: number[]) =>
  invoke<void>("reorder_tags", { ids });
export const setArticleTag = (articleId: number, tagId: number, on: boolean) =>
  invoke<void>("set_article_tag", { articleId, tagId, on });

// ── filter rules ──
export const listRules = () => invoke<Rule[]>("list_rules");
export const createRule = (
  name: string,
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
) =>
  invoke<number>("create_rule", {
    name,
    feedId,
    conditions,
    action,
    rewrites,
  });
export const updateRule = (
  id: number,
  name: string,
  enabled: boolean,
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
) =>
  invoke<void>("update_rule", {
    id,
    name,
    enabled,
    feedId,
    conditions,
    action,
    rewrites,
  });
export const deleteRule = (id: number) => invoke<void>("delete_rule", { id });
export const previewRule = (
  feedId: number | null,
  conditions: RuleCondition[][],
) => invoke<RulePreview>("preview_rule", { feedId, conditions });
/** Apply a rule's action to the already-stored articles it matches; returns the
 *  number acted on. Run once after saving so the rule affects the existing
 *  backlog. A `skip` rule deletes its matches — confirm before calling. */
export const applyRuleToExisting = (
  feedId: number | null,
  conditions: RuleCondition[][],
  action: RuleAction,
  rewrites: RuleRewrite[],
) =>
  invoke<number>("apply_rule_to_existing", {
    feedId,
    conditions,
    action,
    rewrites,
  });
/** The open-time rule actions (`translate` / `summarize` / `fulltext` /
 *  `open_original`) matching this article — the reader asks once per open and
 *  merges them with the per-feed / global behaviour flags. */
export const getRuleActions = (id: number) =>
  invoke<RuleAction[]>("rule_actions_for_article", { id });

// ── highlights / annotations (F7) ──
export interface NewHighlight {
  articleId: number;
  quote: string;
  prefix: string;
  suffix: string;
  textOffset: number;
  color: string;
  note: string;
}
export const createHighlight = (h: NewHighlight) =>
  invoke<number>("create_highlight", { ...h });
export const listHighlights = (articleId: number) =>
  invoke<Highlight[]>("list_highlights", { articleId });
export const listAllHighlights = () =>
  invoke<Highlight[]>("list_all_highlights");
export const updateHighlightNote = (id: number, note: string) =>
  invoke<void>("update_highlight_note", { id, note });
export const setHighlightColor = (id: number, color: string) =>
  invoke<void>("set_highlight_color", { id, color });
export const deleteHighlight = (id: number) =>
  invoke<void>("delete_highlight", { id });

// ── newsletter sources (IMAP-polled email newsletters) ──
export const addNewsletterSource = (input: NewsletterInput) =>
  invoke<Feed>("add_newsletter_source", { input });
export const listNewsletterSources = () =>
  invoke<NewsletterSource[]>("list_newsletter_sources");
export const removeNewsletterSource = (feedId: number) =>
  invoke<void>("remove_newsletter_source", { feedId });

// ── in-app original-page view (issue #49) ──
// A native child webview overlaid on the reading area. Bounds are logical
// (CSS) pixels relative to the window content top-left — i.e. what
// getBoundingClientRect returns inside the main webview.
export interface PageViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const openPageView = (url: string, b: PageViewBounds) =>
  invoke<void>("open_page_view", { url, ...b });
export const setPageViewBounds = (b: PageViewBounds) =>
  invoke<void>("set_page_view_bounds", { ...b });
export const setPageViewVisible = (visible: boolean) =>
  invoke<void>("set_page_view_visible", { visible });
export const closePageView = () => invoke<void>("close_page_view");

export const configureAiProvider = (provider: string, model?: string, baseUrl?: string) =>
  invoke<[string, string]>("configure_ai_provider", { provider, model, baseUrl });

// ── integrations ──
/** What a successful `runIntegration` reports back: a "view it" link when the
 *  target service returned one, else null. */
export interface RunIntegrationOutcome {
  url: string | null;
}

/** Send the article to one integration. `kind` selects the sender (cubox /
 *  readwise / instapaper / outline / readeck / zotero / obsidian / webhook /
 *  urlScheme) and `config` carries exactly the fields that kind needs; the
 *  Rust side loads the article and performs the call (see integrations.rs). */
export const runIntegration = (args: {
  kind: string;
  useAiSummary: boolean;
  config: Record<string, unknown>;
  articleId: number;
}) => invoke<RunIntegrationOutcome>("run_integration", args);

// ── mobile web server ──
export interface WebServerStatus {
  running: boolean;
  port: number;
  token: string | null;
  url: string | null;
  urls: string[];
}
export const webServerStatus = () =>
  invoke<WebServerStatus>("web_server_status");
export const webServerStart = (port?: number) =>
  invoke<WebServerStatus>("web_server_start", { port: port ?? null });
export const webServerStop = () =>
  invoke<WebServerStatus>("web_server_stop");

// ── topics (PR-04) ──
export const listTopics = () => invoke<Topic[]>("list_topics");
export const createTopic = (input: TopicInput) =>
  invoke<Topic>("create_topic", { input });
export const updateTopic = (id: number, input: TopicInput) =>
  invoke<Topic>("update_topic", { id, input });
export const deleteTopic = (id: number) => invoke<void>("delete_topic", { id });
export const reorderTopics = (ids: number[]) =>
  invoke<void>("reorder_topics", { ids });
export const topicRematchAll = () => invoke<number>("topic_rematch_all");
export const topicPreviewMatches = (input: TopicInput) =>
  invoke<TopicPreviewResult>("topic_preview_matches", { input });
export const topicSuggestTags = (
  query: string | undefined,
  selectedTags: string[],
  limit = 40,
) => invoke<TagSuggestion[]>("topic_suggest_tags", { query, selectedTags, limit });
export const topicGetHealth = (topicId: number, windowDays = 30) =>
  invoke<TopicHealthReport>("topic_get_health", { topicId, windowDays });
export const topicToggleTagRule = (
  topicId: number,
  tag: string,
  action: "promote_seed" | "remove_seed" | "mute" | "unmute",
) => invoke<TopicHealthReport>("topic_toggle_tag_rule", { topicId, tag, action });
export const topicListTimeline = (topicId: number, days: number) =>
  invoke<TopicTimelineDay[]>("topic_list_timeline", { topicId, days });
export const topicListArticles = (
  topicId: number,
  evidenceFilter: TopicEvidenceFilter,
  briefingFilter: TopicBriefingFilter,
  sortBy: TopicArticleSort,
  limit = 60,
  offset = 0,
) =>
  invoke<TopicArticlePage>("topic_list_articles", {
    topicId,
    evidenceFilter,
    briefingFilter,
    sortBy,
    limit,
    offset,
  });
export const topicListForArticle = (articleId: number) =>
  invoke<TopicMatch[]>("topic_list_for_article", { articleId });
export const topicPinMilestone = (
  topicId: number,
  articleId: number,
  note: string,
) => invoke<TopicMilestone>("topic_pin_milestone", { topicId, articleId, note });
export const topicUnpinMilestone = (topicId: number, articleId: number) =>
  invoke<void>("topic_unpin_milestone", { topicId, articleId });
export const topicBuildTimelinePrompt = (topicId: number, days: number) =>
  invoke<string>("topic_build_timeline_prompt", { topicId, days });
