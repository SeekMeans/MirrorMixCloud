import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolId } from "../shared/types";

/**
 * The model chosen on the MirrorMixCloud page for one session of a tool that has no terminal to type `/model` into.
 * Antigravity replies run as a fresh `agy -p` per message, and `agy` takes the model as a command-line flag for that
 * run, so the choice has to be remembered here between messages: the tool itself keeps no per-conversation setting
 * the CLI would pick up.
 */
export interface SessionModels {
  get(tool: ToolId, id: string): string;
  set(tool: ToolId, id: string, model: string): void;
}

type Saved = Partial<Record<ToolId, Record<string, string>>>;

/** A model id as it is kept: one word, trimmed. Empty when nothing usable is left, which clears the choice. */
export function cleanModelId(value: unknown): string {
  if (typeof value !== "string") return "";
  const flat = value.trim();
  // Ids are command-line arguments; anything with whitespace or a switch in it is not one.
  if (!flat || /\s/.test(flat) || flat.startsWith("-") || flat.length > 120) return "";
  return flat;
}

export function createSessionModels(file: string): SessionModels {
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
      const models = new Map<string, string>();
      const entries = saved[tool];
      if (entries && typeof entries === "object") {
        for (const [id, model] of Object.entries(entries)) {
          const clean = cleanModelId(model);
          if (clean) models.set(id.toLowerCase(), clean);
        }
      }
      cache.set(tool, models);
    }
    return cache;
  };
  return {
    get(tool, id) {
      return load().get(tool)?.get(id.toLowerCase()) ?? "";
    },
    set(tool, id, model) {
      const clean = cleanModelId(model);
      const maps = load();
      const models = maps.get(tool);
      if (!models) return;
      if (clean) models.set(id.toLowerCase(), clean);
      else models.delete(id.toLowerCase());
      const out: Saved = {};
      for (const [key, entries] of maps) out[key] = Object.fromEntries(entries);
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(out, null, 2));
      renameSync(temp, file);
    },
  };
}
