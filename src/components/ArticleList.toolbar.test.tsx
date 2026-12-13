// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArticleList from "./ArticleList";
import { useUi } from "../store";
import i18n from "../i18n";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";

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

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  listFeeds: vi.fn(async () => []),
  listArticles: vi.fn(async () => []),
  articleIndex: vi.fn(async () => null),
  markAllRead: vi.fn(async () => 0),
  triageGetCounts: vi.fn(async () => ({
    untriaged: 129, pick: 0, lowReview: 0, failed: 2, allVisible: 131,
    read: { total: 0, scored: 0, pending: 0, failed: 0 },
    unread: { total: 131, scored: 0, pending: 129, failed: 2 },
  })),
  triageRunBatch: vi.fn(async () => ({
    total: 131, done: 131, high: 0, low: 0, failed: 0,
    cancelled: false, budgetPaused: false, imagesSent: 0, textFallback: false,
  })),
  setSetting: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listArticles: h.listArticles,
    articleIndex: h.articleIndex,
    markAllRead: h.markAllRead,
    triageGetCounts: h.triageGetCounts,
    triageRunBatch: h.triageRunBatch,
    setSetting: h.setSetting,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.triageRunBatch.mockClear();
  h.getSetting.mockReset().mockResolvedValue(null);
  h.setSetting.mockReset().mockResolvedValue(undefined);
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    articleSort: "newest",
    triageFilter: "all",
    listAnchor: 0,
    selectedArticleId: null,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
});

afterEach(async () => {
  cleanup();
  await flushVirtualizerTimers();
});

const renderToolbar = (onToast: (message: string) => void = () => {}) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={onToast} />
    </QueryClientProvider>,
  );
};

