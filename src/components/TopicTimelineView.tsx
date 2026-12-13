import { memo, useCallback, useEffect, useMemo, useRef, useState, type Key } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { reportError } from "../toast";
import { useRevealSelected } from "../hooks/useRevealSelected";
import Icon from "./Icon";
import TriageBadge from "./TriageBadge";
import type { TopicTimelineItem } from "../types";

interface Props {
  topicId: number;
  topicName: string;
  days: 14 | 30;
  onDaysChange: (days: 14 | 30) => void;
  onOpenArticle: (id: number) => void;
  /** Row to render as selected; the reader can already be open on a hit. */
  selectedArticleId?: number | null;
}

const HINT_KEY = "topicTimelineHintDismissed";

/** A lane can match thousands of articles over the window, so the view is one
 *  flat virtualized list: day headers and rows in a single indexed array. */
type Row =
  | { kind: "day"; key: string; date: string }
  | { kind: "item"; key: string; item: TopicTimelineItem };

const DAY_ROW_HEIGHT = 34;
const ITEM_ROW_HEIGHT = 52;

interface RowProps {
  item: TopicTimelineItem;
  active: boolean;
  editing: boolean;
  /** Empty for every row but the one whose pin editor is open, so the draft
   *  text cannot invalidate the memo on the other rows. */
  noteDraft: string;
  onOpen: (id: number) => void;
  onStartPin: (item: TopicTimelineItem) => void;
  onUnpin: (item: TopicTimelineItem) => void;
  onSavePin: (item: TopicTimelineItem) => void;
  onCancelPin: () => void;
  onNoteChange: (value: string) => void;
  /** Focus bookkeeping: which row's open button holds focus, so the list can
   *  put focus on a neighbour when this row is unmounted. */
  onFocusArticle: (id: number | null) => void;
  onBlurOpen: () => void;
}

const TimelineRow = memo(function TimelineRow({
  item,
  active,
  editing,
  noteDraft,
  onOpen,
  onStartPin,
  onUnpin,
  onSavePin,
  onCancelPin,
  onNoteChange,
  onFocusArticle,
  onBlurOpen,
}: RowProps) {
  const { t } = useTranslation();
  const article = item.article;
  const pinned = item.milestone != null;
  return (
    <div
      className={`topic-timeline-item ${pinned ? "is-milestone" : ""} ${
        article.isRead ? "is-read" : ""
      } ${active ? "active" : ""}`}
    >
      <button
        type="button"
        className="topic-timeline-row"
        title={article.title}
        onClick={() => onOpen(article.id)}
        onFocus={() => onFocusArticle(article.id)}
        onBlur={onBlurOpen}
      >
        <span className="topic-timeline-title">{article.title}</span>
        <span className="topic-timeline-meta">
          <span>{article.feedTitle}</span>
          <TriageBadge triage={article.triage} variant="row" />
          <span className={`topic-match-source source-${item.matchSource}`}>
            {Math.round(item.matchScore * 100)}%
            {item.matchedTag ? ` · #${item.matchedTag}` : ""}
          </span>
        </span>
      </button>
      <button
        type="button"
        className={`topic-pin-btn ${pinned ? "is-pinned" : ""}`}
        aria-pressed={pinned}
        title={pinned ? t("topics.unpinMilestone") : t("topics.pinMilestone")}
        aria-label={pinned ? t("topics.unpinMilestone") : t("topics.pinMilestone")}
        onClick={() => (pinned ? onUnpin(item) : onStartPin(item))}
      >
        <Icon name="pin" size={12} />
      </button>
      {pinned && item.milestone?.note && <p className="topic-milestone-note">{item.milestone.note}</p>}

      {editing && (
        <div className="topic-milestone-editor">
          <input
            autoFocus
            value={noteDraft}
            maxLength={100}
            placeholder={t("topics.milestoneNotePlaceholder")}
            onChange={(e) => onNoteChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSavePin(item);
              }
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                onCancelPin();
              }
            }}
          />
          <button type="button" className="s-btn" onClick={() => onSavePin(item)}>
            {t("common.save")}
          </button>
        </div>
      )}
    </div>
  );
});

/** Day-grouped timeline of a topic's matched articles, with user-pinned
 *  milestone cards and a one-click "summarize the last 14 days" handoff. */
