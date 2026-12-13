import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { relTime } from "../lib/feedMeta";
import { resolveRowTranslation } from "../lib/rowTranslation";
import { listTranslationKey, useListTranslation } from "../listTranslation";
import { useRevealSelected } from "../hooks/useRevealSelected";
import ArticleSortOptions from "./ArticleSortOptions";
import TriageBadge from "./TriageBadge";
import { useUi } from "../store";
import type {
  TopicArticleRow,
  TopicArticleSort,
  TopicBriefingFilter,
  TopicEvidenceFilter,
} from "../types";
import Icon from "./Icon";

const PAGE = 60;

interface Props {
  topicId: number;
  onOpenHealth?: () => void;
  onRunTriage?: () => void;
}

function Seg<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel?: string;
}) {
  return (
    <div className="s-seg" role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          className={value === o.value ? "on" : ""}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The topic detail list: §9.3 stats bar, two orthogonal filter groups, and a
 *  virtualized evidence list. Uses its own paged query so the filters and the
 *  briefing status come from the backend's real derivation. */
export default function TopicDetailList({ topicId, onOpenHealth, onRunTriage }: Props) {
  const { t, i18n } = useTranslation();
  const selectedId = useUi((s) => s.selectedArticleId);
  const openArticle = useUi((s) => s.openArticle);
  const setTopicDetailItems = useUi((s) => s.setTopicDetailItems);
  const [evidence, setEvidence] = useState<TopicEvidenceFilter>("all");
  const [briefing, setBriefing] = useState<TopicBriefingFilter>("all");
  const [sortBy, setSortBy] = useState<TopicArticleSort>("score");
  const scrollRef = useRef<HTMLDivElement>(null);

  const listTranslateSetting = useQuery({
    queryKey: ["setting", "list_translate_mode"],
    queryFn: () => api.getSetting("list_translate_mode"),
  });
  const translateSetting = useQuery({
    queryKey: ["setting", "translate_target_lang"],
    queryFn: () => api.getSetting("translate_target_lang"),
  });
  const translateEngineSetting = useQuery({
    queryKey: ["setting", "translate_engine"],
    queryFn: () => api.getSetting("translate_engine"),
  });
  const targetLang = translateSetting.data || i18n.language;
  const translateEngine = translateEngineSetting.data || "llm";
  const translationSettingsReady =
    translateSetting.isFetched && translateEngineSetting.isFetched;
  const listTranslateMode =
    listTranslateSetting.data === "auto" ? "auto" : "off";
  const translationJobs = useListTranslation((s) => s.jobs);
  const enqueueListTranslation = useListTranslation((s) => s.enqueue);

  const page = useInfiniteQuery({
    queryKey: ["topic-articles", topicId, evidence, briefing, sortBy],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.topicListArticles(
        topicId,
        evidence,
        briefing,
        sortBy,
        PAGE,
        pageParam as number,
      ),
    getNextPageParam: (last, _all, lastParam) => {
      if (last.items.length === 0) return undefined;
      const next = (lastParam as number) + last.items.length;
      return next < last.totalFiltered ? next : undefined;
    },
  });

  const items: TopicArticleRow[] = page.data?.pages.flatMap((p) => p.items) ?? [];

  // Mirror the displayed rows into the store so J/K and the reader's
  // importance scorer walk this list — the hidden generic list behind it has a
  // different query, sort and filters.
  useEffect(() => {
    setTopicDetailItems(items.map((row) => row.article));
    return () => setTopicDetailItems(null);
  }, [items, setTopicDetailItems]);

  // Auto mode translates just the opened row's preview. The parent list only
  // enqueues for its own (hidden) query, and this list's sort can surface an
  // article outside that window, so the opened row is submitted here too.
  useEffect(() => {
    if (listTranslateMode !== "auto" || !translationSettingsReady) return;
    const opened = items.find((row) => row.article.id === selectedId)?.article;
    if (opened?.articleKind === "ai_merged") return;
    if (opened) enqueueListTranslation([opened], targetLang, translateEngine);
  }, [
    enqueueListTranslation,
    items,
    listTranslateMode,
    selectedId,
    targetLang,
    translateEngine,
    translationSettingsReady,
  ]);
  const stats = page.data?.pages[0]?.stats;

  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 112,
    overscan: 8,
  });

  const lastItem = virt.getVirtualItems().at(-1);
  useEffect(() => {
    if (!lastItem) return;
    if (
      lastItem.index >= items.length - 5 &&
      page.hasNextPage &&
      !page.isFetchingNextPage
    ) {
      void page.fetchNextPage();
    }
  }, [lastItem?.index, items.length, page.hasNextPage, page.isFetchingNextPage]);

  useRevealSelected(
    scrollRef,
    selectedId,
    items.findIndex((row) => row.article.id === selectedId),
    virt.getTotalSize(),
    virt.scrollToIndex,
  );

  const pct =
    stats && stats.total > 0
      ? Math.round((stats.inBriefing / stats.total) * 100)
      : 0;

  const strongest = (row: TopicArticleRow) => {
    const score = Math.round(row.matchScore * 100);
    if (row.matchSource === "milestone") return t("topics.matchMilestone");
    if (row.matchSource === "vector" && row.matchScore < 0.65) {
      return t("topics.matchWeak", { pct: score });
    }
    if (row.matchSource === "vector") return t("topics.matchVector", { pct: score });
    return t("topics.matchTag", { pct: score });
  };

  return (
    <div className="topic-detail">
      {stats && (
        <div className="topic-detail-stats">
          <span>{t("topics.statTotal", { count: stats.total })}</span>
          <span>·</span>
          <span>{t("topics.statInBriefing", { count: stats.inBriefing, pct })}</span>
          <span>·</span>
          <span>{t("topics.statNotInBriefing", { count: stats.notInBriefing })}</span>
          <span>·</span>
          <span>{t("topics.statWeak", { count: stats.weak })}</span>
          {page.data?.pages[0] && page.data.pages[0].totalFiltered !== stats.total && (
            <>
              <span>·</span>
              <span>{t("topics.statFiltered", { count: page.data.pages[0].totalFiltered })}</span>
            </>
          )}
        </div>
      )}
      <div className="topic-filter-bar">
        <Seg
          value={evidence}
          onChange={setEvidence}
          ariaLabel={t("topics.evidenceFilterLabel")}
          options={[
            { value: "all", label: t("topics.evidenceAll") },
            { value: "tag", label: t("topics.evidenceTag") },
            { value: "weak", label: t("topics.evidenceWeak") },
            { value: "unread", label: t("topics.evidenceUnread") },
          ]}
        />
        <Seg
          value={briefing}
          onChange={setBriefing}
          ariaLabel={t("topics.briefingFilterLabel")}
          options={[
            { value: "all", label: t("topics.briefingAll") },
            { value: "in_briefing", label: t("topics.briefingIn") },
            { value: "not_in_briefing", label: t("topics.briefingNotIn") },
          ]}
        />
        <select
          className="s-select article-sort-select topic-sort-select"
          value={sortBy}
          aria-label={t("topics.sortToggleTitle")}
          onChange={(event) => {
            setSortBy(event.target.value as TopicArticleSort);
            virt.scrollToOffset(0);
          }}
        >
          <option value="score">{t("topics.sortScore")}</option>
          <ArticleSortOptions />
        </select>
      </div>

      <div className="list-scroll" ref={scrollRef}>
        {page.isLoading && (
          <div>
            {Array.from({ length: 6 }).map((_, i) => (
              <div className="sk-art" key={i}>
                <div className="sk-line" style={{ width: "40%" }} />
                <div className="sk-line" style={{ width: "92%", height: 12 }} />
              </div>
            ))}
          </div>
        )}

        {!page.isLoading && page.isError && (
          <div className="empty" style={{ height: 200 }}>
            <div className="glyph">
              <Icon name="alert" size={22} />
            </div>
            <div>{t("articleList.loadError")}</div>
            <button
              className="empty-retry"
              onClick={() => page.refetch()}
              disabled={page.isFetching}
            >
              <Icon name="refresh" size={12} />
              {t("common.retry")}
            </button>
          </div>
        )}

        {!page.isLoading && !page.isError && items.length === 0 && (
          <div className="empty" style={{ height: 200 }}>
            <div className="glyph">
              <Icon name="list" size={22} />
            </div>
            <div>{t("topics.detailEmpty")}</div>
            {stats && stats.total === 0 && (
              <>
                <p className="empty-hint">{t("topics.detailEmptyHint")}</p>
                {/* Both next steps live outside this list (the slider is in the
                    health dialog, the triage run belongs to ArticleList's
                    query), so they arrive as callbacks rather than a re-query. */}
                <div className="topic-empty-actions">
                  {onOpenHealth && (
                    <button type="button" className="empty-retry" onClick={onOpenHealth}>
                      <Icon name="flask" size={12} />
                      {t("topics.detailEmptyCta")}
                    </button>
                  )}
                  {onRunTriage && (
                    <button type="button" className="empty-retry" onClick={onRunTriage}>
                      <Icon name="sparkle" size={12} />
                      {t("triage.runBtn")}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {items.length > 0 && (
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((vi) => {
              const row = items[vi.index];
              const a = row.article;
              const ev = row.evidenceTags;
              const rt = resolveRowTranslation(
                a,
                translationJobs[listTranslationKey(a.id, targetLang, translateEngine)],
                listTranslateMode,
                t("error.unknown"),
              );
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
                  {/* A real button: Tab reaches each row and Enter/Space opens
                      it. `role="option"` alone gives neither. */}
                  <button
                    type="button"
                    className={`art ${selectedId === a.id ? "active" : ""} ${
                      a.isRead ? "read" : ""
                    }`}
                    aria-pressed={selectedId === a.id}
                    onClick={() => openArticle(a.id)}
                  >
                    <div className="art-head">
                      {!a.isRead && <span className="art-dot" />}
                      <span className="art-feed">{a.feedTitle}</span>
                      <span className="art-sep">·</span>
                      <span className="art-time">{relTime(a.publishedAt)}</span>
                    </div>
                    <div className="art-title-row">
                      <h3 className="art-title" title={rt.hasTranslation ? a.title : undefined}>
                        {rt.title}
                      </h3>
                      <TriageBadge triage={a.triage} variant="row" />
                    </div>
                    <div className="topic-evidence-row">
                      {ev.slice(0, 3).map((tag) => (
                        <span
                          key={tag.tagNorm}
                          className={`tag ${tag.isSeed ? "seed" : ""}`}
                        >
                          #{tag.tagDisplay}
                        </span>
                      ))}
                      {ev.length > 3 && (
                        <span className="topic-evidence-more">+{ev.length - 3}</span>
                      )}
                      <span
                        className={`topic-strongest ${
                          row.matchSource === "vector" && row.matchScore < 0.65
                            ? "is-weak"
                            : row.matchSource === "vector"
                              ? "is-vector"
                              : row.matchSource === "milestone"
                                ? "is-milestone"
                                : "is-tag"
                        }`}
                      >
                        {strongest(row)}
                      </span>
                      <span
                        className={`topic-briefing-badge ${
                          row.inBriefing ? "in" : ""
                        }`}
                      >
                        {row.inBriefing
                          ? t("topics.badgeInBriefing")
                          : t("topics.badgeNotInBriefing")}
                      </span>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div style={{ height: 40 }} />
      </div>
    </div>
  );
}
