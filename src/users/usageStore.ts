import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startOfToday, type TodayStats, type ToolDay } from "../catalog/todayStats";
import type { ToolId } from "../shared/types";

/** Everything outside every user's folder: the owner's own projects. */
export const OTHERS = "_others";

/** One user's use of the AI tools on one day. */
export interface UsageDay {
  /** Messages sent. */
  total: number;
  conversations: number;
  started: number;
  busyMs: number;
  tokens: number;
  byTool: Record<ToolId, ToolDay>;
}

interface StoredDay {
  /** Counted after the day was over, so it is not counted again (a transcript deleted later cannot lower it). */
  final?: boolean;
  /** When it was last counted (ms). */
  at: number;
  users: Record<string, UsageDay>;
}

interface Stored {
  version: 1;
  /** "YYYY-MM-DD" in this PC's local time. */
  days: Record<string, StoredDay>;
}

export interface UsageReport {
  users: Array<{ slug: string; name: string }>;
  /** Newest first. */
  days: Array<{ date: string; final: boolean; at: number; users: Record<string, UsageDay> }>;
}

export interface UsageStore {
  /** Counts today (and any of the last days not yet counted to their end) and saves. */
  refresh(now?: number): void;
  /** The last `days` days, counting today again first when the last count is more than a short while old. */
  report(days?: number, now?: number): UsageReport;
  /** Counts on a timer until disposed. */
  start(everyMs?: number): void;
  dispose(): void;
}

export interface UsageSource {
  /** The people counted: their folder decides whose a session is. */
  users(): Array<{ slug: string; name: string; folder: string }>;
  /** Counts the day `at` is in for each owner `ownerOf` gives (null: not counted). */
  count(at: number, ownerOf: (cwd: string) => string | null): Record<string, TodayStats>;
  inside(folder: string, cwd: string): boolean;
}

/** Days before today recounted on start, for days the PC (or this program) was off. */
const BACKFILL_DAYS = 7;
const FRESH_MS = 60_000;
const DAY_MS = 24 * 3_600_000;

export function dayKey(at: number): string {
  const day = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

const trim = (stats: TodayStats): UsageDay => ({
  total: stats.total,
  conversations: stats.conversations,
  started: stats.started,
  busyMs: stats.busyMs,
  tokens: stats.tokens,
  byTool: stats.byTool,
});

/** Saved in ~/.mirrormix/usage.json: per day, per user. Days already over are kept as they were counted. */
export function createUsageStore(file: string, source: UsageSource): UsageStore {
  let stored: Stored = { version: 1, days: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored>;
    if (parsed && typeof parsed.days === "object" && parsed.days) stored = { version: 1, days: parsed.days };
  } catch {
    // None yet, or unreadable: start counting afresh.
  }
  const save = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`);
    renameSync(temp, file);
  };

  const countDay = (at: number, now: number) => {
    const people = source.users().filter((user) => user.folder);
    // The longest folder first, so a user whose folder sits inside another's is still found.
    const ordered = [...people].sort((a, b) => b.folder.length - a.folder.length);
    const ownerOf = (cwd: string) => ordered.find((user) => source.inside(user.folder, cwd))?.slug ?? OTHERS;
    const counted = source.count(at, ownerOf);
    const users: Record<string, UsageDay> = {};
    for (const [slug, stats] of Object.entries(counted)) {
      if (stats.total || stats.conversations) users[slug] = trim(stats);
    }
    const since = startOfToday(at);
    stored.days[dayKey(at)] = { at: now, users, ...(since + DAY_MS <= now ? { final: true } : {}) };
  };

  let last = 0;
  const refresh = (now = Date.now()) => {
    const today = startOfToday(now);
    for (let back = BACKFILL_DAYS; back >= 1; back -= 1) {
      // Noon, so a day with a clock change still lands on the right date.
      const at = startOfToday(today - back * DAY_MS + DAY_MS / 2) + DAY_MS / 2;
      if (!stored.days[dayKey(at)]?.final) countDay(at, now);
    }
    countDay(now, now);
    last = now;
    save();
  };

  let timer: NodeJS.Timeout | null = null;
  return {
    refresh,
    report(days = 30, now = Date.now()) {
      if (now - last > FRESH_MS) {
        try {
          refresh(now);
        } catch {
          // Show what was saved before.
        }
      }
      const limit = Math.max(1, Math.min(366, Math.floor(days)));
      const dates = Object.keys(stored.days).sort().reverse().slice(0, limit);
      return {
        users: [...source.users().map(({ slug, name }) => ({ slug, name })), { slug: OTHERS, name: "" }],
        days: dates.map((date) => ({ date, final: Boolean(stored.days[date].final), at: stored.days[date].at, users: stored.days[date].users })),
      };
    },
    start(everyMs = 10 * 60_000) {
      if (timer) return;
      const tick = () => {
        try {
          refresh();
        } catch {
          // Try again next time.
        }
      };
      // The first count reads every transcript: off the start-up path.
      setTimeout(tick, existsSync(file) ? 30_000 : 5_000).unref();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    dispose() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
