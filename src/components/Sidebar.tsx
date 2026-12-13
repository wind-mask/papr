import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import * as api from "../api";
import { useUi } from "../store";
import { useArticleActions } from "../hooks/articleActions";
import { withUndo, reportError } from "../toast";
import {
  buildFolderTree, flattenFolderOptions, formatFolderPath,
  getAncestorIds, getDescendantIds, type FolderNode,
} from "../lib/folderTree";
import { isMac, modCombo } from "../lib/platform";
import { tagColor, TAG_PALETTE } from "../lib/tagColors";
import type { ArticleQuery, Feed, Folder, Tag, Topic } from "../types";
import Icon, { type IconName } from "./Icon";
import ContextMenu, { type MenuEntry } from "./ContextMenu";
import FeedAvatar from "./FeedAvatar";
import PromptDialog from "./PromptDialog";
import TopicEditorDialog from "./TopicEditorDialog";
import TopicHealthDialog from "./TopicHealthDialog";

interface Props {
  onAddFeed: () => void;
  /** Opens the Add-feed dialog on its Explore tab. */
  onExplore: () => void;
  onOpenSettings: (section?: string) => void;
  onSearchClick: () => void;
  /** Opens the feed-edit dialog (URL + per-feed settings) for one feed.
   *  Owned by the App so the dialog joins the modalOpen mirror. */
  onEditFeed: (feed: Feed) => void;
  /** Refresh feeds. With no scope refreshes everything (the toolbar button);
   *  pass `{ feedId }` or `{ folderId }` for the per-source context menus. */
  onRefresh: (scope?: { feedId?: number; folderId?: number }) => void;
  refreshing: boolean;
  onToast: (msg: string) => void;
}

const sameQuery = (a: ArticleQuery, b: ArticleQuery) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Enter / Space activator for a div that behaves as a button — gives the
 *  sidebar's clickable rows keyboard parity with their onClick. */
const onActivate = (fn: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fn();
  }
};

type Drag = { kind: "feed"; id: number } | { kind: "folder"; id: number };

type Menu =
  | { x: number; y: number; kind: "feed"; feed: Feed }
  | { x: number; y: number; kind: "folder"; folder: Folder; moving?: boolean }
  | { x: number; y: number; kind: "tag"; tag: Tag }
  | { x: number; y: number; kind: "topic"; topic: Topic };

type Prompt = {
  title: string;
  initial: string;
  placeholder: string;
  onSubmit: (v: string) => void;
};

