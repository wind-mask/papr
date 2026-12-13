// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import i18n from "../i18n";
import { errorText } from "../lib/errors";
import { useUi } from "../store";
import { useToasts } from "../toast";
import type { Feed, Folder } from "../types";
import Sidebar from "./Sidebar";

vi.hoisted(() => {
  if (typeof globalThis.localStorage?.getItem !== "function") {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    });
  }
});

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  listFolders: vi.fn(),
  listFeeds: vi.fn(),
  listTags: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  smartCounts: vi.fn(async () => ({})),
  createFolder: vi.fn(async () => 10),
  moveFolder: vi.fn(async () => {}),
  moveFeed: vi.fn(async () => {}),
  deleteFolder: vi.fn(async () => {}),
}));

const folders: Folder[] = [
  { id: 1, parentId: null, name: "Tech", position: 0, unreadCount: 2 },
  { id: 2, parentId: 1, name: "AI", position: 0, unreadCount: 2 },
  { id: 3, parentId: 2, name: "Models", position: 0, unreadCount: 2 },
  { id: 4, parentId: null, name: "News", position: 1, unreadCount: 0 },
  { id: 5, parentId: 4, name: "Local", position: 0, unreadCount: 0 },
];
const feeds = [
  { id: 1, folderId: 1, title: "Computing", unreadCount: 0 },
  { id: 2, folderId: 2, title: "Research", unreadCount: 0 },
  { id: 3, folderId: 3, title: "Papers", unreadCount: 0 },
  { id: 4, folderId: 5, title: "Bulletin", unreadCount: 0 },
] as Feed[];

