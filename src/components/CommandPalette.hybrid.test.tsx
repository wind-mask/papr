// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommandPalette from "./CommandPalette";
import { useUi } from "../store";
import type { ArticleSummary, Folder, HybridSearchHit } from "../types";

const hit = (overrides: Partial<HybridSearchHit> = {}): HybridSearchHit => ({
  article: {
    id: 7,
    feedId: 1,
    feedTitle: "Tech",
    sourceType: "rss",
    title: "端侧推理实战",
    author: null,
    snippet: "body",
    url: null,
    imageUrl: null,
    publishedAt: null,
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
  } as ArticleSummary,
  matchSource: "both",
  similarityPct: 84,
  score: 0.03,
  ...overrides,
});

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }
  return {
    searchArticlesHybrid: vi.fn(async () => [] as HybridSearchHit[]),
    listFeeds: vi.fn(async () => []),
    listFolders: vi.fn(async () => [] as Folder[]),
    setSetting: vi.fn(async () => {}),
    getSetting: vi.fn(async () => null),
    refreshTray: vi.fn(async () => {}),
    embeddingGetStatus: vi.fn(async () => ({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: true,
      downloading: false,
      downloadPct: 100,
      indexedCount: 12,
      totalEligible: 20,
      paused: false,
      lastError: null,
    })),
  };
});

vi.mock("../api", () => ({ ...h }));

function renderPalette(onNavigateArticle = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CommandPalette
        open
        onClose={() => {}}
        onAction={() => {}}
        onNavigateFeed={() => {}}
        onNavigateArticle={onNavigateArticle}
      />
    </QueryClientProvider>,
  );
  return { onNavigateArticle };
}

describe("CommandPalette hybrid search", () => {
  beforeEach(() => {
    localStorage.clear();
    useUi.getState().setPref({ searchMode: "hybrid" });
    h.searchArticlesHybrid.mockResolvedValue([hit()]);
    h.searchArticlesHybrid.mockClear();
    h.embeddingGetStatus.mockClear();
  });
  afterEach(cleanup);

  it("calls the backend with the persisted mode and renders the hit badge", async () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "端侧" } });

    await waitFor(
      () => expect(h.searchArticlesHybrid).toHaveBeenCalledWith("端侧", "hybrid", 10),
      { timeout: 1500 },
    );
    expect(await screen.findByText("端侧推理实战")).toBeTruthy();
    expect(screen.getByText("Both 84%")).toBeTruthy();
  });

  it("opens a nested folder by its full path", async () => {
    h.listFolders.mockResolvedValueOnce([
      { id: 1, name: "Tech", parentId: null, position: 0 },
      { id: 2, name: "AI", parentId: 1, position: 0 },
    ]);
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "tech / ai" } });
    await waitFor(() => expect(h.searchArticlesHybrid).toHaveBeenCalled());
    fireEvent.click(await screen.findByText("Tech / AI"));
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 2 });
    expect(useUi.getState().queryLabel).toBe("Tech / AI");
  });

  it("switches mode from the tri-state pills", async () => {
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "端侧" } });
    await waitFor(() => expect(h.searchArticlesHybrid).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Semantic"));
    await waitFor(
      () => expect(h.searchArticlesHybrid).toHaveBeenCalledWith("端侧", "semantic", 10),
      { timeout: 1500 },
    );
    expect(useUi.getState().prefs.searchMode).toBe("semantic");
  });

  it("degrades to a gentle prompt when semantic mode is picked without a model", async () => {
    h.searchArticlesHybrid.mockResolvedValue([]);
    h.embeddingGetStatus.mockResolvedValue({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: false,
      downloading: false,
      downloadPct: 0,
      indexedCount: 0,
      totalEligible: 0,
      paused: false,
      lastError: null,
    });
    useUi.getState().setPref({ searchMode: "semantic" });
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "zzz" } });

    expect(
      await screen.findByText("The semantic model is not downloaded yet"),
    ).toBeTruthy();
  });

  it("does not fire Enter or Tab while an IME candidate is composing", async () => {
    const { onNavigateArticle } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "端侧" } });
    await screen.findByText("端侧推理实战");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Tab", isComposing: true });
    expect(onNavigateArticle).not.toHaveBeenCalled();
    expect(useUi.getState().prefs.searchMode).toBe("hybrid");
  });
});
