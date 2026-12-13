import { describe, expect, it } from "vitest";
import type { Folder } from "../types";
import {
  buildFolderTree, flattenFolderOptions, formatFolderPath,
  getAncestorIds, getDescendantIds,
} from "./folderTree";

function folder(id: number, name: string, parentId: number | null = null, position = 0): Folder {
  return { id, name, position, parentId, unreadCount: id };
}

// Children can precede their parents in list_folders.
const folders = [
  folder(4, "Models", 3),
  folder(5, "AI", 2),
  folder(6, "Web", 1),
  folder(2, "News", null, 1),
  folder(7, "Apps", 1, 1),
  folder(3, "AI", 1),
  folder(1, "Tech"),
];

describe("folder tree", () => {
  it("orders each level by position then name without changing the source", () => {
    const original = structuredClone(folders);
    const roots = buildFolderTree(folders);
    expect(roots.map((n) => n.id)).toEqual([1, 2]);
    expect(roots[0].children.map((n) => n.id)).toEqual([3, 6, 7]);
    expect(roots[0].children[0].children).toEqual([{ ...folders[0], children: [] }]);
    expect(roots[0].unreadCount).toBe(1);
    expect(folders).toEqual(original);
  });

  it("keeps duplicate names distinct by their full paths", () => {
    expect(flattenFolderOptions(folders)).toEqual([
      { id: 1, path: "Tech", depth: 0 },
      { id: 3, path: "Tech / AI", depth: 1 },
      { id: 4, path: "Tech / AI / Models", depth: 2 },
      { id: 6, path: "Tech / Web", depth: 1 },
      { id: 7, path: "Tech / Apps", depth: 1 },
      { id: 2, path: "News", depth: 0 },
      { id: 5, path: "News / AI", depth: 1 },
    ]);
    for (const { id, path } of flattenFolderOptions(folders)) {
      expect(formatFolderPath(folders, id)).toBe(path);
    }
  });

  it("excludes only the moved branch, even for a root or a leaf", () => {
    const ids = (exclude: number) => flattenFolderOptions(folders, exclude).map((f) => f.id);
    expect(ids(1)).toEqual([2, 5]);
    expect(ids(3)).toEqual([1, 6, 7, 2, 5]);
    expect(ids(4)).toEqual([1, 3, 6, 7, 2, 5]);
    expect(ids(99)).toHaveLength(folders.length);
  });

  it("returns strict ancestors and descendants", () => {
    expect(getAncestorIds(folders, 4)).toEqual([1, 3]);
    expect(getAncestorIds(folders, 1)).toEqual([]);
    expect(getDescendantIds(folders, 1).sort()).toEqual([3, 4, 6, 7]);
    expect(getDescendantIds(folders, 4)).toEqual([]);
  });

  it("handles empty input and missing IDs", () => {
    expect(buildFolderTree([])).toEqual([]);
    expect(flattenFolderOptions([])).toEqual([]);
    expect(getAncestorIds(folders, 99)).toEqual([]);
    expect(getDescendantIds(folders, 99)).toEqual([]);
    expect(formatFolderPath(folders, 99)).toBe("");
  });

  it("promotes an orphan and retains its children", () => {
    const orphan = [folder(2, "Child", 1), folder(1, "Lost", 99)];
    expect(buildFolderTree(orphan)[0].parentId).toBeNull();
    expect(getAncestorIds(orphan, 2)).toEqual([1]);
    expect(formatFolderPath(orphan, 2)).toBe("Lost / Child");
    expect(orphan[1].parentId).toBe(99);
  });

  it("breaks self-links and longer cycles without dropping or duplicating nodes", () => {
    const cycle = [
      folder(4, "Child", 2), folder(2, "B", 3), folder(3, "C", 1),
      folder(1, "A", 2), folder(5, "Self", 5),
    ];
    for (const input of [cycle, [...cycle].reverse()]) {
      expect(buildFolderTree(input).map((f) => f.id)).toEqual([1, 2, 3, 5]);
      expect(flattenFolderOptions(input).map((f) => f.path)).toEqual([
        "A", "B", "B / Child", "C", "Self",
      ]);
      expect(getAncestorIds(input, 4)).toEqual([2]);
      expect(getAncestorIds(input, 5)).toEqual([]);
      expect(getDescendantIds(input, 1).sort()).toEqual([2, 3, 4]);
      expect(getDescendantIds(input, 5)).toEqual([]);
      expect(flattenFolderOptions(input, 2).map((f) => f.id)).toEqual([5]);
    }
  });
});
