import type { Catalog, SessionSummary, ToolId } from "./api";
import { tr } from "./i18n";
import { currentOwner, currentUser } from "./role";
import { splitPath } from "./text";

// Kept out of Sidebar.tsx: a .tsx module that exports plain functions next to its components cannot be swapped in
// place by React Fast Refresh, so every edit to the sidebar reloaded the whole page instead.

/**
 * The time a session is listed by, shown beside it and sorted on: when its latest reply finished, or its last change
 * when that is not known (a reply still going, or a tool whose record has no rounds). ISO text, so it sorts as text.
 */
export function sessionTime(session: Pick<SessionSummary, "repliedAt" | "updatedAt">): string {
  return session.repliedAt ?? session.updatedAt;
}

/**
 * A workspace's name on the page. A 用户管理 user's own catalog names each folder by where it sits inside their
 * folder: that folder is named after the user (their user id), which the page never shows them.
 */
export function groupName(group: { path: string; label?: string; projectName?: string; memberPath?: string; localId?: string }): string {
  if (group.localId) return tr("本地 · ", "Local · ") + group.projectName;
  if (group.label) return group.label;
  if (group.memberPath !== undefined) return group.memberPath || tr("我的文件夹", "My folder");
  return group.projectName ?? splitPath(group.path).name;
}

/**
 * Whose desk this is, over the list: a user of 用户管理 sees their own name, everyone else this computer's. The
 * product's own name is not what the person needs there; whose sessions these are, is.
 */
export function workspaceName(host: string): string {
  // Signed in at an address of their own: their own name. On this PC: the user it is named after, else its own name.
  const person = currentUser() ?? currentOwner();
  const who = (person ? person.name || person.slug : host).trim();
  return who ? `${who}'s WorkSpace` : tr("工作区", "WorkSpace");
}

export interface OwnerGroup<T> {
  /** The 用户管理 user's identifier, or "" for what is in no user's folder. */
  key: string;
  name: string;
  items: T[];
}

/** One pinned folder: its sessions, whatever tool each belongs to. */
export interface PinnedFolder {
  path: string;
  label?: string;
  owner?: { slug: string; name: string };
  rows: Array<{ tool: ToolId; session: SessionSummary }>;
}

/**
 * The pinned sessions, grouped by the folder each works in. Sessions of different tools in one folder share it,
 * and a pin whose session is gone is skipped. Folders are ordered by the session that moved last — the one the
 * person most likely wants — and so are the sessions inside each one; the order they were pinned in does not
 * decide anything.
 */
export function pinnedFolders(catalog: Catalog | null, tools: ToolId[], pinned: string[]): PinnedFolder[] {
  if (!catalog) return [];
  const byKey = new Map<string, { session: SessionSummary; path: string; label?: string; owner?: { slug: string; name: string } }>();
  for (const item of tools) {
    for (const group of catalog[item] ?? []) {
      if (group.missing) continue;
      for (const session of group.sessions) {
        const key = `${item}:${session.id}`;
        if (!byKey.has(key))
          byKey.set(key, {
            session,
            path: group.path,
            label: group.label ?? (group.memberPath !== undefined ? groupName(group) : group.projectName),
            owner: group.owner,
          });
      }
    }
  }
  const folders = new Map<string, PinnedFolder>();
  for (const key of pinned) {
    const found = byKey.get(key);
    if (!found) continue;
    const folderKey = found.path.replace(/[\\/]+$/, "").toLowerCase();
    let folder = folders.get(folderKey);
    if (!folder) {
      folder = { path: found.path, label: found.label, owner: found.owner, rows: [] };
      folders.set(folderKey, folder);
    }
    folder.rows.push({ tool: key.slice(0, key.indexOf(":")) as ToolId, session: found.session });
  }
  // The times are ISO strings, so comparing them as text is comparing the moments.
  const newest = (folder: PinnedFolder) => folder.rows.reduce((latest, row) => (sessionTime(row.session) > latest ? sessionTime(row.session) : latest), "");
  const list = [...folders.values()];
  for (const folder of list) folder.rows.sort((left, right) => (sessionTime(left.session) < sessionTime(right.session) ? 1 : -1));
  return list.sort((left, right) => (newest(left) < newest(right) ? 1 : -1));
}

/**
 * Splits rows by the user whose folder they work in. What belongs to nobody — this PC's own projects — comes
 * first; the users follow by name. Used by 工作台 and 钉住, which otherwise mix every user together.
 */
export function byOwner<T>(items: T[], ownerOf: (item: T) => { slug: string; name: string } | undefined): OwnerGroup<T>[] {
  const groups = new Map<string, OwnerGroup<T>>();
  for (const item of items) {
    const owner = ownerOf(item);
    const key = owner?.slug ?? "";
    let group = groups.get(key);
    if (!group) {
      group = { key, name: owner ? owner.name || owner.slug : tr("本机", "This computer"), items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()].sort((left, right) => (left.key === "" ? -1 : right.key === "" ? 1 : left.name.localeCompare(right.name)));
}