function renderSidebar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["folders"], folders);
  qc.setQueryData(["feeds"], feeds);
  render(
    <QueryClientProvider client={qc}>
      <Sidebar
        onAddFeed={vi.fn()} onExplore={vi.fn()} onOpenSettings={vi.fn()}
        onSearchClick={vi.fn()} onEditFeed={vi.fn()} onRefresh={vi.fn()}
        refreshing={false} onToast={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return qc;
}

const row = (name: string) => screen.getByText(name).closest<HTMLElement>('[draggable="true"]')!;

describe("nested sidebar folders", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(api.listFolders).mockResolvedValue(folders);
    vi.mocked(api.listFeeds).mockResolvedValue(feeds);
    useUi.getState().select({ kind: "all" }, "All");
    useUi.getState().setPref({ sidebarUnreadOnly: false, showSidebarCounts: true });
  });
  afterEach(cleanup);

  it("reveals selected folders and feeds through collapsed, fully read ancestors", () => {
    localStorage.setItem("collapsedFolders", JSON.stringify({ 4: true, 5: true }));
    useUi.getState().setPref({ sidebarUnreadOnly: true });
    useUi.getState().select({ kind: "folder", value: 5 }, "News / Local");
    renderSidebar();
    expect(row("Local").getAttribute("aria-current")).toBe("true");
    expect(screen.queryByText("Bulletin")).toBeNull();
    act(() => useUi.getState().select({ kind: "feed", value: 4 }, "Bulletin"));
    expect(row("Bulletin").style.getPropertyValue("--depth")).toBe("2");
    expect(row("Local").style.getPropertyValue("--depth")).toBe("1");
    fireEvent.click(within(row("News")).getByRole("button"));
    expect(screen.queryByText("Bulletin")).toBeNull();
    act(() => useUi.getState().select({ kind: "feed", value: 4 }, "Bulletin"));
    expect(row("Bulletin")).toBeTruthy();
  });

  it("updates the selected path after an ancestor moves without closing the article", async () => {
    const qc = renderSidebar();
    fireEvent.click(row("Models"));
    expect(useUi.getState().queryLabel).toBe("Tech / AI / Models");
    act(() => useUi.getState().openArticle(20));
    qc.setQueryData(["folders"], folders.map((f) => f.id === 2 ? { ...f, parentId: 4 } : f));
    await waitFor(() => expect(useUi.getState().queryLabel).toBe("News / AI / Models"));
    expect(useUi.getState().selectedArticleId).toBe(20);
  });

  it("shows unread merged sources even with no visible feed, without double counting", () => {
    useUi.getState().setPref({ sidebarUnreadOnly: true });
    renderSidebar();
    expect(screen.queryByText("News")).toBeNull();
    expect(screen.queryByText("Papers")).toBeNull();
    expect(screen.queryByText(i18n.t("sidebar.allReadHint"))).toBeNull();
    expect(within(row("Models")).getByText("2")).toBeTruthy();
    fireEvent.click(within(row("Tech")).getByRole("button"));
    expect(within(row("Tech")).getByText("2")).toBeTruthy();
    expect(screen.queryByText("Models")).toBeNull();
  });

  it("creates a subfolder under the requested parent and expands it on success", async () => {
    localStorage.setItem("collapsedFolders", JSON.stringify({ 2: true }));
    renderSidebar();
    fireEvent.contextMenu(row("AI"));
    fireEvent.click(screen.getByText("New subfolder…"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Training" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(api.createFolder).toHaveBeenCalledWith("Training", 2);
    expect(await screen.findByText("Models")).toBeTruthy();
  });

  it("offers only valid destinations and uses full paths for both kinds of move", () => {
    renderSidebar();
    fireEvent.contextMenu(row("AI"));
    fireEvent.click(screen.getByText("Move to folder…"));
    const menu = within(screen.getByRole("menu"));
    expect(menu.queryByText("Tech")).toBeNull();
    expect(menu.queryByText("Tech / AI")).toBeNull();
    expect(menu.queryByText("Tech / AI / Models")).toBeNull();
    fireEvent.click(menu.getByText("News / Local"));
    expect(api.moveFolder).toHaveBeenCalledWith(2, 5);
    fireEvent.contextMenu(row("AI"));
    fireEvent.click(screen.getByText("Move to top level"));
    expect(api.moveFolder).toHaveBeenCalledWith(2, null);
    fireEvent.contextMenu(row("Research"));
    fireEvent.click(screen.getByText("Move to “Tech / AI / Models”"));
    expect(api.moveFeed).toHaveBeenCalledWith(2, 3);
  });

  it("blocks drops onto self, parent and descendants without falling through to an ancestor", () => {
    renderSidebar();
    fireEvent.dragStart(row("AI"));
    for (const name of ["AI", "Tech", "Models"]) {
      expect(fireEvent.dragOver(row(name))).toBe(true);
      fireEvent.drop(row(name));
    }
    expect(api.moveFolder).not.toHaveBeenCalled();
    expect(fireEvent.dragOver(row("Local"))).toBe(false);
    fireEvent.drop(row("Local"));
    expect(api.moveFolder).toHaveBeenCalledWith(2, 5);
    fireEvent.dragStart(row("AI"));
    fireEvent.drop(screen.getByText("Drop here to move to the top level"));
    expect(api.moveFolder).toHaveBeenCalledWith(2, null);
    expect(api.moveFeed).not.toHaveBeenCalled();
  });

  it("reveals empty drop targets during feed drags and supports ungrouping", () => {
    useUi.getState().setPref({ sidebarUnreadOnly: true });
    useUi.getState().select({ kind: "feed", value: 2 }, "Research");
    localStorage.setItem("collapsedFolders", JSON.stringify({ 4: true }));
    renderSidebar();
    vi.useFakeTimers();
    try {
      fireEvent.dragStart(row("Research"));
      fireEvent.dragOver(row("News"));
      expect(screen.queryByText("Local")).toBeNull();
      act(() => vi.advanceTimersByTime(600));
    } finally {
      vi.useRealTimers();
    }
    fireEvent.drop(row("Local"));
    expect(api.moveFeed).toHaveBeenCalledWith(2, 5);
    fireEvent.dragStart(row("Research"));
    fireEvent.drop(screen.getByText("Drop here to remove from folder"));
    expect(api.moveFeed).toHaveBeenCalledWith(2, null);
    expect(api.moveFolder).not.toHaveBeenCalled();
  });

  it.each([["AI", 2, 1], ["Tech", 1, null]] as const)(
    "promotes direct children of %s and restores both snapshots on undo",
    async (name, id, parentId) => {
      const qc = renderSidebar();
      fireEvent.contextMenu(row(name));
      fireEvent.click(screen.getByText("Delete folder"));
      expect(qc.getQueryData(["folders"])).toEqual(folders
        .filter((f) => f.id !== id)
        .map((f) => f.parentId === id ? { ...f, parentId } : f));
      expect(qc.getQueryData(["feeds"])).toEqual(feeds
        .map((f) => f.folderId === id ? { ...f, folderId: parentId } : f));
      await waitFor(() => expect(screen.queryByText(name)).toBeNull());
      act(() => useToasts.getState().current!.action!.run());
      expect(qc.getQueryData(["folders"])).toEqual(folders);
      expect(qc.getQueryData(["feeds"])).toEqual(feeds);
      expect(api.deleteFolder).not.toHaveBeenCalled();
      expect(await screen.findByText(name)).toBeTruthy();
    },
  );

  it.each(["en", "zh", "ja"])("localizes folder errors in %s", async (lang) => {
    await i18n.changeLanguage(lang);
    for (const code of ["folderCycle", "folderMaxDepth", "folderNotFound"]) {
      expect(errorText({ code })).toBe(i18n.getResource(lang, "translation", `error.${code}`));
    }
  });
});
