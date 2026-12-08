import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describeFiveHour, describeWeekly, type ToolQuota } from "../catalog/quotas";
import type { AntigravityBins } from "./antigravityAgent";

export interface AntigravityQuotaBucket {
  id: string;
  window: string;
  /** Used percentage 0–100 (converted from `agy usage --json`'s `remaining_fraction`). */
  usedPercent: number;
  /** Unix milliseconds when this window resets, or null if absent. */
  resetsAt: number | null;
}

export interface AntigravityQuotaGroup {
  name: string;
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityUsage {
  groups: AntigravityQuotaGroup[];
  /** When this snapshot was read (ms). */
  at: number;
}

type Fields = Record<string, unknown>;

function parseBucket(raw: unknown): AntigravityQuotaBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Fields;
  const remaining = typeof item.remaining_fraction === "number" && Number.isFinite(item.remaining_fraction) ? item.remaining_fraction : null;
  if (remaining === null) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round((1 - remaining) * 100)));
  const resetRaw = typeof item.reset_time === "string" ? Date.parse(item.reset_time) : NaN;
  return {
    id: typeof item.id === "string" ? item.id : "",
    window: typeof item.window === "string" ? item.window.toLowerCase() : "",
    usedPercent,
    resetsAt: Number.isFinite(resetRaw) ? resetRaw : null,
  };
}

/** Parses `agy usage --json` output into structured model-group quota buckets. */
export function parseAntigravityUsage(raw: string): Omit<AntigravityUsage, "at"> | null {
  if (!raw.trim()) return null;
  let parsed: Fields;
  try {
    parsed = JSON.parse(raw) as Fields;
  } catch {
    return null;
  }
  const command = (parsed.command && typeof parsed.command === "object" ? parsed.command : null) as Fields | null;
  const data = (command?.data && typeof command.data === "object" ? command.data : parsed.data && typeof parsed.data === "object" ? parsed.data : null) as Fields | null;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: AntigravityQuotaGroup[] = [];
  for (const entry of rawGroups) {
    if (!entry || typeof entry !== "object") continue;
    const g = entry as Fields;
    const buckets = (Array.isArray(g.buckets) ? g.buckets : []).map(parseBucket).filter((b): b is AntigravityQuotaBucket => Boolean(b));
    if (!buckets.length) continue;
    groups.push({ name: typeof g.name === "string" ? g.name : "", buckets });
  }
  return groups.length ? { groups } : null;
}

function findBucket(group: AntigravityQuotaGroup, kind: "5h" | "weekly"): AntigravityQuotaBucket | undefined {
  return group.buckets.find((bucket) => bucket.window === kind || bucket.id.toLowerCase().endsWith(`-${kind}`));
}

/**
 * Formats Antigravity's quota as the same 5-hour + weekly `ToolQuota` used by Claude and Codex.
 * Uses the primary Gemini Models group for the bars, and appends any secondary group (e.g. Claude/GPT) to the tooltip.
 */
export function antigravityUsageQuota(usage: AntigravityUsage | null, now = Date.now()): ToolQuota | null {
  if (!usage?.groups?.length) return null;
  const primary =
    usage.groups.find((group) => /gemini/i.test(group.name) || group.buckets.some((b) => b.id.toLowerCase().startsWith("gemini"))) ??
    usage.groups[0];
  const fiveBucket = findBucket(primary, "5h");
  const weekBucket = findBucket(primary, "weekly");
  if (!fiveBucket && !weekBucket) return null;

  const five = describeFiveHour(
    fiveBucket
      ? { usedPercent: fiveBucket.usedPercent, exhausted: fiveBucket.usedPercent >= 100, resetsAt: fiveBucket.resetsAt }
      : null,
    now,
  );
  const weekly = describeWeekly(
    weekBucket
      ? { usedPercent: weekBucket.usedPercent, exhausted: weekBucket.usedPercent >= 100, resetsAt: weekBucket.resetsAt }
      : null,
    now,
  );

  const others = usage.groups
    .filter((group) => group !== primary)
    .map((group) => {
      const f = findBucket(group, "5h");
      const w = findBucket(group, "weekly");
      const parts = [
        f && (f.resetsAt == null || f.resetsAt > now) ? `5小时 ${f.usedPercent}%` : "",
        w && (w.resetsAt == null || w.resetsAt > now) ? `本周 ${w.usedPercent}%` : "",
      ].filter(Boolean);
      return parts.length ? `${group.name}: ${parts.join(" · ")}` : "";
    })
    .filter(Boolean);

  const titlePrefix = primary.name ? `${primary.name} · ` : "";
  const title = `${titlePrefix}${five.title}${others.length ? `\n${others.join("\n")}` : ""}`;
  return {
    ...five,
    title,
    ...(weekly ? { weekly } : {}),
  };
}

export interface AntigravityUsageReader {
  current(): AntigravityUsage | null;
  dispose(): void;
}

/**
 * Periodically queries `agy usage --json` in the background and caches the latest snapshot on disk so restarts
 * display quota immediately without blocking HTTP requests.
 */
export function createAntigravityUsageReader(options: {
  getBins: () => AntigravityBins | null;
  cacheFile: string;
  intervalMs?: number;
  firstDelayMs?: number;
}): AntigravityUsageReader {
  let usage: AntigravityUsage | null = null;
  try {
    const saved = JSON.parse(readFileSync(options.cacheFile, "utf8")) as AntigravityUsage;
    if (saved && typeof saved.at === "number" && Array.isArray(saved.groups)) usage = saved;
  } catch {
    usage = null;
  }
  let running = false;
  const read = () => {
    if (running) return;
    const bins = options.getBins();
    if (!bins) return;
    running = true;
    execFile(
      bins.exe,
      [...(bins.args ?? []), "usage", "--json"],
      { encoding: "utf8", timeout: 25_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        running = false;
        if (error || !stdout) return;
        const parsed = parseAntigravityUsage(stdout);
        if (!parsed) return;
        usage = { ...parsed, at: Date.now() };
        try {
          mkdirSync(path.dirname(options.cacheFile), { recursive: true });
          const temp = `${options.cacheFile}.${process.pid}.tmp`;
          writeFileSync(temp, JSON.stringify(usage));
          renameSync(temp, options.cacheFile);
        } catch {
          /* keep in memory until next poll */
        }
      },
    );
  };
  const first = setTimeout(read, options.firstDelayMs ?? 1_500);
  const timer = setInterval(read, options.intervalMs ?? 5 * 60_000);
  first.unref?.();
  timer.unref?.();
  return {
    current: () => usage,
    dispose() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
