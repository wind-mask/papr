import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "./api";
import { useUi, READER_FONTS, resolveMode, systemPrefersDark } from "./store";
import type { Palette, ResolvedMode } from "./store";
import { useArticleActions } from "./hooks/articleActions";
import { readCurrentItems } from "./lib/currentList";
import { checkForUpdates } from "./lib/updater";
import { useToasts, toast as toastApi, reportError } from "./toast";
import { isComposingKey } from "./lib/ime";
import type { ArticleQuery, ArticleSummary, Feed } from "./types";
import Sidebar from "./components/Sidebar";
import ArticleList from "./components/ArticleList";
import Reader from "./components/Reader";
import AIChatPanel from "./components/AIChatPanel";
import AIBriefingView from "./components/AIBriefingView";
import CommandPalette, { type CommandAction } from "./components/CommandPalette";
import SettingsDialog from "./components/SettingsDialog";
import BudgetGuardBanner from "./components/BudgetGuardBanner";
import AddFeedDialog from "./components/AddFeedDialog";
import EditFeedDialog from "./components/EditFeedDialog";
import ExploreDialog from "./components/ExploreDialog";
import RsshubMarketplaceDialog from "./components/RsshubMarketplaceDialog";
import PromptDialog from "./components/PromptDialog";
import PlayerBar from "./components/PlayerBar";
import ResizeHandle from "./components/ResizeHandle";
import Icon from "./components/Icon";
import { PANEL_BOUNDS } from "./store";

// The accent per (palette, mode), fed to --accent / --accent-soft / --accent-ink.
// `accent` is the mark, `soft` the active-row/selection wash, `ink` text on that
// wash. Paper keeps the terracotta clay brand mark in both modes; Frost and
// Contrast use a system-blue so those families read cool. "One accent, used
// rarely" still holds — it only ever tints small marks.
const ACCENTS: Record<Palette, Record<ResolvedMode, { accent: string; soft: string; ink: string }>> = {
  paper: {
    light: { accent: "oklch(0.60 0.13 38)", soft: "oklch(0.94 0.04 50)", ink: "oklch(0.42 0.10 38)" },
    dark: { accent: "oklch(0.74 0.13 45)", soft: "oklch(0.32 0.06 40)", ink: "oklch(0.80 0.10 45)" },
  },
  frost: {
    light: { accent: "#007AFF", soft: "rgba(0, 122, 255, 0.13)", ink: "#0062CC" },
    dark: { accent: "#0A84FF", soft: "rgba(10, 132, 255, 0.20)", ink: "#6FB4FF" },
  },
  contrast: {
    light: { accent: "#0057D9", soft: "rgba(0, 87, 217, 0.14)", ink: "#003E9E" },
    dark: { accent: "#0A84FF", soft: "rgba(10, 132, 255, 0.24)", ink: "#8CC4FF" },
  },
};

// Native window backing per (palette, mode). The webview is made non-opaque in
// lib.rs (to kill the white resize flash), so a resize exposes THIS colour in
// the strip the webview hasn't repainted yet. Each mirrors that theme's
// `--reader` (the widest pane, and the edge a resize is dragged from) so the
// strip blends. Keep in lockstep with `--reader` / `--resize-backing` in
// styles.css and the cold-start match in lib.rs.
const BACKING: Record<Palette, Record<ResolvedMode, string>> = {
  paper: { light: "#FBF9F3", dark: "#1D1E1F" },
  frost: { light: "#FFFFFF", dark: "#1D1F23" },
  contrast: { light: "#FFFFFF", dark: "#000000" },
};

// "#RRGGBB" → [r, g, b]. Used to hand the native backing colour to the
// set_native_backing command, which paints macOS surfaces the JS setters miss.
function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

