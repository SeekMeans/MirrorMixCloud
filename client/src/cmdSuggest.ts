/**
 * Command suggestions for the project command lines: what was typed before in this folder, the project's own
 * package.json scripts, the shortcut library and a handful of everyday commands. All of it is read on the page; the
 * cmd.exe behind the screen knows nothing of it.
 */

import { byServer, posixServer } from "./platform";

const HISTORY_KEY = "mirrormix.cmdHistory";
/** Commands kept per folder; the oldest fall off. */
const HISTORY_LIMIT = 200;
/** Folders kept; the least recently used fall off. */
const FOLDER_LIMIT = 40;
/** At most this many suggestions are shown at once. */
export const SUGGEST_LIMIT = 6;

/** Everyday commands on a Windows command line, offered when nothing closer matches. */
export const COMMON_COMMANDS = [
  "npm install",
  "npm run dev",
  "npm run build",
  "npm test",
  "npm start",
  "git status",
  "git pull",
  "git push",
  "git log --oneline -10",
  "git diff --stat",
  "git checkout ",
  "git branch",
  "dir",
  "cd ..",
  "cls",
  "node -v",
  "npx tsc --noEmit",
  "netstat -ano | findstr :",
  "tasklist | findstr ",
];

/** The same on a Mac (zsh/bash): ls instead of dir, clear instead of cls, lsof/ps instead of netstat/tasklist. */
export const POSIX_COMMON_COMMANDS = [
  "npm install",
  "npm run dev",
  "npm run build",
  "npm test",
  "npm start",
  "git status",
  "git pull",
  "git push",
  "git log --oneline -10",
  "git diff --stat",
  "git checkout ",
  "git branch",
  "ls -la",
  "cd ..",
  "clear",
  "node -v",
  "npx tsc --noEmit",
  "lsof -nP -iTCP -sTCP:LISTEN | grep ",
  "ps aux | grep ",
];

export type SuggestSource = "history" | "script" | "shortcut" | "common";

export interface Suggestion {
  command: string;
  source: SuggestSource;
}

type HistoryStore = Record<string, string[]>;

function readStore(): HistoryStore {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "{}") as unknown;
    return saved && typeof saved === "object" ? (saved as HistoryStore) : {};
  } catch {
    return {};
  }
}

const folderKey = (cwd: string) => cwd.replace(/[\\/]+$/, "").toLowerCase();

/** Commands run in this folder, most recent first. */
export function readHistory(cwd: string): string[] {
  const list = readStore()[folderKey(cwd)];
  return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
}

/** Adds a command that was just run to the front of this folder's history. Blank and very long lines are skipped. */
export function rememberCommand(cwd: string, command: string): string[] {
  const line = command.trim();
  const key = folderKey(cwd);
  if (!line || line.length > 500 || !key) return readHistory(cwd);
  const store = readStore();
  const next = [line, ...(store[key] ?? []).filter((item) => item !== line)].slice(0, HISTORY_LIMIT);
  // Re-inserting puts this folder last in key order, so the least recently used folders are the first ones dropped.
  delete store[key];
  store[key] = next;
  const keys = Object.keys(store);
  for (const old of keys.slice(0, Math.max(0, keys.length - FOLDER_LIMIT))) delete store[old];
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(store));
  } catch {
    /* private mode: the history lasts for this visit only */
  }
  return next;
}

/** `npm run <name>` for each script of a package.json's text; nothing when it cannot be read. */
export function scriptCommands(packageJson: string): string[] {
  try {
    const scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts;
    if (!scripts || typeof scripts !== "object") return [];
    return Object.keys(scripts)
      .filter((name) => /^[\w:.\-@/]+$/.test(name))
      .map((name) => (name === "test" || name === "start" ? `npm ${name}` : `npm run ${name}`));
  } catch {
    return [];
  }
}

/**
 * What to offer for what has been typed so far. Lines that start with it come first, then lines that merely contain
 * it; within each, history before the project's scripts, before shortcuts, before everyday commands. A line equal to
 * what is typed is not offered, and each command appears once.
 */
export function suggest(
  typed: string,
  sources: { history?: string[]; scripts?: string[]; shortcuts?: string[]; common?: string[] },
  limit = SUGGEST_LIMIT,
): Suggestion[] {
  const text = typed.trimStart();
  if (!text) return [];
  const needle = text.toLowerCase();
  const pools: Array<[SuggestSource, string[]]> = [
    ["history", sources.history ?? []],
    ["script", sources.scripts ?? []],
    ["shortcut", sources.shortcuts ?? []],
    ["common", sources.common ?? byServer(COMMON_COMMANDS, POSIX_COMMON_COMMANDS)],
  ];
  const seen = new Set<string>([text]);
  const starts: Suggestion[] = [];
  const contains: Suggestion[] = [];
  for (const [source, pool] of pools) {
    for (const command of pool) {
      if (seen.has(command)) continue;
      const lower = command.toLowerCase();
      if (lower.startsWith(needle)) starts.push({ command, source });
      // Contains-matches only once at least two characters are typed: one letter matches nearly everything.
      else if (needle.length >= 2 && lower.includes(needle)) contains.push({ command, source });
      else continue;
      seen.add(command);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}

/**
 * Follows what is typed into the computer's command line, from the keystrokes the screen sends to cmd.exe, so the
 * page knows the current line without asking the terminal. It only trusts a line typed straight through: once the
 * cursor moves or cmd's own history is recalled, the line is unknown until Enter or Ctrl+C starts a new one.
 */
export class LineTracker {
  line = "";
  /** The line on screen may differ from `line`; suggestions stay quiet until the next fresh line. */
  lost = false;

  /** Takes what the screen sent; returns the finished line when it ended in Enter. */
  feed(data: string): string | null {
    let ran: string | null = null;
    for (let i = 0; i < data.length; i++) {
      const char = data[i];
      if (char === "\r" || char === "\n") {
        if (!this.lost) ran = this.line;
        this.reset();
        continue;
      }
      if (char === "\u0003" || (char === "\u001b" && data[i + 1] === undefined) || (char === "\u0015" && posixServer())) {
        // Ctrl+C abandons the line; a lone Esc clears it in cmd.exe, Ctrl+U in zsh and bash.
        this.reset();
        continue;
      }
      if (char === "\u001b") {
        // An escape sequence: arrows, Home/End, function keys. Any of them may move the cursor or recall history.
        this.lost = true;
        while (i + 1 < data.length && !/[A-Za-z~]/.test(data[i + 1])) i++;
        i++;
        continue;
      }
      if (char === "\u007f" || char === "\b") {
        this.line = this.line.slice(0, -1);
        continue;
      }
      if (char === "\t") {
        // cmd.exe completes file names itself; what it puts on the line is not known here.
        this.lost = true;
        continue;
      }
      if (char < " ") continue;
      this.line += char;
    }
    return ran;
  }

  reset() {
    this.line = "";
    this.lost = false;
  }
}
