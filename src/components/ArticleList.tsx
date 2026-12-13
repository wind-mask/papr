import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "../api";
import { useDedupJob } from "../dedup";
import { useUi } from "../store";
import { useArticleActions } from "../hooks/articleActions";
import { useViewportAnchor } from "../hooks/useViewportAnchor";
import { listTranslationKey, useListTranslation } from "../listTranslation";
import { resolveRowTranslation } from "../lib/rowTranslation";
import {
  applyIdOrder,
  countNewRows,
  currentListKey,
  dedupeById,
  nextBrowseOffset,
  scrollCompensation,
} from "../lib/currentList";
import { relTime } from "../lib/feedMeta";
import { isMac, modCombo } from "../lib/platform";
import { reportError, toast } from "../toast";
import { clampToViewport } from "../lib/viewport";
import { isComposingKey } from "../lib/ime";
import type { ArticleSort, ArticleSummary, Feed, Topic, TriageFilter } from "../types";
import TopicTimelineView from "./TopicTimelineView";
import TopicDetailList from "./TopicDetailList";
import TopicEditorDialog from "./TopicEditorDialog";
import TopicHealthDialog from "./TopicHealthDialog";
import Icon from "./Icon";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import { emptyTriageMessage } from "../lib/triageMessage";
import { TriageStats } from "./TriageStats";
import { useTriageRun } from "../hooks/useTriageRun";
import ConfirmDialog from "./ConfirmDialog";
import ArticleSortOptions from "./ArticleSortOptions";
import TriageBadge from "./TriageBadge";
import TriageDrawer from "./TriageDrawer";
import { listen } from "@tauri-apps/api/event";

const PAGE = 60;

interface Props {
  onToast: (msg: string) => void;
}

interface Hover {
  article: ArticleSummary;
  top: number;
  left: number;
}

// Keep the queue and pause controls alive across visits to the briefing view,
// while unmounting the list itself and its keyboard shortcuts.
export default function ArticleList({ onToast }: Props) {
  const triageRun = useTriageRun(onToast);
  const briefingOpen = useUi((s) => s.briefingOpen);
  return briefingOpen ? null : <ArticleListContent onToast={onToast} triageRun={triageRun} />;
}