export default function App() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const palette = useUi((s) => s.palette);
  const mode = useUi((s) => s.mode);
  const density = useUi((s) => s.density);
  // OS colour scheme, tracked live so `mode: "system"` follows it without a
  // restart. Only matters while `mode === "system"`, but the listener is cheap
  // and always mounted so a switch to System takes effect immediately.
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = () => setSystemDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  // The concrete light/dark actually applied: `mode` unless it's "system", in
  // which case the OS decides.
  const effectiveMode: ResolvedMode = mode === "system" ? (systemDark ? "dark" : "light") : mode;
  const readerFont = useUi((s) => s.readerFont);
  const readerSize = useUi((s) => s.readerSize);
  const readerLeading = useUi((s) => s.readerLeading);
  const readerWidth = useUi((s) => s.readerWidth);
  const sidebarWidth = useUi((s) => s.sidebarWidth);
  const listWidth = useUi((s) => s.listWidth);
  const aiChatWidth = useUi((s) => s.aiChatWidth);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const briefingOpen = useUi((s) => s.briefingOpen);
  const reduceMotion = useUi((s) => s.prefs.reduceMotion);
  const focusMode = useUi((s) => s.focusMode);

  const activeToast = useToasts((s) => s.current);
  const dismissToast = useToasts((s) => s.dismiss);
  const [refreshing, setRefreshing] = useState(false);
  const [cpOpen, setCpOpen] = useState(false);
  const [settings, setSettings] = useState<{ open: boolean; section?: string }>({
    open: false,
  });
  const [addFeed, setAddFeed] = useState(false);
  // Feed URL handed over by a `papr://subscribe` deep link (browser extension).
  const [addFeedUrl, setAddFeedUrl] = useState<string | undefined>(undefined);
  // The standalone Explore (curated-directory marketplace) dialog.
  const [explore, setExplore] = useState(false);
  const [rsshubMarket, setRsshubMarket] = useState(false);
  const [newFolder, setNewFolder] = useState(false);
  // The sidebar's feed-edit dialog (URL + per-feed settings). Owned here — not
  // in the Sidebar — so its open state joins the modal mirror below and the
  // reader's floating webview hides while it is up.
  const [editFeed, setEditFeed] = useState<Feed | null>(null);

  // Mirror "any covering modal is open" into the store. The reader's
  // original-page view is a native child webview that floats above the whole
  // DOM, so it would occlude a dialog opened over the reader (issue #54). The
  // reader watches this flag and tears the view down while a modal is up.
  const setModalOpen = useUi((s) => s.setModalOpen);
  const topicModalCount = useUi((s) => s.topicModalCount);
  useEffect(() => {
    setModalOpen(
      cpOpen ||
        settings.open ||
        addFeed ||
        explore ||
        newFolder ||
        !!editFeed ||
        topicModalCount > 0,
    );
  }, [
    cpOpen,
    settings.open,
    addFeed,
    explore,
    newFolder,
    editFeed,
    topicModalCount,
    setModalOpen,
  ]);

  // ── apply appearance to the document root ──
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = palette;
    root.dataset.mode = effectiveMode;
    root.dataset.density = density;
    // Keep the backend's pre-paint copy on the *resolved* mode, so an OS scheme
    // change while running (mode: "system") is reflected on the next launch too.
    api.setSetting("mode", effectiveMode).catch(() => {});
    const a = ACCENTS[palette][effectiveMode];
    root.style.setProperty("--accent", a.accent);
    root.style.setProperty("--accent-soft", a.soft);
    root.style.setProperty("--accent-ink", a.ink);
    // Keep the native window backing on the themed reader colour. The webview is
    // non-opaque on macOS (see backing.rs), so a live resize exposes the NSWindow
    // background in the strip the webview hasn't repainted yet — use --reader so
    // that strip blends with the reader pane it sits next to. (On Win/Linux the
    // webview is opaque, so setBackgroundColor here mainly covers their own
    // resize/overscroll; harmless on macOS where it's the NSWindow colour.)
    const backing = BACKING[palette][effectiveMode];
    getCurrentWindow().setBackgroundColor(backing).catch(() => {});
    getCurrentWebview().setBackgroundColor(backing).catch(() => {});
    // macOS only: the calls above can't reach `underPageBackgroundColor`, the
    // overscroll/resize *gutter* that otherwise stays stuck on the light config
    // colour and flashes white at a fast-resize edge. set_native_backing pins it
    // (plus drawsBackground + NSWindow) in one shot; a no-op off macOS.
    const [r, g, b] = hexRgb(backing);
    invoke("set_native_backing", { r, g, b }).catch(() => {});
  }, [palette, effectiveMode, density]);

  // ── dismiss the boot splash once the app shell has mounted ──
  useEffect(() => {
    const el = document.getElementById("app-loading");
    if (!el) return;
    el.classList.add("hide");
    const timer = window.setTimeout(() => el.remove(), 360);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = String(reduceMotion);
  }, [reduceMotion]);

  // Apply the startup view preference once, on first mount.
  useEffect(() => {
    const { startupView, hideReadOnStartup } = useUi.getState().prefs;
    // Smart-view header labels in the *current* UI language. Smart-view
    // selections persist a translated label into `lastView`; re-deriving it
    // here keeps the header correct after a language switch (a feed/folder/tag
    // label is a proper name, so that case keeps the persisted value).
    const labels: Record<string, string> = {
      all: t("smart.all"),
      unread: t("smart.unread"),
      starred: t("smart.starred"),
      readLater: t("smart.readLater"),
      aiDedup: t("smart.aiDedup"),
    };
    if (startupView !== "last" && labels[startupView]) {
      useUi
        .getState()
        .select({ kind: startupView } as ArticleQuery, labels[startupView]);
    } else if (startupView === "last") {
      // Restore the view that was open when the app last closed.
      try {
        const raw = localStorage.getItem("lastView");
        if (raw) {
          const saved = JSON.parse(raw) as { query?: ArticleQuery; label?: string };
          if (saved.query?.kind) {
            // The persisted label was captured in whatever language was
            // active when the view was last selected — for a smart view it
            // would now be stale if the user has since changed languages, so
            // re-translate it from the current locale.
            const label = labels[saved.query.kind] ?? saved.label ?? "";
            useUi.getState().select(saved.query, label);
          }
        }
      } catch {
        /* ignore a corrupt persisted value */
      }
    }
    if (hideReadOnStartup && !useUi.getState().unreadOnly) {
      useUi.getState().toggleUnreadOnly();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const root = document.documentElement.style;
    const font = READER_FONTS[readerFont];
    root.setProperty("--reader-font", font.stack);
    root.setProperty("--reader-font-adjust", font.adjust);
    root.setProperty("--reader-size", `${readerSize}px`);
    root.setProperty("--reader-leading", String(readerLeading / 100));
    root.setProperty("--reader-width", `${readerWidth}px`);
  }, [readerFont, readerSize, readerLeading, readerWidth]);

  // ── apply the draggable pane widths as the grid CSS variables ──
  // These drive `.window`'s grid columns; the resize handles write to the
  // store, the store persists, and this mirrors the value back onto the
  // document root.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--col-sidebar", `${sidebarWidth}px`);
    root.setProperty("--col-list", `${listWidth}px`);
    root.setProperty("--col-ai-chat", `${aiChatWidth}px`);
  }, [sidebarWidth, listWidth, aiChatWidth]);

  // ── toast ──
  // The store owns the queue; App owns only the dwell timer and the render.
  const showToast = toastApi.show;
  useEffect(() => {
    if (!activeToast) return;
    const timer = window.setTimeout(
      () => dismissToast(activeToast.id),
      activeToast.duration,
    );
    return () => window.clearTimeout(timer);
  }, [activeToast, dismissToast]);

  // Article-action failures route to an error toast, not a silent default one.
  const actions = useArticleActions(toastApi.error);

  // ── background refresh events from the Rust scheduler & mobile web client ──
  // Feeds / counts refresh immediately (live sidebar numbers are harmless),
  // but the visible article list is NOT refetched here: the user may be parked
  // on it mid-read, and a refetch would drop rows out from under them — with
  // "unread only" on, the article they just opened goes read and vanishes,
  // losing their place. Those events queue behind `pendingListRefresh`
  // instead; ArticleList drains the backlog when the list context changes
  // (feed / folder / tag / filter / sort / anchor), i.e. once the user has
  // left the list that was being protected. User-initiated refreshes (⌘R,
  // mark-all-read) still refetch immediately — explicit intent.
  useEffect(() => {
    // A refresh emits `feeds-updated` every few seconds for as long as its
    // slower legs run, so invalidate once per burst instead of once per event;
    // otherwise the sidebar refetched its whole query set for minutes.
    const invalidateSidebarCounts = () => {
      qc.invalidateQueries({ queryKey: ["feeds"] });
      qc.invalidateQueries({ queryKey: ["folders"] });
      qc.invalidateQueries({ queryKey: ["counts"] });
      qc.invalidateQueries({ queryKey: ["tags"] });
    };
    // Topic lanes follow `feeds-updated` through Sidebar's own listener (the
    // single owner of those keys); `mobile-sync` has no such listener, so
    // that path invalidates them here.
    const invalidateTopics = () => {
      qc.invalidateQueries({ queryKey: ["topics"] });
      qc.invalidateQueries({ queryKey: ["topic-articles"] });
      qc.invalidateQueries({ queryKey: ["article-topics"] });
    };
    let disposed = false;
    let flush: number | null = null;
    const scheduleRefresh = () => {
      // Record the pending list refresh at once: a navigation in the next
      // 500 ms must see the flag, and no later timer tick can re-trigger the
      // list's effect for it. Only the query invalidation is coalesced.
      useUi.getState().markListRefreshPending();
      if (flush != null) return;
      flush = window.setTimeout(() => {
        flush = null;
        if (disposed) return;
        invalidateSidebarCounts();
      }, 500);
    };
    const unlisteners: Array<() => void> = [];
    const register = (p: Promise<() => void>) => {
      void p
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    register(listen("feeds-updated", scheduleRefresh));
    register(
      listen("mobile-sync", () => {
        if (disposed) return;
        if (flush != null) {
          window.clearTimeout(flush);
          flush = null;
        }
        invalidateSidebarCounts();
        invalidateTopics();
        useUi.getState().markListRefreshPending();
        qc.invalidateQueries({ queryKey: ["article"] });
        qc.invalidateQueries({ queryKey: ["cp-search"] });
      }),
    );
    return () => {
      disposed = true;
      if (flush != null) window.clearTimeout(flush);
      for (const fn of unlisteners) fn();
    };
  }, [qc]);

  // ── "Settings…" from the menu-bar tray ──
  useEffect(() => {
    const un = listen("tray-open-settings", () => setSettings({ open: true }));
    return () => {
      un.then((f) => f());
    };
  }, []);

  // ── papr://subscribe deep links from the browser extension (F6) ──
  useEffect(() => {
    const un = listen<string>("deep-link-subscribe", (e) => {
      setAddFeedUrl(e.payload);
      setAddFeed(true);
    });
    // A cold-start link arrives during the backend's `setup()` — before this
    // listener exists — so the `emit` above is dropped. The backend buffers
    // that URL; drain it once on mount so a launch-by-deep-link still opens
    // the Add-feed dialog.
    api
      .takePendingDeepLink()
      .then((url) => {
        if (url) {
          setAddFeedUrl(url);
          setAddFeed(true);
        }
      })
      .catch(() => {});
    return () => {
      un.then((f) => f());
    };
  }, []);

  // ── Auto-update: one quiet check shortly after launch ──
  // Delayed so it doesn't compete with the first feed refresh for bandwidth;
  // `silent` keeps a missing release feed (or a dev build) from raising noise.
  useEffect(() => {
    const id = window.setTimeout(() => {
      void checkForUpdates({ silent: true });
    }, 4000);
    return () => window.clearTimeout(id);
  }, []);

  // A ref — not the `refreshing` state — is the concurrency guard: it must be
  // read-and-set synchronously, and the kick-off has side effects (a network
  // refresh, a toast). A setState updater must stay pure; React invokes it
  // twice under StrictMode, which previously fired the refresh twice in dev.
  // `refreshing` state is kept purely to drive the sidebar spinner.
  const refreshingRef = useRef(false);
  const doRefresh = useCallback((scope?: { feedId?: number; folderId?: number }) => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    showToast(
      scope?.feedId != null
        ? t("app.refreshingFeed")
        : scope?.folderId != null
          ? t("app.refreshingFolder")
          : t("app.refreshing"),
    );
    api
      .refreshFeeds(undefined, scope)
      .then((n) => {
        // Refresh only the caches a feed fetch can actually change — a bare
        // `invalidateQueries()` would also refetch unrelated queries (rules,
        // FreshRSS status, the open feed-discovery search).
        actions.refreshAfterFetch();
        showToast(n > 0 ? t("app.foundNew", { count: n }) : t("app.upToDate"));
      })
      .catch(reportError)
      .finally(() => {
        refreshingRef.current = false;
        setRefreshing(false);
      });
  }, [actions, showToast, t]);

  const markAllRead = useCallback(async () => {
    try {
      const n = await api.markAllRead(useUi.getState().query);
      actions.refreshAfterBulk();
      showToast(n > 0 ? t("app.markedRead", { count: n }) : t("app.nothingToMark"));
    } catch (e) {
      reportError(e);
    }
  }, [actions, showToast, t]);

  const openSettings = (section?: string) => setSettings({ open: true, section });

  // The rescue toast's "track as topic" CTA asks PR-04 for topic swimlanes.
  // Until that ships, fall back to a plain tag so the button is never dead.
  useEffect(() => {
    const onCreateTopic = (e: Event) => {
      if (e.defaultPrevented) return;
      const detail = (e as CustomEvent<{ tag?: string; articleId?: number }>).detail;
      const tag = detail?.tag?.trim();
      if (!tag) return;
      e.preventDefault();
      const articleId = detail?.articleId ?? useUi.getState().selectedArticleId;
      void (async () => {
        try {
          const existing = await api.listTags();
          const found = existing.find(
            (t) => t.name.toLowerCase() === tag.toLowerCase(),
          );
          const tagId = found ? found.id : await api.createTag(tag);
          if (articleId != null) {
            await api.setArticleTag(articleId, tagId, true);
            void qc.invalidateQueries({ queryKey: ["article", articleId] });
            void qc.invalidateQueries({ queryKey: ["articles"] });
          }
          toastApi.show(t("triage.taggedFallbackToast", { tag }));
        } catch (err) {
          reportError(err);
        }
      })();
    };
    window.addEventListener("papr:create-topic-from-tag", onCreateTopic);
    return () => window.removeEventListener("papr:create-topic-from-tag", onCreateTopic);
  }, [qc, t]);

  // The budget banner lives outside the settings dialog; it asks App to open
  // the AI section rather than owning that state itself. A topic dialog asking
  // for Settings is the same request — it closes itself in the same tick (it
  // has its own Escape handler, and two stacked focus traps fight), so Settings
  // must be opened by its host, never on top of a topic dialog.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const section = (e as CustomEvent<string>).detail;
      setSettings({ open: true, section });
    };
    window.addEventListener("papr:open-settings", onOpen);
    return () => window.removeEventListener("papr:open-settings", onOpen);
  }, []);

  // Toggle the AI summary card. The card renders inline in the reading view,
  // so from the original-page view this first returns there — the same
  // behavior as the reader toolbar button; toggling blind from the web view
  // would flip state with no visible feedback and pop the card open later.
  const toggleAiSummary = () => {
    const st = useUi.getState();
    if (st.selectedArticleId == null) return;
    if (st.readerView === "web") {
      st.setReaderView("reader");
      st.setAiOpen(true);
    } else {
      st.setAiOpen(!st.aiOpen);
    }
  };

  // ── command-palette actions ──
  const handleCommand = (action: CommandAction) => {
    // ArticleList owns the triage listener events. If the briefing view
    // replaced it, close the briefing and deliver the command on the next
    // tick, once ArticleList has mounted — otherwise it silently does nothing.
    const dispatchToList = (name: string) => {
      const st = useUi.getState();
      if (st.briefingOpen) {
        st.setBriefingOpen(false);
        window.setTimeout(() => window.dispatchEvent(new Event(name)), 0);
      } else {
        window.dispatchEvent(new Event(name));
      }
    };
    switch (action) {
      case "mark-all-read": markAllRead(); break;
      case "toggle-theme":
        // Flip to the opposite of what's *shown* — so from "system" it lands on
        // an explicit light/dark rather than appearing to do nothing.
        useUi.getState().setMode(effectiveMode === "dark" ? "light" : "dark");
        break;
      case "toggle-focus":
        useUi.getState().setFocusMode(!useUi.getState().focusMode);
        break;
      case "toggle-ai": toggleAiSummary(); break;
      case "toggle-ai-chat":
        useUi.getState().setAiChatOpen(!useUi.getState().aiChatOpen);
        break;
      case "open-briefing":
        useUi.getState().setBriefingOpen(true);
        break;
      case "refresh": doRefresh(); break;
      case "add-feed": setAddFeed(true); break;
      case "new-folder": setNewFolder(true); break;
      case "opml": openSettings("subscriptions"); break;
      case "open-settings": openSettings(); break;
      case "triage-run":
        dispatchToList("papr:triage-run");
        break;
      case "triage-filter-all": useUi.getState().setTriageFilter("all"); break;
      case "triage-filter-pick": useUi.getState().setTriageFilter("pick"); break;
      case "triage-filter-untriaged": useUi.getState().setTriageFilter("untriaged"); break;
      case "triage-filter-low": useUi.getState().setTriageFilter("low"); break;
      case "triage-toggle-drawer":
        dispatchToList("papr:triage-toggle-drawer");
        break;
      case "triage-rescue":
        dispatchToList("papr:triage-rescue");
        break;
    }
  };

  const navigateFeed = (feed: Feed) => {
    useUi.getState().select({ kind: "feed", value: feed.id }, feed.title);
  };
  const navigateArticle = (a: ArticleSummary) => {
    if (a.sourceType === "ai_dedup") {
      // A merged digest in the global/folder virtual source must not become
      // the list query — the source is hidden from the sidebar, so switching
      // to it would render a list that can't be navigated back from.
      useUi.getState().select({ kind: "all" }, t("smart.all"));
    } else {
      useUi.getState().select({ kind: "feed", value: a.feedId }, a.feedTitle);
    }
    useUi.getState().openArticle(a.id);
  };

  // ── global keyboard shortcuts (design app.jsx parity) ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const inField = tag === "INPUT" || tag === "TEXTAREA";
      const mod = e.metaKey || e.ctrlKey;

      // The modifier-key shortcuts (⌘K / ⌘, / ⌘R) are *application-global* —
      // they must fire regardless of where focus sits. The INPUT/TEXTAREA
      // guard below only suppresses the single-key list/reader shortcuts so a
      // plain "j" typed into a search box doesn't navigate; it must not block
      // a ⌘-combo. Crucially, the command palette and Settings each own a
      // focused text field, so gating these on focus would make ⌘K / ⌘, fail
      // to *close* their own dialog — the one path Escape isn't the only key
      // for.

      // ⌘K / ⌘, open their own modal. Firing them while another modal is
      // already open would stack a second dialog on top — two focus traps
      // then fight over the keyboard, and dismissing the inner one drops
      // focus to nowhere. So suppress the *open* half when a blocking modal
      // is up; the *close* (toggle-off) half stays live so ⌘K still shuts
      // the command palette and ⌘, still shuts Settings.
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const cpOpen = !!document.querySelector(".cp-backdrop");
        if (
          !cpOpen &&
          document.querySelector(
            ".settings-backdrop, .modal-backdrop, .tag-picker, .hl-popover",
          )
        )
          return;
        setCpOpen((o) => !o);
        return;
      }
      if (mod && e.key === ",") {
        e.preventDefault();
        // Only the real Settings toggles closed here; any other covering modal
        // blocks the open instead. The topic editor reuses `.settings-backdrop`
        // and `.settings-window`, so tell them apart by its `topic-dialog` class
        // — otherwise ⌘, would see the editor as Settings and open the real one
        // on top of it.
        const settingsOpen = !!document.querySelector(
          ".settings-backdrop .settings-window:not(.topic-dialog)",
        );
        if (
          !settingsOpen &&
          (useUi.getState().topicModalCount > 0 ||
            document.querySelector(
              ".cp-backdrop, .modal-backdrop, .tag-picker, .hl-popover",
            ))
        )
          return;
        setSettings((s) => ({ open: !s.open }));
        return;
      }
      if (mod && e.key.toLowerCase() === "r") {
        e.preventDefault();
        doRefresh();
        return;
      }
      if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        useUi.getState().setAiChatOpen(!useUi.getState().aiChatOpen);
        return;
      }
      if (mod) return;

      // Past this point only the single-key list/reader shortcuts remain —
      // a bare "j" / "s" / "a" etc. Those must never fire while the user is
      // typing into a text field, so bail once the modifier combos above
      // have had their chance.
      if (inField) return;

      // Skip list/reader shortcuts while any overlay owns the keyboard.
      // `.hl-popover` is the highlight edit dialog inside the reader and
      // `.hl-toolbar` is the floating colour toolbar shown when text is
      // selected: without them here, j/k would navigate away (destroying the
      // overlay — and, for the toolbar, the live selection the user was about
      // to highlight), s/u/b would act on the article, and Escape would close
      // the summary card instead of just the overlay.
      if (
        document.querySelector(
          ".cp-backdrop, .settings-backdrop, .modal-backdrop, .ctx-menu, .tag-picker, .hl-popover, .hl-toolbar",
        )
      )
        return;

      // Alt+← returns along the reader's in-app citation back stack (the
      // sticky back bar's keyboard twin). Guarded against the image lightbox
      // too — the overlay selector above doesn't include `.lightbox`, and ←
      // there navigates gallery images.
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.key === "ArrowLeft" &&
        !document.querySelector(".lightbox")
      ) {
        if (useUi.getState().readerBackStack.length > 0) {
          e.preventDefault();
          useUi.getState().returnToPreviousArticle();
          return;
        }
      }

      const st = useUi.getState();

      if (st.briefingOpen) {
        if (e.key.toLowerCase() === "escape" && !isComposingKey(e)) {
          st.setBriefingOpen(false);
        } else if (e.key.toLowerCase() === "d" && e.shiftKey) {
          e.preventDefault();
          st.setMode(resolveMode(st.mode) === "dark" ? "light" : "dark");
        }
        return;
      }

      const items = readCurrentItems(qc);
      const idx = items.findIndex((a) => a.id === st.selectedArticleId);
      const sel = idx >= 0 ? items[idx] : undefined;
      const go = (delta: number) => {
        if (items.length === 0) return;
        const next = items[Math.min(items.length - 1, Math.max(0, idx + delta))];
        if (next) st.openArticle(next.id);
      };

      switch (e.key.toLowerCase()) {
        case "j": e.preventDefault(); go(idx < 0 ? 0 : 1); break;
        case "k": e.preventDefault(); go(-1); break;
        case "o":
          if (sel?.url) { e.preventDefault(); openUrl(sel.url).catch(() => {}); }
          break;
        case "s":
          if (sel) {
            e.preventDefault();
            actions.setStarred(sel.id, !sel.isStarred);
            showToast(sel.isStarred ? t("app.starRemoved") : t("app.starred"), "S");
          }
          break;
        case "b":
          if (sel) {
            e.preventDefault();
            actions.setReadLater(sel.id, !sel.readLater);
            showToast(sel.readLater ? t("app.readLaterRemoved") : t("app.readLaterAdded"), "B");
          }
          break;
        case "u":
          if (sel) { e.preventDefault(); actions.setRead(sel.id, !sel.isRead); }
          break;
        case "i":
          if (st.selectedArticleId != null) {
            e.preventDefault();
            toggleAiSummary();
          }
          break;
        case "f": e.preventDefault(); st.setFocusMode(!st.focusMode); break;
        case "v": e.preventDefault(); st.toggleUnreadOnly(); break;
        case "a":
          if (e.shiftKey) { e.preventDefault(); markAllRead(); }
          else { e.preventDefault(); setAddFeed(true); }
          break;
        case "d":
          if (e.shiftKey) {
            e.preventDefault();
            st.setMode(resolveMode(st.mode) === "dark" ? "light" : "dark");
          }
          break;
        case "escape":
          // Skip the Escape that only cancels an IME candidate window —
          // it must not collapse focus mode / the AI card either.
          if (!isComposingKey(e)) {
            st.setFocusMode(false);
            st.setAiOpen(false);
          }
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // `t` is listed so the shortcut toasts re-bind after a language change.
    // `cpOpen` is intentionally absent — the handler only ever calls
    // setCpOpen (a functional update), so it doesn't depend on the value;
    // listing it would needlessly re-bind the listener on every ⌘K.
  }, [qc, actions, doRefresh, markAllRead, showToast, t]);

  return (
    <>
      <div className="app-shell">
        <BudgetGuardBanner />
        <div
          className={`window ${focusMode ? "focus" : ""} ${aiChatOpen ? "with-ai-chat" : ""} ${briefingOpen ? "briefing-mode" : ""}`}
        >
          <Sidebar
            onAddFeed={() => setAddFeed(true)}
            onExplore={() => setExplore(true)}
            onOpenSettings={openSettings}
            onSearchClick={() => setCpOpen(true)}
            onEditFeed={(feed) => setEditFeed(feed)}
            onRefresh={doRefresh}
            refreshing={refreshing}
            onToast={showToast}
          />
          <ArticleList onToast={showToast} />
          {briefingOpen ? <AIBriefingView /> : <Reader onToast={showToast} />}
          <AIChatPanel
            open={aiChatOpen}
            onClose={() => setAiChatOpen(false)}
          />
          {/* Pane resize handles. Hidden in focus mode (the sidebar + list are
              hidden then, collapsing the grid to a single reader column). They
              sit at the column boundaries via the `left` offset below. */}
          {!focusMode && (
            <>
              <div
                className="resize-handle-slot"
                style={{ left: "var(--col-sidebar)" }}
              >
                <ResizeHandle
                  width={sidebarWidth}
                  side="right"
                  min={PANEL_BOUNDS.sidebar.min}
                  max={PANEL_BOUNDS.sidebar.max}
                  onResize={(w) => useUi.getState().setPanel({ sidebarWidth: w })}
                  label={t("app.resizeSidebar")}
                />
              </div>
              {!briefingOpen && (
                <div
                  className="resize-handle-slot"
                  style={{ left: "calc(var(--col-sidebar) + var(--col-list))" }}
                >
                  <ResizeHandle
                    width={listWidth}
                    side="right"
                    min={PANEL_BOUNDS.list.min}
                    max={PANEL_BOUNDS.list.max}
                    onResize={(w) => useUi.getState().setPanel({ listWidth: w })}
                    label={t("app.resizeList")}
                  />
                </div>
              )}
            </>
          )}
        </div>
        <PlayerBar />
      </div>

      <CommandPalette
        open={cpOpen}
        onClose={() => setCpOpen(false)}
        onAction={handleCommand}
        onNavigateFeed={navigateFeed}
        onNavigateArticle={navigateArticle}
      />

      {settings.open && (
        <SettingsDialog
          onClose={() => setSettings({ open: false })}
          onToast={showToast}
          initialSection={settings.section}
          onAddFeed={() => {
            setSettings({ open: false });
            setAddFeed(true);
          }}
          onOpenMarketplace={() => {
            setSettings({ open: false });
            setRsshubMarket(true);
          }}
        />
      )}

      {addFeed && (
        <AddFeedDialog
          onClose={() => {
            setAddFeed(false);
            setAddFeedUrl(undefined);
          }}
          onToast={showToast}
          initialUrl={addFeedUrl}
        />
      )}

      {explore && (
        <ExploreDialog
          onClose={() => setExplore(false)}
          onToast={showToast}
        />
      )}

      {editFeed && (
        <EditFeedDialog
          feed={editFeed}
          onToast={showToast}
          onClose={() => setEditFeed(null)}
        />
      )}

      {rsshubMarket && (
        <RsshubMarketplaceDialog
          onClose={() => setRsshubMarket(false)}
          onToast={showToast}
          onOpenEngineSettings={() => {
            // The browser-flavor engine is installed from the settings page's
            // engine card (subscriptions section) — same place as the
            // standard engine.
            setRsshubMarket(false);
            openSettings("subscriptions");
          }}
        />
      )}

      {newFolder && (
        <PromptDialog
          title={t("app.newFolderTitle")}
          placeholder={t("app.folderNamePlaceholder")}
          onSubmit={(v) =>
            api
              .createFolder(v)
              .then(() => {
                qc.invalidateQueries({ queryKey: ["folders"] });
                showToast(t("app.folderCreated"));
              })
              .catch(reportError)
          }
          onClose={() => setNewFolder(false)}
        />
      )}

      {/* A live region so screen readers announce each toast; the toast
          itself is position: fixed, so the wrapper adds no layout. */}
      <div role="status" aria-live="polite">
        {activeToast && (
          <div
            className={`toast${activeToast.tone === "error" ? " toast-error" : ""}`}
            key={activeToast.id}
          >
            {activeToast.tone === "error" && (
              <span className="toast-ico" aria-hidden="true">
                <Icon name="alert" size={14} />
              </span>
            )}
            <span className="toast-text">{activeToast.text}</span>
            {activeToast.kbd && <kbd aria-hidden="true">{activeToast.kbd}</kbd>}
            {activeToast.action && (
              <button
                className="toast-action"
                onClick={() => {
                  activeToast.action!.run();
                  dismissToast(activeToast.id);
                }}
              >
                {activeToast.action.label}
              </button>
            )}
            {(activeToast.tone === "error" || activeToast.action) && (
              <button
                className="toast-dismiss"
                aria-label={t("common.close")}
                onClick={() => dismissToast(activeToast.id)}
              >
                <Icon name="x" size={13} />
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