export default function TopicTimelineView({
  topicId,
  topicName,
  days,
  onDaysChange,
  onOpenArticle,
  selectedArticleId,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const setAiPendingPrompt = useUi((s) => s.setAiPendingPrompt);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const setTopicDetailItems = useUi((s) => s.setTopicDetailItems);
  const [pinningArticleId, setPinningArticleId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  // Which open of the editor a save belongs to. An article id reused by a
  // reopened editor would let an old save clear the new session's draft.
  const editSessionRef = useRef(0);
  // Bumped on every keystroke: a save only clears the draft it still matches.
  const draftVersionRef = useRef(0);
  const [hintDismissed, setHintDismissed] = useState(
    () => localStorage.getItem(HINT_KEY) === "1",
  );
  const [summarizing, setSummarizing] = useState(false);
  const [focusDate, setFocusDate] = useState<string | null>(null);

  const timeline = useQuery({
    queryKey: ["topic-timeline", topicId, days],
    queryFn: () => api.topicListTimeline(topicId, days),
  });

  // The strip is always the last 14 calendar days, even in the 30-day list
  // window: it is the focus control, not the list itself.
  const strip = useMemo(() => {
    const byDate = new Map<string, { count: number; milestone: boolean }>();
    for (const day of timeline.data ?? []) {
      const entry = byDate.get(day.date) ?? { count: 0, milestone: false };
      entry.count += day.items.length;
      entry.milestone ||= day.items.some((i) => i.milestone != null);
      byDate.set(day.date, entry);
    }
    const now = Date.now();
    return Array.from({ length: 14 }, (_, i) => {
      const date = new Date(now - (13 - i) * 86_400_000).toISOString().slice(0, 10);
      const entry = byDate.get(date);
      return { date, count: entry?.count ?? 0, milestone: entry?.milestone ?? false };
    });
  }, [timeline.data]);
  const focusCount = strip.find((c) => c.date === focusDate)?.count ?? 0;
  const todayDate = new Date().toISOString().slice(0, 10);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const day of timeline.data ?? []) {
      if (focusDate && day.date !== focusDate) continue;
      out.push({ kind: "day", key: `day-${day.date}`, date: day.date });
      for (const item of day.items) {
        out.push({ kind: "item", key: `item-${item.article.id}`, item });
      }
    }
    return out;
  }, [timeline.data, focusDate]);

  const total = useMemo(
    () => (timeline.data ?? []).reduce((n, day) => n + day.items.length, 0),
    [timeline.data],
  );
  const hasMilestones = useMemo(
    () => (timeline.data ?? []).some((day) => day.items.some((i) => i.milestone)),
    [timeline.data],
  );

  // Callbacks handed to memoized rows must not change identity when this
  // component re-renders (a keystroke in the note editor, a pin, a hint
  // dismissal) or every mounted row re-renders with it.
  const openRef = useRef(onOpenArticle);
  openRef.current = onOpenArticle;
  const openArticle = useCallback((id: number) => openRef.current(id), []);

  const draftRef = useRef(noteDraft);
  draftRef.current = noteDraft;

  const onFocusArticle = useCallback((id: number | null) => {
    focusedArticleRef.current = id;
  }, []);

  // The row button loses focus on every unmount, including the virtualizer's
  // own scroll-driven unmount. Forgetting it here would defeat the restore
  // below, so only clear when focus moved to something still in the document.
  const onBlurOpen = useCallback(() => {
    const next = document.activeElement;
    if (next && next !== document.body) focusedArticleRef.current = null;
  }, []);

  // Scrolling the focused row out of the window unmounts the focused button,
  // and focus would silently fall to <body> — Tab then restarts from the top
  // of the document. After each window change, if focus was lost, put it on the
  // mounted row nearest the one it came from.
  useEffect(() => {
    const lost = focusedArticleRef.current;
    if (lost == null) return;
    const root = scrollRef.current;
    if (!root) return;
    if (root.contains(document.activeElement)) return;
    // Focus left the list for a real target elsewhere (a dialog, the reader):
    // only step in when it fell to nowhere.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const lostIdx = rows.findIndex(
      (r) => r.kind === "item" && r.item.article.id === lost,
    );
    if (lostIdx < 0) return;
    let best: HTMLElement | null = null;
    let bestDist = Infinity;
    root.querySelectorAll<HTMLElement>(".topic-timeline-row").forEach((b) => {
      const wrap = b.closest<HTMLElement>("[data-index]");
      const idx = Number(wrap?.dataset.index ?? -1);
      if (idx < 0) return;
      const dist = Math.abs(idx - lostIdx);
      if (dist < bestDist) {
        bestDist = dist;
        best = b;
      }
    });
    (best as HTMLElement | null)?.focus?.({ preventScroll: true });
  });

  const startPin = useCallback((item: TopicTimelineItem) => {
    editSessionRef.current += 1;
    draftVersionRef.current += 1;
    setPinningArticleId(item.article.id);
    setNoteDraft(item.milestone?.note ?? "");
  }, []);

  const cancelPin = useCallback(() => {
    // Cancel invalidates the session too: a save still in flight must not
    // clear the next draft.
    editSessionRef.current += 1;
    setPinningArticleId(null);
  }, []);

  const onNoteChange = useCallback((value: string) => {
    draftVersionRef.current += 1;
    setNoteDraft(value);
  }, []);

  const savePin = useCallback(
    async (item: TopicTimelineItem) => {
      const target = item.article.id;
      const session = editSessionRef.current;
      const version = draftVersionRef.current;
      try {
        await api.topicPinMilestone(topicId, target, draftRef.current.trim());
        // Only the editor session that started this save may be cleared, and
        // only while its draft still holds the saved text; a keystroke typed
        // while the request ran stays.
        if (editSessionRef.current === session && draftVersionRef.current === version) {
          editSessionRef.current = 0;
          setPinningArticleId(null);
          setNoteDraft("");
        }
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      } catch (e) {
        reportError(e);
      }
    },
    [topicId, qc],
  );

  const unpin = useCallback(
    async (item: TopicTimelineItem) => {
      try {
        await api.topicUnpinMilestone(topicId, item.article.id);
        void qc.invalidateQueries({ queryKey: ["topic-timeline", topicId] });
        void qc.invalidateQueries({ queryKey: ["topic-articles", topicId] });
        void qc.invalidateQueries({ queryKey: ["topics"] });
      } catch (e) {
        reportError(e);
      }
    },
    [topicId, qc],
  );

  const summarize = async () => {
    if (summarizing) return;
    setSummarizing(true);
    try {
      const text = await api.topicBuildTimelinePrompt(topicId, 14);
      setAiPendingPrompt({
        text,
        contexts: [{ kind: "topic", topicId, name: topicName }],
      });
      setAiChatOpen(true);
    } catch (e) {
      reportError(e);
    } finally {
      setSummarizing(false);
    }
  };

  const dismissHint = () => {
    localStorage.setItem(HINT_KEY, "1");
    setHintDismissed(true);
  };

  // The row whose button currently holds focus, so unmounting it (scroll,
  // focus mode) can hand focus to its nearest mounted neighbour instead of
  // dropping it to <body>.
  const focusedArticleRef = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    // Only the window in view is mounted; rows are measured once so two-line
    // titles keep the scrollbar honest.
    estimateSize: (i) => (rows[i]?.kind === "day" ? DAY_ROW_HEIGHT : ITEM_ROW_HEIGHT),
    overscan: 10,
    getItemKey: (i) => rows[i]?.key ?? i,
  });

  // Switching window or lane starts a fresh list; keep the old offset out of it.
  useEffect(() => {
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [topicId, days, focusDate]);

  const selectedIndex = useMemo(
    () => rows.findIndex((r) => r.kind === "item" && r.item.article.id === selectedArticleId),
    [rows, selectedArticleId],
  );
  useRevealSelected(
    scrollRef,
    selectedArticleId,
    selectedIndex,
    virt.getTotalSize(),
    virt.scrollToIndex,
  );

  // The visible articles in display order, published so J/K walks the timeline
  // instead of the hidden generic list (currentList.ts falls back to it when
  // this is null). Cleared on unmount like TopicDetailList does.
  useEffect(() => {
    setTopicDetailItems(
      rows.flatMap((r) => (r.kind === "item" ? [r.item.article] : [])),
    );
  }, [rows, setTopicDetailItems]);
  useEffect(
    () => () => setTopicDetailItems(null),
    [setTopicDetailItems],
  );

  // The window is empty until the scroll container has been measured (the
  // first frame, and any environment without layout such as jsdom). Render a
  // first page at the estimated offsets so the list is never blank.
  const measured = virt.getVirtualItems();
  let renderItems: { index: number; start: number; key: Key }[];
  if (measured.length > 0) {
    renderItems = measured.map((vi) => ({ index: vi.index, start: vi.start, key: vi.key }));
  } else {
    let offset = 0;
    renderItems = rows.slice(0, 24).map((row, index) => {
      const start = offset;
      offset += row.kind === "day" ? DAY_ROW_HEIGHT : ITEM_ROW_HEIGHT;
      return { index, start, key: row.key };
    });
  }

  return (
    <div className="topic-timeline" role="region" aria-label={t("topics.viewTimeline")}>
      <div className="topic-timeline-bar">
        <div className="s-seg" role="group" aria-label={t("topics.dayStripLabel")}>
          <button
            type="button"
            className={days === 14 ? "on" : ""}
            aria-pressed={days === 14}
            onClick={() => onDaysChange(14)}
          >
            {t("topics.days14")}
          </button>
          <button
            type="button"
            className={days === 30 ? "on" : ""}
            aria-pressed={days === 30}
            onClick={() => onDaysChange(30)}
          >
            {t("topics.days30")}
          </button>
        </div>
        <button
          type="button"
          className="s-btn primary topic-summarize-btn"
          disabled={summarizing || total === 0}
          onClick={summarize}
        >
          ✦ {t("topics.summarize14d")}
        </button>
      </div>

      {!timeline.isLoading && !timeline.isError && (
        <div className="topic-daystrip" role="group" aria-label={t("topics.dayStripLabel")}>
          {strip.map((cell, i) => {
            const level = cell.count === 0 ? "" : cell.count <= 2 ? "l1" : cell.count <= 5 ? "l2" : "l3";
            // Fourteen `MM-DD` labels cannot fit a 388px column, so the month
            // is spelled out only on the first cell and when it changes.
            const newMonth = i === 0 || cell.date.slice(5, 7) !== strip[i - 1].date.slice(5, 7);
            const isToday = cell.date === todayDate;
            return (
              <button
                key={cell.date}
                type="button"
                className={`topic-daystrip-cell ${level === "" ? "is-empty" : level} ${
                  focusDate === cell.date ? "on" : ""
                } ${isToday ? "is-today" : ""}`}
                aria-pressed={focusDate === cell.date}
                title={`${cell.date} · ${cell.count}`}
                onClick={() => setFocusDate((d) => (d === cell.date ? null : cell.date))}
              >
                <span className="topic-daystrip-date">
                  {newMonth ? cell.date.slice(5) : cell.date.slice(8)}
                </span>
                <span className="topic-daystrip-count">{cell.count}</span>
                {cell.milestone && <span className="topic-daystrip-milestone" />}
              </button>
            );
          })}
        </div>
      )}

      {focusDate && (
        <div className="topic-day-focus" role="status">
          <span>{t("topics.daySelectedBanner", { date: focusDate, count: focusCount })}</span>
          <button type="button" onClick={() => setFocusDate(null)}>
            {t("topics.clearDayFilter")}
          </button>
        </div>
      )}

      {!hintDismissed && !hasMilestones && total > 0 && (
        <div className="topic-timeline-hint" role="status">
          <span>{t("topics.milestoneHintBanner")}</span>
          <button type="button" onClick={dismissHint} aria-label={t("common.close")}>
            ×
          </button>
        </div>
      )}

      {timeline.isLoading && <div className="topic-preview-muted">{t("common.loading")}</div>}
      {!timeline.isLoading && timeline.isError && (
        <div className="empty-state topic-timeline-empty">
          <p>{t("articleList.loadError")}</p>
          <button
            type="button"
            className="empty-retry"
            onClick={() => void timeline.refetch()}
            disabled={timeline.isFetching}
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      {!timeline.isLoading && !timeline.isError && total === 0 && (
        <div className="empty-state topic-timeline-empty">
          <p>{t("topics.emptyArticles")}</p>
        </div>
      )}
      {!timeline.isLoading && !timeline.isError && total > 0 && rows.length === 0 && (
        <div className="empty-state topic-timeline-empty">
          <p>{t("topics.dayFocusEmpty")}</p>
        </div>
      )}

      {rows.length > 0 && (
        <div className="topic-timeline-scroll" ref={scrollRef}>
          <div style={{ height: virt.getTotalSize(), position: "relative", width: "100%" }}>
            {renderItems.map((vi) => {
              const row = rows[vi.index];
              return (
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
                  {row.kind === "day" ? (
                    <h3 className="topic-timeline-date">{row.date}</h3>
                  ) : (
                    <TimelineRow
                      item={row.item}
                      active={selectedArticleId === row.item.article.id}
                      editing={pinningArticleId === row.item.article.id}
                      noteDraft={pinningArticleId === row.item.article.id ? noteDraft : ""}
                      onOpen={openArticle}
                      onStartPin={startPin}
                      onUnpin={unpin}
                      onSavePin={savePin}
                      onCancelPin={cancelPin}
                      onNoteChange={onNoteChange}
                      onFocusArticle={onFocusArticle}
                      onBlurOpen={onBlurOpen}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
