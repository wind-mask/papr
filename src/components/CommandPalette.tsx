import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { flattenFolderOptions } from "../lib/folderTree";
import { useUi } from "../store";
import { feedHost, relTime } from "../lib/feedMeta";
import { isComposingKey } from "../lib/ime";
import { modCombo } from "../lib/platform";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import type { ArticleSummary, Feed, SearchMode } from "../types";
import Icon, { type IconName } from "./Icon";
import FeedAvatar from "./FeedAvatar";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useBackdropClose } from "../hooks/useBackdropClose";

export type CommandAction =
  | "mark-all-read"
  | "toggle-theme"
  | "toggle-focus"
  | "toggle-ai"
  | "toggle-ai-chat"
  | "open-briefing"
  | "refresh"
  | "add-feed"
  | "new-folder"
  | "opml"
  | "open-settings"
  | "triage-run"
  | "triage-filter-all"
  | "triage-filter-pick"
  | "triage-filter-untriaged"
  | "triage-filter-low"
  | "triage-toggle-drawer"
  | "triage-rescue";

interface Props {
  open: boolean;
  onClose: () => void;
  onAction: (action: CommandAction) => void;
  onNavigateFeed: (feed: Feed) => void;
  onNavigateArticle: (article: ArticleSummary) => void;
}

interface Item {
  id: string;
  group: "action" | "feed" | "folder" | "article";
  icon: IconName | null;
  feed?: Feed;
  label: string;
  hint?: string;
  /** Retrieval leg label for an article hit ("both"/"semantic"/"lexical"). */
  matchSource?: "both" | "semantic" | "lexical";
  similarityPct?: number | null;
  run: () => void;
}

/** Hybrid → exact → semantic, in the Tab / pill cycle order. */
const SEARCH_MODES: SearchMode[] = ["hybrid", "exact", "semantic"];

const ACTIONS: { icon: IconName; labelKey: string; hint: string; action: CommandAction }[] = [
  { icon: "check-all", labelKey: "commandPalette.actionMarkAllRead", hint: "⇧A", action: "mark-all-read" },
  { icon: "globe", labelKey: "commandPalette.actionToggleTheme", hint: "⇧D", action: "toggle-theme" },
  { icon: "focus", labelKey: "commandPalette.actionToggleFocus", hint: "F", action: "toggle-focus" },
  { icon: "sparkle", labelKey: "commandPalette.actionToggleAi", hint: "I", action: "toggle-ai" },
  { icon: "chat", labelKey: "commandPalette.actionToggleAiChat", hint: modCombo("J"), action: "toggle-ai-chat" },
  { icon: "sparkle", labelKey: "commandPalette.actionOpenBriefing", hint: "", action: "open-briefing" },
  { icon: "refresh", labelKey: "commandPalette.actionRefresh", hint: modCombo("R"), action: "refresh" },
  { icon: "plus", labelKey: "commandPalette.actionAddFeed", hint: "A", action: "add-feed" },
  { icon: "folder", labelKey: "commandPalette.actionNewFolder", hint: "", action: "new-folder" },
  { icon: "open", labelKey: "commandPalette.actionOpml", hint: "", action: "opml" },
  { icon: "settings", labelKey: "commandPalette.actionOpenSettings", hint: modCombo(","), action: "open-settings" },
  { icon: "sparkle", labelKey: "commandPalette.actionTriageRun", hint: "", action: "triage-run" },
  { icon: "sparkle", labelKey: "commandPalette.actionTriageFilterAll", hint: "⌥1", action: "triage-filter-all" },
  { icon: "sparkle", labelKey: "commandPalette.actionTriageFilterPick", hint: "⌥2", action: "triage-filter-pick" },
  { icon: "sparkle", labelKey: "commandPalette.actionTriageFilterUntriaged", hint: "⌥3", action: "triage-filter-untriaged" },
  { icon: "sparkle", labelKey: "commandPalette.actionTriageFilterLow", hint: "⌥4", action: "triage-filter-low" },
  { icon: "sort", labelKey: "commandPalette.actionTriageToggleDrawer", hint: "⌥D", action: "triage-toggle-drawer" },
  { icon: "pin", labelKey: "commandPalette.actionTriageRescue", hint: "⇧R", action: "triage-rescue" },
];

