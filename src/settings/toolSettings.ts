import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProcessInfo } from "../process/occupancy";
import type { ToolId } from "../shared/types";

export const ALL_TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];
export type Language = "zh-CN" | "en";

/**
 * The desktop app of each tool, as it appears on a process command line.
 * The command-line programs this server starts itself do not count: a tool is "open" when its own app is.
 */
const APP_PATTERNS: Record<ToolId, RegExp[]> = {
  claude: [/[\\/]WindowsApps[\\/]Claude_[^"]*[\\/]Claude\.exe/i, /[\\/]AnthropicClaude[\\/][^"]*Claude\.exe/i, /Claude\.app[\\/]Contents[\\/]MacOS/i],
  codex: [/[\\/]OpenAI\.Codex_[^"]*[\\/](ChatGPT|Codex)\.exe/i, /[\\/]Programs[\\/]Codex[\\/][^"]*Codex\.exe/i, /Codex\.app[\\/]Contents[\\/]MacOS/i],
  cursor: [/[\\/]cursor[\\/]Cursor\.exe/i, /Cursor\.app[\\/]Contents[\\/]MacOS/i],
  // The app's main process only, whatever it was started with (`--updated` after an update): its helpers carry
  // `--type=…`, and its command line (MirrorMixCloud's own replies too) runs with `--expose-internals`.
  deepseek: [/[\\/]DeepSeek Harness\.exe"?(?![\s\S]*--(?:type=|expose-internals))/i, /DeepSeek Harness\.app[\\/]Contents[\\/]MacOS/i],
  antigravity: [/[\\/]Antigravity\.exe"?(?![\s\S]*--type=)/i, /Antigravity\.app[\\/]Contents[\\/]MacOS/i],
};

export interface ToolStatus {
  /**
   * The tool can be used from here. MirrorMixCloud talks to every tool through its command line, so this is
   * whether that command line was found on this PC — not whether the tool's desktop app happens to be open.
   */
  running: boolean;
}

/**
 * Every process that belongs to a tool's own desktop app, its helper processes included. A session the app is
 * running is a child of one of these, which is how it is told apart from a command line the person opened
 * themselves (see isOccupied).
 */
export function desktopAppPids(processes: ProcessInfo[]): number[] {
  const pids: number[] = [];
  for (const { pid, commandLine, name, windowTitle } of processes) {
    if (name?.toLowerCase() === "claude.exe" && windowTitle === "Claude") pids.push(pid);
    else if (commandLine && ALL_TOOLS.some((tool) => APP_PATTERNS[tool].some((pattern) => pattern.test(commandLine)))) pids.push(pid);
  }
  return pids;
}

/** Whose desktop app is open on this machine. Used for reading the apps' own meters, not for who may be used. */
export function detectTools(processes: ProcessInfo[]): Record<ToolId, ToolStatus> {
  const status = { claude: { running: false }, codex: { running: false }, cursor: { running: false }, deepseek: { running: false }, antigravity: { running: false } };
  for (const { commandLine, name, windowTitle } of processes) {
    // MSIX app-container processes can hide their command line even from the same Windows user.
    if (name?.toLowerCase() === "claude.exe" && windowTitle === "Claude") status.claude.running = true;
    if (!commandLine) continue;
    for (const tool of ALL_TOOLS) {
      if (!status[tool].running && APP_PATTERNS[tool].some((pattern) => pattern.test(commandLine))) status[tool].running = true;
    }
  }
  return status;
}

export interface ToolSettings {
  /** Tools the person chose to show, in display order. */
  tools: ToolId[];
  /** Sessions pinned in MirrorMixCloud itself (`tool:id`). Kept apart from the tools' own pins, which are never touched. */
  pinned: string[];
  /** Interface language; omitted until the person makes an explicit choice. */
  language?: Language;
}

function cleanPinned(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const keys = value.filter((key): key is string => typeof key === "string" && /^(claude|codex|cursor|deepseek|antigravity):.+/.test(key));
  return [...new Set(keys)].slice(0, 200);
}

function clean(value: unknown): ToolId[] | null {
  if (!Array.isArray(value)) return null;
  return ALL_TOOLS.filter((tool) => value.includes(tool));
}

function cleanLanguage(value: unknown): Language | null {
  return value === "zh-CN" || value === "en" ? value : null;
}

export interface SettingsStore {
  read(): ToolSettings;
  write(value: unknown): ToolSettings;
  /** Drops a chosen interface language so the page follows the browser again. Tools and pins stay. */
  forgetLanguage(): ToolSettings;
  status(): Record<ToolId, ToolStatus>;
  /** A tool can be used when it is chosen in settings and its app is open. */
  usable(tool: ToolId): boolean;
  /** The plugins added from the plugin market, in the order they were added. */
  plugins(): string[];
  setPlugins(value: unknown): string[];
  /**
   * A 用户管理 user's own pins. They are kept apart from the owner's, so a member pinning a session neither sees
   * nor overwrites what the owner pinned on this PC.
   */
  memberPins(slug: string): string[];
  /** Saves `{ pinned }` for that user; anything else in the change is refused. */
  setMemberPins(slug: string, value: unknown): string[];
}

/** What the plugin market offers. Anything else in a saved list is dropped. */
export const PLUGIN_IDS = ["commands", "services", "schedules", "ssh", "git", "skills"] as const;

/** These two are added until the person chooses otherwise: they were part of settings before the market existed. */
const DEFAULT_PLUGINS: string[] = ["commands", "schedules"];

function cleanPlugins(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const known = new Set<string>(PLUGIN_IDS);
  return [...new Set(value.filter((id): id is string => typeof id === "string" && known.has(id)))];
}

/**
 * `ready` says which tools can be used from here (their command line was found). Without it the tools' apps
 * stand in, as they did before every transport went through the CLI.
 */
export function createSettingsStore(file: string, listProcesses: () => ProcessInfo[], ready?: () => Record<ToolId, boolean>): SettingsStore {
  const read = (): ToolSettings => {
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as { tools?: unknown; pinned?: unknown; language?: unknown };
      const language = data.language === undefined ? undefined : cleanLanguage(data.language);
      return { tools: clean(data.tools) ?? [...ALL_TOOLS], pinned: cleanPinned(data.pinned) ?? [], language: language ?? undefined };
    } catch {
      /* no file yet, or one that cannot be read: everything is shown */
    }
    return { tools: [...ALL_TOOLS], pinned: [], language: undefined };
  };
  const status = (): Record<ToolId, ToolStatus> => {
    if (!ready) return detectTools(listProcesses());
    const found = ready();
    return Object.fromEntries(ALL_TOOLS.map((tool) => [tool, { running: Boolean(found[tool]) }])) as Record<ToolId, ToolStatus>;
  };
  const pluginFile = path.join(path.dirname(file), "plugins.json");
  const plugins = (): string[] => {
    try {
      return cleanPlugins((JSON.parse(readFileSync(pluginFile, "utf8")) as { installed?: unknown }).installed) ?? [...DEFAULT_PLUGINS];
    } catch {
      return [...DEFAULT_PLUGINS];
    }
  };
  const memberPinFile = path.join(path.dirname(file), "member-pins.json");
  const allMemberPins = (): Record<string, string[]> => {
    try {
      const data = JSON.parse(readFileSync(memberPinFile, "utf8")) as unknown;
      if (!data || typeof data !== "object" || Array.isArray(data)) return {};
      const out: Record<string, string[]> = {};
      for (const [slug, pins] of Object.entries(data)) {
        const cleaned = cleanPinned(pins);
        if (cleaned) out[slug] = cleaned;
      }
      return out;
    } catch {
      return {};
    }
  };
  return {
    memberPins: (slug) => allMemberPins()[slug] ?? [],
    setMemberPins(slug, value) {
      const input = (value ?? {}) as Record<string, unknown>;
      const pinned = cleanPinned(input.pinned);
      // A member may pin and unpin, nothing more: which tools show and the language belong to the owner.
      if (!pinned || Object.keys(input).some((key) => key !== "pinned")) throw new Error("bad_request");
      const all = allMemberPins();
      all[slug] = pinned;
      if (!existsSync(path.dirname(memberPinFile))) mkdirSync(path.dirname(memberPinFile), { recursive: true });
      writeFileSync(memberPinFile, `${JSON.stringify(all, null, 2)}\n`);
      return pinned;
    },
    plugins,
    setPlugins(value) {
      const installed = cleanPlugins((value as { installed?: unknown } | null)?.installed);
      if (!installed) throw new Error("bad_request");
      if (!existsSync(path.dirname(pluginFile))) mkdirSync(path.dirname(pluginFile), { recursive: true });
      writeFileSync(pluginFile, `${JSON.stringify({ installed }, null, 2)}\n`);
      return installed;
    },
    read,
    write(value) {
      const input = (value ?? {}) as { tools?: unknown; pinned?: unknown; language?: unknown };
      const tools = input.tools === undefined ? null : clean(input.tools);
      const pinned = input.pinned === undefined ? null : cleanPinned(input.pinned);
      const language = input.language === undefined ? null : cleanLanguage(input.language);
      // Either part may be saved alone; a part that is present but malformed is refused.
      if ((input.tools !== undefined && !tools) || (input.pinned !== undefined && !pinned) || (input.language !== undefined && !language) || (!tools && !pinned && !language)) {
        throw new Error("bad_request");
      }
      const current = read();
      const next = { tools: tools ?? current.tools, pinned: pinned ?? current.pinned, language: language ?? current.language };
      if (!existsSync(path.dirname(file))) mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(next, null, 2)}
`);
      return next;
    },
    forgetLanguage() {
      const current = read();
      const next: ToolSettings = { tools: current.tools, pinned: current.pinned };
      if (!existsSync(path.dirname(file))) mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    },
    status,
    usable: (tool) => read().tools.includes(tool) && status()[tool].running,
  };
}
