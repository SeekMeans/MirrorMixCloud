import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ParsedSession } from "../shared/types";
import { parseAntigravityJsonl } from "../transcript/antigravity";

export interface AntigravityMeta {
  id: string;
  cwd: string;
  title: string;
  updatedAt: string;
  filePath: string;
  pinned: boolean;
  archived: boolean;
  unseen: boolean;
  running: boolean;
  /** True when stored only in the desktop app (`~/.gemini/antigravity`), not in `antigravity-cli`. */
  appOnly: boolean;
}

interface AnnotationInfo {
  title?: string;
  pinned: boolean;
  archived: boolean;
  lastUserViewMs?: number;
}

/** Default Antigravity data folders on this computer: desktop app and CLI (`agy`). */
export function defaultAntigravityDirs(home: string): string[] {
  return [path.join(home, ".gemini", "antigravity"), path.join(home, ".gemini", "antigravity-cli")];
}

/**
 * Converts a workspace URI stored in `conversation_summaries.db` (e.g. `file:///e%3A/Me/MirrorMixCloud`)
 * into a local filesystem path.
 */
export function decodeWorkspaceUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return "";
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const decoded = decodeURIComponent(parsed.pathname);
    // Windows drive URI: `file:///e%3A/Me/Proj` or `file:///E:/Me/Proj`.
    if (/^\/[a-zA-Z]:/.test(decoded)) {
      const normalized = decoded.slice(1);
      return process.platform === "win32" ? normalized.replace(/\//g, "\\") : normalized;
    }
    return fileURLToPath(parsed);
  } catch {
    return trimmed.replace(/^file:\/\/\//i, "");
  }
}

/** Normalizes SQLite datetime strings like `2026-12-07 06:45:26.9641264+00:00` to ISO 8601. */
export function normalizeAntigravityTime(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const cleaned = raw
    .trim()
    .replace(" ", "T")
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/\+00:00$/, "Z");
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

/** Parses an Antigravity `annotations/<id>.pbtxt` file for title, pin/archive flags, and last view time. */
export function parseAnnotationPbtxt(text: string): AnnotationInfo {
  const titleMatch = text.match(/(?:^|\s)title:\s*"((?:\\.|[^"\\])*)"/);
  let title: string | undefined;
  if (titleMatch) {
    try {
      title = JSON.parse(`"${titleMatch[1]}"`) as string;
    } catch {
      title = titleMatch[1];
    }
  }
  const pinned = /(?:^|\s)pinned:\s*true\b/.test(text);
  const archived = /(?:^|\s)archived:\s*true\b/.test(text);
  const viewMatch = text.match(/last_user_view_time:\s*\{[^}]*seconds:\s*(\d+)(?:[^}]*nanos:\s*(\d+))?[^}]*\}/);
  const lastUserViewMs = viewMatch ? Number(viewMatch[1]) * 1000 + Math.floor(Number(viewMatch[2] ?? 0) / 1_000_000) : undefined;
  return { ...(title ? { title } : {}), pinned, archived, ...(lastUserViewMs ? { lastUserViewMs } : {}) };
}

function readAnnotation(root: string, id: string): AnnotationInfo {
  const file = path.join(root, "annotations", `${id}.pbtxt`);
  if (!existsSync(file)) return { pinned: false, archived: false };
  try {
    return parseAnnotationPbtxt(readFileSync(file, "utf8"));
  } catch {
    return { pinned: false, archived: false };
  }
}

function transcriptInRoot(root: string, id: string): string | null {
  const logsDir = path.join(root, "brain", id, ".system_generated", "logs");
  const compact = path.join(logsDir, "transcript.jsonl");
  if (existsSync(compact)) return compact;
  const full = path.join(logsDir, "transcript_full.jsonl");
  if (existsSync(full)) return full;
  return null;
}

function firstWorkspaceFromUris(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string" && item.trim()) {
          const decoded = decodeWorkspaceUri(item);
          if (decoded) return decoded;
        }
      }
    }
  } catch {
    return decodeWorkspaceUri(raw);
  }
  return "";
}

interface SummaryRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  step_count?: number;
  last_modified_time?: string;
  workspace_uris?: string;
  status?: string;
  parent_conversation_id?: string;
  nesting_depth?: number;
  not_fully_idle?: number;
  killed?: number;
  app_data_dir?: string;
}

interface SqlDatabase {
  prepare(sql: string): { all(): unknown[] };
  close(): void;
}

/** Loaded without a static import so the test runner does not try to bundle node:sqlite. */
function openSummaryDb(file: string): SqlDatabase {
  const require = createRequire(import.meta.url);
  const sqlite = require(["node", "sqlite"].join(":")) as {
    DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => SqlDatabase;
  };
  return new sqlite.DatabaseSync(file, { readOnly: true });
}

