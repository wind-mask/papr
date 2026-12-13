import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "../api";
import { isComposingKey } from "../lib/ime";
import { LANGUAGES } from "../i18n";
import { useUi } from "../store";
import { usePlayer } from "../player";
import { useTranslationJobs } from "../translation";
import { useDedupJob } from "../dedup";
import { useArticleActions } from "../hooks/articleActions";
import { renderMarkdown } from "../lib/markdown";
import { useAutoTranslateOnOpen } from "../hooks/useAutoTranslate";
import { isParserSourceType, PARSER_META, type ParserKey } from "../lib/parsers";
import { imageDataUrl } from "../lib/imageBytes";
import { fullDate } from "../lib/feedMeta";
import { currentListKey, loadedListRows } from "../lib/currentList";
import { isMac } from "../lib/platform";
import { reportError, toast } from "../toast";
import { tagColor } from "../lib/tagColors";
import { errorText } from "../lib/errors";
import {
  activeIntegrations,
  parseIntegrations,
  type ActiveIntegration,
} from "../lib/integrations";
import type { ArticleDetail } from "../types";
import Icon from "./Icon";
import { IntegrationIcon } from "./SettingsDialog";
import TagPicker from "./TagPicker";
import HighlightLayer from "./HighlightLayer";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import ArticleTriage from "./ArticleTriage";
import Lightbox from "./Lightbox";
import RelatedArticles from "./RelatedArticles";

interface Props {
  onToast: (msg: string) => void;
}

/** How many of the loaded window's rows the importance scorer rates per run —
 *  the reply is one JSON object per row, so this bounds the completion's token
 *  cost (the backend gives the call the 2048-token chat budget for it). Rows
 *  beyond the scored slice keep their own relative order (applyIdOrder). */
const IMPORTANCE_SCORE_LIMIT = 40;

function youtubeId(url: string | null): string | null {
  if (!url) return null;
  const m =
    url.match(/[?&]v=([\w-]{11})/) || url.match(/youtu\.be\/([\w-]{11})/);
  return m ? m[1] : null;
}

function needsImageProxy(src: string): boolean {
  try {
    const host = new URL(src).hostname.toLowerCase();
    return host === "cdnfile.sspai.com" || host === "rssfile.sspai.com";
  } catch {
    return false;
  }
}

/** Plain, entity-decoded text of an HTML body — for the reading-time estimate.
 *  A bare `replace(/<[^>]+>/g, " ")` tag-strip leaves HTML entities intact, so
 *  `Tom &amp; Jerry &mdash; done` would be counted as 5 words / 28 chars when
 *  the real text ("Tom & Jerry — done") is 4 words / 18 chars — inflating the
 *  estimate on entity-heavy articles. Parsing into an inert document decodes
 *  every entity (`&amp;` → `&`, `&mdash;` → `—`) and drops markup cleanly. */
function bodyPlainText(html: string): string {
  if (!html) return "";
  // DOMParser documents are inert — nothing here executes or loads.
  return new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
}

/** Safeguard for already-stored X/Twitter posts: if an `<a href="https://...">`
 *  has visible text that is still a `t.co` short URL while its `href` already
 *  points to the expanded non-`t.co` `http(s)` destination, replace the visible
 *  text with `href` so SQLite-cached tweets show the real URL immediately. */
export function rewriteTcoLinkText(html: string): string {
  if (!html || !/https?:\/\/t\.co\//i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let changed = false;
  for (const anchor of doc.body.querySelectorAll("a[href]")) {
    const rawHref = anchor.getAttribute("href")?.trim();
    if (!rawHref) continue;
    let parsedHref: URL;
    try {
      parsedHref = new URL(rawHref);
    } catch {
      continue;
    }
    if (parsedHref.protocol !== "http:" && parsedHref.protocol !== "https:") {
      continue;
    }
    const host = parsedHref.hostname.toLowerCase();
    if (host === "t.co" || host.endsWith(".t.co")) continue;
    const text = (anchor.textContent ?? "").trim();
    if (/^https?:\/\/t\.co\/\S+$/i.test(text)) {
      anchor.setAttribute("data-orig-text", text);
      anchor.textContent = rawHref;
      changed = true;
    }
  }
  return changed ? doc.body.innerHTML : html;
}

/** Compare two URLs / selected link strings ignoring surrounding whitespace
 *  and trailing slashes so deduplication treats `https://x.com/` and
 *  `https://x.com` as the same target. */
export function urlsMatchIgnoringTrailingSlash(
  a?: string | null,
  b?: string | null,
): boolean {
  if (!a || !b) return false;
  const norm = (s: string) => s.trim().replace(/\/+$/, "");
  const na = norm(a);
  const nb = norm(b);
  return Boolean(na) && na === nb;
}

/** True when the body opens with its own visual media (image / video / iframe)
 *  before any real text. Such an article already leads with a strong visual, so
 *  prepending the list-thumbnail hero on top of it just shows a second, often
 *  unrelated image — the exact complaint in issue #97, where the body starts
 *  with a `<video>` cover while the feed's `media:thumbnail` is a different png.
 *  Walking in document order (media element before the first non-whitespace text
 *  node) is what the plain `body.includes(imageUrl)` guard can't catch, since
 *  the hero image and the body's lead media are distinct URLs here. */
function bodyLeadsWithMedia(html: string): boolean {
  if (!html) return false;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const walker = doc.createTreeWalker(
    doc.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? "").trim().length > 0) return false;
    } else if (node instanceof Element) {
      if (["IMG", "VIDEO", "IFRAME", "PICTURE"].includes(node.tagName)) return true;
    }
  }
  return false;
}

/** CJK ideographs + Japanese kana + Korean Hangul — scripts read by the
 *  character, not the whitespace-delimited word. */
const CJK_CHAR = /[぀-ヿ㐀-鿿가-힯豈-﫿]/u;
/** Global-flagged variant of `CJK_CHAR` for stripping every CJK glyph. */
const CJK_CHAR_GLOBAL = new RegExp(CJK_CHAR.source, "gu");

/** Estimate reading time in minutes for an article body's plain text.
 *
 *  A mixed-script estimate: CJK scripts have no word spacing, so they are
 *  counted by the character (~480 chars/min); latin-script text is counted by
 *  the whitespace-delimited word (~220 wpm). The two contributions are *summed*
 *  — the previous `Math.max(words/220, chars/480)` always lost for English
 *  (a 1000-word article spans ~5500 chars, so `chars/480` ≈ 11 dwarfed the
 *  true `words/220` ≈ 4.5), inflating every latin-script article ~2-3×. */
function estimateReadMinutes(text: string): number {
  let cjkChars = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) cjkChars++;
  }
  // Words, with CJK characters stripped so they are not also counted as
  // single-character "words" by the latin path.
  const latinWords = text
    .replace(CJK_CHAR_GLOBAL, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const minutes = cjkChars / 480 + latinWords / 220;
  return Math.max(2, Math.round(minutes));
}

/** Decode a URL fragment, tolerating a malformed `%` escape. A real-world
 *  anchor can carry a literal percent (`#100%-growth`, `#section-50%`), which
 *  is not a valid escape sequence — `decodeURIComponent` throws `URIError` on
 *  it. The bare value still works as an `id` lookup, so fall back to it rather
 *  than letting the throw escape the click handler and kill the link. */
function decodeFragment(frag: string): string {
  try {
    return decodeURIComponent(frag);
  } catch {
    return frag;
  }
}

/** Pull the in-page fragment out of a link click, or null if it isn't one.
 *
 *  Two shapes count as in-page: a bare `#frag` href, and — because the body
 *  HTML is sanitized with the article's URL as the rewrite base — an absolute
 *  `https://site/article#frag` that resolves to the very article being read.
 *  `sourceUrl` is the article's own URL, used to recognise that second case.
 */
function inPageFragment(raw: string, sourceUrl: string | null): string | null {
  if (raw[0] === "#") return decodeFragment(raw.slice(1));
  if (!sourceUrl) return null;
  try {
    const u = new URL(raw);
    const b = new URL(sourceUrl);
    if (u.hash && u.origin === b.origin && u.pathname === b.pathname) {
      return decodeFragment(u.hash.slice(1));
    }
  } catch {
    /* not a parseable absolute URL — treat as external */
  }
  return null;
}

/** Build a click handler for links inside injected HTML (article body, AI
 *  summary). In-page anchor links (footnotes, tables of contents) scroll to
 *  their target within the reader; internal citation links
 *  (`papr://article/<id>`, emitted by AI-dedup merged bodies) hop to that
 *  article inside the app via `onInternalArticle` when provided (the anchor
 *  element rides along so `data-ai-position` can resolve stale citations);
 *  everything else opens in the external browser — a bare <a> click would
 *  otherwise navigate the Tauri webview away from the app entirely (or, for a
 *  fragment link, to a bogus `app://…#frag`). */