describe("ArticleList toolbar controls", () => {
  it("renders separate auto-translate toggle and AI dedup action outside any segmented group", async () => {
    const { container } = renderToolbar();

    const toggle = await waitFor(() =>
      container.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    const dedupBtn = container.querySelector<HTMLButtonElement>(".list-action-btn");

    expect(toggle).toBeTruthy();
    expect(dedupBtn).toBeTruthy();
    expect(toggle.closest(".s-seg")).toBeNull();
    expect(dedupBtn!.closest(".s-seg")).toBeNull();
    const toolbar = container.querySelector(".list-toolbar");
    const toolbarActions = toolbar?.querySelector(".list-toolbar-actions");
    expect(toolbarActions).toBeTruthy();
    expect(toolbarActions!.querySelectorAll(".list-meta-btn").length).toBe(4);
    const sort = toolbarActions!.querySelector<HTMLSelectElement>(".article-sort-select")!;
    expect(Array.from(sort.options, option => option.value)).toEqual([
      "newest", "oldest", "triageDesc", "triageAsc",
    ]);
    expect(toolbarActions!.querySelectorAll(".triage-controls button")).toHaveLength(2);
    expect(toggle.closest(".list-toolbar")).toBe(toolbar);
    expect(dedupBtn!.closest(".list-toolbar")).toBe(toolbar);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("title")).toBe(i18n.t("articleList.translateToggleOff"));
    // The toggle stays disabled until the stored mode has been read.
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "auto");
    });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(toggle.classList.contains("on")).toBe(true);
      expect(toggle.getAttribute("title")).toBe(i18n.t("articleList.translateToggleOn"));
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "off");
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("orders the full folder by final score and clears a previous page and importance order", async () => {
    const query = { kind: "folder", value: 23 } as const;
    act(() => useUi.setState({
      query, unreadOnly: true, listAnchor: 120, triageFilter: "pick",
      importanceOrder: { key: "old", ids: [9, 8] },
    }));
    const view = renderToolbar();
    const sort = await view.findByRole("combobox", { name: i18n.t("articleList.sort") });
    for (const value of ["triageDesc", "triageAsc", "oldest", "newest"]) {
      fireEvent.change(sort, { target: { value } });
      await waitFor(() => expect(h.listArticles).toHaveBeenLastCalledWith(
        query, true, null, value, 60, 0, "pick",
      ));
      expect(useUi.getState().importanceOrder).toBeNull();
      expect(useUi.getState().listAnchor).toBe(0);
    }
  });

  it("shows all reading states in the current folder and explains hidden pending rows", async () => {
    await i18n.changeLanguage("zh");
    const query = { kind: "folder", value: 1 } as const;
    act(() => useUi.setState({ query, unreadOnly: true }));
    const old = h.triageGetCounts.getMockImplementation()!;
    h.triageGetCounts.mockResolvedValue({
      untriaged: 0, pick: 0, lowReview: 0, failed: 0, allVisible: 80,
      unread: { total: 80, scored: 80, pending: 0, failed: 0 },
      read: { total: 173, scored: 120, pending: 53, failed: 0 },
    });
    h.triageRunBatch.mockResolvedValueOnce({
      done: 0, total: 0, high: 0, low: 0, failed: 0,
      cancelled: false, budgetPaused: false, imagesSent: 0, textFallback: false,
    });
    try {
      const onToast = vi.fn();
      const view = renderToolbar(onToast);
      fireEvent.click(await view.findByRole("button", { name: i18n.t("triage.options") }));
      const table = await view.findByRole("table");
      const rows = Array.from(table.querySelectorAll("tbody tr"), row =>
        Array.from(row.children, cell => cell.textContent));
      expect(rows).toEqual([
        ["未读", "80", "80", "0", "0"],
        ["已读", "173", "120", "53", "0"],
        ["合计", "253", "200", "53", "0"],
      ]);
      fireEvent.click(view.getByRole("menuitem", { name: i18n.t("triage.runCurrent") }));
      await waitFor(() => expect(onToast).toHaveBeenCalledWith(
        "当前 80 篇未读文章均已分诊。 另有 53 篇已读文章未分诊，按 V 显示已读后可继续。",
      ));
      expect(h.triageGetCounts).toHaveBeenLastCalledWith(query, true);
    } finally {
      h.triageGetCounts.mockImplementation(old);
    }
  });

  it.each([true, false])("confirms library-wide triage with unreadOnly=%s", async (unreadOnly) => {
    act(() => useUi.setState({ query: { kind: "feed", value: 3 } }));
    const view = renderToolbar();
    fireEvent.click(await view.findByRole("button", { name: i18n.t("triage.options") }));
    fireEvent.click(view.getByRole("menuitem", {
      name: i18n.t(unreadOnly ? "triage.runUnread" : "triage.runAll"),
    }));
    const dialog = await view.findByRole("alertdialog");
    expect(dialog.textContent).toContain("131");
    expect(h.triageRunBatch).not.toHaveBeenCalled();
    fireEvent.click(dialog.querySelector("button.primary")!);
    await waitFor(() => expect(h.triageRunBatch).toHaveBeenCalledWith(
      expect.any(String),
      { query: { kind: "all" }, mode: "all", unreadOnly, limit: 131 },
      expect.any(Function),
    ));
  });

  it("hides the AI dedup action button in starred view while keeping the translate toggle", async () => {
    act(() => useUi.setState({ query: { kind: "starred" } }));
    const { container } = renderToolbar();

    await waitFor(() => {
      expect(container.querySelector(".list-toggle-btn")).toBeTruthy();
    });
    expect(container.querySelector(".list-action-btn")).toBeNull();
  });

  it("ignores rapid double-clicks while saving and re-enables on error for retry", async () => {
    let rejectFirst!: (err: Error) => void;
    h.setSetting.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    const { container } = renderToolbar();
    const toggle = await waitFor(() =>
      container.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(h.setSetting).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst(new Error("save failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledTimes(2);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
    });
  });

  it("disables the translate toggle while list_translate_mode is still loading", async () => {
    let resolveMode!: (val: string | null) => void;
    h.getSetting.mockImplementation((key?: string) =>
      key === "list_translate_mode"
        ? new Promise<string | null>((resolve) => {
            resolveMode = resolve;
          })
        : Promise.resolve(null),
    );

    const { container } = renderToolbar();
    const toggle = await waitFor(() =>
      container.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(h.setSetting).not.toHaveBeenCalled();

    await act(async () => {
      resolveMode("auto");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
    });
  });

  it("allows saving Original directly when loading list_translate_mode fails", async () => {
    h.getSetting.mockImplementation((key?: string) =>
      key === "list_translate_mode"
        ? Promise.reject(new Error("read failed"))
        : Promise.resolve(null),
    );

    const { container, getByRole } = renderToolbar();
    const group = await waitFor(() =>
      getByRole("group", { name: i18n.t("articleList.translateMode") }),
    );
    expect(container.querySelector(".list-toggle-btn")).toBeNull();

    const originalBtn = group.querySelectorAll("button")[0];
    const autoBtn = group.querySelectorAll("button")[1];
    expect(originalBtn.textContent).toBe(i18n.t("articleList.translateOffShort"));
    expect(autoBtn.textContent).toBe(i18n.t("articleList.translateAutoShort"));

    fireEvent.click(originalBtn);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "off");
    });
    expect(h.setSetting).toHaveBeenCalledTimes(1);

    const toggle = await waitFor(() =>
      container.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });
});