function readDbSummaries(root: string): SummaryRow[] {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return [];
  let db: SqlDatabase | null = null;
  try {
    db = openSummaryDb(dbPath);
    return db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, nesting_depth, not_fully_idle, killed, app_data_dir
         FROM conversation_summaries`,
      )
      .all() as unknown as SummaryRow[];
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function isRunningStatus(status: unknown, notFullyIdle: unknown): boolean {
  const value = typeof status === "string" ? status.toUpperCase() : "";
  if (value.includes("RUNNING") || value.includes("CANCELLING")) return true;
  if (value.includes("IDLE")) return false;
  return Boolean(notFullyIdle);
}

/** Lists Antigravity conversations across one or more Antigravity data roots. */
export function listAntigravityMeta(roots: string[] | undefined): AntigravityMeta[] {
  if (!roots?.length) return [];
  const byId = new Map<string, AntigravityMeta>();

  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    const rows = readDbSummaries(root);
    for (const row of rows) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!id) continue;
      // Subagent threads and killed sessions belong to their parent conversation, not the sidebar.
      if (row.parent_conversation_id || (typeof row.nesting_depth === "number" && row.nesting_depth > 0) || row.killed) continue;
      const annotation = readAnnotation(root, id);
      if (annotation.archived) continue;
      const filePath = transcriptInRoot(root, id);
      if (!filePath) continue;
      const cwd = firstWorkspaceFromUris(row.workspace_uris);
      if (!cwd) continue;
      let fileUpdatedAt = "";
      try {
        fileUpdatedAt = statSync(filePath).mtime.toISOString();
      } catch {
        continue;
      }
      const dbUpdatedAt = normalizeAntigravityTime(row.last_modified_time);
      const updatedAt = dbUpdatedAt && dbUpdatedAt > fileUpdatedAt ? dbUpdatedAt : fileUpdatedAt;
      const running = isRunningStatus(row.status, row.not_fully_idle);
      const updatedMs = Date.parse(updatedAt);
      const unseen = !running && annotation.lastUserViewMs !== undefined && Number.isFinite(updatedMs) && updatedMs > annotation.lastUserViewMs + 1000;
      const appDataDir = typeof row.app_data_dir === "string" ? row.app_data_dir.trim().toLowerCase() : "";
      const rootName = path.basename(root).toLowerCase();
      const appOnly = appDataDir === "antigravity" || (appDataDir !== "antigravity-cli" && rootName === "antigravity");
      const candidate: AntigravityMeta = {
        id,
        cwd,
        title: (annotation.title || row.title || row.preview || "").trim(),
        updatedAt,
        filePath,
        pinned: annotation.pinned,
        archived: false,
        unseen,
        running,
        appOnly,
      };
      const key = id.toLowerCase();
      const existing = byId.get(key);
      if (!existing || (existing.appOnly && !candidate.appOnly) || (existing.appOnly === candidate.appOnly && candidate.updatedAt > existing.updatedAt)) {
        byId.set(key, candidate);
      }
    }
  }

  return [...byId.values()];
}

/** Finds a specific Antigravity conversation's metadata across the configured roots. */
export function antigravityMetaById(roots: string[] | undefined, id: string): AntigravityMeta | null {
  const target = id.toLowerCase();
  return listAntigravityMeta(roots).find((item) => item.id.toLowerCase() === target) ?? null;
}

/** Locates a conversation's `transcript.jsonl` across the configured roots, even before `conversation_summaries.db` flushes. */
export function antigravitySessionFile(roots: string[] | undefined, id: string): string | null {
  if (!roots?.length || !id) return null;
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    const file = transcriptInRoot(root, id);
    if (file) return file;
    // Match case-insensitively on Windows if needed.
    const brainDir = path.join(root, "brain");
    if (!existsSync(brainDir)) continue;
    try {
      const target = id.toLowerCase();
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.toLowerCase() !== target) continue;
        const found = transcriptInRoot(root, entry.name);
        if (found) return found;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Derives `<id>` and `<root>` from a path like `<root>/brain/<id>/.system_generated/logs/transcript.jsonl`. */
export function antigravityPathParts(filePath: string): { root: string; id: string } | null {
  const resolved = path.resolve(filePath);
  const logsDir = path.dirname(resolved);
  const sysDir = path.dirname(logsDir);
  const sessionDir = path.dirname(sysDir);
  const brainDir = path.dirname(sessionDir);
  if (path.basename(logsDir).toLowerCase() !== "logs" || path.basename(brainDir).toLowerCase() !== "brain") return null;
  return { root: path.dirname(brainDir), id: path.basename(sessionDir) };
}

/** The last parse of each transcript, with what it was made from: every scan of the session list asks for all of them. */
const parsedTranscripts = new Map<string, { stamp: string; parsed: ParsedSession | null }>();

/** Reads and parses one Antigravity transcript file, enriching it with SQLite summary + annotation metadata when present. */
export function readAntigravitySession(filePath: string, roots?: string[], fallbackCwd = ""): ParsedSession | null {
  if (!existsSync(filePath)) return null;
  const parts = antigravityPathParts(filePath);
  const id = parts?.id ?? path.basename(filePath, ".jsonl");
  const searchRoots = parts ? [parts.root, ...(roots ?? []).filter((item) => path.resolve(item) !== path.resolve(parts.root))] : (roots ?? []);
  const meta = antigravityMetaById(searchRoots, id);
  const stat = statSync(filePath);
  const about = {
    id,
    cwd: meta?.cwd || fallbackCwd,
    title: meta?.title || undefined,
    updatedAt: meta?.updatedAt || stat.mtime.toISOString(),
    running: meta ? meta.running : undefined,
    appOnly: meta?.appOnly ?? (parts ? path.basename(parts.root).toLowerCase() === "antigravity" : false),
  };
  const stamp = JSON.stringify([stat.mtimeMs, stat.size, about]);
  const held = parsedTranscripts.get(filePath);
  if (held?.stamp === stamp) return held.parsed;
  const parsed = parseAntigravityJsonl(readFileSync(filePath, "utf8"), about);
  parsedTranscripts.set(filePath, { stamp, parsed });
  return parsed;
}