function makeLinkClickHandler(
  sourceUrl: string | null,
  onInternalArticle?: (targetId: number, link: HTMLAnchorElement) => void,
) {
  return (e: React.MouseEvent) => {
    const link = (e.target as HTMLElement).closest("a");
    if (!link) return;
    const raw = link.getAttribute("href");
    if (!raw) return;
    e.preventDefault();

    const hash = inPageFragment(raw, sourceUrl);
    if (hash != null) {
      if (hash === "") return; // bare `#` — no element to reach
      const root = link.closest(".article-body, .ai-prose");
      // getElementById can't be scoped to the body, so match by id or the
      // legacy `<a name>` form within the rendered content.
      const target = root?.querySelector(
        `[id="${CSS.escape(hash)}"], a[name="${CSS.escape(hash)}"]`,
      );
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    // In-app citation hop (AI-dedup merged articles reference their source
    // articles with `papr://article/<id>`). The sanitizer only ever lets
    // through that exact shape, so a strict match here is safe.
    const internal = /^papr:\/\/article\/(\d+)$/i.exec(raw.trim());
    if (internal && onInternalArticle) {
      onInternalArticle(Number(internal[1]), link);
      return;
    }

    openUrl(link.href).catch(() => {});
  };
}

export default function Reader({ onToast }: Props) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions(toast.error);
  const id = useUi((s) => s.selectedArticleId);
  const focusMode = useUi((s) => s.focusMode);
  const setFocusMode = useUi((s) => s.setFocusMode);
  const aiOpen = useUi((s) => s.aiOpen);
  const setAiOpen = useUi((s) => s.setAiOpen);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const autoSummarize = useUi((s) => s.prefs.autoSummarize);
  const markReadOnOpen = useUi((s) => s.prefs.markReadOnOpen);
  const markReadOnScroll = useUi((s) => s.prefs.markReadOnScroll);
  const showReadingTime = useUi((s) => s.prefs.showReadingTime);
  const defaultOpenMode = useUi((s) => s.prefs.defaultOpenMode);
  // List context + importance ordering — the empty-state quick actions below
  // (Folo-style) act on the timeline the user just navigated to. The same
  // fields drive the list's own rendering (ArticleList / readCurrentItems).
  const query = useUi((s) => s.query);
  const unreadOnly = useUi((s) => s.unreadOnly);
  const articleSort = useUi((s) => s.articleSort);
  const triageFilter = useUi((s) => s.triageFilter);
  const importanceOrder = useUi((s) => s.importanceOrder);
  const setImportanceOrder = useUi((s) => s.setImportanceOrder);
  const [importanceSorting, setImportanceSorting] = useState(false);
  // In-app citation hops (a papr://article/… link inside a merged digest):
  // when non-empty the reader shows the sticky back bar and Alt+← returns.
  const readerBackStack = useUi((s) => s.readerBackStack);

  const [scrolled, setScrolled] = useState(false);
  // Which body to show when an extraction exists follows the default open
  // mode: "reader" (the default) shows the feed's own content and extraction
  // is opt-in via the toolbar button; "extracted" shows the full text.
  const [showExtracted, setShowExtracted] = useState(
    defaultOpenMode === "extracted",
  );
  const [showTranslation, setShowTranslation] = useState(false);
  // Reading vs. the article's original web page, shown in an in-app iframe.
  // Sites that set X-Frame-Options / CSP frame-ancestors refuse to load this
  // way — the in-frame hint points those back to "open in browser".
  const readerView = useUi((s) => s.readerView);
  const setReaderView = useUi((s) => s.setReaderView);
  const [tagPick, setTagPick] = useState<{ x: number; y: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    // Set when the right-click landed on an article image, link, or over a text
    // selection, so the menu can offer targeted actions.
    imageUrl?: string;
    // The image's data-source-url when it belongs to a merged digest — the
    // original article's URL, which hotlink protection wants as the Referer
    // when the image is saved (the digest itself has no page URL).
    imageUrlReferer?: string;
    linkUrl?: string;
    selection?: string;
    hasActiveRange?: boolean;
    selectionRects?: { left: number; top: number; width: number; height: number }[];
  } | null>(null);
  // Full-screen image viewer: the article's image srcs + the one to open on
  // (issue #87). Null when closed.
  const [lightbox, setLightbox] = useState<{ srcs: string[]; index: number } | null>(
    null,
  );
  const [heroBroken, setHeroBroken] = useState(false);
  // data: URL of a hero image recovered through the backend after the webview
  // failed to load it directly (see the body-image retry effect below). A data:
  // URL (not blob:) so the bytes stay inline and survive the webview dropping
  // blob backing data under memory pressure — the same fix as body images.
  const [heroDataUrl, setHeroDataUrl] = useState<string | null>(null);
  const [proxiedBody, setProxiedBody] = useState<{
    source: string;
    html: string;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Preserves the active text selection (or right-clicked link visual state)
  // across WKWebView's right-mousedown / contextmenu / right-mouseup cycle.
  const ctxSavedRangeRef = useRef<Range | null>(null);
  const ctxSavedTextRef = useRef("");
  const lastSelectionRangeRef = useRef<Range | null>(null);
  const lastSelectionTextRef = useRef("");
  const lastSelectionCollapsedAtRef = useRef<number>(0);
  const rightClickActiveRef = useRef(false);
  const restoringSelectionRef = useRef(false);
  const ctxMenuRef = useRef(ctxMenu);
  ctxMenuRef.current = ctxMenu;
  const ctxActiveLinkRef = useRef<HTMLAnchorElement | null>(null);
  const ctxSyntheticLinkRef = useRef(false);
  const ctxRafRef = useRef<number | null>(null);

  const isRangeUsable = useCallback((r: Range | null): r is Range => {
    if (!r) return false;
    if (r.startContainer && !r.startContainer.isConnected) return false;
    if (r.endContainer && !r.endContainer.isConnected) return false;
    return true;
  }, []);

  const rangeInsideScroller = useCallback((r: Range): boolean => {
    return (
      !r.commonAncestorContainer ||
      Boolean(scrollRef.current?.contains(r.commonAncestorContainer))
    );
  }, []);

  const measureSelectionRects = useCallback(
    (range: Range | null): { left: number; top: number; width: number; height: number }[] => {
      const scroller = scrollRef.current;
      if (!range || !scroller || typeof range.getClientRects !== "function") return [];
      const scrollerRect = scroller.getBoundingClientRect();
      const seen = new Set<string>();
      const rects: { left: number; top: number; width: number; height: number }[] = [];
      for (const r of Array.from(range.getClientRects())) {
        if (r.width <= 0 || r.height <= 0) continue;
        const left = r.left - scrollerRect.left + scroller.scrollLeft;
        const top = r.top - scrollerRect.top + scroller.scrollTop;
        const key = `${Math.round(left)}:${Math.round(top)}:${Math.round(r.width)}:${Math.round(r.height)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rects.push({ left, top, width: r.width, height: r.height });
      }
      return rects;
    },
    [],
  );

  const applyCtxVisualHighlight = useCallback(
    (range: Range | null, useCssHighlight: boolean = true) => {
      if (!isRangeUsable(range)) return;
      restoringSelectionRef.current = true;
      try {
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range.cloneRange());
        }
      } catch {
        // Ignore invalid/detached range errors in synthetic tests or stale DOM.
      } finally {
        restoringSelectionRef.current = false;
      }
      if (!useCssHighlight) return;
      try {
        const highlights = (
          CSS as unknown as { highlights?: { set: (name: string, hl: unknown) => void } }
        )?.highlights;
        const HighlightCtor = (
          globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
        ).Highlight;
        if (highlights && HighlightCtor) {
          highlights.set("papr-ctx-selection", new HighlightCtor(range.cloneRange()));
        }
      } catch {
        // Ignore if CSS Custom Highlight API is unavailable.
      }
    },
    [isRangeUsable],
  );

  const clearCtxVisualHighlight = useCallback(() => {
    rightClickActiveRef.current = false;
    if (ctxRafRef.current != null) {
      window.cancelAnimationFrame(ctxRafRef.current);
      ctxRafRef.current = null;
    }
    try {
      const highlights = (
        CSS as unknown as { highlights?: { delete: (name: string) => void } }
      )?.highlights;
      highlights?.delete("papr-ctx-selection");
    } catch {
      // Ignore if CSS Custom Highlight API is unavailable.
    }
    if (ctxActiveLinkRef.current) {
      ctxActiveLinkRef.current.removeAttribute("data-ctx-active");
      ctxActiveLinkRef.current = null;
    }
    const wasSynthetic = ctxSyntheticLinkRef.current;
    ctxSyntheticLinkRef.current = false;
    ctxSavedRangeRef.current = null;
    ctxSavedTextRef.current = "";
    if (wasSynthetic) {
      restoringSelectionRef.current = true;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Ignore selection clear failures.
      } finally {
        restoringSelectionRef.current = false;
      }
    }
  }, []);

  useEffect(() => {
    lastSelectionRangeRef.current = null;
    lastSelectionTextRef.current = "";
    lastSelectionCollapsedAtRef.current = 0;
    rightClickActiveRef.current = false;

    const onSelectionChange = () => {
      if (restoringSelectionRef.current) return;
      const sel = window.getSelection();
      if (
        ctxMenuRef.current &&
        !ctxSyntheticLinkRef.current &&
        isRangeUsable(ctxSavedRangeRef.current)
      ) {
        const curText = sel && !sel.isCollapsed ? sel.toString().trim() : "";
        if (!sel || sel.isCollapsed || (ctxSavedTextRef.current && curText !== ctxSavedTextRef.current)) {
          const useCssHighlight = !(ctxMenuRef.current.selectionRects?.length);
          applyCtxVisualHighlight(ctxSavedRangeRef.current, useCssHighlight);
        }
        return;
      }
      if (rightClickActiveRef.current) return;
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (rangeInsideScroller(r)) {
          lastSelectionRangeRef.current = r.cloneRange();
          lastSelectionTextRef.current = sel.toString().trim();
          lastSelectionCollapsedAtRef.current = 0;
        }
      } else if (lastSelectionCollapsedAtRef.current === 0) {
        lastSelectionCollapsedAtRef.current = Date.now();
      }
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      if (e.button === 0 && !e.ctrlKey) {
        const target = e.target as Element | null;
        if (target?.closest?.(".ctx-menu")) return;
        lastSelectionRangeRef.current = null;
        lastSelectionTextRef.current = "";
        lastSelectionCollapsedAtRef.current = 0;
        rightClickActiveRef.current = false;
        if (ctxMenuRef.current) {
          ctxSavedRangeRef.current = null;
          ctxSavedTextRef.current = "";
        }
      }
    };

    const onWindowMouseUp = (e: MouseEvent) => {
      if (e.button === 2 || rightClickActiveRef.current) {
        rightClickActiveRef.current = false;
        if (
          ctxMenuRef.current &&
          !ctxSyntheticLinkRef.current &&
          isRangeUsable(ctxSavedRangeRef.current)
        ) {
          const saved = ctxSavedRangeRef.current.cloneRange();
          const useCssHighlight = !(ctxMenuRef.current.selectionRects?.length);
          applyCtxVisualHighlight(saved, useCssHighlight);
          if (ctxRafRef.current != null) {
            window.cancelAnimationFrame(ctxRafRef.current);
          }
          ctxRafRef.current = window.requestAnimationFrame(() => {
            ctxRafRef.current = null;
            applyCtxVisualHighlight(saved, useCssHighlight);
          });
        }
      }
    };

    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("mousedown", onWindowMouseDown, true);
    window.addEventListener("mouseup", onWindowMouseUp, true);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("mousedown", onWindowMouseDown, true);
      window.removeEventListener("mouseup", onWindowMouseUp, true);
    };
  }, [id, applyCtxVisualHighlight, isRangeUsable, rangeInsideScroller]);

  useEffect(() => {
    if (!ctxMenu) {
      clearCtxVisualHighlight();
    }
  }, [ctxMenu, clearCtxVisualHighlight]);

  useEffect(() => () => clearCtxVisualHighlight(), [clearCtxVisualHighlight]);
  // Host element the native original-page child webview is positioned over.
  const pageHostRef = useRef<HTMLDivElement>(null);
  // Article id we already auto-marked read via scroll, so a flurry of scroll
  // events near the foot doesn't fire `setRead` repeatedly before the
  // optimistic cache patch lands.
  const scrollMarkedRef = useRef<number | null>(null);
  // Single-flight guard for the rescue banner: a rapid double click must not
  // fire two requests, two toasts and two create-topic events.
  const rescuingFromTriageRef = useRef(false);
  // Article id we already auto-loaded the summary for (see the auto-summarize
  // effect), so dismissing the card keeps it closed for this article.
  const autoSummarizedRef = useRef<number | null>(null);
  const playTrack = usePlayer((s) => s.play);
  const playingSrc = usePlayer((s) => (s.playing ? s.track?.src : null));

  const article = useQuery({
    queryKey: ["article", id],
    queryFn: () => api.getArticle(id as number),
    enabled: id != null,
  });
  const a: ArticleDetail | undefined = article.data;

  const pinTopicMilestone = (topicId: number) => {
    if (id == null) return;
    // The save runs against this article and this editor session; its callback
    // must not clear a draft the user has since opened for another one.
    const savedFor = id;
    const session = pinSessionRef.current;
    // The draft can keep changing while the save is in flight (same article,
    // same session) — only clear it when it still holds the saved text.
    const version = noteVersionRef.current;
    const note = topicNote.trim();
    void api
      .topicPinMilestone(topicId, savedFor, note)
      .then(() => {
        onToast(t("topics.milestoneSaved"));
        if (
          idRef.current === savedFor &&
          pinSessionRef.current === session &&
          noteVersionRef.current === version
        ) {
          setTopicPinId(null);
          setTopicNote("");
        }
        void qc.invalidateQueries({ queryKey: ["article-topics", savedFor] });
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      })
      .catch(reportError);
  };

  const unpinTopicMilestone = (topicId: number) => {
    if (id == null) return;
    void api
      .topicUnpinMilestone(topicId, id)
      .then(() => {
        onToast(t("topics.milestoneRemoved"));
        void qc.invalidateQueries({ queryKey: ["article-topics", id] });
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      })
      .catch(reportError);
  };

  const articleTopics = useQuery({
    queryKey: ["article-topics", id],
    queryFn: () => api.topicListForArticle(id as number),
    enabled: id != null,
  });
  const [topicPinId, setTopicPinId] = useState<number | null>(null);
  const [topicNote, setTopicNote] = useState("");
  // Which open of the milestone editor a save belongs to. The article id alone
  // is not enough: reopening the editor (even for the same article) starts a
  // new session whose draft an older save must not clear.
  const pinSessionRef = useRef(0);
  // Bumped on every edit of the draft, so a save response knows whether the
  // text it saved is still the text on screen.
  const noteVersionRef = useRef(0);
  const openPinEditor = (topicId: number) => {
    pinSessionRef.current += 1;
    noteVersionRef.current += 1;
    setTopicPinId(topicId);
    setTopicNote("");
  };
  // Latest article id for async callbacks that must not act on a stale one.
  const idRef = useRef(id);
  idRef.current = id;

  // `M` pins the open article as a milestone. In a topic view the current
  // topic wins; otherwise the first matched topic is used.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKey(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== "m") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      // A topic editor / health dialog owns the keyboard while it is up: its
      // M would otherwise mount this bar's autofocus input behind the dialog
      // and pull focus out of it.
      if (useUi.getState().topicModalCount > 0) return;
      const topics = articleTopics.data;
      if (!topics || topics.length === 0) return;
      e.preventDefault();
      const preferred =
        query.kind === "topic"
          ? topics.find((tp) => tp.topicId === query.value)
          : undefined;
      openPinEditor((preferred ?? topics[0]).topicId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [articleTopics.data, query]);

  // Enabled integrations — the toolbar renders one button each. The raw
  // settings blob is shared with the settings dialog's query key, so an edit
  // there updates these buttons without an extra fetch.
  const integrationsQ = useQuery({
    queryKey: ["integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const integrationSettings = useMemo(
    () => parseIntegrations(integrationsQ.data ?? null),
    [integrationsQ.data],
  );
  const integrations = useMemo(
    () => activeIntegrations(integrationSettings),
    [integrationSettings],
  );
  const useAiSummary = integrationSettings.useAiSummary;
  // The one integration currently sending — its button spins and the rest
  // pause, so two sends can't race the article switch beneath them. The ref
  // guard also closes the double-click race before the state round-trips.
  const [runningIntegration, setRunningIntegration] = useState<string | null>(null);
  const runningRef = useRef<string | null>(null);
  const runIntegration = async (item: ActiveIntegration, articleId: number) => {
    if (runningRef.current) return;
    runningRef.current = item.id;
    setRunningIntegration(item.id);
    const label = item.nameKey ? t(item.nameKey) : item.name;
    try {
      const out = await api.runIntegration({
        kind: item.kind,
        useAiSummary,
        config: item.config,
        articleId,
      });
      toast.show(
        out.url
          ? t("reader.integrationDoneWithLink", { name: label, url: out.url })
          : t("reader.integrationDone", { name: label }),
      );
    } catch (e) {
      toast.error(`${label}: ${errorText(e)}`);
    } finally {
      runningRef.current = null;
      setRunningIntegration(null);
    }
  };

  // Feed list, so the article's source feed can be checked for its per-feed
  // auto-translate flag. Shared cache key with the sidebar — no extra fetch.
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  // Open-time rule actions for this article (`translate` / `summarize` /
  // `fulltext` / `open_original`), resolved against the live rules when the
  // article opens — so editing a rule affects matching articles old and new,
  // with no per-article state (rule edits invalidate this cache). The gate
  // below is `isFetching`, not `isLoading`: a cached-but-stale set (an
  // earlier open of the same article, invalidated by a rule edit) must not
  // be applied while this open's refetch is still running. A failed fetch —
  // first load *or* background refetch, where TanStack Query keeps the
  // previous (possibly stale) data around — degrades to "no rule actions".
  const ruleActionsQ = useQuery({
    queryKey: ["ruleActions", id],
    queryFn: () => api.getRuleActions(id!),
    enabled: !!id,
  });
  const ruleActions = ruleActionsQ.isError ? [] : (ruleActionsQ.data ?? []);
  const ruleAutoTranslate = ruleActions.includes("translate");
  const ruleAutoSummarize = ruleActions.includes("summarize");
  const autoTranslateFeed = !!(
    a && feeds.data?.find((f) => f.id === a.feedId)?.autoTranslate
  );
  // Effective open mode (issue #110): the feed's own setting, falling back to
  // the global default. A matching rule (`fulltext` → auto extraction,
  // `open_original` → embedded web view) is the most specific intent, so it
  // wins over both; `open_original` beats `fulltext` when rules ask for both.
  // `undefined` while the article, feed list or this open's rule fetch is
  // still in flight, so the open-mode/auto-extract effects below don't fire
  // before the whole picture is known. A failed feed list degrades to "no
  // feed override" (the global default) instead of stalling the effects for
  // good.
  const feedOpenMode =
    feeds.isError
      ? null
      : a && feeds.data
        ? feeds.data.find((f) => f.id === a.feedId)?.openMode ?? null
        : undefined;
  const ruleOpenMode = ruleActionsQ.isFetching
    ? undefined
    : ruleActions.includes("open_original")
      ? "web"
      : ruleActions.includes("fulltext")
        ? "extracted"
        : null;
  const openMode =
    feedOpenMode === undefined || ruleOpenMode === undefined
      ? undefined
      : (ruleOpenMode ?? (feedOpenMode ?? defaultOpenMode));

  const readMinutes = useMemo(() => {
    return estimateReadMinutes(bodyPlainText(a?.extractedHtml || a?.contentHtml || ""));
    // Recompute when the body changes — including after full-text extraction
    // replaces the short feed snippet, which keeps the same article id.
  }, [a?.extractedHtml, a?.contentHtml]);

  // Reset scroll + extraction view on article change.
  useEffect(() => {
    setShowExtracted(useUi.getState().prefs.defaultOpenMode === "extracted");
    setShowTranslation(false);
    setReaderView("reader");
    setScrolled(false);
    setTagPick(null);
    setHeroBroken(false);
    setHeroDataUrl(null);
    scrollMarkedRef.current = null;
    // The summary card is per-article: close it so the next article starts
    // fresh (the auto-summarize preference re-opens it below when enabled).
    // The global docked AI assistant stays open across article switches so it
    // can follow the new article via auto-context.
    setAiOpen(false);
    autoSummarizedRef.current = null;
    // The milestone editor is per-article too: a draft typed for the previous
    // article must not survive the switch and be pinned to this one.
    setTopicPinId(null);
    setTopicNote("");
    // The open-mode marker resets with the view it books: the reset above
    // already put the reader back on the default body, so the next open of
    // the *same* article must re-apply its open mode (a mid-read feeds
    // refetch still can't yank the view — the marker is consumed right after
    // the effect applies it). The auto-translate marker lives in
    // useAutoTranslateOnOpen and resets with its view state there.
    openModeAppliedRef.current = null;
    // Scroll is NOT reset here — the layout effect below owns it in one place,
    // so a "return to previous article" restore (booked as
    // pendingRestoreScrollTop) can't be raced back to 0 after paint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Scroll management in one pre-paint pass: returning from a cited article
  // restores the exact position booked in the store; any other article switch
  // starts at the top. Both run in a useLayoutEffect (not useEffect) so the
  // scroll position is committed before the first paint — a post-paint reset
  // would visibly flash, and a restore would lose to any earlier reset.
  const lastScrolledIdRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!a || !scrollRef.current) return;
    const pending = useUi.getState().pendingRestoreScrollTop;
    if (pending && pending.articleId === a.id) {
      scrollRef.current.scrollTop = pending.scrollTop;
      useUi.getState().consumeRestoreScrollTop();
      lastScrolledIdRef.current = a.id;
      return;
    }
    if (lastScrolledIdRef.current !== a.id) {
      scrollRef.current.scrollTop = 0;
      lastScrolledIdRef.current = a.id;
    }
    // `readerView` is a dependency: returning to a cached digest from a source
    // article's web view commits with the scroll container still unmounted
    // (the view reset to "reader" happens in the passive effect above), so
    // this effect must re-run once the container actually mounts.
  }, [a?.id, readerView]);

  // Apply the effective open mode once the article (and the feed list) is
  // available — declared after the reset above so it wins the same commit.
  // Applied once per open, so the toolbar toggles keep working afterwards
  // and a feeds refetch never yanks the view back mid-read.
  const openModeAppliedRef = useRef<number | null>(null);
  useEffect(() => {
    if (!a || openMode === undefined || openModeAppliedRef.current === a.id)
      return;
    openModeAppliedRef.current = a.id;
    if (openMode === "web" && a.url) setReaderView("web");
    else setShowExtracted(openMode === "extracted");
  }, [a, openMode]);

  // Drive the native original-page child webview (page_view.rs) while in web
  // mode. It floats above the DOM, so we measure the host rect and keep the
  // webview aligned to it across window/sidebar resizes. (Switching articles
  // resets readerView to "reader" above, so a.url is stable within a session.)
  const articleUrl = a?.url ?? null;
  // Anything that floats over the reading area must suspend the page view: the
  // child webview floats above the whole DOM, so it would otherwise occlude a
  // covering modal (subscribe / settings / explore — issue #54), a context
  // menu raised over the reader (issue #74), or the tag picker. (The AI
  // summary card is inline in the article, so it doesn't count.) We *hide*
  // the webview rather than tear it down, so dismissing the overlay reveals
  // the already-loaded page instantly instead of reloading it (the bounds
  // keep syncing while hidden, below).
  const modalOpen = useUi((s) => s.modalOpen);
  const menuOpen = useUi((s) => s.menuOpen);
  const overlayOpen = modalOpen || menuOpen || tagPick != null;
  // Read the latest value inside the lifecycle effect without making it a
  // dependency — overlays toggle visibility (below), never the webview's life.
  const overlayOpenRef = useRef(overlayOpen);
  overlayOpenRef.current = overlayOpen;

  // Webview lifecycle: create on entering web mode (or when the article's URL
  // changes), destroy on leaving. Bounds track the host across resizes even
  // while hidden, so re-showing never lands the page at a stale rect.
  useEffect(() => {
    const host = pageHostRef.current;
    if (readerView !== "web" || !articleUrl || !host) return;

    const bounds = () => {
      const r = host.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    let open = false;
    let cancelled = false;
    api.openPageView(articleUrl, bounds()).then(
      () => {
        open = true;
        // If teardown ran while this open was still in flight, the cleanup's
        // closePageView fired against a not-yet-created webview (a no-op) and
        // would leave this one orphaned above the DOM — close it now.
        if (cancelled) {
          api.closePageView().catch(() => {});
          return;
        }
        // Created visible by default; if an overlay is already up (e.g. a
        // modal was open when web mode was toggled on), hide it at once.
        if (overlayOpenRef.current) api.setPageViewVisible(false).catch(() => {});
      },
      () => {},
    );

    const sync = () => {
      if (open && !cancelled) api.setPageViewBounds(bounds()).catch(() => {});
    };
    const ro = new ResizeObserver(sync);
    ro.observe(host);
    window.addEventListener("resize", sync);

    return () => {
      cancelled = true;
      ro.disconnect();
      window.removeEventListener("resize", sync);
      api.closePageView().catch(() => {});
    };
  }, [readerView, articleUrl]);

  // Visibility: toggle the webview as overlays come and go, without reloading.
  // No-op (backend-side) when no webview is open.
  useEffect(() => {
    if (readerView !== "web" || !articleUrl) return;
    api.setPageViewVisible(!overlayOpen).catch(() => {});
  }, [overlayOpen, readerView, articleUrl]);

  // Recover article-body images the webview fails to load, then hide the
  // stragglers. The webview sends no Referer (see sanitize.rs) — right for
  // blacklist-style hotlink protection (*.sinaimg.cn) but fatal on hosts that
  // *require* one (cdnfile.sspai.com 403s a bare request), and the webview
  // can't vary the value per host. So a failed image gets one retry through
  // the backend, which walks Referer fallbacks (fetch_image) and returns the
  // bytes; the <img> is swapped to an inline data: URL, with the original kept
  // in data-papr-src for the context-menu actions. A data: URL (not blob:) is
  // deliberate — WKWebView/WebView2 silently drop a blob:'s backing data under
  // memory pressure (e.g. layer recompositing while scrolling), so a recovered
  // image carried by a blob: vanishes when the user scrolls away and back; the
  // inline data: bytes always repaint. Images the backend can't recover are
  // hidden — a broken-image icon mid-article is just noise. Runs whenever the
  // body changes (article switch, extract toggle, extraction finishing).
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const pageUrl = a?.url;
    const timers: number[] = [];
    let alive = true;
    const recover = async (img: HTMLImageElement) => {
      const src = img.getAttribute("src") || "";
      if (img.dataset.paprRetried || !/^https?:\/\//.test(src)) {
        img.style.display = "none";
        return;
      }
      img.dataset.paprRetried = "1";
      try {
        // A merged digest's images carry the *original* article URL in
        // data-source-url — hotlink protection checks that Referer, not the
        // digest's (nonexistent) page URL.
        const referer = img.getAttribute("data-source-url") || pageUrl;
        const buf = await api.fetchImage(src, referer);
        if (!alive) return;
        img.dataset.paprSrc = src;
        img.src = imageDataUrl(src, buf);
      } catch {
        img.style.display = "none";
      }
    };
    const recoverIfBroken = (img: HTMLImageElement) => {
      if (img.dataset.paprRetried) return;
      if (img.complete && img.naturalWidth === 0) void recover(img);
    };
    const onError = (e: Event) => void recover(e.currentTarget as HTMLImageElement);
    const watched: HTMLImageElement[] = [];
    el.querySelectorAll("img").forEach((img) => {
      img.addEventListener("error", onError);
      watched.push(img);
      // Proxy-eligible images (少数派/CDN hosts that reject a bare no-referrer
      // request) are rewritten to data: URLs up front by the `proxiedBody`
      // effect, so don't fetch them again here — that duplicated the backend /
      // IPC / network work for every matched image. `onError` above stays as a
      // fallback; this only retries an image that had already failed before the
      // listener attached.
      recoverIfBroken(img);
    });
    // WKWebView can finish a parser-inserted image before React's effect
    // listener is attached, and in practice not every broken image reports
    // that state synchronously. A few delayed sweeps make the fallback
    // deterministic without retrying images that are still loading.
    [250, 1000, 2500].forEach((delay) => {
      timers.push(window.setTimeout(() => watched.forEach(recoverIfBroken), delay));
    });
    return () => {
      alive = false;
      timers.forEach(window.clearTimeout);
      watched.forEach((img) => img.removeEventListener("error", onError));
    };
  }, [a?.id, a?.url, showExtracted, a?.extractedHtml, showTranslation, a?.translatedHtml]);

  // Same proactive proxy for the reader hero. These hosts need a Referer that
  // only the Rust fetch path can provide; waiting for `onError` leaves a broken
  // image visible in WKWebView on some builds.
  useEffect(() => {
    if (!a?.imageUrl || heroDataUrl || heroBroken || !needsImageProxy(a.imageUrl)) return;
    let alive = true;
    const articleId = a.id;
    api
      .fetchImage(a.imageUrl, a.url)
      .then((buf) => {
        if (!alive || useUi.getState().selectedArticleId !== articleId) return;
        setHeroDataUrl(imageDataUrl(a.imageUrl!, buf));
      })
      .catch(() => {
        if (!alive || useUi.getState().selectedArticleId !== articleId) return;
        setHeroBroken(true);
      });
    return () => {
      alive = false;
    };
  }, [a?.id, a?.imageUrl, a?.url, heroDataUrl, heroBroken]);

  // Mark as read once when an unread article is opened (if the user opted in).
  useEffect(() => {
    if (a && !a.isRead && markReadOnOpen) actions.setRead(a.id, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.id]);

  // The extracted article id travels as the mutation variable, not via the
  // `a` closure: extraction is async and the user can switch articles before
  // it resolves. Keying onSuccess off the live `a` would invalidate the wrong
  // article (the extracted text never shows on return) and toast "full text
  // extracted" while reading an unrelated, un-extracted article.
  const extract = useMutation({
    mutationFn: (articleId: number) => api.extractFulltext(articleId),
    onSuccess: (_data, articleId) => {
      qc.invalidateQueries({ queryKey: ["article", articleId] });
      // Only the article still on screen should flip into the extracted view
      // and surface the toast.
      if (useUi.getState().selectedArticleId === articleId) {
        setShowExtracted(true);
        onToast(t("reader.fullTextExtracted"));
      }
    },
    onError: (e) => reportError(e),
  });

  // The default translation target + engine, switched inline from the toolbar
  // The default target language + engine come from Settings. The toolbar can
  // override them per translation, but only temporarily: the override is not
  // written back and resets to the default when switching articles. The article's
  // cached `translatedLang` (and any running job's `lang`) is compared against the
  // effective `targetLang` to decide whether a translation is current for it.
  const translateSetting = useQuery({
    queryKey: ["setting", "translate_target_lang"],
    queryFn: () => api.getSetting("translate_target_lang"),
  });
  const defaultLang = translateSetting.data || i18n.language;
  const engineSetting = useQuery({
    queryKey: ["setting", "translate_engine"],
    queryFn: () => api.getSetting("translate_engine"),
  });
  const defaultEngine = engineSetting.data || "llm";
  // `null` = follow the default; a string = a temporary per-article override.
  const [tmpLang, setTmpLang] = useState<string | null>(null);
  const [tmpEngine, setTmpEngine] = useState<string | null>(null);
  const targetLang = tmpLang ?? defaultLang;
  const engine = tmpEngine ?? defaultEngine;
  // Both translate settings must have finished loading before an *automatic*
  // translation may start: while they are in flight, `targetLang` / `engine`
  // above are only the UI-language / "llm" fallbacks, so a rule- or feed-
  // driven translate would start with the wrong configuration and consume
  // the once-per-open marker. A failed settings query skips auto-translate
  // for this session (the toolbar toggle stays available) instead of
  // guessing.
  const translateConfigReady =
    translateSetting.isSuccess && engineSetting.isSuccess;
  // Drop the temporary overrides when the article changes so each article opens
  // on the configured defaults.
  useEffect(() => {
    setTmpLang(null);
    setTmpEngine(null);
  }, [id]);

  // Background translation jobs run independently of this view, so several
  // articles can translate at once and switching away never interrupts one.
  const startTranslate = useTranslationJobs((s) => s.translate);
  const job = useTranslationJobs((s) => (id != null ? s.jobs[id] : undefined));

  // Parser articles (X, xiaohongshu, kuaishou — see `parsers.ts`) are
  // rendered entirely by their parser, and that rendering is the final
  // content — there is no web page behind it worth extracting. A URL fetch
  // for these permalinks returns the logged-out SPA shell (or, for xiaohongshu
  // / kuaishou, a login or captcha wall), so an extraction stored by an
  // earlier version must never win over the card, and the extract/toggle
  // controls are hidden below.
  // A merged digest that lives on a parser feed (dedup run started in an
  // X / 小红书 / 快手 view) is NOT a parser post: its source type describes the
  // feed it was filed under, but the body is our synthesized long-form
  // article and the standard title header must render.
  const isXPost =
    a?.sourceType != null &&
    isParserSourceType(a.sourceType) &&
    a.articleKind !== "ai_merged";
  // Whether a full-text extraction for the current article is still "in play":
  // in flight (auto or manual), or planned and not finished successfully.
  // While it is, the auto-translate and auto-summary effects hold off — their
  // input is the article body, and starting them on the feed's stub would
  // translate the excerpt and cache that result for good (the translation
  // cache is keyed by language, not content), or summarise an empty body
  // (ai_summarize fails with noArticleBody and the card's failed state blocks
  // the auto retry). A *failed* planned extraction falls back to the stub: the
  // article's extraction was attempted, so waiting would skip the behaviour
  // for good. Declared here (next to the extract mutation and `isXPost` it
  // reads) and consumed by the two effects below and the auto-extract effect.
  const extractionPlanned =
    openMode === "extracted" &&
    !!a?.url &&
    !a?.extractedHtml &&
    !isXPost &&
    (feedOpenMode === "extracted" ||
      ruleOpenMode === "extracted" ||
      bodyPlainText(a.contentHtml || "").trim().length < 800);
  const extractionBlocking =
    extract.isPending ||
    (extractionPlanned && !(extract.isError && extract.variables === a?.id));
  // The source badge carries each parser platform's own glyph (PARSER_META),
  // not a hardcoded X — xiaohongshu and kuaishou articles are parser posts
  // too, and "X" would mislabel them.
  const parserGlyph =
    a && isParserSourceType(a.sourceType)
      ? PARSER_META[a.sourceType as ParserKey].glyph
      : "X";
  // Auto-load the summary (Folo-style): with the preference on — or a matching
  // rule asking for `summarize` — the card appears once the article is ready.
  // "Ready" waits for the effective open mode (so the article isn't summarised
  // from the feed's stub while it is still unknown whether a full-text
  // extraction will run and replace it — the summary is cached on the row),
  // for this open's rule fetch (`isFetching`, so a stale cached set is never
  // honoured), and for any planned/in-flight full-text extraction
  // (`extractionBlocking`) to settle. A cached summary shows instantly, a
  // missing one starts generating (see AISummary). Fires once per open and
  // only while the card is closed, so dismissing it keeps it closed for this
  // article; switching away and back loads it again.
  const autoSummarizeNow = autoSummarize || ruleAutoSummarize;
  useEffect(() => {
    if (
      !a ||
      openMode === undefined ||
      ruleActionsQ.isFetching ||
      extractionBlocking ||
      !autoSummarizeNow
    )
      return;
    // A merged digest is already the distilled form of its sources — auto-
    // summarizing the summary wastes a generation for no new information.
    // The toolbar button still lets the user summarize it manually.
    if (a.articleKind === "ai_merged") return;
    if (autoSummarizedRef.current === a.id) return;
    autoSummarizedRef.current = a.id;
    setAiOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.id, autoSummarizeNow, openMode, ruleActionsQ.isFetching, extractionBlocking]);
  const hasExtracted = !!a?.extractedHtml && !isXPost;
  const canTranslate = !!(a?.extractedHtml || a?.contentHtml);
  const baseBody = isXPost
    ? a?.contentHtml || ""
    : (showExtracted && a?.extractedHtml ? a.extractedHtml : a?.contentHtml) || "";
  const jobForTarget = job && job.lang === targetLang ? job : undefined;
  const translating = jobForTarget?.status === "translating";
  const cachedValid = !!a?.translatedHtml && a.translatedLang === targetLang;
  const translatedBody =
    jobForTarget?.html || (cachedValid ? a?.translatedHtml ?? "" : "");
  // The title must come from the same translation run as the body on screen:
  // a fresh job's title paired with a still-cached body (or the reverse) would
  // show two different translations at once. So when the displayed body comes
  // from the job (streaming or finished) take the job's title — the original
  // heading stays until the job's own title event lands — and when the body
  // comes from the DB cache take the cached title. Rows cached before title
  // translation have neither — the original title shows.
  const bodyFromJob = !!jobForTarget && (!!jobForTarget.html || translating);
  const translatedTitle = !showTranslation
    ? ""
    : bodyFromJob
      ? jobForTarget.title
      : cachedValid
        ? a?.translatedTitle ?? ""
        : "";
  const hasTranslation = !!translatedBody;
  const showToggle = hasTranslation || translating;
  const body = showTranslation
    ? translatedBody ||
      (translating ? `<p><em>${t("reader.translating")}</em></p>` : baseBody)
    : baseBody;
  const preparedBody = useMemo(() => rewriteTcoLinkText(body), [body]);
  const displayBody =
    proxiedBody?.source === preparedBody ? proxiedBody.html : preparedBody;
  // Whether the body already opens with its own image/video — if so, the hero
  // thumbnail is suppressed to avoid a redundant top image (issue #97).
  const leadsWithMedia = useMemo(() => bodyLeadsWithMedia(baseBody), [baseBody]);

  // For hosts that require a Referer (notably 少数派's image CDN), proxy image
  // URLs before injecting the HTML. This avoids relying on WKWebView's image
  // error events for parser-inserted nodes, which are not reliable in release
  // builds. The fetched bytes are inlined as data: URLs (not blob:) so they
  // survive the webview dropping blob backing data while scrolling.
  useEffect(() => {
    if (!preparedBody) {
      setProxiedBody(null);
      return;
    }
    const doc = new DOMParser().parseFromString(preparedBody, "text/html");
    const imgs = Array.from(doc.body.querySelectorAll("img")).filter((img) => {
      const src = img.getAttribute("src") || "";
      return /^https?:\/\//.test(src) && needsImageProxy(src);
    });
    if (imgs.length === 0) {
      setProxiedBody(null);
      return;
    }

    let alive = true;
    Promise.all(
      imgs.map(async (img) => {
        const src = img.getAttribute("src") || "";
        try {
          // Same data-source-url Referer preference as the retry path below —
          // merged-digest figures need the source article's page as Referer.
          const referer = img.getAttribute("data-source-url") || a?.url;
          const buf = await api.fetchImage(src, referer);
          if (!alive) return;
          img.dataset.paprSrc = src;
          img.setAttribute("src", imageDataUrl(src, buf));
          img.removeAttribute("srcset");
          img.removeAttribute("referrerpolicy");
        } catch {
          if (!alive) return;
          img.style.display = "none";
        }
      }),
    ).then(() => {
      if (alive) setProxiedBody({ source: preparedBody, html: doc.body.innerHTML });
    });

    return () => {
      alive = false;
    };
  }, [preparedBody, a?.url]);

  // When a translation finishes, refetch the article so its persisted
  // `translatedHtml` lands in the cache — the toggle then keeps working after
  // the in-memory job is gone (e.g. reopening the article in a later session).
  useEffect(() => {
    if (id == null || !job) return;
    if (job.status === "done") {
      qc.invalidateQueries({ queryKey: ["article", id] });
    } else if (job.status === "error") {
      // The translation failed (a toast already surfaced why) — drop back to the
      // original so the view isn't stuck on an empty "translating…" state.
      setShowTranslation(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, job?.status]);

  // With an "extracted" open mode in effect, a summary-only feed item is
  // upgraded to the full page the moment it's opened, so the reader never
  // shows a two-line stub. Skipped when the feed already carries the whole
  // article, when there is no source URL to fetch, or once attempted for this
  // article — so a failed fetch isn't retried on every re-render.
  const autoExtractedRef = useRef<number | null>(null);
  useEffect(() => {
    // `extractionPlanned` (above) owns the whole "should this article be
    // extracted on open" decision — open mode, parser-post exclusion, the
    // stub-body bar and the explicit per-feed / per-rule asks — so this
    // effect and the translate/summarize gates can never drift apart. (The
    // bar measures the *decoded* text via `bodyPlainText`, not the raw
    // markup: entity-heavy stubs are over-counted by a bare tag-strip, and
    // an explicit per-feed "extracted" or a rule's `fulltext` skips the bar
    // entirely — the user asked for the page's own text even when the feed
    // body looks complete.)
    if (!a || !extractionPlanned) return;
    if (autoExtractedRef.current === a.id || extract.isPending) return;
    autoExtractedRef.current = a.id;
    extract.mutate(a.id);
    // `extract.isPending` in the deps: switching to this article while
    // another article's extraction is still running skips the mutate above —
    // without the dep, that earlier settle wouldn't re-run the effect and
    // this article would never be extracted (nor un-block translate /
    // summarize, which wait on `extractionBlocking`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.id, a?.extractedHtml, a?.contentHtml, openMode, feedOpenMode, ruleOpenMode, isXPost, extract.isPending]);

  // Auto-translate on open: when the article's source feed opts in — or a
  // matching rule asks for `translate` — translate it into the configured
  // target once the article is ready. "Ready" waits for the effective open
  // mode (so it can't start while it is still unknown whether a full-text
  // extraction will run — `ai_translate` reads the body at call time, and a
  // start before extraction lands would translate the feed's stub and cache
  // that result for good, the translation cache being keyed by language, not
  // content), for this open's rule fetch (`isFetching`, so a stale cached
  // set is never honoured), for the translate settings to load
  // (`translateConfigReady` — the fallbacks above would start the job in the
  // wrong language/engine), and for any planned/in-flight full-text
  // extraction to settle (`extractionBlocking`). A failed planned extraction
  // falls back to the stub. Fires once per open (the marker resets with the
  // view on article change), only when there's a body to translate and a
  // usable cached translation in the target language isn't already present —
  // so a feed left untouched still shows its original text, and reopening a
  // cached article doesn't re-spend an API call. The toolbar toggle still
  // lets the reader flip back to the original at any time.
  // A merged digest is generated in the user's target language already —
  // never auto-translate it again, even when its host feed opts in.
  const autoTranslateNow =
    a?.articleKind !== "ai_merged" && (autoTranslateFeed || ruleAutoTranslate);
  // Auto-translate on open (see useAutoTranslateOnOpen + decideAutoTranslate
  // for the full gating order and its tests): starts once the article is
  // ready — effective open mode known, this open's rule fetch settled,
  // translate settings loaded (never the loading fallbacks), extraction
  // settled — then either surfaces a cached translation or starts a job with
  // the saved configuration. The hook owns the once-per-open marker; the
  // toolbar toggle still lets the reader flip back to the original at any
  // time.
  useAutoTranslateOnOpen({
    requested: autoTranslateNow,
    articleId: a?.id ?? null,
    openModeKnown: openMode !== undefined,
    rulesFetching: ruleActionsQ.isFetching,
    configReady: translateConfigReady,
    extractionBlocking,
    canTranslate,
    hasCachedTranslation: !!(
      a?.translatedHtml && a.translatedLang === targetLang
    ),
    targetLang,
    engine,
    onStart: startTranslate,
    onSurface: () => setShowTranslation(true),
  });

  // Mark the current article read once its foot is reached. Also fires for an
  // article short enough to need no scrolling at all (`scrollHeight` already
  // within `clientHeight`) — that case produces no `scroll` event, so without
  // a render-time check a fully-visible short article would never be marked
  // read despite "mark read on scroll" being on.
  const markReadIfAtFoot = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !markReadOnScroll || !a || a.isRead) return;
    if (scrollMarkedRef.current === a.id) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      scrollMarkedRef.current = a.id;
      actions.setRead(a.id, true);
    }
  }, [markReadOnScroll, a, actions]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScrolled(el.scrollTop > 8);
    markReadIfAtFoot();
  };

  // A short article that fits the viewport never fires `scroll`, so check the
  // foot condition once the body has laid out (article switch, extract toggle,
  // extraction finishing). The check is deferred briefly so body images have a
  // chance to load — measuring `scrollHeight` before they do could read a
  // too-small height and mark a genuinely long article read prematurely. The
  // `scrollMarkedRef` guard keeps it idempotent.
  useEffect(() => {
    const timer = window.setTimeout(markReadIfAtFoot, 400);
    return () => window.clearTimeout(timer);
  }, [markReadIfAtFoot, showExtracted, a?.extractedHtml, a?.contentHtml]);


  const copyLink = () => {
    if (!a?.url) return;
    navigator.clipboard.writeText(a.url).then(() => onToast(t("reader.linkCopied")), () => {});
  };
  const copyText = (text: string, toastKey: string) => {
    navigator.clipboard.writeText(text).then(() => onToast(t(toastKey)), () => {});
  };
  // Save a feed image to disk. Fetch and save both run in Rust (`save_image`):
  // the request's Referer can walk the same hotlink-protection fallbacks that
  // let these images render at all (see fetch_image), and the native save
  // dialog appears there too, so a large image never round-trips the webview.
  const saveImage = async (url: string, referer?: string) => {
    try {
      // A merged digest's images save with the *original* article's URL as
      // the Referer (captured from data-source-url at right-click time) —
      // the digest's own page_url would never satisfy hotlink protection.
      const saved = await api.saveImage(url, referer || a?.url);
      if (saved) toast.show(t("reader.imageSaved"));
    } catch {
      toast.error(t("reader.imageSaveFailed"));
    }
  };
  const share = () => {
    if (!a?.url) return;
    if (navigator.share) {
      navigator.share({ title: a.title, url: a.url }).catch((e) => {
        // A user-cancelled share rejects with AbortError — only fall back to
        // copying the link on a genuine failure (e.g. share unsupported).
        if ((e as Error)?.name !== "AbortError") copyLink();
      });
    } else {
      copyLink();
    }
  };

  // Jump to an article cited by the one on screen (a `papr://article/<id>`
  // link). Pushes the current reading position onto the reader back stack so
  // the sticky back bar (and Alt+←) can return with scroll restored. The list
  // keeps its filters — the hop deliberately never touches query/unreadOnly.
  // The target id must be one of the digest's *still-live* sources: row ids
  // are reusable, so a citation whose original was deleted (its provenance
  // row now null) must not open whatever unrelated article reused the id —
  // it falls back to the snapshot URL by citation position instead.
  const handleInternalJump = useCallback(
    (targetId: number, link?: HTMLAnchorElement) => {
      if (!a || targetId === a.id) return;
      if (a.articleKind === "ai_merged") {
        const sources = a.mergedSources ?? [];
        if (!sources.some((s) => s.articleId === targetId)) {
          const position = Number(link?.getAttribute("data-ai-position") ?? 0);
          const snapshot =
            sources.find((s) => s.position === position)?.url ??
            null;
          if (snapshot) {
            openUrl(snapshot).catch(() => {});
          } else {
            onToast(t("dedup.sourceUnavailable"));
          }
          return;
        }
      }
      useUi.getState().jumpToCitedArticle(targetId, {
        articleId: a.id,
        title: a.title,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
        isMergedDigest: a.articleKind === "ai_merged",
      });
    },
    [a, onToast, t],
  );

  // Undo this merged digest from the reader: delete it and restore all of its
  // source articles to unread, then open the first restored one. The guard
  // keeps a double-click from firing two IPC deletes for the same id.
  const [undoingMerge, setUndoingMerge] = useState(false);
  const handleUndoMerge = useCallback(async () => {
    if (!a || undoingMerge) return;
    const digestId = a.id;
    setUndoingMerge(true);
    try {
      const res = await api.dedupUndoMerge(digestId);
      actions.refreshAfterBulk();
      // The digest is gone: nothing in the dedup bar or the reader back
      // stack may keep pointing at it.
      useDedupJob.getState().mergedDigestRemoved(digestId);
      useUi.getState().removeBackStackEntries([digestId]);
      // Only auto-open the first restored source when the user is still on
      // the digest this undo started from — a navigation made while the IPC
      // call was in flight must not be overridden (nor lose its back stack).
      if (useUi.getState().selectedArticleId === digestId) {
        useUi.getState().openArticle(res.restoredArticleIds[0] ?? null);
      }
      onToast(t("dedup.undoneToast", { count: res.restoredArticleIds.length }));
    } catch (e) {
      reportError(e);
    } finally {
      setUndoingMerge(false);
    }
  }, [a, undoingMerge, actions, onToast, t]);

  // Article-body clicks: an image opens the full-screen viewer (issue #87), with
  // the article's other images available for ← / → navigation; anything else
  // falls through to the link handler (in-page anchors, external links).
  const linkClick = makeLinkClickHandler(a?.url ?? null, handleInternalJump);
  const handleBodyClick = (e: React.MouseEvent) => {
    const img = (e.target as HTMLElement).closest("img") as HTMLImageElement | null;
    const root = bodyRef.current;
    if (img && root?.contains(img)) {
      // Use the src the DOM actually renders — a proxied data: URL when the
      // original hotlink-protected host needed a Referer — and skip hidden /
      // broken images so the gallery matches what the reader shows.
      const imgs = Array.from(
        root.querySelectorAll<HTMLImageElement>("img"),
      ).filter(
        (im) => im.style.display !== "none" && (im.currentSrc || im.getAttribute("src")),
      );
      const index = imgs.indexOf(img);
      if (index >= 0) {
        e.preventDefault();
        setLightbox({ srcs: imgs.map((im) => im.currentSrc || im.src), index });
        return;
      }
    }
    linkClick(e);
  };

  // ── empty-state quick actions (Folo-style) ──
  // Both act on the timeline currently selected in the sidebar; they only
  // make sense with an explicit list context, which every query kind here is
  // (all / unread / starred / readLater / feed / folder / tag).
  const listKey = currentListKey(query, unreadOnly, articleSort, triageFilter);
  // The topic sub-views own their own query and sort, and neither re-reads
  // importanceOrder — offering the action there would spend a model call and
  // then leave the order unchanged, so the entry is hidden.
  const importanceSupported = query.kind !== "topic";
  const importanceActive =
    importanceOrder != null &&
    importanceOrder.key === listKey &&
    importanceOrder.ids.length > 0;

  // Open the AI assistant and auto-send a timeline-summary prompt (queued via
  // aiPendingPrompt; AIChatPanel sends it once open and idle, with the
  // current view attached as its auto context).
  const summarizeTimeline = () => {
    useUi.getState().askAiSummarizeTimeline();
  };

  // Score the top of the loaded window for importance, then reorder the
  // displayed window score-descending (client-side, via the store — ArticleList
  // and J/K navigation both follow). Clicking the same entry again restores
  // the default order. Scores are session-only; nothing is persisted.
  const toggleImportanceSort = async () => {
    if (importanceSorting || !importanceSupported) return;
    if (importanceActive) {
      setImportanceOrder(null);
      return;
    }
    setImportanceSorting(true);
    try {
      // Rate the rows the user has actually loaded — the same cache slice
      // ArticleList renders. The window's start is wherever the paging anchor
      // sits (an article opened from search anchors the list at its page), so
      // a fixed "first 40 of the timeline" could rate rows with no overlap
      // with what's on screen. Rows beyond the scored slice stay in their own
      // relative order via applyIdOrder.
      const rows = loadedListRows(qc).slice(0, IMPORTANCE_SCORE_LIMIT);
      if (rows.length === 0) {
        toast.show(t("reader.emptyNoArticles"));
        return;
      }
      const st = useUi.getState();
      const ratings = await api.aiRateArticles(
        rows.map((r) => ({
          id: r.id,
          title: r.title ?? "",
          feedTitle: r.feedTitle ?? "",
          snippet: r.snippet ?? "",
        })),
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      );
      const scoreById = new Map(ratings.map((r) => [r.id, r.score]));
      // Scored articles by score desc (ties keep the feed's own order), then
      // anything the model skipped, in the original order — applyIdOrder
      // re-applies this shape against whatever pages are loaded.
      const ranked = rows
        .map((r, i) => ({ id: r.id, i, score: scoreById.get(r.id) ?? -1 }))
        .sort((x, y) => y.score - x.score || x.i - y.i)
        .map((e) => e.id);
      setImportanceOrder({
        key: currentListKey(st.query, st.unreadOnly, st.articleSort, st.triageFilter),
        ids: ranked,
      });
    } catch (e) {
      reportError(e);
    } finally {
      setImportanceSorting(false);
    }
  };

  // The sticky back bar for in-app citation hops. Rendered in BOTH early
  // branches and the main branch below, so even when a cited original has
  // been cleaned up by retention (detail fetch fails) the user can still
  // return to the merged digest they were reading.
  const backBar =
    readerBackStack.length > 0 ? (
      <div className="reader-back-bar">
        <button
          type="button"
          className="reader-back-btn"
          onClick={() => useUi.getState().returnToPreviousArticle()}
        >
          <Icon name="arrow-left" size={13} />
          <span className="reader-back-label">
            {readerBackStack[readerBackStack.length - 1].isMergedDigest
              ? t("dedup.backToMerged", {
                  title: readerBackStack[readerBackStack.length - 1].title,
                })
              : t("dedup.backToPrevious", {
                  title: readerBackStack[readerBackStack.length - 1].title,
                })}
          </span>
          <kbd className="reader-back-kbd">Alt+←</kbd>
        </button>
      </div>
    ) : null;

  if (id == null) {
    const kbd = {
      fontFamily: "var(--mono)",
      fontSize: 10,
      padding: "1px 5px",
      border: "1px solid var(--hair)",
      borderRadius: 3,
    };
    return (
      <div className="reader" role="main">
        {isMac && <div className="reader-toolbar" data-tauri-drag-region />}
        <div className="empty" style={{ flex: 1 }}>
          <div className="glyph">
            <Icon name="rss" size={22} />
          </div>
          <div className="empty-title">{t("reader.emptyStartTitle")}</div>
          <div
            className="empty-actions"
            role="group"
            aria-label={t("reader.emptyActionsLabel")}
          >
            <button
              type="button"
              className="empty-action"
              onClick={summarizeTimeline}
            >
              <Icon name="sparkle" size={14} />
              <span>{t("reader.emptySummarizeTimeline")}</span>
            </button>
            {importanceSupported && (
              <button
                type="button"
                className={`empty-action${importanceActive ? " on" : ""}`}
                onClick={() => void toggleImportanceSort()}
                disabled={importanceSorting}
              >
                <Icon
                  name={
                    importanceSorting ? "refresh" : importanceActive ? "check-all" : "sort"
                  }
                  size={14}
                  className={importanceSorting ? "spinning" : undefined}
                />
                <span>
                  {importanceSorting
                    ? t("common.loading")
                    : importanceActive
                      ? t("reader.emptyRestoreOrder")
                      : t("reader.emptySortByImportance")}
                </span>
              </button>
            )}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--muted-2)" }}>
            {t("reader.emptyHintPrefix")} <kbd style={kbd}>J</kbd> /{" "}
            <kbd style={kbd}>K</kbd> {t("reader.emptyHintSuffix")}
          </div>
        </div>
      </div>
    );
  }

  // An article is selected but its detail isn't loaded yet — still fetching
  // or the fetch failed. Surface that explicitly instead of falling through
  // to the "select an article" empty state, which would be misleading.
  if (!a) {
    return (
      <div className="reader" role="main">
        {isMac && <div className="reader-toolbar" data-tauri-drag-region />}
        {backBar}
        {article.isError ? (
          <div className="empty" style={{ flex: 1 }}>
            <div className="glyph">
              <Icon name="alert" size={22} />
            </div>
            <div>
              {readerBackStack.length > 0
                ? t("dedup.sourceUnavailable")
                : t("reader.loadError")}
            </div>
            <button
              className="empty-retry"
              onClick={() => article.refetch()}
              disabled={article.isFetching}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        ) : (
          <div className="reader-scroll">
            <div className="article reader-content" aria-hidden="true">
              <div className="sk-line" style={{ width: "28%" }} />
              <div
                className="sk-line"
                style={{ width: "82%", height: 24, marginBottom: 18 }}
              />
              <div
                className="sk-line"
                style={{ width: "44%", marginBottom: 30 }}
              />
              {Array.from({ length: 9 }).map((_, i) => (
                <div
                  key={i}
                  className="sk-line"
                  style={{ width: i % 3 === 2 ? "58%" : "100%", height: 12 }}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  // `hasExtracted`, `canTranslate`, `body`, `displayBody` and the translation
  // state are computed above (before the early returns) so the image-proxy and
  // recovery effects can depend on them.

  // Translate into `lang` with `eng` and show the result. Defaults come from
  // Settings; the toolbar passes temporary overrides here (not persisted). Always
  // starts a fresh job (the store skips only a duplicate in-flight one).
  const run = (lang: string, eng: string) => {
    if (!canTranslate) return;
    startTranslate(a.id, lang, eng);
    setShowTranslation(true);
  };

  const rescueFromTriage = async () => {
    if (rescuingFromTriageRef.current) return;
    rescuingFromTriageRef.current = true;
    try {
      const tags = await api.triageRescueArticle(a.id);
      void qc.invalidateQueries({ queryKey: ["article", a.id] });
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      void qc.invalidateQueries({ queryKey: ["triage-low"] });
      toast.show(t("triage.rescuedToast"));
      const top = tags[0];
      if (top) {
        window.dispatchEvent(
          new CustomEvent("papr:create-topic-from-tag", {
            // Cancelable so Sidebar's handler can claim the event and App's
            // plain-tag fallback (which bails on defaultPrevented) stays off.
            cancelable: true,
            detail: { tag: top, articleId: a.id },
          }),
        );
      }
    } catch (e) {
      reportError(e);
    } finally {
      rescuingFromTriageRef.current = false;
    }
  };

  const ytId = a.sourceType === "youtube" ? youtubeId(a.url) : null;
  // (`isXPost` is computed above, alongside the body selection it also gates:
  // an X article is a single rendered tweet card, so the generic title line —
  // which would only repeat the handle — is dropped below as well.)

  return (
    <div className="reader" role="main">
      <div
        className={`reader-toolbar ${scrolled ? "scrolled" : ""}`}
        {...(isMac && { "data-tauri-drag-region": true })}
      >
        <button
          className={`tb-btn ${a.isStarred ? "on" : ""}`}
          onClick={() => actions.setStarred(a.id, !a.isStarred)}
          title={t("reader.tbStar")}
          aria-label={t("reader.tbStar")}
          aria-pressed={a.isStarred}
        >
          <Icon name={a.isStarred ? "star-fill" : "star"} size={16} />
        </button>
        <button
          className={`tb-btn ${a.readLater ? "on" : ""}`}
          onClick={() => actions.setReadLater(a.id, !a.readLater)}
          title={t("reader.tbReadLater")}
          aria-label={t("reader.tbReadLater")}
          aria-pressed={a.readLater}
        >
          <Icon name={a.readLater ? "bookmark-fill" : "bookmark"} size={16} />
        </button>
        <button
          className={`tb-btn ${a.tags.length > 0 ? "on" : ""}`}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setTagPick((p) => (p ? null : { x: r.left, y: r.bottom + 6 }));
          }}
          title={t("reader.tbTags")}
          aria-label={t("reader.tbTags")}
          aria-haspopup="menu"
          aria-expanded={tagPick != null}
        >
          <Icon name="tag" size={16} />
        </button>
        {!isXPost && (
          <button
            className={`tb-btn ${hasExtracted && showExtracted ? "on" : ""} ${
              extract.isPending ? "spinning" : ""
            }`}
            onClick={() =>
              hasExtracted ? setShowExtracted((v) => !v) : extract.mutate(a.id)
            }
            // Extraction needs the source URL; without one (and nothing
            // extracted yet) the button can only error, so disable it.
            disabled={extract.isPending || (!hasExtracted && !a.url)}
            title={hasExtracted ? t("reader.tbToggleFullText") : t("reader.tbExtractFullText")}
            aria-label={hasExtracted ? t("reader.tbToggleFullText") : t("reader.tbExtractFullText")}
            aria-pressed={hasExtracted ? showExtracted : undefined}
            aria-busy={extract.isPending}
          >
            <Icon name="text" size={16} />
          </button>
        )}
        <button
          className={`tb-btn ${aiOpen ? "on" : ""}`}
          title={t("reader.tbAiSummary")}
          aria-label={t("reader.tbAiSummary")}
          aria-pressed={aiOpen}
          onClick={() => {
            // The card renders inside the reader view — leave the original
            // page view and show the summary when the button is pressed from
            // there (toggling off would read as a no-op, the card is hidden
            // in web mode).
            if (readerView === "web") {
              setReaderView("reader");
              setAiOpen(true);
              return;
            }
            setAiOpen(!aiOpen);
          }}
        >
          <Icon name={aiOpen ? "sparkle-fill" : "sparkle"} size={16} />
        </button>
        <button
          className={`tb-btn ${aiChatOpen ? "on" : ""}`}
          title={t("reader.tbAiChat")}
          aria-label={t("reader.tbAiChat")}
          aria-pressed={aiChatOpen}
          onClick={() => {
            // The chat sidebar slides over the reading view — leave the
            // original page view when the button is pressed from there, the
            // native child webview would otherwise float above the pane.
            if (readerView === "web") {
              setReaderView("reader");
              setAiChatOpen(true);
              return;
            }
            setAiChatOpen(!aiChatOpen);
          }}
        >
          <Icon name="chat" size={16} />
        </button>
        <button
          className="tb-btn"
          title={t("reader.tbShare")}
          aria-label={t("reader.tbShare")}
          onClick={share}
          disabled={!a.url}
        >
          <Icon name="share" size={16} />
        </button>
        {/* One button per enabled, fully-configured integration — the same
            "each integration is a toolbar action" arrangement the article
            actions bar uses. Built-ins render their localized name; customs
            render the user's own label. */}
        {integrations.map((item) => {
          const label = item.nameKey ? t(item.nameKey) : item.name;
          return (
            <button
              key={item.id}
              className={`tb-btn ${runningIntegration === item.id ? "spinning" : ""}`}
              title={t("reader.tbIntegration", { name: label })}
              aria-label={t("reader.tbIntegration", { name: label })}
              disabled={!a.url || runningIntegration != null}
              onClick={() => void runIntegration(item, a.id)}
            >
              <IntegrationIcon icon={item.iconOverride} fallback={item.icon} size={16} />
            </button>
          );
        })}
        <button
          className={`tb-btn ${showTranslation ? "on" : ""}`}
          title={t("reader.tbTranslate")}
          aria-label={t("reader.tbTranslate")}
          aria-pressed={showTranslation}
          disabled={!canTranslate}
          onClick={() =>
            // One click: translate with the default language + engine, or flip
            // back to the original. Switch engine/language inline on the toggle.
            showTranslation ? setShowTranslation(false) : run(targetLang, engine)
          }
        >
          <Icon name="globe" size={16} />
        </button>
        <HighlightLayer
          // Keyed by article id so the export menu / popovers reset cleanly
          // when the reader switches articles.
          key={a.id}
          articleId={a.id}
          articleTitle={a.title}
          bodyRef={bodyRef}
          bodyVersion={displayBody}
        />
        <div className="tb-btn spacer" />
        {a.url && (
          <button
            className={`tb-btn ${readerView === "web" ? "on" : ""}`}
            title={t("reader.tbWebView")}
            aria-label={t("reader.tbWebView")}
            aria-pressed={readerView === "web"}
            onClick={() => {
              const next = readerView === "web" ? "reader" : "web";
              // Mirror the chat→web direction below: entering the original
              // page view closes the chat pane, so the native child webview
              // never overlaps a still-open conversation.
              if (next === "web") setAiChatOpen(false);
              setReaderView(next);
            }}
          >
            <Icon name="eye" size={16} />
          </button>
        )}
        {a.url && (
          <button
            className="tb-btn"
            title={t("reader.tbOpenInBrowser")}
            aria-label={t("reader.tbOpenInBrowser")}
            onClick={() => openUrl(a.url!).catch(() => {})}
          >
            <Icon name="open" size={16} />
          </button>
        )}
      </div>

      {backBar}

      {readerView === "web" && a.url ? (
        <div className="reader-webview">
          <div className="reader-webview-bar">
            <span className="reader-webview-url">{a.url}</span>
            <button
              className="reader-webview-open"
              onClick={() => openUrl(a.url!).catch(() => {})}
            >
              {t("reader.tbOpenInBrowser")}
            </button>
          </div>
          {/* The native child webview (page_view.rs) floats over this host —
              it's not in the DOM, so this div only reserves the space. The
              effect below measures it and positions the webview to match. */}
          <div className="reader-webview-host" ref={pageHostRef} />
        </div>
      ) : (
      <div
        className="reader-scroll"
        ref={scrollRef}
        onScroll={onScroll}
        onMouseDownCapture={(e) => {
          // Snapshot the range before WebKit/WKWebView can collapse or replace it
          // on right-click (or macOS Ctrl+Click). Do not call preventDefault here:
          // in WKWebView that swallows the contextmenu event itself.
          if (e.button === 2 || (e.button === 0 && e.ctrlKey)) {
            if (ctxSyntheticLinkRef.current) {
              clearCtxVisualHighlight();
            }
            rightClickActiveRef.current = true;
            const sel = window.getSelection();
            const liveRange =
              sel && !sel.isCollapsed && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
            if (liveRange && rangeInsideScroller(liveRange)) {
              ctxSavedRangeRef.current = liveRange.cloneRange();
              ctxSavedTextRef.current = sel!.toString().trim();
            } else if (
              isRangeUsable(lastSelectionRangeRef.current) &&
              lastSelectionTextRef.current &&
              (lastSelectionCollapsedAtRef.current === 0 ||
                Date.now() - lastSelectionCollapsedAtRef.current < 300)
            ) {
              ctxSavedRangeRef.current = lastSelectionRangeRef.current.cloneRange();
              ctxSavedTextRef.current = lastSelectionTextRef.current;
            } else {
              ctxSavedRangeRef.current = null;
              ctxSavedTextRef.current = "";
            }
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (ctxSyntheticLinkRef.current) {
            clearCtxVisualHighlight();
          }
          // Capture what the click landed on so the menu can add image-, link-,
          // and selection-specific actions (the native menu is suppressed
          // app-wide; see main.tsx).
          const target = e.target as HTMLElement;
          const img = target.closest("img") as HTMLImageElement | null;
          const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
          let linkUrl: string | undefined;
          if (anchor) {
            const rawHref = anchor.getAttribute("href")?.trim();
            if (rawHref && !rawHref.startsWith("#")) {
              try {
                const parsed = a.url ? new URL(rawHref, a.url) : new URL(rawHref);
                if (
                  parsed.protocol === "http:" ||
                  parsed.protocol === "https:" ||
                  parsed.protocol === "mailto:"
                ) {
                  linkUrl = parsed.href;
                }
              } catch {
                // Ignore malformed or unsupported link URLs.
              }
            }
          }
          if (ctxActiveLinkRef.current && ctxActiveLinkRef.current !== anchor) {
            ctxActiveLinkRef.current.removeAttribute("data-ctx-active");
            ctxActiveLinkRef.current = null;
          }
          const sel = window.getSelection();
          const liveRange =
            sel && !sel.isCollapsed && sel.rangeCount > 0
              ? sel.getRangeAt(0).cloneRange()
              : null;
          const savedRange = isRangeUsable(ctxSavedRangeRef.current)
            ? ctxSavedRangeRef.current.cloneRange()
            : null;
          const activeRange =
            rightClickActiveRef.current && savedRange
              ? savedRange
              : liveRange ?? savedRange;
          const selection =
            rightClickActiveRef.current && savedRange && ctxSavedTextRef.current
              ? ctxSavedTextRef.current
              : (sel && !sel.isCollapsed ? sel.toString().trim() : "") ||
                (savedRange ? ctxSavedTextRef.current : "");

          let selectionRects: { left: number; top: number; width: number; height: number }[] = [];
          if (activeRange) {
            ctxSyntheticLinkRef.current = false;
            ctxSavedRangeRef.current = activeRange.cloneRange();
            ctxSavedTextRef.current = selection;
            selectionRects = measureSelectionRects(activeRange);
            const useCssHighlight = selectionRects.length === 0;
            applyCtxVisualHighlight(activeRange, useCssHighlight);
            if (ctxRafRef.current != null) {
              window.cancelAnimationFrame(ctxRafRef.current);
            }
            ctxRafRef.current = window.requestAnimationFrame(() => {
              ctxRafRef.current = null;
              applyCtxVisualHighlight(activeRange, useCssHighlight);
            });
          } else if (anchor) {
            anchor.setAttribute("data-ctx-active", "1");
            ctxActiveLinkRef.current = anchor;
            ctxSyntheticLinkRef.current = true;
            try {
              const linkRange = document.createRange();
              linkRange.selectNodeContents(anchor);
              ctxSavedRangeRef.current = linkRange.cloneRange();
              applyCtxVisualHighlight(linkRange);
              if (ctxRafRef.current != null) {
                window.cancelAnimationFrame(ctxRafRef.current);
              }
              ctxRafRef.current = window.requestAnimationFrame(() => {
                ctxRafRef.current = null;
                applyCtxVisualHighlight(linkRange);
              });
            } catch {
              // Ignore range errors on detached anchors.
            }
          }

          setCtxMenu({
            x: e.clientX,
            y: e.clientY,
            // data-papr-src holds the real address when the image was
            // recovered through the backend and src is an inline data: URL.
            imageUrl: img?.dataset.paprSrc || img?.currentSrc || img?.getAttribute("src") || undefined,
            // Merged-digest images carry the original article URL for the
            // Referer walk (see saveImage); absent for ordinary articles.
            imageUrlReferer: img?.getAttribute("data-source-url") || undefined,
            linkUrl,
            selection: selection || undefined,
            hasActiveRange: Boolean(activeRange),
            selectionRects: selectionRects.length > 0 ? selectionRects : undefined,
          });
        }}
      >
        {ctxMenu?.selectionRects && ctxMenu.selectionRects.length > 0 && (
          <div className="ctx-sel-overlay" aria-hidden="true">
            {ctxMenu.selectionRects.map((r, i) => (
              <span
                key={i}
                className="ctx-sel-rect"
                style={{
                  left: r.left,
                  top: r.top,
                  width: r.width,
                  height: r.height,
                }}
              />
            ))}
          </div>
        )}
        <article className="article reader-content" key={a.id}>
          {a.sourceType === "ai_dedup" ? (
            // The AI-dedup virtual source is hidden from the sidebar —
            // rendering it as a clickable feed button would jump to an
            // orphaned query, so it stays a plain label.
            <span className="article-feed">
              <Icon name="rss" size={13} />
              {a.feedTitle}
            </span>
          ) : (
            <button
              type="button"
              className="article-feed"
              title={t("reader.viewAllFromFeed")}
              onClick={() =>
                useUi.getState().select({ kind: "feed", value: a.feedId }, a.feedTitle)
              }
            >
              {isXPost ? (
                <span className="src-badge" aria-hidden="true">
                  {parserGlyph}
                </span>
              ) : (
                <Icon name="rss" size={13} />
              )}
              {a.feedTitle}
            </button>
          )}
          {!isXPost && (
            <h1 className="article-title">{translatedTitle || a.title}</h1>
          )}
          {/* An X post's date lives in the card head, so the generic meta line
              would print it twice — it only surfaces here while a full-text
              extraction is in flight. */}
          {(!isXPost || extract.isPending) && (
            <div className="article-meta">
              {!isXPost && a.author && <span className="author">{a.author}</span>}
              {!isXPost && a.author && a.publishedAt && <span>·</span>}
              {!isXPost && a.publishedAt && <span>{fullDate(a.publishedAt)}</span>}
              {showReadingTime && !isXPost && (
                <>
                  <span>·</span>
                  <span>{t("reader.readMinutes", { count: readMinutes })}</span>
                </>
              )}
              {extract.isPending && (
                <>
                  {!isXPost && <span>·</span>}
                  <span>{t("reader.extractingFullText")}</span>
                </>
              )}
            </div>
          )}

          <ArticleTriage articleId={a.id} triage={a.triage} onRescue={rescueFromTriage} />

          {articleTopics.data && articleTopics.data.length > 0 && (
            <div className="article-topics">
              {articleTopics.data.map((tp) => (
                <span key={tp.topicId} className="article-topic-chip-wrap">
                  <button
                    type="button"
                    className="article-topic-chip"
                    style={{ "--tag-c": tagColor(tp.color) } as React.CSSProperties}
                    onClick={() =>
                      useUi.getState().select({ kind: "topic", value: tp.topicId }, tp.topicName)
                    }
                  >
                    <span className="tag-dot" />
                    {tp.topicName}
                  </button>
                  <button
                    type="button"
                    className="article-topic-pin"
                    title={t("topics.pinMilestone")}
                    aria-label={t("topics.pinMilestone")}
                    onClick={() => openPinEditor(tp.topicId)}
                  >
                    📌
                  </button>
                </span>
              ))}
            </div>
          )}


          {topicPinId != null && (
            <div className="topic-pin-bar" role="group" aria-label={t("topics.pinMilestone")}>
              <span>
                {t("topics.pinMilestone")} ·{" "}
                {articleTopics.data?.find((tp) => tp.topicId === topicPinId)?.topicName}
              </span>
              <input
                autoFocus
                value={topicNote}
                maxLength={100}
                placeholder={t("topics.milestoneNotePlaceholder")}
                onChange={(e) => {
                  noteVersionRef.current += 1;
                  setTopicNote(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    pinTopicMilestone(topicPinId);
                  }
                  if (e.key === "Escape" && !e.nativeEvent.isComposing) setTopicPinId(null);
                }}
              />
              <button type="button" onClick={() => pinTopicMilestone(topicPinId)}>
                {t("common.save")}
              </button>
              <button
                type="button"
                onClick={() => unpinTopicMilestone(topicPinId)}
              >
                {t("topics.unpinMilestone")}
              </button>
            </div>
          )}

          {a.tags.length > 0 && (
            <div className="article-tags">
              {a.tags.map((tag) => (
                <button
                  key={tag.id}
                  className="article-tag"
                  style={{ "--tag-c": tagColor(tag.color) } as React.CSSProperties}
                  onClick={() =>
                    useUi.getState().select({ kind: "tag", value: tag.id }, tag.name)
                  }
                >
                  <span className="tag-dot" />
                  {tag.name}
                </button>
              ))}
            </div>
          )}

          {a.articleKind === "ai_merged" && (
            <div className="reader-merged-banner">
              <span>
                <Icon name="layers" size={13} />{" "}
                {t("dedup.mergedBanner", { count: a.mergedSources.length })}
              </span>
              <button
                type="button"
                className="reader-merged-undo"
                disabled={undoingMerge}
                onClick={handleUndoMerge}
              >
                {t("dedup.undoMerge")}
              </button>
            </div>
          )}

          {/* The AI summary card sits between the article head (title, meta,
              tags) and its content — the same above-the-article placement
              Folo uses. Keyed with the article element, so it remounts and
              re-seeds from the new article's cached summary on switch. */}
          <AISummary article={a} />

          {ytId ? (
            <iframe
              style={{ width: "100%", aspectRatio: "16 / 9" }}
              // Privacy-enhanced host: YouTube sets no tracking cookies
              // until the viewer actually starts the video.
              src={`https://www.youtube-nocookie.com/embed/${ytId}`}
              title={a.title}
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
            />
          ) : (
            a.imageUrl &&
            !heroBroken &&
            // Skip the hero when the body already embeds the same image, so
            // feeds that repeat their lead image don't show it twice.
            !body.includes(a.imageUrl) &&
            // Also skip it when the body opens with its own image/video — the
            // article already leads with a visual, so a separate thumbnail on
            // top would just be a redundant (often mismatched) image (#97).
            !leadsWithMedia && (
              <img
                className="reader-hero"
                src={heroDataUrl ?? a.imageUrl}
                alt=""
                // The original URL when src is a recovered data: URL, so the
                // context-menu copy/save actions see a real address.
                data-papr-src={heroDataUrl ? a.imageUrl : undefined}
                // No Referer, for the same hotlink-protection reason feed-body
                // images are sanitized this way (e.g. *.sinaimg.cn 403s a
                // request carrying our origin). See `sanitize`.
                referrerPolicy="no-referrer"
                // Same recovery as body images: hosts that *require* a Referer
                // (cdnfile.sspai.com) 403 the direct load, so retry through
                // the backend's Referer-fallback fetch before giving up.
                onError={() => {
                  // A failing data: URL means the recovered bytes weren't a
                  // renderable image — don't loop, give up.
                  if (heroDataUrl) {
                    setHeroBroken(true);
                    return;
                  }
                  const articleId = a.id;
                  api
                    .fetchImage(a.imageUrl!, a.url)
                    .then((buf) => {
                      if (useUi.getState().selectedArticleId !== articleId) return;
                      setHeroDataUrl(imageDataUrl(a.imageUrl!, buf));
                    })
                    .catch(() => {
                      if (useUi.getState().selectedArticleId !== articleId) return;
                      setHeroBroken(true);
                    });
                }}
              />
            )
          )}

          {a.enclosures
            .filter((e) => e.mimeType?.startsWith("audio"))
            .map((e, i) => {
              const isPlaying = playingSrc === e.url;
              return (
                <button
                  className={`episode ${isPlaying ? "playing" : ""}`}
                  key={`a${i}`}
                  onClick={() =>
                    playTrack({
                      articleId: a.id,
                      title: a.title,
                      feedTitle: a.feedTitle,
                      src: e.url,
                    })
                  }
                >
                  <span className="episode-play">
                    <Icon name={isPlaying ? "pause" : "play"} size={15} />
                  </span>
                  <span className="episode-text">
                    {isPlaying
                      ? t("reader.episodePlaying")
                      : t("reader.episodePlay")}
                  </span>
                </button>
              );
            })}
          {a.enclosures
            .filter((e) => e.mimeType?.startsWith("video"))
            .map((e, i) => (
              <div className="enclosure" key={`v${i}`}>
                <video controls src={e.url} />
              </div>
            ))}

          {showToggle && (
            <div className="tr-toggle" role="group" aria-label={t("reader.tbTranslate")}>
              <button
                className={!showTranslation ? "on" : ""}
                aria-pressed={!showTranslation}
                onClick={() => setShowTranslation(false)}
              >
                {t("reader.original")}
              </button>
              <button
                className={showTranslation ? "on" : ""}
                aria-pressed={showTranslation}
                onClick={() => setShowTranslation(true)}
              >
                {t("reader.translation")}
              </button>
              {/* Temporary per-article switchers — change engine or language for
                  this translation only, without touching the configured defaults;
                  switching re-translates with the new choice straight away. */}
              <select
                className="s-select tr-sel"
                value={engine}
                aria-label={t("reader.translateEngine")}
                onChange={(e) => {
                  setTmpEngine(e.target.value);
                  run(targetLang, e.target.value);
                }}
              >
                <option value="llm">{t("reader.translateEngineLlm")}</option>
                <option value="google">Google</option>
                <option value="deepl">DeepL</option>
                <option value="bing">Bing</option>
              </select>
              <select
                className="s-select tr-sel"
                value={targetLang}
                aria-label={t("reader.translateTitle")}
                onChange={(e) => {
                  setTmpLang(e.target.value);
                  run(e.target.value, engine);
                }}
              >
                {LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
              {translating && (
                <span className="tr-progress">
                  {t("reader.translating")}
                  {jobForTarget && jobForTarget.total > 0 &&
                    ` ${jobForTarget.done}/${jobForTarget.total}`}
                </span>
              )}
            </div>
          )}

          <div
            className="article-body"
            ref={bodyRef}
            onClick={handleBodyClick}
            dangerouslySetInnerHTML={{
              __html: displayBody || `<p><em>${t("reader.noContent")}</em></p>`,
            }}
          />
        </article>
        {a && (
          <RelatedArticles
            articleId={a.id}
            onSelectArticle={(item) => {
              // Push the current position onto the reader back stack so ←
              // returns here; don't touch the list filters/selection.
              useUi.getState().jumpToCitedArticle(item.id, {
                articleId: a.id,
                title: a.title,
                scrollTop: scrollRef.current?.scrollTop ?? 0,
                isMergedDigest: a.articleKind === "ai_merged",
              });
            }}
          />
        )}
      </div>
      )}

      {lightbox && (
        <Lightbox
          srcs={lightbox.srcs}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}

      {tagPick && (
        <TagPicker
          articleId={a.id}
          attached={a.tags.map((tg) => tg.id)}
          x={tagPick.x}
          y={tagPick.y}
          onClose={() => setTagPick(null)}
        />
      )}

      {ctxMenu && (() => {
        const selectionMatchesLink = Boolean(
          ctxMenu.linkUrl &&
            ctxMenu.selection &&
            urlsMatchIgnoringTrailingSlash(ctxMenu.selection, ctxMenu.linkUrl),
        );
        const linkMatchesArticle = Boolean(
          ctxMenu.linkUrl &&
            a.url &&
            urlsMatchIgnoringTrailingSlash(ctxMenu.linkUrl, a.url),
        );
        const showCopyArticleLink = Boolean(a.url && !linkMatchesArticle);
        return (
          <ContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            preserveSelection={
              ctxMenu.hasActiveRange || Boolean(ctxMenu.selection) || undefined
            }
            items={[
              ...(ctxMenu.selection
                ? [
                    ...(!selectionMatchesLink
                      ? [
                          {
                            icon: "copy" as const,
                            label: t("reader.ctxCopy"),
                            onClick: () =>
                              copyText(ctxMenu.selection!, "reader.textCopied"),
                          },
                        ]
                      : []),
                    {
                      icon: "sparkle" as const,
                      label: t("reader.ctxAskAi"),
                      onClick: () =>
                        useUi
                          .getState()
                          .askAiAboutSelection(a.id, a.title, ctxMenu.selection!),
                    },
                  ]
                : []),
              ...(ctxMenu.linkUrl
                ? [
                    {
                      icon: "open" as const,
                      label: t("reader.ctxOpenLink"),
                      onClick: () => {
                        openUrl(ctxMenu.linkUrl!).catch(() => {});
                      },
                    },
                    {
                      icon: "copy" as const,
                      label: t("reader.ctxCopyLink"),
                      onClick: () => copyText(ctxMenu.linkUrl!, "reader.linkCopied"),
                    },
                  ]
                : []),
              ...(ctxMenu.imageUrl
                ? [
                    {
                      icon: "arrow-down" as const,
                      label: t("reader.ctxSaveImage"),
                      onClick: () => saveImage(ctxMenu.imageUrl!, ctxMenu.imageUrlReferer),
                    },
                    {
                      icon: "copy" as const,
                      label: t("reader.ctxCopyImageAddress"),
                      onClick: () =>
                        copyText(ctxMenu.imageUrl!, "reader.imageAddressCopied"),
                    },
                  ]
                : []),
              ...(ctxMenu.selection || ctxMenu.linkUrl || ctxMenu.imageUrl
                ? [{ separator: true as const }]
                : []),
              {
                icon: aiOpen ? "sparkle-fill" : "sparkle",
                label: t("reader.tbAiSummary"),
                onClick: () => setAiOpen(!aiOpen),
              },
              {
                icon: "chat",
                label: t("reader.tbAiChat"),
                onClick: () => setAiChatOpen(!aiChatOpen),
              },
              ...(canTranslate
                ? [
                    {
                      icon: "globe",
                      label: showTranslation
                        ? t("reader.tbShowOriginal")
                        : t("reader.tbTranslate"),
                      onClick: () =>
                        showTranslation
                          ? setShowTranslation(false)
                          : run(targetLang, engine),
                    },
                  ]
                : []),
              ...(showCopyArticleLink
                ? [
                    { separator: true as const },
                    {
                      icon: "copy" as const,
                      label: t("reader.ctxCopyArticleLink"),
                      onClick: copyLink,
                    },
                  ]
                : []),
              { separator: true },
              {
                icon: focusMode ? "eye-off" : "focus",
                label: t("reader.tbFocusMode"),
                onClick: () => setFocusMode(!focusMode),
              },
            ] as MenuEntry[]}
            onClose={() => setCtxMenu(null)}
          />
        );
      })()}
    </div>
  );
}

/** The inline AI summary card rendered between the article head and its body
 *  (Folo's above-the-article placement): a header with the sparkle icon, the
 *  "AI summary" label and copy / regenerate / close actions, with the markdown
 *  summary below. Generation starts when the card is shown and the article
 *  has no cached summary — triggered by the toolbar or context-menu button,
 *  or automatically by the auto-summarize preference. */
function AISummary({ article }: { article: ArticleDetail }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const open = useUi((s) => s.aiOpen);
  // Initialised from the article's stored summary (if any). The parent keys
  // the article element by article id, so a switch remounts this component
  // and re-runs this initialiser — no separate "reset on article change"
  // effect is needed.
  const [text, setText] = useState<string | null>(article.aiSummary);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // Identifies the latest summarize run. Closing the card mid-stream cancels
  // an effect run but the component stays mounted (hidden), so the underlying
  // request keeps streaming and its promise settles later. Only the run whose
  // generation still matches may touch `busy` on settle — otherwise a stale
  // run's `finally` would either wedge the card on the loading state or
  // clobber a newer run's `busy` flag.
  const runRef = useRef(0);

  // Generate a summary the first time the card shows for an article without
  // one, and again whenever the user hits Retry / Regenerate. `failed` is in
  // the guard so a failed run isn't silently re-attempted just because the
  // card was reopened. `busy` is a dep so the guard re-arms when an abandoned
  // run settles: reopening the card mid-stream (before the old promise
  // resolves) would otherwise find `busy` still true, skip starting a run,
  // and never retry once `busy` cleared — wedging the card on an empty body.
  useEffect(() => {
    if (!open || busy || text || failed) return;
    const run = ++runRef.current;
    let cancelled = false;
    // Whether the stream settled (resolved or rejected) on its own. If the
    // cleanup runs while this is still false, the card was closed mid-stream
    // — the accumulated `text` is then a truncated fragment.
    let settled = false;
    // An error raised inside the stream surfaces twice: once as an `error`
    // channel event (carrying the precise provider message) and again as the
    // command's rejected promise. Toast only the first so the user does not
    // see the same failure reported twice; the `.catch` still toasts for
    // failures that abort before streaming starts (no key, bad config) and so
    // never emit an `error` event.
    let sawErrorEvent = false;
    setBusy(true);
    setText("");
    api
      .aiSummarize(
        article.id,
        (ev) => {
          if (cancelled) return;
          if (ev.type === "delta") setText((s) => (s ?? "") + ev.data);
          else if (ev.type === "error") {
            sawErrorEvent = true;
            setFailed(true);
            toast.error(ev.data);
          }
        },
        // A "Allow Once" from the budget banner bypasses the cap for this run.
        useUi.getState().takeBudgetBypass(),
      )
      .then(() => {
        // The backend keeps streaming to completion and persists the summary
        // even after the frontend stopped listening (card closed, article
        // switched, original-page view opened) — always refresh the cache, so
        // a remount sees the persisted text instead of spending a second
        // generation on it.
        qc.invalidateQueries({ queryKey: ["article", article.id] });
      })
      .catch((e) => {
        if (!cancelled && !sawErrorEvent) {
          setFailed(true);
          reportError(e);
        }
      })
      .finally(() => {
        settled = true;
        // Clear `busy` for the current run even if it was cancelled — the
        // component is still mounted, and leaving `busy` true would wedge the
        // card on the loading state. Skip if a newer run has superseded us.
        if (runRef.current === run) setBusy(false);
      });
    return () => {
      cancelled = true;
      // Closed mid-stream: the backend discards an interrupted generation
      // (it is never persisted), so drop the partial fragment held here too.
      // Reopening then re-generates from scratch instead of showing — and
      // permanently freezing on — a truncated half-summary.
      if (!settled) setText(article.aiSummary);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, article.id, retry, busy]);

  // Copy the raw markdown text — the summary's structured shape (TL;DR +
  // bullets) is what's useful elsewhere.
  const onCopy = () => {
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => toast.show(t("reader.aiCopied")), () => {});
  };
  const onRegenerate = () => {
    setText("");
    setFailed(false);
    setRetry((n) => n + 1);
  };
  // Parse + sanitize the summary only when the text changes, not on every
  // AISummary re-render (e.g. each open/close toggle).
  const html = useMemo(() => (text ? renderMarkdown(text) : ""), [text]);

  if (!open) return null;

  return (
    <div className="ai-card" role="region" aria-label={t("reader.aiSummaryTitle")}>
      <div className="ai-card-head">
        <span className="accent-ico">
          <Icon name="sparkle-fill" size={14} />
        </span>
        <span className="ai-card-title">{t("reader.aiSummaryTitle")}</span>
        <span className="ai-card-actions">
          <button
            className="tb-btn"
            onClick={onCopy}
            disabled={!text || busy}
            title={t("reader.aiCopy")}
            aria-label={t("reader.aiCopy")}
          >
            <Icon name="copy" size={13} />
          </button>
          <button
            className="tb-btn"
            onClick={onRegenerate}
            disabled={busy}
            title={t("reader.aiRegenerate")}
            aria-label={t("reader.aiRegenerate")}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            className="tb-btn"
            onClick={() => useUi.getState().setAiOpen(false)}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={13} />
          </button>
        </span>
      </div>
      <div className="ai-card-body" aria-live="polite" aria-busy={busy}>
        {busy && !text && (
          <div className="ai-loading">
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span className="ai-dot" />
            <span style={{ marginLeft: 4 }}>{t("reader.aiReadingFullText")}</span>
          </div>
        )}
        {failed && !busy && (
          <div className="ai-error">
            <Icon name="alert" size={18} />
            <span>{t("reader.aiError")}</span>
            <button className="empty-retry" onClick={onRegenerate}>
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}
        {text && !failed && (
          <>
            <div
              className="ai-prose"
              onClick={makeLinkClickHandler(article.url)}
              dangerouslySetInnerHTML={{ __html: html }}
            />
            <div className="ai-card-foot">{t("reader.aiDisclaimer")}</div>
          </>
        )}
      </div>
    </div>
  );
}
