// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleSummary, TopicArticlePage, TopicArticleRow } from "../types";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

// jsdom has no layout, so render every row instead of a measured window.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 112 })),
    getTotalSize: () => count * 112,
    scrollToOffset: vi.fn(),
    measureElement: () => {},
  }),
}));

const h = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, topicListArticles: h.list };
});

import TopicDetailList from "./TopicDetailList";

const article = (id: number, title: string): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed",
  sourceType: "rss",
  title,
  author: null,
  snippet: null,
  imageUrl: null,
  url: null,
  publishedAt: "2026-01-10T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
});

const tag = (tagNorm: string, isSeed = false) => ({
  tagNorm,
  tagDisplay: tagNorm,
  isSeed,
});

const all: TopicArticleRow[] = [
  {
    article: article(1, "Briefed tag hit"),
    matchScore: 0.94,
    matchSource: "tag",
    matchedTag: "ai",
    evidenceTags: [tag("ai", true), tag("agents", true), tag("llm"), tag("tools"), tag("evals")],
    isMilestone: false,
    inBriefing: true,
  },
  {
    article: article(2, "Missed tag hit"),
    matchScore: 0.9,
    matchSource: "tag",
    matchedTag: "ai",
    evidenceTags: [tag("ai", true)],
    isMilestone: false,
    inBriefing: false,
  },
  {
    article: article(3, "Weak recall"),
    matchScore: 0.5,
    matchSource: "vector",
    matchedTag: null,
    evidenceTags: [tag("llm")],
    isMilestone: false,
    inBriefing: false,
  },
  {
    article: article(4, "Briefed recall"),
    matchScore: 0.8,
    matchSource: "vector",
    matchedTag: null,
    evidenceTags: [],
    isMilestone: false,
    inBriefing: true,
  },
];

// The backend filters rows per query but always reports whole-topic stats.
const pageFor = (evidence: string, briefing: string): TopicArticlePage => {
  const evOk = (r: TopicArticleRow) =>
    evidence === "tag"
      ? r.matchSource === "tag"
      : evidence === "weak"
        ? r.matchSource === "vector" && r.matchScore < 0.65
        : evidence === "unread"
          ? !r.article.isRead
          : true;
  const brOk = (r: TopicArticleRow) =>
    briefing === "in_briefing"
      ? r.inBriefing
      : briefing === "not_in_briefing"
        ? !r.inBriefing
        : true;
  const rows = all.filter((r) => evOk(r) && brOk(r));
  return {
    items: rows,
    stats: {
      total: 4,
      tagMatched: 2,
      vectorOnly: 2,
      weak: 1,
      unread: 4,
      milestones: 0,
      inBriefing: 2,
      notInBriefing: 2,
    },
    totalFiltered: rows.length,
  };
};

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TopicDetailList topicId={7} />
    </QueryClientProvider>,
  );
}

describe("TopicDetailList", () => {
  beforeEach(() => {
    h.list.mockReset();
    h.list.mockImplementation(async (_id: number, evidence: string, briefing: string) =>
      pageFor(evidence, briefing),
    );
  });
  afterEach(cleanup);

  it("shows the whole-topic stats and each row's real briefing status", async () => {
    const { findByText, container } = renderList();

    await findByText("4 articles");
    expect(await findByText("In briefing 2 (50%)")).toBeTruthy();
    expect(await findByText("Not in briefing 2")).toBeTruthy();
    expect(await findByText("Weak 1")).toBeTruthy();
    expect(container.querySelectorAll(".topic-briefing-badge.in")).toHaveLength(2);
    expect(container.querySelectorAll(".topic-briefing-badge:not(.in)")).toHaveLength(2);
    // At most three evidence chips, the seed ones highlighted, then "+N".
    const firstRow = container.querySelector(".topic-briefing-badge.in")?.closest(".art");
    expect(firstRow?.querySelectorAll(".tag")).toHaveLength(3);
    expect(firstRow?.querySelectorAll(".tag.seed")).toHaveLength(2);
    expect(firstRow?.querySelector(".topic-evidence-more")?.textContent).toBe("+2");
    expect(h.list).toHaveBeenCalledWith(7, "all", "all", "score", 60, 0);
  });

  it("combines the evidence and briefing groups into one orthogonal query", async () => {
    const { findByText, getByRole, queryByText, getByText } = renderList();
    await findByText("Briefed tag hit");

    fireEvent.click(getByRole("button", { name: "Tag" }));
    await waitFor(() => expect(h.list).toHaveBeenLastCalledWith(7, "tag", "all", "score", 60, 0));
    expect(queryByText("Weak recall")).toBeNull();

    fireEvent.click(getByRole("button", { name: "Not in briefing" }));
    await waitFor(() =>
      expect(h.list).toHaveBeenLastCalledWith(7, "tag", "not_in_briefing", "score", 60, 0),
    );
    // Tag hit × not in briefing: only the missed one survives.
    expect(getByText("Missed tag hit")).toBeTruthy();
    expect(queryByText("Briefed tag hit")).toBeNull();

    const sort = getByRole("combobox");
    fireEvent.change(sort, { target: { value: "triageDesc" } });
    await waitFor(() =>
      expect(h.list).toHaveBeenLastCalledWith(7, "tag", "not_in_briefing", "triageDesc", 60, 0),
    );
    fireEvent.change(sort, { target: { value: "newest" } });
    await waitFor(() =>
      expect(h.list).toHaveBeenLastCalledWith(7, "tag", "not_in_briefing", "newest", 60, 0),
    );
  });
});