function SbItem({
  icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: IconName;
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <div
      className={`sb-item ${active ? "active" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={active || undefined}
      onClick={onClick}
      onKeyDown={onActivate(onClick)}
    >
      <span className="sb-ico">
        <Icon name={icon} size={15} />
      </span>
      <span className="sb-label">{label}</span>
      {count != null && count > 0 && <span className="sb-count">{count}</span>}
    </div>
  );
}

/** A feed's `fetch_error` for display: coded errors (`xAuthRequired`, …)
 *  localize through `error.<code>`; free-form text (newsletter IMAP errors)
 *  shows as-is — `t()` echoes the key when no translation exists. */
function fetchErrorText(
  code: string,
  t: (key: string) => string,
): string {
  const key = `error.${code}`;
  const msg = t(key);
  return msg && msg !== key ? msg : code;
}

export default function Sidebar({
  onAddFeed,
  onExplore,
  onOpenSettings,
  onSearchClick,
  onEditFeed,
  onRefresh,
  refreshing,
  onToast,
}: Props) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const query = useUi((s) => s.query);
  const selectStore = useUi((s) => s.select);
  const briefingOpen = useUi((s) => s.briefingOpen);
  const select = (nextQuery: ArticleQuery, label: string) => {
    const sameView = !briefingOpen && sameQuery(nextQuery, query);
    selectStore(nextQuery, label);
    if (sameView) {
      useUi.getState().consumePendingListRefresh();
      void qc.invalidateQueries({ queryKey: ["articles"] });
      void qc.invalidateQueries({ queryKey: ["triage-counts"] });
      if (nextQuery.kind === "topic") {
        void qc.invalidateQueries({ queryKey: ["topic-articles", nextQuery.value] });
        void qc.invalidateQueries({ queryKey: ["topic-timeline", nextQuery.value] });
      }
    }
  };
  const setBriefingOpen = useUi((s) => s.setBriefingOpen);
  const aiChatOpen = useUi((s) => s.aiChatOpen);
  const setAiChatOpen = useUi((s) => s.setAiChatOpen);
  const showCounts = useUi((s) => s.prefs.showSidebarCounts);
  const unreadOnly = useUi((s) => s.prefs.sidebarUnreadOnly);
  const setPref = useUi((s) => s.setPref);

  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const counts = useQuery({ queryKey: ["counts"], queryFn: api.smartCounts });
  const tags = useQuery({ queryKey: ["tags"], queryFn: api.listTags });
  const topicsQuery = useQuery({ queryKey: ["topics"], queryFn: api.listTopics });
  const [topicEditor, setTopicEditor] = useState<{
    topic?: Topic | null;
    seedTag?: string;
  } | null>(null);
  const [topicHealth, setTopicHealth] = useState<Topic | null>(null);
  const [topicDragId, setTopicDragId] = useState<number | null>(null);

  const [collapsed, setCollapsed] = useState<Record<number, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("collapsedFolders") || "{}");
    } catch {
      return {};
    }
  });
  useEffect(() => {
    localStorage.setItem("collapsedFolders", JSON.stringify(collapsed));
  }, [collapsed]);

  const [menu, setMenu] = useState<Menu | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [dropFolder, setDropFolder] = useState<number | "none" | null>(null);
  const [tagDragId, setTagDragId] = useState<number | null>(null);
  const [tagOverId, setTagOverId] = useState<number | null>(null);

  // Feed/folder/tag mutations only touch the article-bearing caches — a bare
  // invalidateQueries() would also refetch AI summaries, settings and storage
  // stats. refreshAfterBulk() invalidates just the relevant keys.
  const guard = (p: Promise<unknown>, ok: string) =>
    p
      .then(() => {
        actions.refreshAfterBulk();
        onToast(ok);
      })
      .catch((e) => reportError(e));

  // Destructive feed/folder/tag deletes run behind an Undo window: the row
  // disappears at once, but the irreversible backend call is deferred ~6s so
  // a misclick can be taken back. `makeDelete` is a thunk — the backend call
  // must not start until the window actually closes.
  //
  // The optimistic removal also resets a now-dangling selection: the active
  // view, or the open article, may point at the entity that just vanished.
  // Deleting a feed cascade-deletes its articles, so a still-open article
  // from it is closed too (the reader would otherwise show a load error).
  const guardDelete = (
    makeDelete: () => Promise<unknown>,
    toastText: string,
    kind: "feed" | "folder" | "tag",
    id: number,
  ) => {
    const cacheKey =
      kind === "feed" ? "feeds" : kind === "folder" ? "folders" : "tags";
    // Snapshots taken before the optimistic edit, restored verbatim on undo
    // (or if the eventual delete fails).
    const prevList = qc.getQueryData<{ id: number }[]>([cacheKey]);
    const prevFeeds =
      kind === "folder" ? qc.getQueryData<Feed[]>(["feeds"]) : undefined;
    const restore = () => {
      if (prevList) qc.setQueryData([cacheKey], prevList);
      if (prevFeeds) qc.setQueryData(["feeds"], prevFeeds);
    };

    withUndo({
      text: toastText,
      apply: () => {
        if (kind === "folder") {
          // Mirror delete_folder: promote only direct children and feeds.
          const parentId = qc.getQueryData<Folder[]>(["folders"])
            ?.find((f) => f.id === id)?.parentId ?? null;
          qc.setQueryData<Folder[]>(["folders"], (old) =>
            old?.filter((f) => f.id !== id).map((f) =>
              f.parentId === id ? { ...f, parentId } : f,
            ),
          );
          qc.setQueryData<Feed[]>(["feeds"], (old) =>
            old?.map((f) =>
              f.folderId === id ? { ...f, folderId: parentId } : f,
            ),
          );
        } else {
          qc.setQueryData<{ id: number }[]>([cacheKey], (old) =>
            old?.filter((x) => x.id !== id),
          );
        }
        const st = useUi.getState();
        if (st.query.kind === kind && st.query.value === id) {
          st.select({ kind: "all" }, t("smart.all"));
        } else if (kind === "feed" && st.selectedArticleId != null) {
          const open = qc.getQueryData<{ feedId: number }>([
            "article",
            st.selectedArticleId,
          ]);
          if (open?.feedId === id) st.openArticle(null);
        }
      },
      commit: () => {
        makeDelete()
          .then(() => actions.refreshAfterBulk())
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const allFeeds = feeds.data ?? [];
  const allFolders = folders.data ?? [];
  const allTags = tags.data ?? [];
  const isActive = (q: ArticleQuery) => !briefingOpen && sameQuery(q, query);

  const tree = useMemo(() => buildFolderTree(allFolders), [allFolders]);
  const selectedFolderId = query.kind === "folder" ? query.value
    : query.kind === "feed" ? allFeeds.find((f) => f.id === query.value)?.folderId
    : null;
  const ancestors = useMemo(() => {
    if (selectedFolderId == null) return [];
    const ids = getAncestorIds(allFolders, selectedFolderId);
    if (query.kind === "feed") ids.push(selectedFolderId);
    return ids;
  }, [allFolders, selectedFolderId, query.kind]);

  // Refresh the title and AI context after an ancestor is moved, renamed,
  // deleted or restored. Re-selecting would close the user's open article.
  useEffect(() => {
    if (query.kind !== "folder" || !folders.data) return;
    const path = formatFolderPath(folders.data, query.value);
    const state = useUi.getState();
    if (path && state.query === query && state.queryLabel !== path) {
      useUi.setState({ queryLabel: path });
    }
  }, [query, folders.data]);

  // Reveal the whole path on navigation (issue #75), including when the lists
  // arrive asynchronously or a move changes the path. Respect manual collapse
  // and avoid scrolling again on background count refreshes.
  const activeRowRef = useRef<HTMLDivElement>(null);
  const lastScrolledRef = useRef<{ query: ArticleQuery; path: string } | null>(null);
  useEffect(() => {
    if (briefingOpen || (query.kind !== "feed" && query.kind !== "folder")) {
      lastScrolledRef.current = null;
      return;
    }
    const path = ancestors.join("/");
    const last = lastScrolledRef.current;
    if (last?.query === query && last.path === path) return;
    if (ancestors.some((id) => collapsed[id])) {
      setCollapsed((prev) => {
        const next = { ...prev };
        for (const id of ancestors) delete next[id];
        return next;
      });
      return;
    }
    if (!activeRowRef.current) return;
    lastScrolledRef.current = { query, path };
    activeRowRef.current.scrollIntoView?.({ block: "nearest" });
  }, [query, briefingOpen, ancestors, collapsed, tree, feeds.data]);

  // Keep the current selection visible even after its last article is read.
  // Suspend filtering during drags so empty destinations are reachable.
  const filterUnread = unreadOnly && !drag;
  const byFolder = new Map<number | null, Feed[]>();
  for (const feed of allFeeds) {
    if (filterUnread && !feed.unreadCount && !isActive({ kind: "feed", value: feed.id })) continue;
    const group = byFolder.get(feed.folderId) ?? [];
    group.push(feed);
    byFolder.set(feed.folderId, group);
  }
  const ungrouped = byFolder.get(null) ?? [];

  const moveFolder = (id: number, target: number | null) =>
    guard(
      api.moveFolder(id, target),
      target == null ? t("sidebar.toastMovedTopLevel")
        : t("sidebar.toastMovedTo", { folder: formatFolderPath(allFolders, target) }),
    );

  const draggedFeed = drag?.kind === "feed" ? allFeeds.find((f) => f.id === drag.id) : null;
  const draggedFolder = drag?.kind === "folder" ? allFolders.find((f) => f.id === drag.id) : null;
  const blocked = useMemo(() => new Set(
    draggedFolder ? [draggedFolder.id, ...getDescendantIds(allFolders, draggedFolder.id)] : [],
  ), [allFolders, draggedFolder]);
  const canDrop = (target: number | null) => {
    if (draggedFeed) return draggedFeed.folderId !== target;
    return !!draggedFolder && draggedFolder.parentId !== target &&
      (target == null || !blocked.has(target));
  };
  // A read branch can be hidden until the drag starts. Let the user reach
  // its nested destinations without dropping the item first.
  useEffect(() => {
    if (typeof dropFolder !== "number" || !collapsed[dropFolder]) return;
    const timer = window.setTimeout(() => {
      setCollapsed((s) => ({ ...s, [dropFolder]: false }));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [dropFolder, collapsed]);

  const startDrag = (e: React.DragEvent, source: Drag) => {
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("application/x-papr-" + source.kind, String(source.id));
    }
    setDrag(source);
  };
  const endDrag = () => {
    setDrag(null);
    setDropFolder(null);
  };
  const dropZone = (target: number | null) => ({
    className: dropFolder === (target ?? "none") ? "sb-drop-active" : undefined,
    onDragOver: (e: React.DragEvent) => {
      if (!canDrop(target)) return;
      e.preventDefault();
      setDropFolder(target ?? "none");
    },
    onDragLeave: (e: React.DragEvent) => {
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
      setDropFolder((current) => current === (target ?? "none") ? null : current);
    },
    onDrop: (e: React.DragEvent) => {
      if (!canDrop(target)) return;
      e.preventDefault();
      endDrag();
      if (draggedFolder) {
        moveFolder(draggedFolder.id, target);
      } else if (draggedFeed) {
        guard(
          api.moveFeed(draggedFeed.id, target),
          t("sidebar.toastMoved", {
            feed: draggedFeed.title,
            folder: target == null ? t("sidebar.uncategorized") : formatFolderPath(allFolders, target),
          }),
        );
      }
    },
  });

  // ── feed / folder context menus ──
  const feedMenu = (f: Feed): MenuEntry[] => {
    const moves: MenuEntry[] = flattenFolderOptions(allFolders)
      .filter((fo) => fo.id !== f.folderId)
      .map((fo) => ({
        icon: "folder" as const,
        label: t("sidebar.moveToFolder", { folder: fo.path }),
        onClick: () =>
          guard(
            api.moveFeed(f.id, fo.id),
            t("sidebar.toastMovedTo", { folder: fo.path }),
          ),
      }));
    if (f.folderId != null)
      moves.push({
        icon: "folder",
        label: t("sidebar.moveOutOfFolder"),
        onClick: () =>
          guard(api.moveFeed(f.id, null), t("sidebar.toastMovedOut")),
      });
    return [
      {
        icon: "check-all",
        label: t("sidebar.markAllRead"),
        onClick: () =>
          guard(
            api.markAllRead({ kind: "feed", value: f.id }),
            t("sidebar.toastMarkedAllRead"),
          ),
      },
      {
        icon: "refresh",
        label: t("sidebar.refreshFeed"),
        onClick: () => onRefresh({ feedId: f.id }),
      },
      { separator: true },
      {
        icon: "settings",
        label: t("sidebar.renameMenu"),
        onClick: () =>
          setPrompt({
            title: t("sidebar.renameFeedTitle"),
            initial: f.title,
            placeholder: t("sidebar.feedNamePlaceholder"),
            onSubmit: (v) =>
              guard(api.renameFeed(f.id, v), t("sidebar.toastRenamed")),
          }),
      },
      {
        icon: "link",
        label: t("sidebar.editMenu"),
        onClick: () => onEditFeed(f),
      },
      ...(moves.length ? [{ separator: true } as MenuEntry, ...moves] : []),
      { separator: true },
      {
        icon: "trash",
        label: t("sidebar.unsubscribe"),
        danger: true,
        onClick: () =>
          guardDelete(
            () => api.deleteFeed(f.id),
            t("sidebar.toastUnsubscribed", { feed: f.title }),
            "feed",
            f.id,
          ),
      },
    ];
  };

  const folderMenu = (current: Extract<Menu, { kind: "folder" }>): MenuEntry[] => {
    const { folder } = current;
    const targets = flattenFolderOptions(allFolders, folder.id)
      .filter((f) => f.id !== folder.parentId);
    if (current.moving) {
      return [
        {
          icon: "arrow-left",
          label: t("sidebar.backToFolderMenu"),
          onClick: () => setMenu({ ...current, moving: false }),
        },
        { separator: true },
        ...targets.map(({ id, path }) => ({
          icon: "folder" as const,
          label: path,
          onClick: () => moveFolder(folder.id, id),
        })),
      ];
    }
    const moves: MenuEntry[] = [];
    if (targets.length) moves.push({
      icon: "folder",
      label: t("sidebar.moveFolder"),
      onClick: () => setMenu({ ...current, moving: true }),
    });
    if (folder.parentId != null) moves.push({
      icon: "arrow-up",
      label: t("sidebar.moveTopLevel"),
      onClick: () => moveFolder(folder.id, null),
    });
    return [
      {
        icon: "check-all",
        label: t("sidebar.markAllRead"),
        onClick: () =>
          guard(
            api.markAllRead({ kind: "folder", value: folder.id }),
            t("sidebar.toastMarkedAllRead"),
          ),
      },
      {
        icon: "refresh",
        label: t("sidebar.refreshFolder"),
        onClick: () => onRefresh({ folderId: folder.id }),
      },
      { separator: true },
      {
        icon: "settings",
        label: t("sidebar.renameMenu"),
        onClick: () =>
          setPrompt({
            title: t("sidebar.renameFolderTitle"),
            initial: folder.name,
            placeholder: t("sidebar.folderNamePlaceholder"),
            onSubmit: (v) =>
              guard(api.renameFolder(folder.id, v), t("sidebar.toastRenamed")),
          }),
      },
      {
        icon: "plus",
        label: t("sidebar.newSubfolder"),
        onClick: () => createFolder(folder.id),
      },
      ...moves,
      { separator: true },
      {
        icon: "trash",
        label: t("sidebar.deleteFolder"),
        danger: true,
        onClick: () =>
          guardDelete(
            () => api.deleteFolder(folder.id),
            t("sidebar.toastFolderDeleted"),
            "folder",
            folder.id,
          ),
      },
    ];
  };

  const tagMenu = (tag: Tag): MenuEntry[] => {
    const idx = allTags.findIndex((tg) => tg.id === tag.id);
    return [
    // Drag-reorder isn't reachable by keyboard — these give it parity.
    ...(idx > 0
      ? ([
          {
            icon: "arrow-up",
            label: t("sidebar.moveTagUp"),
            onClick: () => moveTag(tag.id, -1),
          },
        ] as MenuEntry[])
      : []),
    ...(idx >= 0 && idx < allTags.length - 1
      ? ([
          {
            icon: "arrow-down",
            label: t("sidebar.moveTagDown"),
            onClick: () => moveTag(tag.id, 1),
          },
        ] as MenuEntry[])
      : []),
    ...(allTags.length > 1 ? [{ separator: true } as MenuEntry] : []),
    {
      icon: "settings",
      label: t("sidebar.renameMenu"),
      onClick: () =>
        setPrompt({
          title: t("sidebar.renameTagTitle"),
          initial: tag.name,
          placeholder: t("sidebar.tagNamePlaceholder"),
          onSubmit: (v) =>
            guard(api.renameTag(tag.id, v), t("sidebar.toastRenamed")),
        }),
    },
    {
      swatches: Object.entries(TAG_PALETTE).map(([value, color]) => ({
        value,
        color,
      })),
      current: tag.color,
      // The recolour is instantly visible on the dot, so no toast — just
      // refresh the caches that embed the tag colour.
      onPick: (color) =>
        api
          .setTagColor(tag.id, color)
          .then(() => actions.refreshAfterBulk())
          .catch((e) => reportError(e)),
    },
    { separator: true },
    {
      icon: "trash",
      label: t("sidebar.deleteTag"),
      danger: true,
      onClick: () =>
        guardDelete(
          () => api.deleteTag(tag.id),
          t("sidebar.toastTagDeleted"),
          "tag",
          tag.id,
        ),
    },
    ];
  };

  const createTag = () =>
    setPrompt({
      title: t("sidebar.newTagTitle"),
      initial: "",
      placeholder: t("sidebar.tagNamePlaceholder"),
      onSubmit: (v) => guard(api.createTag(v), t("sidebar.toastTagCreated")),
    });

  const createFolder = (parentId: number | null = null) =>
    setPrompt({
      title: parentId == null ? t("app.newFolderTitle") : t("sidebar.newSubfolderTitle", {
        folder: formatFolderPath(allFolders, parentId),
      }),
      initial: "",
      placeholder: t("app.folderNamePlaceholder"),
      onSubmit: (v) =>
        api
          .createFolder(v, parentId)
          .then(() => {
            if (parentId != null) setCollapsed((s) => ({ ...s, [parentId]: false }));
            qc.invalidateQueries({ queryKey: ["folders"] });
            onToast(t("app.folderCreated"));
          })
          .catch((e) => reportError(e)),
    });

  // Optimistically apply a new tag order, then persist; reconcile on either
  // outcome. Shared by the drag-reorder and the menu's move up/down.
  const persistTagOrder = (next: Tag[]) => {
    qc.setQueryData(["tags"], next);
    api
      .reorderTags(next.map((tg) => tg.id))
      .catch((e) => reportError(e))
      .finally(() => qc.invalidateQueries({ queryKey: ["tags"] }));
  };

  // ── drag to reorder tags ──
  const dropTag = (targetId: number) => {
    const from = allTags.findIndex((tg) => tg.id === tagDragId);
    const to = allTags.findIndex((tg) => tg.id === targetId);
    setTagDragId(null);
    setTagOverId(null);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...allTags];
    const [moved] = next.splice(from, 1);
    // The `drop-above` indicator marks an insertion point *before* the target
    // tag. After removing the dragged item, every index past `from` shifts
    // down by one — so a downward drag must insert at `to - 1` to land the
    // tag above the target, not below it.
    const insertAt = from < to ? to - 1 : to;
    next.splice(insertAt, 0, moved);
    persistTagOrder(next);
  };

  // Keyboard-reachable counterpart to the drag-reorder: swap a tag with its
  // neighbour. `dir` is -1 (up) or 1 (down).
  const moveTag = (tagId: number, dir: -1 | 1) => {
    const i = allTags.findIndex((tg) => tg.id === tagId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= allTags.length) return;
    const next = [...allTags];
    [next[i], next[j]] = [next[j], next[i]];
    persistTagOrder(next);
  };

  // PR-03's rescue toast CTA asks for a topic. Claim the event first (App's
  // plain-tag fallback bails on `defaultPrevented`) and open the editor
  // pre-seeded with the rescued tag.
  useEffect(() => {
    const onTopicFromTag = (e: Event) => {
      e.preventDefault();
      const detail = (e as CustomEvent<{ tag?: string; name?: string }>).detail;
      const seedTag = detail?.tag?.trim();
      setTopicEditor({ seedTag: seedTag || undefined });
    };
    window.addEventListener("papr:create-topic-from-tag", onTopicFromTag);
    return () => window.removeEventListener("papr:create-topic-from-tag", onTopicFromTag);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    // These come from the Rust scheduler / commands over Tauri's event bus; a
    // DOM window listener would never receive them.
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ["topics"] });
      // Topic edits re-run the matcher: membership and the derived timeline
      // go stale with the lane list.
      void qc.invalidateQueries({ queryKey: ["topic-articles"] });
      void qc.invalidateQueries({ queryKey: ["article-topics"] });
    };
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const subs = ["topics-updated", "feeds-updated", "triage-updated"].map((name) =>
      listen(name, refresh).then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      }),
    );
    void Promise.all(subs);
    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [qc]);

  const refreshTopics = () => {
    void qc.invalidateQueries({ queryKey: ["topics"] });
    // A mounted TopicDetailList owns its own query — a seed/tag/threshold edit
    // changes its membership and stats, and only this key carries them.
    void qc.invalidateQueries({ queryKey: ["topic-articles"] });
    void qc.invalidateQueries({ queryKey: ["article-topics"] });
    actions.refreshAfterBulk();
  };

  const deleteTopicWithUndo = (topic: Topic) => {
    // Merge the deleted lane back into whatever the list holds *now*: another
    // lane may have been renamed or dragged while the undo window ran, and
    // restoring the pre-delete snapshot would overwrite that with stale rows.
    const restore = () => {
      qc.setQueryData<Topic[]>(["topics"], (list) => {
        if (!list || list.some((x) => x.id === topic.id)) return list;
        return [...list, topic].sort((a, b) => a.position - b.position);
      });
    };
    withUndo({
      text: t("topics.deletedToast", { name: topic.name }),
      apply: () => {
        qc.setQueryData<Topic[]>(["topics"], (list) =>
          list ? list.filter((x) => x.id !== topic.id) : list,
        );
        if (query.kind === "topic" && query.value === topic.id) {
          select({ kind: "all" }, t("smart.all"));
        }
      },
      commit: () => {
        api
          .deleteTopic(topic.id)
          .then(refreshTopics)
          .catch((e) => {
            restore();
            reportError(e);
          });
      },
      revert: restore,
    });
  };

  const toggleTopicPinned = (topic: Topic) => {
    api
      .updateTopic(topic.id, {
        name: topic.name,
        description: topic.description,
        color: topic.color,
        seedTags: topic.seedTags,
        mutedTags: topic.mutedTags,
        threshold: topic.threshold,
        pinned: !topic.pinned,
      })
      .then(refreshTopics)
      .catch((e) => reportError(e));
  };

  const reorderTopics = (sourceId: number, targetId: number) => {
    const list = topicsQuery.data ?? [];
    const from = list.findIndex((x) => x.id === sourceId);
    const to = list.findIndex((x) => x.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...list];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    qc.setQueryData(["topics"], next);
    api.reorderTopics(next.map((x) => x.id)).catch((e) => {
      qc.setQueryData(["topics"], list);
      reportError(e);
    });
  };

  const topicMenu = (topic: Topic): MenuEntry[] => [
    { label: t("topics.healthBtn"), onClick: () => setTopicHealth(topic) },
    { label: t("topics.editBtn"), onClick: () => setTopicEditor({ topic }) },
    {
      label: topic.pinned ? t("topics.unpinBriefing") : t("topics.pinBriefing"),
      onClick: () => toggleTopicPinned(topic),
    },
    {
      label: t("topics.markAllRead"),
      onClick: () =>
        guard(
          api.markAllRead({ kind: "topic", value: topic.id }),
          t("sidebar.toastMarkedAllRead"),
        ),
    },
    {
      label: t("topics.deleteTopic"),
      danger: true,
      onClick: () => deleteTopicWithUndo(topic),
    },
  ];

  const topicRow = (topic: Topic) => (
    <div
      key={topic.id}
      className={`sb-item topic-row ${
        isActive({ kind: "topic", value: topic.id }) ? "active" : ""
      } ${topicDragId === topic.id ? "dragging" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={isActive({ kind: "topic", value: topic.id }) || undefined}
      draggable
      onDragStart={() => setTopicDragId(topic.id)}
      onDragEnd={() => setTopicDragId(null)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={() => {
        if (topicDragId != null) reorderTopics(topicDragId, topic.id);
        setTopicDragId(null);
      }}
      onClick={() => select({ kind: "topic", value: topic.id }, topic.name)}
      onKeyDown={onActivate(() => select({ kind: "topic", value: topic.id }, topic.name))}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, kind: "topic", topic });
      }}
      title={topic.name}
    >
      <span
        className="topic-dot"
        style={{ background: tagColor(topic.color) }}
        aria-hidden
      />
      <span className="sb-label">{topic.name}</span>
      {showCounts && topic.unreadCount > 0 && (
        <span className="sb-count">{topic.unreadCount}</span>
      )}
    </div>
  );

  // ── feed row ──
  const feedRow = (f: Feed, depth: number) => (
    <div
      key={f.id}
      ref={isActive({ kind: "feed", value: f.id }) ? activeRowRef : undefined}
      style={{ "--depth": depth } as React.CSSProperties}
      className={`sb-item ${
        isActive({ kind: "feed", value: f.id }) ? "active" : ""
      } ${drag?.kind === "feed" && drag.id === f.id ? "dragging" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={isActive({ kind: "feed", value: f.id }) || undefined}
      draggable
      onDragStart={(e) => startDrag(e, { kind: "feed", id: f.id })}
      onDragEnd={endDrag}
      onClick={() => select({ kind: "feed", value: f.id }, f.title)}
      onKeyDown={onActivate(() => select({ kind: "feed", value: f.id }, f.title))}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, kind: "feed", feed: f });
      }}
      title={f.fetchError ? fetchErrorText(f.fetchError, t) : f.title}
    >
      <FeedAvatar title={f.title} faviconUrl={f.faviconUrl} seed={f.id} />
      <span className="sb-label">{f.title}</span>
      {f.fetchError && (
        <span className="sb-warn" role="img" aria-label={t("sidebar.feedError")}>
          !
        </span>
      )}
      {showCounts && f.unreadCount > 0 && (
        <span className="sb-count">{f.unreadCount}</span>
      )}
    </div>
  );

  const folderRow = (folder: FolderNode, depth: number, prefix: string): React.ReactNode => {
    const { id, children } = folder;
    const direct = byFolder.get(id) ?? [];
    const active = isActive({ kind: "folder", value: id });
    // The backend total covers all descendants and hidden ai_dedup sources.
    // Keep an expanded badge when merged articles have no visible feed badge.
    const visibleUnread = direct.reduce((n, f) => n + f.unreadCount, 0)
      + children.reduce((n, child) => n + (child.unreadCount ?? 0), 0);
    const unread = folder.unreadCount ?? visibleUnread;
    if (filterUnread && !unread && !active && !ancestors.includes(id)) return null;

    const closed = collapsed[id];
    const path = prefix + folder.name;
    const open = () => select({ kind: "folder", value: id }, path);
    return (
      <div key={id}>
        {/* Child folders are separate drop zones. An invalid drop on a child
            must never bubble up to a valid ancestor. */}
        <div {...dropZone(id)}>
          <div
            ref={active ? activeRowRef : undefined}
            className={`sb-folder ${closed ? "collapsed" : ""} ${active ? "active" : ""} ${
              drag?.kind === "folder" && drag.id === id ? "dragging" : ""
            }`}
            style={{ "--depth": depth } as React.CSSProperties}
            title={path}
            role="button"
            tabIndex={0}
            aria-current={active || undefined}
            draggable
            onDragStart={(e) => startDrag(e, { kind: "folder", id })}
            onDragEnd={endDrag}
            onClick={open}
            onKeyDown={onActivate(open)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, kind: "folder", folder });
            }}
          >
            <button
              type="button"
              className="sb-folder-toggle"
              aria-label={t(closed ? "sidebar.expandFolder" : "sidebar.collapseFolder")}
              aria-expanded={!closed}
              onKeyDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setCollapsed((s) => ({ ...s, [id]: !closed }));
              }}
            >
              <Icon name="chevron-down" size={11} />
            </button>
            <span className="sb-folder-name">{folder.name}</span>
            {showCounts && unread > 0 && (closed || active || unread > visibleUnread) && (
              <span className="sb-count">{unread}</span>
            )}
          </div>
          {!closed && direct.map((f) => feedRow(f, depth + 1))}
        </div>
        {!closed && children.map((child) => folderRow(child, depth + 1, path + " / "))}
      </div>
    );
  };

  return (
    <div className="sidebar" role="navigation">
      {isMac && <div className="titlebar" data-tauri-drag-region />}

      {isMac && (
        <div className="sb-brand">
          <img className="sb-brand-mark" src="/papr.svg" alt="" />
          <span className="sb-brand-name">Papr</span>
        </div>
      )}

      <div
        className="sidebar-search"
        role="button"
        tabIndex={0}
        onClick={onSearchClick}
        onKeyDown={onActivate(onSearchClick)}
      >
        <Icon name="search" size={13} />
        <span>{t("sidebar.searchArticles")}</span>
        <kbd>{modCombo("K")}</kbd>
      </div>

      <div className="sidebar-scroll">
        <div className="sb-section-title">
          <span>{t("sidebar.library")}</span>
        </div>
        <SbItem
          icon="inbox"
          label={t("smart.all")}
          active={isActive({ kind: "all" })}
          onClick={() => select({ kind: "all" }, t("smart.all"))}
        />
        <SbItem
          icon="unread"
          label={t("smart.unread")}
          count={showCounts ? counts.data?.unread : undefined}
          active={isActive({ kind: "unread" })}
          onClick={() => select({ kind: "unread" }, t("smart.unread"))}
        />
        <SbItem
          icon="star"
          label={t("smart.starred")}
          count={showCounts ? counts.data?.starred : undefined}
          active={isActive({ kind: "starred" })}
          onClick={() => select({ kind: "starred" }, t("smart.starred"))}
        />
        <SbItem
          icon="bookmark"
          label={t("smart.readLater")}
          count={showCounts ? counts.data?.readLater : undefined}
          active={!briefingOpen && isActive({ kind: "readLater" })}
          onClick={() => select({ kind: "readLater" }, t("smart.readLater"))}
        />
        <SbItem
          icon="layers"
          label={t("smart.aiDedup")}
          count={showCounts ? counts.data?.aiDedup : undefined}
          active={isActive({ kind: "aiDedup" })}
          onClick={() => select({ kind: "aiDedup" }, t("smart.aiDedup"))}
        />
        <SbItem
          icon="sparkle"
          label={t("briefing.title")}
          active={briefingOpen}
          onClick={() => setBriefingOpen(true)}
        />

        <div className="sb-section-title">
          <span>{t("topics.sectionTitle")}</span>
          <span className="sb-section-actions">
            <button
              onClick={() => setTopicEditor({})}
              title={t("topics.createNew")}
              aria-label={t("topics.createNew")}
            >
              <Icon name="tag" size={12} />
            </button>
          </span>
        </div>
        {topicsQuery.data && topicsQuery.data.length > 0 ? (
          topicsQuery.data.map(topicRow)
        ) : (
          <button
            type="button"
            className="sb-topic-empty"
            title={t("topics.emptyCollectHint")}
            onClick={() => setTopicEditor({})}
          >
            + {t("topics.emptyHint")}
          </button>
        )}

        <div className="sb-section-title">
          <span>{t("sidebar.feeds")}</span>
          <span className="sb-section-actions">
            <button
              className={unreadOnly ? "active" : ""}
              onClick={() => setPref({ sidebarUnreadOnly: !unreadOnly })}
              title={t("sidebar.unreadOnly")}
              aria-label={t("sidebar.unreadOnly")}
              aria-pressed={unreadOnly}
            >
              <Icon name={unreadOnly ? "eye-off" : "eye"} size={12} />
            </button>
            <button
              onClick={() => createFolder()}
              title={t("app.newFolderTitle")}
              aria-label={t("app.newFolderTitle")}
            >
              <Icon name="folder" size={12} />
            </button>
            <button
              onClick={onAddFeed}
              title={t("sidebar.addFeed")}
              aria-label={t("sidebar.addFeed")}
            >
              <Icon name="plus" size={12} />
            </button>
          </span>
        </div>

        {allFeeds.length === 0 && (
          <div
            style={{
              padding: "10px 12px",
              fontSize: 12,
              color: "var(--muted)",
              lineHeight: 1.5,
            }}
          >
            {t("sidebar.emptyHint")}
          </div>
        )}

        {/* The "all read" hint is only true when *nothing* is unread: folders
            must count too — a folder holding only unread merged articles stays
            visible below (its `unreadCount` sees the hidden ai_dedup sources)
            even when every visible feed is read. */}
        {allFeeds.length > 0 &&
          filterUnread &&
          byFolder.size === 0 &&
          allFolders.every((f) => (f.unreadCount ?? 0) === 0) && (
            <div
              style={{
                padding: "10px 12px",
                fontSize: 12,
                color: "var(--muted)",
                lineHeight: 1.5,
              }}
            >
              {t("sidebar.allReadHint")}
            </div>
          )}

        {(ungrouped.length > 0 || canDrop(null)) && (
          <div {...dropZone(null)}>
            {canDrop(null) && (
              <div className="sb-drop-hint">
                {t(draggedFolder ? "sidebar.dropTopLevel" : "sidebar.dropUngroup")}
              </div>
            )}
            {ungrouped.map((f) => feedRow(f, 0))}
          </div>
        )}

        {tree.map((folder) => folderRow(folder, 0, ""))}

        <div className="sb-section-title">
          <span>{t("sidebar.tags")}</span>
          <button
            onClick={createTag}
            title={t("sidebar.newTagTitle")}
            aria-label={t("sidebar.newTagTitle")}
          >
            <Icon name="plus" size={12} />
          </button>
        </div>
        {allTags.length === 0 && (
          <div
            style={{
              padding: "4px 12px 2px",
              fontSize: 11.5,
              color: "var(--muted)",
              lineHeight: 1.5,
            }}
          >
            {t("sidebar.tagsEmptyHint")}
          </div>
        )}
        {allTags.map((tag) => (
          <div
            key={tag.id}
            className={`sb-item ${
              isActive({ kind: "tag", value: tag.id }) ? "active" : ""
            } ${tagDragId === tag.id ? "dragging" : ""} ${
              tagOverId === tag.id ? "drop-above" : ""
            }`}
            role="button"
            tabIndex={0}
            aria-current={isActive({ kind: "tag", value: tag.id }) || undefined}
            draggable
            onDragStart={() => setTagDragId(tag.id)}
            onDragEnd={() => {
              setTagDragId(null);
              setTagOverId(null);
            }}
            onDragOver={(e) => {
              if (tagDragId != null && tagDragId !== tag.id) {
                e.preventDefault();
                setTagOverId(tag.id);
              }
            }}
            onDrop={() => dropTag(tag.id)}
            onClick={() => select({ kind: "tag", value: tag.id }, tag.name)}
            onKeyDown={onActivate(() =>
              select({ kind: "tag", value: tag.id }, tag.name),
            )}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, kind: "tag", tag });
            }}
          >
            <span className="sb-ico">
              <span
                className="tag-dot"
                style={{ background: tagColor(tag.color) }}
              />
            </span>
            <span className="sb-label">{tag.name}</span>
            {showCounts && tag.articleCount > 0 && (
              <span className="sb-count">{tag.articleCount}</span>
            )}
          </div>
        ))}

        <div style={{ height: 30 }} />
      </div>

      <div className="sb-ai-bar">
        <button
          type="button"
          className={`sb-ai-toggle ${aiChatOpen ? "active" : ""}`}
          aria-pressed={aiChatOpen}
          onClick={() => setAiChatOpen(!aiChatOpen)}
          title={`${t("ai.title")} (${modCombo("J")})`}
        >
          <span className="sb-ai-icon">
            <Icon name="chat" size={14} />
          </span>
          <span className="sb-ai-label">{t("ai.title")}</span>
          <kbd className="sb-ai-kbd">{modCombo("J")}</kbd>
        </button>
      </div>

      <div className="sb-footer">
        <button
          title={t("sidebar.addFeedShortcut")}
          aria-label={t("sidebar.addFeedShortcut")}
          onClick={onAddFeed}
        >
          <Icon name="plus" size={14} />
        </button>
        <button
          title={t("sidebar.refreshAll")}
          aria-label={t("sidebar.refreshAll")}
          onClick={() => onRefresh()}
          disabled={refreshing}
          className={refreshing ? "spinning" : ""}
        >
          <Icon name="refresh" size={14} />
        </button>
        <button
          title={t("sidebar.explore")}
          aria-label={t("sidebar.explore")}
          onClick={onExplore}
        >
          <Icon name="globe" size={14} />
        </button>
        <div className="spacer" />
        <button
          title={t("sidebar.settings")}
          aria-label={t("sidebar.settings")}
          onClick={() => onOpenSettings()}
        >
          <Icon name="settings" size={14} />
        </button>
      </div>

      {menu && (
        <ContextMenu
          key={menu.kind === "folder" && menu.moving ? "destinations" : "actions"}
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === "feed"
              ? feedMenu(menu.feed)
              : menu.kind === "folder"
                ? folderMenu(menu)
                : menu.kind === "topic"
                  ? topicMenu(menu.topic)
                  : tagMenu(menu.tag)
          }
          // An action may have replaced this menu with the destination list.
          onClose={() => setMenu((current) => current === menu ? null : current)}
        />
      )}
      {topicEditor && (
        <TopicEditorDialog
          topic={topicEditor.topic ?? null}
          initialSeedTag={topicEditor.seedTag}
          onSaved={() => refreshTopics()}
          onClose={() => setTopicEditor(null)}
        />
      )}
      {topicHealth && (
        <TopicHealthDialog
          topicId={topicHealth.id}
          topicName={topicHealth.name}
          onClose={() => setTopicHealth(null)}
        />
      )}
      {prompt && (
        <PromptDialog
          title={prompt.title}
          initialValue={prompt.initial}
          placeholder={prompt.placeholder}
          onSubmit={prompt.onSubmit}
          onClose={() => setPrompt(null)}
        />
      )}
    </div>
  );
}