export default function CommandPalette({
  open,
  onClose,
  onAction,
  onNavigateFeed,
  onNavigateArticle,
}: Props) {
  const { t } = useTranslation();
  // The "Toggle AI summary" action only does anything while an article is
  // open (its handler in App.tsx no-ops otherwise). Listing it unconditionally
  // would let the user pick a command that silently does nothing — so hide it
  // when there is no article to summarise.
  const hasArticle = useUi((s) => s.selectedArticleId != null);
  const searchMode = useUi((s) => s.prefs.searchMode);
  const setPref = useUi((s) => s.setPref);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cpRef = useRef<HTMLDivElement>(null);
  // True while the selection just moved by keyboard. Mouse hover also sets
  // `active`, but scrolling the list to a hovered row yanks content under
  // the cursor — and can land a different row under it, cascading more hover
  // events. So the scroll-into-view effect below only fires for keyboard nav.
  const keyboardNav = useRef(false);

  useFocusTrap(cpRef, open);

  useEffect(() => {
    if (!open) return;
    // Return focus to whatever was focused when the palette opened (the
    // ⌘K trigger lives nowhere in particular), so closing it doesn't drop
    // the user on <body>.
    const trigger = document.activeElement as HTMLElement | null;
    setQuery("");
    setDebounced("");
    setActive(0);
    const id = setTimeout(() => inputRef.current?.focus(), 30);
    return () => {
      clearTimeout(id);
      trigger?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 180);
    return () => clearTimeout(t);
  }, [query]);

  const feeds = useQuery({
    queryKey: ["feeds"],
    queryFn: api.listFeeds,
    enabled: open,
  });

  const folders = useQuery({
    queryKey: ["folders"],
    queryFn: api.listFolders,
    select: flattenFolderOptions,
    enabled: open,
  });

  const articleResults = useQuery({
    queryKey: ["cp-search", debounced, searchMode],
    queryFn: () => api.searchArticlesHybrid(debounced, searchMode, 10),
    enabled: open && debounced.length > 0,
  });

  // Lightweight index status for the footer strip; the model download itself
  // is managed in Settings → AI.
  const indexStatus = useQuery({
    queryKey: ["embedding-status"],
    queryFn: api.embeddingGetStatus,
    enabled: open,
    staleTime: 15_000,
    // The background indexer keeps making progress while the palette is open;
    // without polling the footer would stay at the count from opening it.
    refetchInterval: open ? 5_000 : false,
  });

  const cycleMode = () => {
    const index = SEARCH_MODES.indexOf(searchMode);
    setPref({ searchMode: SEARCH_MODES[(index + 1) % SEARCH_MODES.length] });
  };

  const openSemanticSettings = () => {
    onClose();
    window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: "ai" }));
  };

  const items: Item[] = useMemo(() => {
    const q = debounced.toLowerCase();
    const out: Item[] = [];

    for (const a of ACTIONS) {
      // Skip article-scoped actions when nothing is open — they would no-op.
      if (a.action === "toggle-ai" && !hasArticle) continue;
      const label = t(a.labelKey);
      if (q && !label.toLowerCase().includes(q)) continue;
      out.push({
        id: `act-${a.action}`,
        group: "action",
        icon: a.icon,
        label,
        hint: a.hint,
        run: () => onAction(a.action),
      });
    }

    const matchedFeeds = (feeds.data ?? [])
      .filter(
        (f) =>
          !q ||
          f.title.toLowerCase().includes(q) ||
          feedHost(f).toLowerCase().includes(q),
      )
      .slice(0, 6);
    for (const f of matchedFeeds) {
      out.push({
        id: `feed-${f.id}`,
        group: "feed",
        icon: null,
        feed: f,
        label: f.title,
        hint: feedHost(f),
        run: () => onNavigateFeed(f),
      });
    }

    const matchedFolders = (folders.data ?? [])
      .filter((f) => !q || f.path.toLowerCase().includes(q))
      .slice(0, 6);
    for (const f of matchedFolders) {
      out.push({
        id: `folder-${f.id}`,
        group: "folder",
        icon: "folder",
        label: f.path,
        run: () => useUi.getState().select({ kind: "folder", value: f.id }, f.path),
      });
    }

    if (q) {
      for (const hit of articleResults.data ?? []) {
        const a = hit.article;
        out.push({
          id: `article-${a.id}`,
          group: "article",
          icon: a.isStarred ? "star-fill" : "rss",
          label: a.title,
          hint: relTime(a.publishedAt),
          matchSource: hit.matchSource,
          similarityPct: hit.similarityPct,
          run: () => onNavigateArticle(a),
        });
      }
    }

    return out;
  }, [debounced, hasArticle, feeds.data, folders.data, articleResults.data, onAction, onNavigateFeed, onNavigateArticle, t]);

  useEffect(() => {
    if (active >= items.length) setActive(0);
  }, [items.length, active]);

  // A new query reselects the first row — scroll the list back to the top so
  // that row is visible (the `keyboardNav`-gated effect below deliberately
  // ignores this non-keyboard `active` reset).
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [debounced]);

  // Keep the keyboard-selected row visible when arrowing past the fold.
  // Skipped for mouse-driven selection changes — see `keyboardNav`.
  useEffect(() => {
    if (!keyboardNav.current) return;
    keyboardNav.current = false;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-cp-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // Hooks must run on every render — this component early-returns while
  // closed, so the backdrop-close props are built unconditionally up here
  // instead of inline at the JSX site (a conditional hook call would crash
  // React the moment `open` flips).
  const backdropProps = useBackdropClose(onClose);

  if (!open) return null;

  const run = (it: Item) => {
    it.run();
    onClose();
  };

  const handleKey = (e: React.KeyboardEvent) => {
    if (
      e.key === "Tab" &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !isComposingKey(e.nativeEvent)
    ) {
      // Tab cycles the retrieval mode; IME candidate navigation stays intact.
      e.preventDefault();
      cycleMode();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      keyboardNav.current = true;
      setActive((i) => (i + 1) % Math.max(items.length, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNav.current = true;
      setActive((i) => (i - 1 + items.length) % Math.max(items.length, 1));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      // `isComposing` skips the Enter that only confirms an IME candidate
      // (CJK search input) — without it the first result fires mid-typing.
      e.preventDefault();
      const it = items[active];
      if (it) run(it);
    } else if (e.key === "Escape" && !isComposingKey(e.nativeEvent)) {
      // The same guard skips the Escape that only cancels an IME candidate
      // — closing the palette would drop the typed query.
      e.preventDefault();
      onClose();
    }
  };

  let flat = -1;
  const renderGroup = (key: Item["group"], title: string) => {
    const list = items.filter((i) => i.group === key);
    if (list.length === 0) return null;
    return (
      <div key={key} role="group" aria-label={title}>
        <div className="cp-group-title" aria-hidden="true">
          {title}
        </div>
        {list.map((it) => {
          flat++;
          const idx = flat;
          return (
            <div
              key={it.id}
              data-cp-index={idx}
              id={`cp-option-${idx}`}
              role="option"
              aria-selected={idx === active}
              className={`cp-item ${idx === active ? "active" : ""}`}
              onMouseEnter={() => setActive(idx)}
              onClick={() => run(it)}
            >
              <span className="cp-ico">
                {it.feed ? (
                  <FeedAvatar
                    title={it.feed.title}
                    faviconUrl={it.feed.faviconUrl}
                    seed={it.feed.id}
                  />
                ) : (
                  <Icon name={it.icon ?? "rss"} size={15} />
                )}
              </span>
              <span className="cp-label" title={it.group === "folder" ? it.label : undefined}>
                {it.label}
              </span>
              {it.matchSource && (
                <span
                  className={`cp-hit-badge is-${it.matchSource}`}
                  title={t("commandPalette.groupArticles")}
                >
                  {it.matchSource === "both"
                    ? t("commandPalette.matchBoth", { pct: it.similarityPct ?? 0 })
                    : it.matchSource === "semantic"
                      ? t("commandPalette.matchSemantic", { pct: it.similarityPct ?? 0 })
                      : t("commandPalette.matchLexical")}
                </span>
              )}
              {it.hint && <span className="cp-hint">{it.hint}</span>}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="cp-backdrop" {...backdropProps}>
      <div className="cp" ref={cpRef} onClick={(e) => e.stopPropagation()}>
        <div className="cp-input">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKey}
            placeholder={t("commandPalette.searchPlaceholder")}
            aria-label={t("commandPalette.searchPlaceholder")}
            {...NO_AUTOCORRECT}
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls="cp-listbox"
            aria-activedescendant={
              items.length > 0 ? `cp-option-${active}` : undefined
            }
            aria-autocomplete="list"
          />
          <div className="cp-mode-tabs" role="group" aria-label={t("commandPalette.modeHybrid")}>
            {SEARCH_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className={`cp-mode-tab ${searchMode === mode ? "on" : ""}`}
                aria-pressed={searchMode === mode}
                onClick={() => setPref({ searchMode: mode })}
              >
                {t(`commandPalette.mode${mode[0].toUpperCase()}${mode.slice(1)}`)}
              </button>
            ))}
          </div>
          <span className="cp-esc">ESC</span>
        </div>
        <div className="cp-list" id="cp-listbox" role="listbox" ref={listRef}>
          {items.length === 0 ? (
            <div className="cp-empty">
              {articleResults.isFetching
                ? t("commandPalette.searching")
                : articleResults.isError && debounced.length > 0
                  ? t("commandPalette.searchError")
                  : searchMode === "semantic" &&
                      indexStatus.data && !indexStatus.data.modelReady
                    ? indexStatus.data.engine === "builtin" &&
                        indexStatus.data.builtinSupported !== false && !indexStatus.data.lastError
                      ? t("commandPalette.semanticNeedsModel")
                      : t("commandPalette.semanticUnavailable")
                    : searchMode === "semantic"
                      ? t("commandPalette.semanticEmpty")
                      : t("commandPalette.noResults")}
            </div>
          ) : (
            <>
              {renderGroup("action", t("commandPalette.groupActions"))}
              {renderGroup("feed", t("commandPalette.groupFeeds"))}
              {renderGroup("folder", t("commandPalette.groupFolders"))}
              {renderGroup("article", t("commandPalette.groupArticles"))}
              {/* The article search failing must not be masked just because an
                  action or feed still matched the query — `items.length` would
                  then be non-zero and the empty-state error branch above never
                  shows. Surface the failure as a trailing notice instead, so a
                  partial result list still tells the user article search broke
                  rather than silently omitting matches. */}
              {articleResults.isError && debounced.length > 0 && (
                <div className="cp-notice" role="status">
                  <Icon name="alert" size={13} />
                  {t("commandPalette.searchError")}
                </div>
              )}
            </>
          )}
        </div>
        {indexStatus.data && (
          <div className="cp-index-footer">
            {indexStatus.data.downloading ? (
              <span>
                <Icon name="sparkle" size={12} />
                {t("commandPalette.indexProgress", {
                  pct: Math.round(indexStatus.data.downloadPct),
                })}
              </span>
            ) : indexStatus.data.modelReady ? (
              <span>
                <Icon name="sparkle" size={12} />
                {t("commandPalette.indexReady", {
                  indexed: indexStatus.data.indexedCount,
                  total: indexStatus.data.totalEligible,
                })}
              </span>
            ) : (
              <button type="button" className="cp-enable-semantic" onClick={openSemanticSettings}>
                {t("commandPalette.indexEnableCta")}
              </button>
            )}
          </div>
        )}
        <div className="cp-footer">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {t("commandPalette.footerSelect")}
          </span>
          <span>
            <kbd>⏎</kbd> {t("commandPalette.footerOpen")}
          </span>
          <span>
            <kbd>esc</kbd> {t("commandPalette.footerClose")}
          </span>
          <div style={{ flex: 1 }} />
          <span>{t("commandPalette.footerHint")}</span>
        </div>
      </div>
    </div>
  );
}