function ArticleListContent({ onToast, triageRun }: Props & { triageRun: ReturnType<typeof useTriageRun> }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions(toast.error);
  const query = useUi((s) => s.query);
  const queryLabel = useUi((s) => s.queryLabel);
  const unreadOnly = useUi((s) => s.unreadOnly);
  const toggleUnreadOnly = useUi((s) => s.toggleUnreadOnly);
  const articleSort = useUi((s) => s.articleSort);
  const setArticleSort = useUi((s) => s.setArticleSort);
  const listAnchor = useUi((s) => s.listAnchor);
  const viewMode = useUi((s) => s.viewMode);
  const density = useUi((s) => s.density);
  const showCardThumbs = useUi((s) => s.prefs.showCardThumbs);
  const triageFilter = useUi((s) => s.triageFilter);
  const setTriageFilter = useUi((s) => s.setTriageFilter);
  const topicViewMode = useUi((s) => s.topicViewMode);
  const setTopicViewMode = useUi((s) => s.setTopicViewMode);
  const topicsQuery = useQuery({ queryKey: ["topics"], queryFn: api.listTopics });
  const [topicHealthId, setTopicHealthId] = useState<number | null>(null);
  const [topicEditId, setTopicEditId] = useState<number | null>(null);
  const [topicDays, setTopicDays] = useState<14 | 30>(14);
  const topicId = query.kind === "topic" ? query.value : null;
  const currentTopic: Topic | undefined =
    topicId != null ? topicsQuery.data?.find((tp) => tp.id === topicId) : undefined;
  const timelineMode = topicId != null && topicViewMode === "timeline";
  // The topic detail list owns its own query, stats and filters, so the
  // generic browse list and its sort/unread/triage controls step aside.
  const topicDetailMode = topicId != null && !timelineMode;
  const editTopic =
    topicEditId != null ? topicsQuery.data?.find((tp) => tp.id === topicEditId) : undefined;

  // A topic edit / rematch changes this list's membership; refetch the rows
  // and the article chips without disturbing unrelated caches. The backend
  // emits this through Tauri's event bus, so a DOM window listener never fires.
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("topics-updated", () => {
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["article-topics"] });
      void qc.invalidateQueries({ queryKey: ["topic-articles"] });
      void qc.invalidateQueries({ queryKey: ["topic-timeline"] });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [qc]);
  const selectedId = useUi((s) => s.selectedArticleId);
  const openArticle = useUi((s) => s.openArticle);
  // A non-empty citation back stack means the reader is parked on an article
  // jumped to from inside a merged digest — the list must not touch its
  // filters or scroll (see the locate effect below).
  const readerBackStackLen = useUi((s) => s.readerBackStack.length);
  const pendingListRefresh = useUi((s) => s.pendingListRefresh);
  const dedup = useDedupJob();
  const dedupRunning = dedup.phase === "scanning" || dedup.phase === "merging";

  const translateSetting = useQuery({
    queryKey: ["setting", "translate_target_lang"],
    queryFn: () => api.getSetting("translate_target_lang"),
  });
  const translateEngineSetting = useQuery({
    queryKey: ["setting", "translate_engine"],
    queryFn: () => api.getSetting("translate_engine"),
  });
  const listTranslateModeSetting = useQuery({
    queryKey: ["setting", "list_translate_mode"],
    queryFn: () => api.getSetting("list_translate_mode"),
  });
  const targetLang = translateSetting.data || i18n.language;
  const translateEngine = translateEngineSetting.data || "llm";
  const translationSettingsReady =
    translateSetting.isFetched && translateEngineSetting.isFetched;
  const listTranslateMode =
    listTranslateModeSetting.data === "auto" ? "auto" : "off";
  const listTranslationJobs = useListTranslation((s) => s.jobs);
  const enqueueListTranslation = useListTranslation((s) => s.enqueue);

  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const feedById = useMemo(() => {
    const m: Record<number, Feed> = {};
    for (const f of feeds.data ?? []) m[f.id] = f;
    return m;
  }, [feeds.data]);

  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    article: ArticleSummary;
  } | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const [savingTranslateMode, setSavingTranslateMode] = useState(false);
  const savingTranslateModeRef = useRef(false);

  // Offset-anchored, *bidirectional* paging. `pageParam` is the row offset of a
  // page, so any page can be the starting one (`initialPageParam: listAnchor`).
  // Opening a deep article from search anchors here so the list loads only that
  // article's page; the user can then page newer (up) or older (down) from it.
  const browse = useInfiniteQuery({
    queryKey: ["articles", query, unreadOnly, articleSort, listAnchor, triageFilter],
    initialPageParam: listAnchor,
    queryFn: ({ pageParam }) =>
      api.listArticles(
        query,
        unreadOnly,
        null,
        articleSort,
        PAGE,
        pageParam as number,
        triageFilter,
      ),
    getNextPageParam: (last, allPages, lastParam, allPageParams) =>
      nextBrowseOffset(
        last,
        allPages,
        lastParam as number,
        (allPageParams[0] as number | undefined) ?? listAnchor,
        PAGE,
        query,
        unreadOnly,
      ),
    getPreviousPageParam: (_first, _all, firstParam) =>
      (firstParam as number) > 0 ? Math.max(0, (firstParam as number) - PAGE) : undefined,
  });

  // The displayed window. When the AI importance ordering is active for this
  // exact list context (set from the reader's empty-state quick action), the
  // scored rows are shown score-descending ahead of the rest — a client-side
  // reorder of the loaded pages only; paging and the cache stay untouched.
  // `readCurrentItems` applies the same order, so J/K agrees with the view.
  // AI triage: a protected view (saved / read-later / dedup) never folds low
  // rows, and its pills are not rendered at all.
  const triageProtected =
    query.kind === "starred" || query.kind === "readLater" || query.kind === "aiDedup";
  const triageCounts = useQuery({
    queryKey: ["triage-counts", query, unreadOnly],
    queryFn: () => api.triageGetCounts(query, unreadOnly),
    enabled: !triageProtected,
  });
  const [triageMenu, setTriageMenu] = useState<{ x: number; y: number } | null>(null);
  const [bulkTriage, setBulkTriage] = useState<{ unreadOnly: boolean; count: number } | null>(null);
  const startTriage = () => triageRun.start({ query, unreadOnly, mode: "batch" });
  const confirmBulk = async (onlyUnread: boolean) => {
    try {
      const query = { kind: "all" } as const;
      const counts = await api.triageGetCounts(query, onlyUnread);
      const count = counts.untriaged + counts.failed;
      if (count) setBulkTriage({ unreadOnly: onlyUnread, count });
      else onToast(emptyTriageMessage(t, counts, { query, unreadOnly: onlyUnread, mode: "all" }));
    } catch (err) {
      reportError(err);
    }
  };

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<string>("triage-updated", (e) => {
      // Counts and the drawer queue are safe to refresh immediately. The main
      // list is not: a silent post-refresh triage run can fold rows away under
      // a user who is mid-read, so queue it behind `pendingListRefresh` (the
      // same protection App.tsx uses for feeds-updated).
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["triage-low"] });
      if (e.payload === "background") {
        useUi.getState().markListRefreshPending();
      } else {
        void qc.invalidateQueries({ queryKey: ["articles"] });
      }
    }).then((fn) => {
      // The component may unmount before `listen` resolves; in that case
      // unregister immediately instead of leaking the listener.
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [qc]);

  const importanceOrder = useUi((s) => s.importanceOrder);
  const items: ArticleSummary[] = useMemo(() => {
    // Offset paging can return a row the cache already holds when a
    // background refresh is parked and a later page is read against the live
    // database (see dedupeById) — the view must show each article once, and
    // J/K follows the same deduped order via readCurrentItems.
    const flat = dedupeById(browse.data?.pages.flat() ?? []);
    if (
      importanceOrder &&
      importanceOrder.key === currentListKey(query, unreadOnly, articleSort, triageFilter)
    ) {
      return applyIdOrder(flat, importanceOrder.ids);
    }
    return flat;
  }, [browse.data, importanceOrder, query, unreadOnly, articleSort, triageFilter]);
  // Global row offset of `items[0]` — the param of the earliest loaded page
  // (which can sit below the anchor once the user pages upward). Global index
  // of `items[k]` is `baseOffset + k`, the bridge between the virtual list's
  // local indices and the backend's absolute positions (`article_index`).
  const baseOffset = (browse.data?.pageParams?.[0] as number | undefined) ?? listAnchor;

  // Triage shortcuts: Alt+1–4 pick a pill, Shift+R rescues the selected low
  // article. Physical `e.code` matters — a remapped layout still maps Digit1
  // to the same concept — and IME composition keys are never ours.
  useEffect(() => {
    const rescueSelectedLow = () => {
      const art = items.find((a) => a.id === selectedId);
      if (art?.triage?.status !== "low") {
        // Command palette and Shift+R share this handler; never fail silently.
        toast.show(t("triage.selectLowFirst"));
        return;
      }
      void api
        .triageRescueArticle(art.id)
        .then(() => {
          toast.show(t("triage.rescuedToast"));
          void qc.invalidateQueries({ queryKey: ["articles"] });
          void qc.invalidateQueries({ queryKey: ["article", art.id] });
          void qc.invalidateQueries({ queryKey: ["triage-counts"] });
          void qc.invalidateQueries({ queryKey: ["triage-low"] });
        })
        .catch(reportError);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      const map: Record<string, TriageFilter> = {
        Digit1: "all",
        Digit2: "pick",
        Digit3: "untriaged",
        Digit4: "low",
      };
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && map[e.code]) {
        if (triageProtected) return;
        e.preventDefault();
        setTriageFilter(map[e.code]);
        return;
      }
      if (
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.code === "KeyT" &&
        query.kind === "topic" &&
        // A topic modal is a surface of its own: a T meant for it (or a stray
        // one on its buttons) must not flip the view behind it.
        useUi.getState().topicModalCount === 0
      ) {
        e.preventDefault();
        setTopicViewMode(topicViewMode === "list" ? "timeline" : "list");
        return;
      }
      if (!e.altKey && !e.metaKey && !e.ctrlKey && e.shiftKey && e.code === "KeyR") {
        if (items.find((a) => a.id === selectedId)?.triage?.status !== "low") return;
        e.preventDefault();
        rescueSelectedLow();
      }
    };
    const onRun = () => {
      if (!triageProtected) startTriage();
      else toast.show(t("triage.runUnavailable"));
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("papr:triage-run", onRun);
    window.addEventListener("papr:triage-rescue", rescueSelectedLow);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("papr:triage-run", onRun);
      window.removeEventListener("papr:triage-rescue", rescueSelectedLow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    items,
    selectedId,
    triageProtected,
    setTriageFilter,
    qc,
    t,
    triageRun.running,
    unreadOnly,
    query,
    topicViewMode,
    setTopicViewMode,
  ]);

  // The palette can toggle the drawer from any view. When the drawer is not
  // rendered at all (protected view or a triage pill), TriageDrawer has no
  // listener, so answer here instead of the palette command doing nothing.
  useEffect(() => {
    if (!triageProtected && triageFilter === "all") return;
    const onToggle = () => toast.show(t("triage.drawerUnavailable"));
    window.addEventListener("papr:triage-toggle-drawer", onToggle);
    return () => window.removeEventListener("papr:triage-toggle-drawer", onToggle);
  }, [triageProtected, triageFilter, t]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const rowEstimate =
    viewMode === "card"
      ? 320
      : density === "compact"
        ? 78
        : density === "spacious"
          ? 122
          : 98;
  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowEstimate,
    overscan: 8,
  });
  const vItems = virt.getVirtualItems();
  const lastVirtualIndex = vItems.at(-1)?.index ?? -1;

  // Load the next page as the end approaches. Keyed on the last visible index
  // (a primitive) rather than `getVirtualItems()` — which returns a fresh
  // array every render and would re-run this effect unconditionally.
  useEffect(() => {
    if (
      lastVirtualIndex >= 0 &&
      lastVirtualIndex >= items.length - 6 &&
      browse.hasNextPage &&
      !browse.isFetchingNextPage &&
      !browse.isFetchNextPageError
    ) {
      browse.fetchNextPage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    lastVirtualIndex,
    items.length,
    browse.hasNextPage,
    browse.isFetchingNextPage,
    browse.isFetchNextPageError,
  ]);

  // Load the previous (newer) page as the top approaches — only ever non-empty
  // when the list is anchored mid-feed (an article opened from search), so a
  // normal newest-first browse never triggers it.
  // Ids the list holds *before* the fetch (see the scroll compensation below).
  const prevPageIdsRef = useRef<readonly number[] | null>(null);
  // The row under the viewport's top edge: captured at trigger time and
  // re-captured on every scroll while the fetch is in flight (the user keeps
  // scrolling before the page lands, so the trigger-time row may be far above
  // the viewport by then). After the page lands, the compensation is this
  // anchor's index shift in the recomputed order — not the raw count of new
  // rows, which over-scrolls once the importance ordering is active (new
  // unscored rows sort behind already-scored ones, leaving a scored top row
  // exactly where it was).
  const {
    anchorRef: prevAnchorRef,
    captureAnchor: capturePrevAnchor,
    beginTracking: beginPrevTracking,
  } = useViewportAnchor({
    scrollRef,
    virtualizer: virt,
    items,
    tracking: browse.isFetchingPreviousPage,
  });
  useEffect(() => {
    const first = virt.getVirtualItems()[0];
    if (
      first &&
      first.index <= 5 &&
      browse.hasPreviousPage &&
      !browse.isFetchingPreviousPage
    ) {
      // The page that comes back can overlap these rows (OFFSET paging under
      // a parked refresh — see dedupeById); the overlap is exactly what the
      // compensation must not count as newly prepended rows.
      prevPageIdsRef.current = (browse.data?.pages.flat() ?? []).map((a) => a.id);
      // The row actually at the viewport's top edge — `first` can sit up to
      // `overscan` rows above it. Left unset when unresolvable; the
      // compensation then falls back to the overlap-aware row count. While
      // the fetch is out, useViewportAnchor keeps re-capturing on scroll, so
      // the compensation below uses the last row the user looked at.
      capturePrevAnchor();
      // Start the re-capture tracking synchronously, in this same tick —
      // before the request — rather than waiting for the
      // `isFetchingPreviousPage` flip's effect, which React commits only
      // after the repaint. A scroll dispatched in that window would otherwise
      // go uncaptured, and if it was the user's last one before the page
      // landed, the compensation would compute from the stale trigger-time
      // anchor instead of the row they ended up on.
      beginPrevTracking();
      browse.fetchPreviousPage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virt.range?.startIndex, browse.hasPreviousPage, browse.isFetchingPreviousPage]);

  // Prepending a newer page shifts loaded rows down, so the viewport would
  // jump. Before paint, nudge the scroll position down by the height the
  // content above the viewport grew. Estimate-based (exact for the uniform
  // list rows; a hair off for cards). Guarded by the list signature so a
  // *new* list (feed switch, filter, anchor jump) — which also moves
  // `baseOffset` — isn't mistaken for a prepend.
  const prevBaseRef = useRef(baseOffset);
  const listSigRef = useRef("");
  useLayoutEffect(() => {
    const sig = `${JSON.stringify(query)}|${unreadOnly}|${articleSort}|${listAnchor}`;
    const prev = prevBaseRef.current;
    prevBaseRef.current = baseOffset;
    if (sig !== listSigRef.current) {
      listSigRef.current = sig;
      // A new list context invalidates whatever was captured for the old one —
      // drop the anchor and the id snapshot so a later prepend in this list
      // can't consume stale capture.
      prevAnchorRef.current = null;
      prevPageIdsRef.current = null;
      return; // new list context — not a prepend, don't touch the scroll
    }
    if (baseOffset < prev) {
      const el = scrollRef.current;
      if (el) {
        // Compensate by where the viewport's top anchor row actually moved in
        // the recomputed display order (same dedupe + importance ordering the
        // render uses, so the delta is measured against what the user sees).
        // The anchor is the last one captured before the page landed —
        // re-captured on every scroll while the fetch was in flight (see
        // useViewportAnchor) — so it is the row under the viewport now, not
        // the row that was there when the fetch triggered. Under the default
        // ordering every genuinely new row is prepended
        // above the anchor and the shift is exactly their count; with the
        // importance ordering active, new unscored rows sort behind already
        // scored ones, so a scored anchor doesn't move at all — nudging by
        // the row count would over-scroll and jump the view. The overlap-
        // aware row count (see dedupeById) stays as the fallback for a
        // missing anchor.
        const known = prevPageIdsRef.current;
        const fallback = known
          ? countNewRows(known, browse.data?.pages[0] ?? [])
          : prev - baseOffset;
        const anchor = prevAnchorRef.current;
        const added = scrollCompensation(
          anchor ? anchor.index : null,
          anchor ? anchor.id : null,
          items,
          fallback,
        );
        prevPageIdsRef.current = null;
        prevAnchorRef.current = null;
        el.scrollTop += added * rowEstimate;
      }
    }
    // `items` is read for the anchor lookup; it changes whenever `browse.data`
    // does, so a landing prepend always sees the freshly recomputed order.
  }, [baseOffset, items, query, unreadOnly, articleSort, listAnchor, rowEstimate]);

  // The article we're keeping in view. A one-shot scroll lands on *estimated*
  // row heights when the list hasn't measured yet — fatal for long rows (an
  // article-as-a-site page), which settle far from their estimate, leaving the
  // target off-screen. So instead of scrolling once and locking, we keep the
  // article in view, re-checking every time the total size shifts (rows
  // measuring, images loading) until it stops moving. `align: "auto"` only
  // scrolls when the row isn't already fully visible, so *clicking* a visible
  // row never jolts the list — it just opens.
  const [reveal, setReveal] = useState<number | null>(null);
  const totalSize = virt.getTotalSize();
  useEffect(() => {
    if (reveal == null) return;
    // Citation navigation owns the viewport while the back stack is open —
    // a reveal booked just before the hop (e.g. the digest we jumped away
    // from) must not scroll the list back mid-navigation.
    if (useUi.getState().readerBackStack.length > 0) return;
    const i = items.findIndex((a) => a.id === reveal);
    if (i < 0) return; // not loaded into the window yet — wait
    virt.scrollToIndex(i, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal, items, totalSize]);

  // Entering citation navigation retires any pending reveal outright, so a
  // later items/totalSize change can't resurrect the stale scroll either.
  useEffect(() => {
    if (readerBackStackLen > 0) setReveal(null);
  }, [readerBackStackLen]);

  // Hand control back the instant the user drives the list themselves, so we
  // never fight their scroll while a long page is still settling. A safety
  // deadline releases too, in case the size never stops changing.
  useEffect(() => {
    if (reveal == null) return;
    const el = scrollRef.current;
    if (!el) return;
    const release = () => setReveal(null);
    el.addEventListener("wheel", release, { passive: true });
    el.addEventListener("pointerdown", release, { passive: true });
    el.addEventListener("keydown", release);
    const timer = window.setTimeout(release, 3000);
    return () => {
      el.removeEventListener("wheel", release);
      el.removeEventListener("pointerdown", release);
      el.removeEventListener("keydown", release);
      window.clearTimeout(timer);
    };
  }, [reveal]);

  // Reveal the selected article. The common case (keyboard nav, clicking a row)
  // finds it already loaded and just scrolls. The hard case is an article
  // opened from search: selecting it also switches feed, and it may live far
  // below the first loaded page — or be hidden by the "unread only" filter. We
  // ask the backend for its position under the current filters and page the
  // virtual list down to it (see the locate effect below); if it's filtered out
  // (null), drop the unread filter so it rejoins the list and locate again.
  const revealedForRef = useRef<number | null>(null);
  const lookupRef = useRef<string | null>(null);
  const [locate, setLocate] = useState<{ id: number; rank: number } | null>(null);
  useEffect(() => {
    if (readerBackStackLen > 0) return;
    if (selectedId == null) return;
    if (revealedForRef.current === selectedId) return;
    // In a topic sub-view the generic list is hidden (its rows and filters
    // belong to TopicDetailList / the timeline), so locating against its cache
    // would scroll invisible rows and could drop the unread filter on the list
    // behind. Neither view needs the generic locate: their own rows are keyed
    // by the same selection.
    if (topicId != null) return;
    const i = items.findIndex((a) => a.id === selectedId);
    if (i >= 0) {
      revealedForRef.current = selectedId;
      setLocate(null);
      setReveal(selectedId);
      return;
    }
    // Not in the loaded window. Locate read-agnostically: an "unread only" view
    // can't reliably hold the article we're opening (it may already be read, or
    // get marked read on open, and then the page query filters it right back
    // out), so switch to "all" first, then page to it. Only reached for an
    // article below the loaded window — a recent one is already in view.
    // Bind the lookup cache to the full list context, not just the article id:
    // switching `all` → `low` must retry a lookup that previously returned null.
    const lookupKey = `${selectedId}|${JSON.stringify(query)}|${unreadOnly}|${articleSort}|${triageFilter}`;
    if (lookupRef.current === lookupKey) return;
    if (unreadOnly) {
      toggleUnreadOnly();
      return;
    }
    lookupRef.current = lookupKey;
    const target = selectedId;
    api
      .articleIndex(query, false, articleSort, target, triageFilter)
      .then((rank) => {
        const state = useUi.getState();
        if (state.selectedArticleId !== target || state.articleSort !== articleSort) return;
        if (rank != null) setLocate({ id: target, rank });
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, items, readerBackStackLen, query, unreadOnly, articleSort, triageFilter, topicId]);

  // Drive the located article into view. If it's outside the loaded window,
  // jump the paging anchor to its page so the list reloads *only* there (rather
  // than every page above it); once that page is in, Effect above scrolls to it.
  useEffect(() => {
    if (!locate) return;
    if (locate.id !== selectedId) {
      setLocate(null);
      return;
    }
    const local = locate.rank - baseOffset;
    if (local >= 0 && local < items.length) {
      revealedForRef.current = locate.id;
      setReveal(locate.id);
      setLocate(null);
      return;
    }
    const targetAnchor = Math.floor(locate.rank / PAGE) * PAGE;
    if (listAnchor !== targetAnchor) useUi.getState().setListAnchor(targetAnchor);
    // else: anchor already at the target page, still loading — wait for `items`.
  }, [locate, selectedId, items, baseOffset, listAnchor]);

  // A new query or filter rebuilds the list, so any in-flight locate is stale —
  // clear it and allow a fresh lookup under the new filters.
  useEffect(() => {
    lookupRef.current = null;
    setLocate(null);
  }, [query, unreadOnly, articleSort]);

  // Drain a background-refresh backlog (see `pendingListRefresh` in the store
  // and the listeners in App.tsx). While the user stays parked on one list the
  // backlog is ignored — refetching mid-read would yank the rows they're
  // looking at. The moment the list context changes (feed / folder / tag /
  // filter / sort / anchor) — or the pane remounts — they have left the list
  // that was being protected, so the queued invalidate fires and the fresh
  // data is there for the new list. The signature ref (not state) guards
  // against StrictMode's double effect run consuming it twice.
  const listKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const sig = `${JSON.stringify(query)}|${unreadOnly}|${articleSort}|${listAnchor}`;
    if (listKeyRef.current === sig) return;
    listKeyRef.current = sig;
    if (useUi.getState().consumePendingListRefresh()) {
      qc.invalidateQueries({ queryKey: ["articles"] });
    }
  }, [query, unreadOnly, articleSort, listAnchor, qc]);

  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  // Dismiss any hover preview (shown or still pending) when the list contents
  // change — switching feed/folder/tag, or toggling the unread / sort filters.
  // The hovered row is unmounted by the re-render without firing `mouseleave`,
  // so without this the preview lingers over the new list (or a pending timer
  // fires later and measures a now-detached row, placing the preview at 0,0).
  useEffect(() => {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
  }, [query, unreadOnly, articleSort]);

  // Jump back to the top of the list whenever the sidebar selection changes.
  // The scroll container stays mounted across the query swap, so without this
  // a new feed/folder/tag opens scrolled to wherever the *previous* list was
  // left — burying its newest articles below the fold. `scrollToOffset(0)`
  // also resets the virtualizer's internal offset, keeping its rendered window
  // in sync with the DOM scroll position. Skipped when the query change came
  // from opening a specific article (search → feed + article in one step), so
  // the selected-article scroll above isn't overridden back to the top.
  useEffect(() => {
    if (selectedId == null) virt.scrollToOffset(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const markAll = async () => {
    try {
      const n = await api.markAllRead(query);
      actions.refreshAfterBulk();
      onToast(
        n > 0
          ? t("articleList.markedReadToast", { count: n })
          : t("articleList.nothingToMark"),
      );
    } catch (e) {
      reportError(e);
    }
  };

  const onHover = (a: ArticleSummary, e: React.MouseEvent) => {
    if (
      e.target instanceof Element &&
      e.target.closest("[data-no-hover-preview]")
    ) {
      leaveHover();
      return;
    }
    window.clearTimeout(hoverTimer.current);
    // Hold the row element, not a rect snapshot: the preview only appears
    // 650ms later, and the list is scrollable — measuring at hover time would
    // anchor the preview to where the row *was*, so a scroll during the delay
    // (a common "scroll, then pause on a row" gesture) leaves it floating over
    // unrelated rows or off-screen. Re-measure inside the timer instead, when
    // the preview actually opens, so it tracks the row's live position.
    const row = e.currentTarget;
    hoverTimer.current = window.setTimeout(() => {
      const rect = row.getBoundingClientRect();
      setHover({ article: a, top: rect.top + 4, left: rect.right + 12 });
    }, 650);
  };
  const leaveHover = () => {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
  };

  const articleMenu = (a: ArticleSummary): MenuEntry[] => [
    ...(a.articleKind === "ai_merged"
      ? ([
          {
            icon: "arrow-left",
            label: t("dedup.undoMerge"),
            onClick: async () => {
              try {
                const res = await api.dedupUndoMerge(a.id);
                actions.refreshAfterBulk();
                // Keep the dedup bar and the reader back stack consistent:
                // the digest no longer exists, so no "open first" target,
                // id-list entry, or back entry may point at it.
                useDedupJob.getState().mergedDigestRemoved(a.id);
                useUi.getState().removeBackStackEntries([a.id]);
                if (useUi.getState().selectedArticleId === a.id) {
                  openArticle(res.restoredArticleIds[0] ?? null);
                }
                onToast(t("dedup.undoneToast", { count: res.restoredArticleIds.length }));
              } catch (e) {
                reportError(e);
              }
            },
          },
          { separator: true },
        ] as MenuEntry[])
      : []),
    { icon: "open", label: t("articleList.menuOpen"), shortcut: "⏎", onClick: () => openArticle(a.id) },
    ...(a.url
      ? ([
          {
            icon: "globe",
            label: t("articleList.menuOpenInBrowser"),
            shortcut: modCombo("O"),
            onClick: () => openUrl(a.url!).catch(() => {}),
          },
        ] as MenuEntry[])
      : []),
    { separator: true },
    {
      icon: a.isStarred ? "star-fill" : "star",
      label: a.isStarred ? t("articleList.menuUnstar") : t("articleList.menuStar"),
      shortcut: "S",
      onClick: () => actions.setStarred(a.id, !a.isStarred),
    },
    {
      icon: a.readLater ? "bookmark-fill" : "bookmark",
      label: a.readLater
        ? t("articleList.menuRemoveReadLater")
        : t("articleList.menuAddReadLater"),
      shortcut: "B",
      onClick: () => actions.setReadLater(a.id, !a.readLater),
    },
    {
      icon: a.isRead ? "circle" : "check",
      label: a.isRead ? t("articleList.menuMarkUnread") : t("articleList.menuMarkRead"),
      shortcut: "U",
      onClick: () => actions.setRead(a.id, !a.isRead),
    },
    ...(a.url
      ? ([
          { separator: true },
          {
            icon: "copy",
            label: t("articleList.menuCopyLink"),
            onClick: () =>
              navigator.clipboard
                .writeText(a.url!)
                .then(() => onToast(t("articleList.linkCopied")), () => {}),
          },
        ] as MenuEntry[])
      : []),
  ];

  // List translation only covers the article currently open in the reader.
  // Enqueuing every visible row on each scroll fired one request per row at the
  // translation engine — rate-limited engines such as Google answer 429 long
  // before a feed finishes — so unopened articles keep their original titles.
  useEffect(() => {
    if (listTranslateMode !== "auto") return;
    if (!translationSettingsReady) return;
    const opened = items.find((x) => x.id === selectedId);
    // A merged digest was already written in the user's target language —
    // re-translating the preview would spend a request to translate it back.
    if (opened?.articleKind === "ai_merged") return;
    if (opened) enqueueListTranslation([opened], targetLang, translateEngine);
  }, [
    enqueueListTranslation,
    items,
    listTranslateMode,
    translationSettingsReady,
    selectedId,
    targetLang,
    translateEngine,
  ]);
  const showCount = t("articleList.countArticles", {
    count: items.length,
    suffix: browse.hasNextPage ? "+" : "",
  });

  // Arrow-key navigation for the listbox (in addition to the global j/k).
  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    if (items.length === 0) return;
    e.preventDefault();
    const cur = items.findIndex((x) => x.id === selectedId);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : e.key === "ArrowDown"
            ? Math.min(items.length - 1, cur < 0 ? 0 : cur + 1)
            : Math.max(0, cur < 0 ? 0 : cur - 1);
    openArticle(items[next].id);
  };

  const setListTranslateMode = (mode: "off" | "auto") => {
    if (savingTranslateModeRef.current) return;
    savingTranslateModeRef.current = true;
    setSavingTranslateMode(true);
    api
      .setSetting("list_translate_mode", mode)
      .then(() => {
        qc.setQueryData(["setting", "list_translate_mode"], mode);
      })
      .catch((e) => reportError(e))
      .finally(() => {
        savingTranslateModeRef.current = false;
        setSavingTranslateMode(false);
      });
  };

  // AI dedup is a read-and-merge over unread articles — it has nothing to do
  // in the curated "starred" / "read later" views (merging there would eat
  // the user's saved items), so the button hides entirely.
  const canDedup =
    query.kind !== "starred" &&
    query.kind !== "readLater" &&
    query.kind !== "aiDedup";
  // Position of the open article within this run's merged digests, so the
  // banner's prev/next step through them in creation order. -1 = the open
  // article (if any) isn't one of them; "next" then starts at the first.
  const mergedIds = dedup.mergedArticleIds;
  const mergedIdx = selectedId == null ? -1 : mergedIds.indexOf(selectedId);
  const dedupStart = dedup.start;
  const [undoingRun, setUndoingRun] = useState(false);

  return (
    <div className="list" role="region" aria-labelledby="article-list-title">
      <div className="list-header" {...(isMac && { "data-tauri-drag-region": true })}>
        {/* Row 1: what the list is, how many, and the one-off actions. Title and
            count never compete with filters for horizontal room. */}
        <div className="list-head-row">
          <h1 className="list-title" id="article-list-title">
            {/* Smart views re-translate live; feed/folder/tag keep their own title. */}
            <span className="list-title-text">
              {query.kind === "feed" ||
              query.kind === "folder" ||
              query.kind === "tag" ||
              query.kind === "topic"
                ? queryLabel
                : t(`smart.${query.kind}`)}
            </span>
            <span className="count">
              {topicDetailMode
                ? null
                : browse.isLoading
                  ? t("common.loading")
                  : showCount}
            </span>
          </h1>
          <div className="list-head-actions">
            {topicId != null && (
              <span className="topic-list-actions">
                <button
                  type="button"
                  className="icon-btn"
                  title={t("topics.healthBtn")}
                  aria-label={t("topics.healthBtn")}
                  onClick={() => setTopicHealthId(topicId)}
                >
                  <Icon name="flask" size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("topics.editBtn")}
                  aria-label={t("topics.editBtn")}
                  disabled={!currentTopic}
                  onClick={() => setTopicEditId(topicId)}
                >
                  <Icon name="settings" size={14} />
                </button>
              </span>
            )}
          </div>
        </div>

        {/* Row 2: toolbar controls and action buttons aligned on one baseline. */}
        <div className="list-toolbar">
          {topicId != null && (
            <div className="s-seg" role="group" aria-label={t("topics.viewList")}>
              <button
                type="button"
                className={topicViewMode === "list" ? "on" : ""}
                aria-pressed={topicViewMode === "list"}
                onClick={() => setTopicViewMode("list")}
              >
                {t("topics.viewList")}
              </button>
              <button
                type="button"
                className={topicViewMode === "timeline" ? "on" : ""}
                aria-pressed={topicViewMode === "timeline"}
                onClick={() => setTopicViewMode("timeline")}
              >
                {t("topics.viewTimeline")}
              </button>
            </div>
          )}
          {/* Filter the generic browse/topic query. One compact select instead of
              four pills: at a narrow pane the pills alone were wider than the
              list. TopicDetailList has its own evidence/briefing filters and
              ignores this one, so in detail mode it would look active while
              changing nothing on screen. Rendered only once a triage run has
              produced something to filter, so a fresh library has no placeholder. */}
          {!triageProtected && !timelineMode && !topicDetailMode && triageCounts.data &&
            (triageCounts.data.allVisible > triageCounts.data.untriaged ||
              triageCounts.data.lowReview > 0 ||
              triageFilter !== "all") && (
              <select
                className="s-select triage-filter-select"
                aria-label={t("triage.runBtn")}
                value={triageFilter}
                onChange={(e) => setTriageFilter(e.target.value as TriageFilter)}
              >
                {(
                  [
                    ["all", t("triage.filterAll"), triageCounts.data.allVisible],
                    ["pick", t("triage.filterPick"), triageCounts.data.pick],
                    ["untriaged", t("triage.filterUntriaged"), triageCounts.data.untriaged],
                    ["low", t("triage.filterLow"), triageCounts.data.lowReview],
                  ] as [TriageFilter, string, number][]
                ).map(([key, label, count]) => (
                  <option key={key} value={key}>
                    {key === "pick" ? "✦ " : ""}
                    {label} {count}
                  </option>
                ))}
              </select>
            )}
          {listTranslateModeSetting.isError && listTranslateModeSetting.data === undefined ? (
            <div
              className="list-translate-error-actions"
              role="group"
              aria-label={t("articleList.translateMode")}
            >
              <button
                type="button"
                className="list-action-btn"
                disabled={savingTranslateMode}
                title={t("articleList.translateOff")}
                onClick={() => setListTranslateMode("off")}
              >
                {t("articleList.translateOffShort")}
              </button>
              <button
                type="button"
                className="list-action-btn"
                disabled={savingTranslateMode}
                title={t("articleList.translateAuto")}
                onClick={() => setListTranslateMode("auto")}
              >
                {t("articleList.translateAutoShort")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={`list-toggle-btn${listTranslateMode === "auto" ? " on" : ""}`}
              aria-pressed={listTranslateMode === "auto"}
              disabled={savingTranslateMode || !listTranslateModeSetting.isFetched}
              title={t(
                listTranslateMode === "auto"
                  ? "articleList.translateToggleOn"
                  : "articleList.translateToggleOff",
              )}
              onClick={() =>
                setListTranslateMode(listTranslateMode === "auto" ? "off" : "auto")
              }
            >
              <span className="list-toggle-pill" aria-hidden="true">
                <span className="list-toggle-thumb" />
              </span>
              <span>{t("articleList.translateAutoShort")}</span>
            </button>
          )}
          {canDedup && (
            <button
              type="button"
              className={`list-action-btn${dedupRunning ? " is-running" : ""}`}
              disabled={dedupRunning}
              title={t("dedup.buttonTooltip")}
              onClick={() => {
                const scopeTitle =
                  query.kind === "feed" ||
                  query.kind === "folder" ||
                  query.kind === "tag" ||
                  query.kind === "topic"
                    ? queryLabel
                    : t(`smart.${query.kind}`);
                void dedupStart(query, scopeTitle, () => {
                  actions.refreshAfterBulk();
                });
              }}
            >
              <Icon
                name={dedupRunning ? "refresh" : "layers"}
                size={11}
                className={dedupRunning ? "spinning" : undefined}
              />
              <span>
                {dedupRunning ? t("dedup.runningShort") : t("dedup.buttonShort")}
              </span>
            </button>
          )}
          {!timelineMode && (
            <div className="list-toolbar-actions">
              {!topicDetailMode && (
                <>
                  <select
                    className="s-select article-sort-select"
                    aria-label={t("articleList.sort")}
                    title={t("articleList.sort")}
                    value={articleSort}
                    onChange={(event) => {
                      setReveal(null);
                      setLocate(null);
                      setArticleSort(event.target.value as ArticleSort);
                      virt.scrollToOffset(0);
                    }}
                  >
                    <ArticleSortOptions />
                  </select>
                  <button
                    type="button"
                    className={`list-meta-btn ${unreadOnly ? "on" : ""}`}
                    onClick={toggleUnreadOnly}
                    title={`${t("articleList.hideRead")} · ${
                      unreadOnly ? t("articleList.unreadOnly") : t("smart.all")
                    }`}
                    aria-label={t("articleList.hideRead")}
                  >
                    <Icon name={unreadOnly ? "eye-off" : "eye"} size={12} />
                  </button>
                </>
              )}
              {!triageProtected && (
                <div className="triage-controls">
                  <button
                    type="button"
                    className={`list-meta-btn ${triageRun.running ? "spinning" : ""}`}
                    onClick={startTriage}
                    disabled={triageRun.mode === "all"}
                    title={t(triageRun.running ? "triage.queueNext" : "triage.runBtn")}
                    aria-label={t(triageRun.running ? "triage.queueNext" : "triage.runBtn")}
                  >
                    <Icon name="sparkle" size={12} />
                  </button>
                  <button
                    type="button"
                    className="list-meta-btn"
                    aria-haspopup="menu"
                    aria-expanded={!!triageMenu}
                    aria-label={t("triage.options")}
                    title={t("triage.options")}
                    disabled={triageRun.running}
                    onClick={(event) => {
                      const { left, bottom } = event.currentTarget.getBoundingClientRect();
                      void triageCounts.refetch();
                      setTriageMenu({ x: left, y: bottom + 4 });
                    }}
                  >
                    <Icon name="chevron-down" size={11} />
                  </button>
                </div>
              )}
              <button
                type="button"
                className="list-meta-btn"
                onClick={markAll}
                title={`${t("articleList.markAllRead")} · ${t("articleList.markRead")}`}
                aria-label={t("articleList.markAllRead")}
              >
                <Icon name="check-all" size={12} />
              </button>
            </div>
          )}
        </div>

        {triageMenu && (
          <ContextMenu
            {...triageMenu}
            header={<TriageStats counts={triageCounts.data} error={triageCounts.isError} />}
            onClose={() => setTriageMenu(null)}
            items={[
              { label: t("triage.runCurrent"), onClick: startTriage },
              { label: t("triage.runUnread"), onClick: () => void confirmBulk(true) },
              { label: t("triage.runAll"), onClick: () => void confirmBulk(false) },
              { separator: true },
              { label: t("triage.retryFailed"), onClick: () => triageRun.start({ query, unreadOnly, mode: "retry" }) },
            ]}
          />
        )}
        {bulkTriage && (
          <ConfirmDialog
            title={t(bulkTriage.unreadOnly ? "triage.runUnread" : "triage.runAll")}
            message={t("triage.confirmBulk", { count: bulkTriage.count })}
            confirmLabel={t("triage.runBtn")}
            danger={false}
            onClose={() => setBulkTriage(null)}
            onConfirm={() => triageRun.start({
              query: { kind: "all" }, unreadOnly: bulkTriage.unreadOnly, mode: "all", limit: bulkTriage.count,
            })}
          />
        )}
        {triageRun.running && (
          <div className="triage-progress-bar" role="status">
            <span>
              {t("triage.running", { done: triageRun.progress?.done ?? 0, total: triageRun.progress?.total ?? 0 })}
              {triageRun.progress && t("triage.remaining", { count: triageRun.progress.total - triageRun.progress.done })}
              {triageRun.queued > 0 && t("triage.queued", { count: triageRun.queued })}
            </span>
            <button type="button" onClick={triageRun.pause}>{t("triage.pause")}</button>
          </div>
        )}
        {!triageRun.running && triageRun.notice && (
          <div className="triage-notice is-warn" role="status">
            <span>
              {triageRun.notice === "budget" && t("triage.budgetPaused")}
              {triageRun.notice === "fallback" && t("triage.textFallback")}
              {triageRun.notice === "paused" && t("triage.cancelledToast")}
              {triageRun.notice === "partial" && t("triage.partialFailed", { count: triageRun.retry?.count ?? 0 })}
            </span>
            {triageRun.notice === "partial" && triageRun.retry && (
              <button type="button" onClick={() => triageRun.start(triageRun.retry!.job)}>
                {t("triage.retryFailed")}
              </button>
            )}
            {(triageRun.notice === "paused" || triageRun.notice === "budget") && (
              <button type="button" onClick={triageRun.resume}>{t("triage.resume")}</button>
            )}
            <button type="button" className="triage-notice-close" aria-label={t("common.close")} onClick={triageRun.dismiss}>
              ×
            </button>
          </div>
        )}

        {pendingListRefresh && !timelineMode && !topicDetailMode && (
          <div className="list-refresh-bar" role="status">
            <span className="list-refresh-bar-text">
              {t("articleList.pendingRefreshBanner")}
            </span>
            <button
              type="button"
              className="list-refresh-bar-action"
              onClick={() => {
                useUi.getState().consumePendingListRefresh();
                if (listAnchor !== 0) useUi.getState().setListAnchor(0);
                void qc.invalidateQueries({ queryKey: ["articles"] });
                void qc.invalidateQueries({ queryKey: ["triage-counts"] });
                virt.scrollToOffset(0);
              }}
            >
              {t("articleList.pendingRefreshAction")}
            </button>
          </div>
        )}

        {dedup.phase !== "idle" && (
          <div className="list-dedup-bar" role="status">
            <span className="list-dedup-bar-text">
              {dedup.phase === "scanning" &&
                t("dedup.scanning", { count: dedup.candidateCount })}
              {dedup.phase === "merging" &&
                t("dedup.merging", {
                  // Failed clusters are finished clusters — count them so the
                  // index doesn't stall one behind after each failure.
                  current: Math.min(
                    dedup.doneClusters + dedup.failedCount + 1,
                    Math.max(1, dedup.clusterCount),
                  ),
                  total: dedup.clusterCount,
                  topic: dedup.currentTopic,
                })}
              {dedup.phase === "done" &&
                (dedup.cancelled
                  ? t("dedup.doneCancelled", { clusters: dedup.clusterCount })
                  : dedup.clusterCount > 0
                    ? t("dedup.doneSummary", {
                        sources: dedup.mergedSourceCount,
                        clusters: dedup.clusterCount,
                      })
                    : dedup.failedCount > 0
                      ? t("dedup.doneAllFailed", { count: dedup.failedCount })
                      : t("dedup.noDuplicates"))}
              {dedup.phase === "error" && (dedup.errorMessage || t("error.unknown"))}
            </span>

            {(dedup.phase === "scanning" || dedup.phase === "merging") && (
              <button
                type="button"
                className="list-dedup-bar-action"
                onClick={() => dedup.cancel()}
              >
                {t("dedup.cancel")}
              </button>
            )}

            {dedup.phase === "done" && dedup.firstMergedArticleId != null && (
              <button
                type="button"
                className="list-dedup-bar-action"
                onClick={() => openArticle(dedup.firstMergedArticleId!)}
              >
                {t("dedup.openFirst")}
              </button>
            )}

            {dedup.phase === "done" && mergedIds.length > 0 && (
              <>
                <button
                  type="button"
                  className="list-dedup-bar-action"
                  disabled={mergedIdx <= 0}
                  onClick={() => openArticle(mergedIds[mergedIdx - 1])}
                >
                  {t("dedup.prev")}
                </button>
                <button
                  type="button"
                  className="list-dedup-bar-action"
                  disabled={mergedIdx >= mergedIds.length - 1}
                  onClick={() => openArticle(mergedIds[mergedIdx + 1])}
                >
                  {t("dedup.next")}
                </button>
              </>
            )}

            {dedup.phase === "done" && dedup.clusterCount > 0 && dedup.runId && (
              <button
                type="button"
                className="list-dedup-bar-action"
                disabled={undoingRun}
                onClick={async () => {
                  if (undoingRun || !dedup.runId) return;
                  setUndoingRun(true);
                  // Pin this undo to the run it started from: a newer run may
                  // begin while the IPC call is in flight, and only the
                  // matching banner may be dismissed afterwards.
                  const runIdAtClick = dedup.runId;
                  const mergedIdsAtClick = dedup.mergedArticleIds;
                  try {
                    const res = await api.dedupUndoRun(runIdAtClick);
                    actions.refreshAfterBulk();
                    useUi.getState().removeBackStackEntries(mergedIdsAtClick);
                    const curSelected = useUi.getState().selectedArticleId;
                    if (curSelected != null && mergedIdsAtClick.includes(curSelected)) {
                      openArticle(res.restoredArticleIds[0] ?? null);
                    }
                    if (useDedupJob.getState().runId === runIdAtClick) {
                      dedup.dismissBanner();
                    }
                    onToast(t("dedup.undoneToast", { count: res.restoredArticleIds.length }));
                  } catch (e) {
                    reportError(e);
                  } finally {
                    setUndoingRun(false);
                  }
                }}
              >
                {t("dedup.undoRun")}
              </button>
            )}

            {(dedup.phase === "done" || dedup.phase === "error") && (
              <button
                type="button"
                className="list-dedup-bar-action"
                aria-label={t("common.close")}
                onClick={() => dedup.dismissBanner()}
              >
                <Icon name="x" size={11} />
              </button>
            )}
          </div>
        )}
      </div>

      {timelineMode && topicId != null && (
        <TopicTimelineView
          key={topicId}
          topicId={topicId}
          topicName={currentTopic?.name ?? queryLabel}
          days={topicDays}
          onDaysChange={setTopicDays}
          onOpenArticle={(id) => openArticle(id)}
          selectedArticleId={selectedId}
        />
      )}
      {topicDetailMode && topicId != null && (
        <TopicDetailList
          topicId={topicId}
          onOpenHealth={() => setTopicHealthId(topicId)}
          onRunTriage={() => startTriage()}
        />
      )}
      {!timelineMode && !topicDetailMode && (
      <div
        className="list-scroll"
        ref={scrollRef}
      >
        {browse.isLoading && (
          <div>
            {Array.from({ length: 7 }).map((_, i) => (
              <div className="sk-art" key={i}>
                <div className="sk-line" style={{ width: "40%" }} />
                <div className="sk-line" style={{ width: "92%", height: 12 }} />
                <div className="sk-line" style={{ width: "70%" }} />
              </div>
            ))}
          </div>
        )}

        {/* A failed fetch must not masquerade as "all caught up". */}
        {!browse.isLoading && browse.isError && items.length === 0 && (
          <div className="empty" style={{ height: 240 }}>
            <div className="glyph">
              <Icon name="alert" size={22} />
            </div>
            <div>{t("articleList.loadError")}</div>
            <button
              className="empty-retry"
              onClick={() => browse.refetch()}
              disabled={browse.isFetching}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}

        {!browse.isLoading && !browse.isError && items.length === 0 && (
          <div className="empty" style={{ height: 240 }}>
            <div className="glyph">
              <Icon name="check" size={22} />
            </div>
            <div>
              {topicId != null
                ? t("topics.emptyArticles")
                : !triageProtected && triageFilter === "low"
                  ? t("triage.emptyLow")
                  : !triageProtected && triageFilter === "pick"
                    ? t("triage.emptyPick")
                    : !triageProtected && triageFilter === "untriaged"
                      ? t("triage.emptyUntriaged")
                      : t("articleList.emptyState")}
            </div>
            {topicId != null && (
              <div className="topic-empty-actions">
                <button
                  type="button"
                  onClick={() => setTopicHealthId(topicId)}
                >
                  🩺 {t("topics.emptyTryHealth")}
                </button>
                <button type="button" onClick={() => startTriage()}>
                  ⚡ {t("topics.emptyRunTriage")}
                </button>
              </div>
            )}
          </div>
        )}

        {!browse.isLoading && items.length > 0 && (
          <div
            role="listbox"
            tabIndex={0}
            aria-labelledby="article-list-title"
            aria-activedescendant={
              selectedId != null ? `option-article-${selectedId}` : undefined
            }
            onKeyDown={onListKeyDown}
            style={{
              height: virt.getTotalSize(),
              position: "relative",
              width: "100%",
            }}
          >
            {vItems.map((vi) => {
              const a = items[vi.index];
              const feed = feedById[a.feedId];
              const liveTranslation =
                listTranslationJobs[listTranslationKey(a.id, targetLang, translateEngine)];
              const rt = resolveRowTranslation(
                a,
                liveTranslation,
                listTranslateMode,
                t("error.unknown"),
              );
              return (
                // Key by the virtual slot, not the article id. The window of
                // rendered rows is a fixed band that slides as you scroll, so
                // keying by index lets React keep the same ~dozen DOM nodes
                // mounted and just swap their content + transform. Keying by
                // `a.id` instead remounts a node every time the window slides,
                // restarting `measureElement` from its estimate each time — a
                // freshly mounted row briefly reports the 98px estimate before
                // the real ~130px is measured, so the row below it renders too
                // high and overlaps. (It also collides when offset pagination
                // returns the same article on two pages.)
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={virt.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <div
                    className={`art ${viewMode === "card" ? "card" : ""} ${
                      selectedId === a.id ? "active" : ""
                    } ${a.isRead ? "read" : ""}`}
                    role="option"
                    id={`option-article-${a.id}`}
                    aria-selected={selectedId === a.id}
                    onClick={() => openArticle(a.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, article: a });
                    }}
                    onMouseEnter={(e) => onHover(a, e)}
                    onMouseLeave={leaveHover}
                  >
                    {viewMode === "card" && showCardThumbs && (
                      <CardThumb article={a} />
                    )}
                    <div className="art-head">
                      {!a.isRead && <span className="art-dot" />}
                      <span className="art-feed">{a.feedTitle}</span>
                      {a.articleKind === "ai_merged" ? (
                        // A merged digest may live inside a non-RSS feed (the
                        // Feed-scope merge hangs it on the merged feed) — the
                        // AI badge replaces the platform badge there, never
                        // stacks with it. Doesn't depend on `feed` resolving:
                        // global/folder virtual sources aren't in listFeeds.
                        <span className="src-badge ai-merged-badge">
                          <Icon name="layers" size={10} />
                          {t("dedup.mergedBadge", { count: a.mergedSourceCount })}
                        </span>
                      ) : (
                        feed &&
                        feed.sourceType !== "rss" &&
                        // An rsshub subscription reads like an ordinary RSS
                        // feed (it literally is one — served by the local
                        // engine), so it gets no source badge.
                        feed.sourceType !== "rsshub" && (
                        <span className="src-badge">{feed.sourceType}</span>
                      )
                      )}
                      <span className="art-sep">·</span>
                      <span className="art-time">{relTime(a.publishedAt)}</span>
                      {(rt.isTranslating || rt.error) && (
                        <span
                          className={`art-translate-status ${
                            rt.error ? "error" : "loading"
                          }`}
                          data-no-hover-preview
                          title={
                            rt.error || t("articleList.translateStatusLoading")
                          }
                          aria-label={
                            rt.error || t("articleList.translateStatusLoading")
                          }
                          onMouseEnter={leaveHover}
                        >
                          <Icon
                            name={rt.error ? "alert" : "refresh"}
                            size={11}
                            className={rt.error ? undefined : "spinning"}
                          />
                        </span>
                      )}
                      {a.isStarred && (
                        <span className="art-star">
                          <Icon name="star-fill" size={12} />
                        </span>
                      )}
                      {a.readLater && !a.isStarred && (
                        <span className="art-star">
                          <Icon name="bookmark-fill" size={12} />
                        </span>
                      )}
                    </div>
                    <div className="art-title-row">
                      <h3
                        className="art-title"
                        title={rt.hasTranslation ? a.title : undefined}
                      >
                        {rt.title}
                      </h3>
                      <TriageBadge triage={a.triage} variant="row" />
                    </div>
                    {rt.snippet && (
                      <p
                        className="art-snippet"
                        title={rt.hasTranslation ? (a.snippet ?? undefined) : undefined}
                      >
                        {rt.snippet}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {browse.isFetchNextPageError && (
          <div className="list-load-more-retry">
            <button
              type="button"
              className="empty-retry"
              onClick={() => browse.fetchNextPage()}
              disabled={browse.isFetchingNextPage}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}
        <div style={{ height: 60 }} />
      </div>
      )}

      {/* The drawer is a second full list; in timeline mode there is nothing
          for it to page through, and keeping it mounted only burns layout. */}
      {!triageProtected && triageFilter === "all" && !timelineMode && (
        <TriageDrawer
          query={query}
          unreadOnly={unreadOnly}
          lowCount={triageCounts.data?.lowReview ?? 0}
          onOpenArticle={(id) => {
            // Switch to the Low pill so the opened row exists in the visible
            // list (and `article_index` can locate it); `All` folds it away.
            setTriageFilter("low");
            openArticle(id);
          }}
          onRescued={() => {
            void qc.invalidateQueries({ queryKey: ["triage-counts"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          }}
        />
      )}

      {hover && <HoverPreview {...hover} feedTitle={hover.article.feedTitle} />}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={articleMenu(menu.article)}
          onClose={() => setMenu(null)}
        />
      )}

      {topicHealthId != null && (
        <TopicHealthDialog
          topicId={topicHealthId}
          topicName={
            topicsQuery.data?.find((tp) => tp.id === topicHealthId)?.name ?? queryLabel
          }
          onClose={() => setTopicHealthId(null)}
        />
      )}
      {/* Mount only once the target topic has loaded: mounting with `null` would
          turn "edit" into "create" and never re-initialise the blank fields. */}
      {editTopic && (
        <TopicEditorDialog
          topic={editTopic}
          onSaved={() => {
            void qc.invalidateQueries({ queryKey: ["topics"] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
            void qc.invalidateQueries({ queryKey: ["topic-timeline", editTopic.id] });
            void qc.invalidateQueries({ queryKey: ["topic-articles", editTopic.id] });
          }}
          onClose={() => setTopicEditId(null)}
        />
      )}
    </div>
  );
}

/** Card-view thumbnail: the article image, or nothing. When a card has no
 *  usable image — none supplied and none extractable from the body, or the
 *  image fails to load — the card simply renders without a thumbnail rather
 *  than showing a generic placeholder. */
function CardThumb({ article }: { article: ArticleSummary }) {
  const [broken, setBroken] = useState(false);
  // The virtualizer recycles this instance across rows — clear the error
  // flag whenever the image URL changes.
  useEffect(() => setBroken(false), [article.imageUrl]);

  if (!article.imageUrl || broken) return null;

  return (
    <div className="art-thumb">
      <img
        src={article.imageUrl}
        alt=""
        loading="lazy"
        onError={() => setBroken(true)}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
        }}
      />
    </div>
  );
}

function HoverPreview({
  article,
  top,
  left,
  feedTitle,
}: Hover & { feedTitle: string }) {
  // Clamp the preview inside the viewport. The card is a fixed 340px wide;
  // the 192px height below pairs with the 8px margin to keep the historical
  // `innerHeight - 200` bottom pull-back. The shared helper bounds both edges
  // so a narrow/short window can't shove the preview off the top-left corner.
  const { left: adjLeft, top: adjTop } = clampToViewport({
    x: left,
    y: top,
    width: 340,
    height: 192,
    margin: 8,
  });
  return (
    <div className="hover-preview" style={{ top: adjTop, left: adjLeft }}>
      <div className="hp-feed">{feedTitle}</div>
      <div className="hp-title">{article.title}</div>
      {article.snippet && <div className="hp-body">{article.snippet}</div>}
      <div className="hp-meta">
        {[article.author, relTime(article.publishedAt)].filter(Boolean).join(" · ")}
      </div>
    </div>
  );
}
