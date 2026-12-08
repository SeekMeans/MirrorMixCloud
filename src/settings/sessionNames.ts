import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolId } from "../shared/types";

/**
 * Names given to sessions on the MirrorMixCloud page when they were created. They live here, not in the tools' own
 * files, because a new session has no file yet (Codex and DeepSeek write theirs only after the first message), and
 * because the name the desktop app's window shows must stay the one the window automation looks the session up by.
 */
export interface SessionNames {
  get(tool: ToolId, id: string): string;
  set(tool: ToolId, id: string, name: string): void;
}

type Saved = Partial<Record<ToolId, Record<string, string>>>;

/** The longest name kept, so a pasted paragraph does not become a row title. */
export const SESSION_NAME_MAX = 80;

/** A name as it is kept: one line, trimmed, at most SESSION_NAME_MAX characters. Empty when nothing is left. */
export function cleanSessionName(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/\s+/g, " ").trim()].slice(0, SESSION_NAME_MAX).join("");
}

export function createSessionNames(file: string): SessionNames {
  let cache: Map<ToolId, Map<string, string>> | null = null;
  const load = () => {
    if (cache) return cache;
    let saved: Saved = {};
    try {
      saved = JSON.parse(readFileSync(file, "utf8")) as Saved;
    } catch {
      saved = {};
    }
    cache = new Map();
    for (const tool of ["claude", "codex", "cursor", "deepseek", "antigravity"] as const) {
      const names = new Map<string, string>();
      const entries = saved[tool];
      if (entries && typeof entries === "object") {
        for (const [id, name] of Object.entries(entries)) {
          const clean = cleanSessionName(name);
          if (clean) names.set(id.toLowerCase(), clean);
        }
      }
      cache.set(tool, names);
    }
    return cache;
  };
  return {
    get(tool, id) {
      return load().get(tool)?.get(id.toLowerCase()) ?? "";
    },
    set(tool, id, name) {
      const clean = cleanSessionName(name);
      const maps = load();
      const names = maps.get(tool);
      if (!names) return;
      if (clean) names.set(id.toLowerCase(), clean);
      else names.delete(id.toLowerCase());
      const out: Saved = {};
      for (const [key, entries] of maps) out[key] = Object.fromEntries(entries);
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(out, null, 2));
      renameSync(temp, file);
    },
  };
}
