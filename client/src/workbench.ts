import type { Catalog, ToolId } from "./api";

/**
 * The workbench is quiet when no open AI tool has a session replying, nor one whose finished reply is still unread
 * (`finished` holds those as `tool:id`) or lingering after being viewed (`lingering`). Only then does it show
 * today's figures; otherwise the active/recent workbench sessions come first.
 */
export function isWorkbenchQuiet(
  catalog: Catalog | null,
  tools: ToolId[],
  offlineTools: ToolId[],
  finished: Set<string>,
  lingering?: Set<string>,
): boolean {
  if (!catalog) return false;
  for (const tool of tools) {
    if (offlineTools.includes(tool)) continue;
    for (const group of catalog[tool] ?? []) {
      if (group.missing) continue;
      for (const session of group.sessions) {
        const key = `${tool}:${session.id}`;
        if (session.working || finished.has(key) || lingering?.has(key)) return false;
      }
    }
  }
  return true;
}
