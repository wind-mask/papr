import type { Folder } from "../types";

export interface FolderNode extends Folder {
  children: FolderNode[];
}

export interface FolderOption {
  id: number;
  path: string;
  depth: number;
}

/** Resolve links on copies. Promote every member of a cycle, but keep valid
 * children attached to their parents, independent of the input order. */
function indexFolders(folders: Folder[]) {
  const nodes = new Map<number, FolderNode>();
  for (const f of folders) nodes.set(f.id, { ...f, children: [] });

  const checked = new Set<number>();
  for (const start of nodes.values()) {
    if (checked.has(start.id)) continue;
    const chain = new Set<number>();
    let node: FolderNode | undefined = start;
    while (node && !checked.has(node.id)) {
      if (chain.has(node.id)) {
        // Walk once around the cycle, severing only its internal edges.
        while (node && node.parentId != null) {
          const parent: FolderNode | undefined = nodes.get(node.parentId);
          node.parentId = null;
          node = parent;
        }
        break;
      }
      chain.add(node.id);
      if (node.parentId == null || !nodes.has(node.parentId)) {
        node.parentId = null;
        break;
      }
      node = nodes.get(node.parentId);
    }
    for (const id of chain) checked.add(id);
  }
  return nodes;
}

export function buildFolderTree(folders: Folder[]): FolderNode[] {
  const nodes = indexFolders(folders);
  const roots: FolderNode[] = [];
  const sorted = [...nodes.values()].sort(
    (a, b) => a.position - b.position || a.name.localeCompare(b.name),
  );
  for (const node of sorted) {
    const parent = node.parentId == null ? undefined : nodes.get(node.parentId);
    (parent?.children ?? roots).push(node);
  }
  return roots;
}

/** Root first, excluding the folder itself. */
export function getAncestorIds(folders: Folder[], folderId: number): number[] {
  const nodes = indexFolders(folders);
  const ids: number[] = [];
  let parentId = nodes.get(folderId)?.parentId;
  while (parentId != null) {
    ids.push(parentId);
    parentId = nodes.get(parentId)?.parentId;
  }
  return ids.reverse();
}

/** Follow even malformed links for move validation, visiting each ID once. */
export function getDescendantIds(folders: Folder[], folderId: number): number[] {
  const children = new Map<number, number[]>();
  for (const { id, parentId } of folders) {
    if (parentId == null) continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(id);
    children.set(parentId, siblings);
  }
  const seen = new Set([folderId]);
  for (const id of seen) {
    for (const child of children.get(id) ?? []) seen.add(child);
  }
  seen.delete(folderId);
  return [...seen];
}

export function flattenFolderOptions(folders: Folder[], excludeId?: number): FolderOption[] {
  const excluded = new Set(
    excludeId == null ? [] : [excludeId, ...getDescendantIds(folders, excludeId)],
  );
  const options: FolderOption[] = [];
  function visit(nodes: FolderNode[], prefix: string, depth: number) {
    for (const node of nodes) {
      if (excluded.has(node.id)) continue;
      const path = prefix + node.name;
      options.push({ id: node.id, path, depth });
      visit(node.children, path + " / ", depth + 1);
    }
  }
  visit(buildFolderTree(folders), "", 0);
  return options;
}

export function formatFolderPath(folders: Folder[], folderId: number): string {
  const names = new Map(folders.map((f) => [f.id, f.name]));
  if (!names.has(folderId)) return "";
  return [...getAncestorIds(folders, folderId), folderId]
    .map((id) => names.get(id))
    .join(" / ");
}
