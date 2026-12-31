import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { ParsedSession, SessionSummary, ToolId, TranscriptMessage, WorkspaceGroup } from "../shared/types";
import { claudeTranscriptReader, settleAbandoned, type ClaudeTranscriptReader } from "../transcript/claude";
import { parseCodexJsonl } from "../transcript/codex";
import { resolveClaudeDataDir } from "./claudeData";
import { readCodexHistory, transcriptStamp } from "../transcript/codexHistory";
import { parseDeepseekEvents, readDshEvents } from "../transcript/deepseek";
import { antigravitySessionFile, listAntigravityMeta, readAntigravitySession } from "./antigravity";
import { liveTurnBubbles, mergeLiveTurn, parseCursorBubbles, parseCursorJsonl } from "../transcript/cursor";
import { unseenClaudeSessionIds, unseenCodexSessionIds } from "./attention";
import { archivedClaudeSessionIds, archivedCodexSessionIds, foldedClaudeSessionIds, isArchivedSessionsDir } from "./archive";
import { codexDesktopState, codexPathKey, codexThreadName, plainPath, type CodexDesktopState } from "./codexDesktop";
import { isCodexHistoryReference, listCodexSqliteSessions, readCodexSqliteSession } from "./codexSqliteHistory";
import { cursorMeta, listCursorSessions, pinnedCursorIds, readCursorBubbles } from "./cursor";
import { pinnedClaudeSessionIds, pinnedCodexSessionIds } from "./pins";
import { hiddenSessionIds } from "./deleteSession";
import { readQuotas, type QuotaSnapshot } from "./quotas";

export interface CatalogRoots {
  claudeProjectsDir: string;
  codexSessionsDir: string;
  claudeDataDir?: string;
  /** Cursor's state.vscdb. Absent in tests that only build Claude and Codex fixtures. */
  cursorStateDb?: string;
  cursorProjectsDir?: string;
  /** DeepSeek Harness's sessions folder (`~/.dsh/sessions`). */
  deepseekSessionsDir?: string;
  /** Antigravity's data folders (`~/.gemini/antigravity`, `~/.gemini/antigravity-cli`). */
  antigravityDirs?: string[];
  /** MirrorMixCloud's own list of Cursor chats deleted from the page. */
  hiddenSessionsFile?: string;
}

export interface Catalog {
  claude: WorkspaceGroup[];
  codex: WorkspaceGroup[];
  cursor: WorkspaceGroup[];
  deepseek: WorkspaceGroup[];
  antigravity: WorkspaceGroup[];
  quotas: QuotaSnapshot;
}

export interface StoredSession extends ParsedSession {
  filePath: string;
}

const cache = new Map<string, {
  mtimeMs: number;
  size: number;
  parsed: ParsedSession | null;
  live?: boolean;
  historyStamp?: string;
  /** How far a Claude transcript has been read, so the next read starts there. */
  claude?: ClaudeProgress;
}>();

/** Where reading a Claude transcript stopped: the reader, the byte it stopped at, and the bytes just before it. */
interface ClaudeProgress {
  reader: ClaudeTranscriptReader;
  offset: number;
  seam: Buffer;
}

/** How many bytes before the old end are compared, to tell a file that only grew from one written anew. */
const SEAM_BYTES = 64;

function readBytes(filePath: string, start: number, end: number): Buffer {
  const length = Math.max(0, end - start);
  const buffer = Buffer.alloc(length);
  if (!length) return buffer;
  const fd = openSync(filePath, "r");
  try {
    let done = 0;
    while (done < length) {
      const got = readSync(fd, buffer, done, length - done, start + done);
      if (got <= 0) break;
      done += got;
    }
    return done === length ? buffer : buffer.subarray(0, done);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a Claude transcript on from where the last read stopped: only the bytes added since, instead of the whole
 * file every time it changes. It starts over when there is no last read, or when the file is not that file grown
 * (it is shorter now, or the bytes just before the old end differ, as when it was written anew).
 */
function readClaudeGrowing(filePath: string, size: number, updatedAt: string, before: ClaudeProgress | undefined): { parsed: ParsedSession | null; progress: ClaudeProgress } {
  let progress = before;
  if (progress) {
    const grown = size >= progress.offset &&
      readBytes(filePath, Math.max(0, progress.offset - progress.seam.length), progress.offset).equals(progress.seam);
    if (!grown) progress = undefined;
  }
  const start = progress?.offset ?? 0;
  const reader = progress?.reader ?? claudeTranscriptReader(path.basename(filePath), path.basename(path.dirname(filePath)));
  const added = readBytes(filePath, start, size);
  // Only whole records are read for good. A newline byte never occurs inside a UTF-8 character, so cutting there is safe.
  const end = added.lastIndexOf(0x0a) + 1;
  if (end > 0) reader.feed(added.subarray(0, end).toString("utf8"));
  const offset = start + end;
  const seam = end > 0 ? readBytes(filePath, Math.max(0, offset - SEAM_BYTES), offset) : progress?.seam ?? Buffer.alloc(0);
  // A last record can be complete before its newline is written. It is read on a copy, so the next read starts at it again.
  const rest = added.subarray(end).toString("utf8");
  const view = rest.trim() ? reader.fork() : reader;
  if (view !== reader) view.feed(rest);
  return { parsed: view.result(updatedAt), progress: { reader, offset, seam } };
}
const codexHistoryFiles = new Map<string, string[]>();

function walkJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === "archived_sessions") continue;
      found.push(...walkJsonl(full));
    }
    else if (entry.name.endsWith(".jsonl")) found.push(full);
  }
  return found;
}

export function listClaudeSessionFiles(projectsDir: string): string[] {
  if (!existsSync(projectsDir)) return [];
  const files: string[] = [];
  for (const project of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = path.join(projectsDir, project.name);
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".jsonl")) files.push(path.join(dir, name));
    }
  }
  return files;
}

/** One file per session: `<sessions>/<encoded folder>/session-<id>/session.v4.jsonl.zstd`. */
export function listDeepseekSessionFiles(sessionsDir: string | undefined): string[] {
  if (!sessionsDir || !existsSync(sessionsDir)) return [];
  const files: string[] = [];
  for (const project of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = path.join(sessionsDir, project.name);
    for (const session of readdirSync(dir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const file = path.join(dir, session.name, "session.v4.jsonl.zstd");
      if (existsSync(file)) files.push(file);
    }
  }
  return files;
}

/** Where a DeepSeek Harness session's file is, by its id (its folder carries the id as its name). */
export function deepseekSessionFile(sessionsDir: string | undefined, id: string): string | null {
  if (!sessionsDir || !existsSync(sessionsDir)) return null;
  for (const project of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = path.join(sessionsDir, project.name, id, "session.v4.jsonl.zstd");
    if (existsSync(file)) return file;
  }
  return null;
}

export function listCodexSessionFiles(sessionsDir: string): string[] {
  if (isArchivedSessionsDir(sessionsDir)) return [];
  const files = walkJsonl(sessionsDir);
  for (const file of files) codexHistoryFiles.set(file, files);
  return files;
}

function applyCursorMeta(parsed: ParsedSession, stateDb: string | undefined): ParsedSession {
  const meta = cursorMeta(stateDb, parsed.id);
  if (!meta) return parsed;
  return {
    ...parsed,
    cwd: meta.cwd || parsed.cwd,
    title: meta.title || parsed.title,
    turnComplete: meta.turnComplete,
    updatedAt: meta.updatedAt > parsed.updatedAt ? meta.updatedAt : parsed.updatedAt,
  };
}

function cursorFromBubbles(id: string, stateDb: string | undefined): ParsedSession | null {
  const meta = cursorMeta(stateDb, id);
  if (!meta) return null;
  const bubbles = readCursorBubbles(stateDb, id);
  if (!bubbles.length) {
    return { id: meta.id, cwd: meta.cwd, title: meta.title, updatedAt: meta.updatedAt, messages: [], turnComplete: meta.turnComplete };
  }
  const parsed = applyCursorMeta(parseCursorBubbles(meta.id, bubbles, meta.updatedAt, meta.cwd, meta.turnComplete), stateDb);
  return parsed.turnComplete ? closeCursor(parsed) : parsed;
}

function closeCursor(parsed: ParsedSession): ParsedSession {
  const endedAt = parsed.updatedAt;
  const messages = parsed.messages.map((message) => {
    if (message.role === "turn" && !message.endedAt) return { ...message, endedAt };
    if (message.role === "step" && message.result?.status === "running") return { ...message, result: { ...message.result, status: "ok" as const } };
    return message;
  });
  return { ...parsed, messages, turnComplete: true };
}

function withLiveTurn(parsed: ParsedSession, stateDb: string | undefined): ParsedSession {
  const idle = parsed.turnComplete;
  const openTail = parsed.messages.some((message) => message.role === "turn" && !message.endedAt);
  const live = !idle || openTail ? liveTurnBubbles(readCursorBubbles(stateDb, parsed.id)) : [];
  let next = parsed;
  if (live.length && (!idle || openTail)) {
    const fresh = parseCursorBubbles(parsed.id, live, parsed.updatedAt, parsed.cwd, idle);
    const newestFirst = [...parsed.messages].reverse();
    const savedUser = newestFirst.find((message) => message.role === "user");
    const savedStart = newestFirst.find((message) => message.role === "turn")?.startedAt;
    const freshUser = fresh.messages.find((message) => message.role === "user");
    // Composer storage can still point at an older question while the JSONL has moved on.
    const olderQuestion = savedStart && savedUser && freshUser && savedUser.text !== freshUser.text &&
      Date.parse(live[0].createdAt) < Date.parse(savedStart);
    if (fresh.messages.length && !olderQuestion) {
      let end = 0;
      parsed.messages.forEach((message, index) => {
        if (message.role === "turn" && message.endedAt) end = index + 1;
      });
      next = { ...parsed, messages: [...parsed.messages.slice(0, end), ...mergeLiveTurn(parsed.messages.slice(end), fresh.messages)], turnComplete: idle };
    }
  }
  return next.turnComplete ? closeCursor(next) : next;
}

function finishCursor(parsed: ParsedSession, stateDb?: string): ParsedSession {
  return withLiveTurn(applyCursorMeta(parsed, stateDb), stateDb);
}

function readParsed(tool: ToolId, filePath: string, stateDb?: string, fallbackCwd?: string): ParsedSession | null {
  if (tool === "codex" && isCodexHistoryReference(filePath)) return readCodexSqliteSession(filePath);
  if (tool === "cursor" && filePath.startsWith("cursor:")) return cursorFromBubbles(filePath.slice("cursor:".length), stateDb);
  if (tool === "antigravity") {
    const parsed = readAntigravitySession(filePath, undefined, fallbackCwd);
    return parsed ? settleAbandoned(parsed) : null;
  }
  const stat = statSync(filePath);
  const hit = cache.get(filePath);
  const historyFiles = codexHistoryFiles.get(filePath) ?? [filePath];
  const historyStamp = (id: string) => historyFiles
    .filter((file) => file === filePath || path.basename(file).includes(id)).map(transcriptStamp).join("\n");
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size &&
    (tool !== "codex" || !hit.parsed || hit.historyStamp === historyStamp(hit.parsed.id))) {
    if ((tool === "claude" || tool === "deepseek") && hit.parsed) return settleAbandoned(hit.parsed);
    return tool === "cursor" && hit.parsed ? finishCursor(hit.parsed, stateDb) : hit.parsed;
  }
  let parsed: ParsedSession | null = null;
  let live = false;
  let claude: ClaudeProgress | undefined;
  try {
    const content = tool === "codex" ? readCodexHistory(filePath, historyFiles) : tool === "deepseek" || tool === "claude" ? "" : readFileSync(filePath, "utf8");
    if (tool === "claude") {
      const read = readClaudeGrowing(filePath, stat.size, stat.mtime.toISOString(), hit?.claude);
      parsed = read.parsed;
      claude = read.progress;
    } else if (tool === "codex") parsed = parseCodexJsonl(content, stat.mtime.toISOString());
    else if (tool === "deepseek") parsed = parseDeepseekEvents(readDshEvents(readFileSync(filePath)), stat.mtime.toISOString());
    else {
      const id = path.basename(filePath, ".jsonl");
      const meta = cursorMeta(stateDb, id);
      parsed = parseCursorJsonl(id, content, stat.mtime.toISOString(), meta?.cwd ?? "");
      live = parsed.messages.length > 0;
      if (!live) {
        const fromBubbles = cursorFromBubbles(id, stateDb);
        if (fromBubbles?.messages.length) parsed = fromBubbles;
      }
    }
  } catch {
    parsed = null;
  }
  cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed, live,
    historyStamp: tool === "codex" && parsed ? historyStamp(parsed.id) : undefined, ...(claude ? { claude } : {}) });
  if ((tool === "claude" || tool === "deepseek") && parsed) return settleAbandoned(parsed);
  return tool === "cursor" && parsed ? finishCursor(parsed, stateDb) : parsed;
}

/** Reads one transcript without walking every session directory. */
export function readSession(tool: ToolId, filePath: string, stateDb?: string, fallbackCwd?: string): StoredSession | null {
  try {
    const parsed = readParsed(tool, filePath, stateDb, fallbackCwd);
    if (!parsed?.cwd) return null;
    const name = tool === "codex" ? codexThreadName(parsed.id) : undefined;
    return { ...parsed, ...(name ? { title: name } : {}), filePath };
  } catch {
    return null;
  }
}

function claudeDataDir(roots: CatalogRoots): string | null {
  if (roots.claudeDataDir !== undefined) return roots.claudeDataDir || null;
  return resolveClaudeDataDir() || null;
}

/**
 * Claude transcripts linked by `derived-from` (`via: "clear"` / `"compact"`) belong to one logical conversation.
 * In each connected lineage component, only the most recently updated transcript stays in the list; the others fold
 * behind it, and `winnerById` maps every id in the component to that winner so pins and live sessions follow along.
 */
export function foldClearedClaude<T extends { id: string; updatedAt: string; clearedFrom?: string[] }>(
  sessions: T[],
): { visible: T[]; winnerById: Map<string, T> } {
  const byId = new Map<string, T>();
  const neighbors = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    let sa = neighbors.get(a);
    if (!sa) neighbors.set(a, (sa = new Set()));
    sa.add(b);
    let sb = neighbors.get(b);
    if (!sb) neighbors.set(b, (sb = new Set()));
    sb.add(a);
  };
  for (const session of sessions) {
    const key = session.id.toLowerCase();
    byId.set(key, session);
    if (!neighbors.has(key)) neighbors.set(key, new Set());
    for (const prior of session.clearedFrom ?? []) {
      const p = prior.toLowerCase();
      if (p && p !== key) link(key, p);
    }
  }
  const visited = new Set<string>();
  const visible: T[] = [];
  const winnerById = new Map<string, T>();
  for (const session of sessions) {
    const start = session.id.toLowerCase();
    if (visited.has(start)) continue;
    const queue = [start];
    const component: string[] = [];
    visited.add(start);
    while (queue.length) {
      const cur = queue.shift()!;
      component.push(cur);
      for (const next of neighbors.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const present = component.map((id) => byId.get(id)).filter((item): item is T => Boolean(item));
    if (!present.length) continue;
    present.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id.localeCompare(b.id)));
    const winner = present[0];
    visible.push(winner);
    for (const id of component) winnerById.set(id, winner);
  }
  return { visible, winnerById };
}

/**
 * Finds a newer Claude transcript in `projectDir` that replaced `id` via `/clear` or `/compact` rollover
 * (`derived-from`), written at or after `afterMs`.
 */
export function findClaudeSuccessor(projectDir: string, id: string, afterMs: number): StoredSession | null {
  if (!projectDir || !id || !existsSync(projectDir)) return null;
  const target = id.toLowerCase();
  let best: StoredSession | null = null;
  let names: string[];
  try {
    names = readdirSync(projectDir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const candidateId = name.slice(0, -6).toLowerCase();
    if (candidateId === target) continue;
    const filePath = path.join(projectDir, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs < afterMs) continue;
    const parsed = readParsed("claude", filePath);
    if (!parsed || !parsed.clearedFrom?.includes(target)) continue;
    if (!best || parsed.updatedAt > best.updatedAt) best = { ...parsed, filePath };
  }
  return best;
}

/** Resolves a Claude session id that was folded into a newer `/clear` or `/compact` successor. */
export function resolveClaudeLineage(roots: CatalogRoots, id: string): StoredSession | null {
  const dataDir = claudeDataDir(roots) ?? "";
  const hiddenClaude = archivedClaudeSessionIds(dataDir);
  const claude = listClaudeSessionFiles(roots.claudeProjectsDir).flatMap((filePath) => {
    const parsed = readParsed("claude", filePath);
    if (!parsed || hiddenClaude.has(parsed.id.toLowerCase())) return [];
    return [{ ...parsed, filePath }];
  });
  const folded = foldedClaudeSessionIds(dataDir, new Set(claude.map((session) => session.id.toLowerCase())));
  const desktopVisible = claude.filter((session) => !folded.has(session.id.toLowerCase()));
  const { winnerById } = foldClearedClaude(desktopVisible);
  return winnerById.get(id.toLowerCase()) ?? null;
}

export function indexSessions(roots: CatalogRoots): {
  claude: StoredSession[];
  codex: StoredSession[];
  cursor: StoredSession[];
  deepseek: StoredSession[];
  antigravity: StoredSession[];
} {
  const dataDir = claudeDataDir(roots) ?? "";
  const hiddenClaude = archivedClaudeSessionIds(dataDir);
  const hiddenCodex = archivedCodexSessionIds(roots.codexSessionsDir);
  const desktop = codexDesktopState(roots.codexSessionsDir);
  const claude = listClaudeSessionFiles(roots.claudeProjectsDir).flatMap((filePath) => {
    const parsed = readParsed("claude", filePath);
    if (!parsed || hiddenClaude.has(parsed.id.toLowerCase())) return [];
    return [{ ...parsed, filePath }];
  });
  const folded = foldedClaudeSessionIds(dataDir, new Set(claude.map((session) => session.id.toLowerCase())));
  const desktopVisible = claude.filter((session) => !folded.has(session.id.toLowerCase()));
  const visibleClaude = foldClearedClaude(desktopVisible).visible;
  const codexById = new Map<string, StoredSession>();
  for (const filePath of listCodexSessionFiles(roots.codexSessionsDir)) {
    const parsed = readParsed("codex", filePath);
    if (!parsed || hiddenCodex.has(parsed.id.toLowerCase())) continue;
    const id = parsed.id.toLowerCase();
    // Threads a parent spawned, and ones archived inside the app, are not sessions of their own there.
    if (desktop?.subagents.has(id) || desktop?.archived.has(id)) continue;
    const name = desktop?.names.get(id);
    const current = codexById.get(id);
    const active = desktop?.rolloutPaths.get(id);
    const isActive = (file: string) => active !== undefined && codexPathKey(file) === codexPathKey(active);
    // The database selects the resumed file; without it, use the most recently written transcript.
    if (current && (isActive(current.filePath) || (!isActive(filePath) && current.updatedAt >= parsed.updatedAt))) continue;
    codexById.set(id, { ...parsed, cwd: plainPath(parsed.cwd), ...(name ? { title: name } : {}), filePath });
  }
  if (desktop) for (const session of listCodexSqliteSessions(roots.codexSessionsDir, desktop.threads)) {
    const id = session.id.toLowerCase();
    if (hiddenCodex.has(id) || desktop.subagents.has(id) || desktop.archived.has(id) || desktop.cliOnly.has(id)) continue;
    const prev = codexById.get(id);
    codexById.set(id, {
      ...session,
      title: desktop.names.get(id) || session.title,
      ...(session.contextTokens === undefined && prev?.contextTokens !== undefined ? { contextTokens: prev.contextTokens } : {}),
    });
  }
  const codex = [...codexById.values()];
  const hiddenCursor = hiddenSessionIds(roots.hiddenSessionsFile);
  const cursor = listCursorSessions(roots.cursorStateDb, roots.cursorProjectsDir)
    .filter((session) => !hiddenCursor.has(session.id.toLowerCase()))
    .map((session) => ({
    id: session.id,
    cwd: session.cwd,
    title: session.title,
    updatedAt: session.updatedAt,
    messages: [],
    turnComplete: session.turnComplete,
    filePath: session.filePath,
  }));
  // A session the app opened but nobody wrote in yet holds only its header; the app shows it as empty, so it is left out.
  const deepseek = listDeepseekSessionFiles(roots.deepseekSessionsDir).flatMap((filePath) => {
    const parsed = readParsed("deepseek", filePath);
    if (!parsed || !parsed.messages.some((message) => message.role === "user")) return [];
    return [{ ...parsed, filePath }];
  });
  const antigravity = listAntigravityMeta(roots.antigravityDirs).flatMap((meta) => {
    const parsed = readParsed("antigravity", meta.filePath, undefined, meta.cwd);
    if (!parsed || !parsed.cwd) return [];
    return [{ ...parsed, filePath: meta.filePath }];
  });
  return { claude: visibleClaude, codex, cursor, deepseek, antigravity };
}

/** The open round stops on a call that asks the person (AskUserQuestion, a plan to approve) with no answer yet. */
export function asksInTranscript(session: Pick<ParsedSession, "messages" | "turnComplete">): boolean {
  if (session.turnComplete) return false;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i];
    if (message.role === "user") return false;
    if (message.role === "step" && message.ask && message.result?.status === "running") return true;
  }
  return false;
}

/** The end of the session's last round, when that round has ended (see `SessionSummary.repliedAt`). */
export function repliedAtOf(messages: ParsedSession["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    // Only the last round counts: an earlier round's end would date a reply that is still going, or one whose end
    // the record does not say.
    if (messages[i].role === "turn") return messages[i].endedAt || undefined;
  }
  return undefined;
}

/** How many rounds began today: each round of a session closes with a `turn` that says when it started. */
function todayTurnsOf(messages: TranscriptMessage[], now = new Date()): number {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let count = 0;
  // Newest last: walk back and stop at the first round from before today.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "turn" || !message.startedAt) continue;
    if (Date.parse(message.startedAt) < midnight) break;
    count++;
  }
  return count;
}

function summaryOf(tool: ToolId, session: StoredSession, pinned: Set<string>, unseen: Set<string>): SessionSummary {
  const todayTurns = todayTurnsOf(session.messages);
  const working = !session.turnComplete;
  const repliedAt = repliedAtOf(session.messages);
  return {
    tool,
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    ...(repliedAt ? { repliedAt } : {}),
    status: "idle" as const,
    pinned: pinned.has(session.id.toLowerCase()),
    working,
    unseen: working ? false : unseen.has(session.id.toLowerCase()),
    ...(asksInTranscript(session) ? { asking: true } : {}),
    ...(todayTurns ? { todayTurns } : {}),
  };
}

function directoryExists(dir: string): boolean {
  if (!dir) return false;
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Lays Codex sessions out the way its desktop app does: one group per project, in the app's order,
 * each holding its assigned threads (or matching working folders); then threads without a project.
 * Sessions created from MirrorMixCloud also get a workspace group when their folder has no desktop project.
 */
function groupCodex(
  sessions: StoredSession[],
  pinned: Set<string>,
  unseen: Set<string>,
  desktop: CodexDesktopState,
  createdHere?: (id: string) => boolean,
): WorkspaceGroup[] {
  const when = (session: StoredSession) => desktop.recency.get(session.id.toLowerCase()) ?? session.updatedAt;
  const newestFirst = (list: StoredSession[]) => [...list].sort((a, b) => (when(a) < when(b) ? 1 : -1));
  const summaries = (list: StoredSession[]) => newestFirst(list).map((session) => summaryOf("codex", session, pinned, unseen));

  const existingProjects = desktop.projects.filter((root) => directoryExists(plainPath(root)));
  const byProject = new Map<string, StoredSession[]>(existingProjects.map((root) => [codexPathKey(root), []]));
  const loose: StoredSession[] = [];
  const local: StoredSession[] = [];
  for (const session of sessions) {
    const id = session.id.toLowerCase();
    if (desktop.projectless.has(id)) {
      loose.push(session);
      continue;
    }
    const assigned = desktop.threadRoots.get(id);
    const project = byProject.get(codexPathKey(assigned ?? session.cwd));
    if (project) project.push(session);
    else if (createdHere?.(id)) {
      const workspace = byProject.get(codexPathKey(session.cwd));
      if (workspace) workspace.push(session);
      else local.push(session);
    }
  }

  const groups: WorkspaceGroup[] = existingProjects.map((root) => {
    const key = codexPathKey(root);
    const projectName = desktop.projectNames.get(key);
    return {
      path: plainPath(root),
      missing: false,
      sessions: summaries(byProject.get(key) ?? []),
      ...(projectName ? { projectName } : {}),
    };
  });
  groups.push(...group("codex", local, pinned, unseen));
  if (loose.length) {
    const root = desktop.projectlessRoot ? plainPath(desktop.projectlessRoot) : path.dirname(newestFirst(loose)[0].cwd);
    if (directoryExists(root)) {
      groups.push({ path: root, label: "任务", missing: false, sessions: summaries(loose) });
    }
  }
  return groups.map(group => desktop.pinnedProjects.has(codexPathKey(group.path)) || group.sessions.some(session => session.pinned)
    ? { ...group, pinned: true } : group);
}

function group(tool: ToolId, sessions: StoredSession[], pinned: Set<string>, unseen: Set<string>): WorkspaceGroup[] {
  const groups = new Map<string, { path: string; sessions: StoredSession[] }>();
  for (const session of sessions) {
    if (!directoryExists(session.cwd)) continue;
    const key = path.resolve(session.cwd).toLocaleLowerCase();
    const current = groups.get(key);
    if (!current) groups.set(key, { path: session.cwd, sessions: [session] });
    else {
      current.sessions.push(session);
      if (!directoryExists(current.path) && directoryExists(session.cwd)) current.path = session.cwd;
    }
  }
  return [...groups.values()]
    .filter((entry) => directoryExists(entry.path))
    .map((entry) => {
      // Newest reply first, by the same time the list shows beside each session (a reply still going counts as now).
      const listedAt = (session: StoredSession) => repliedAtOf(session.messages) ?? session.updatedAt;
      const ordered = [...entry.sessions].sort((a, b) => (listedAt(a) < listedAt(b) ? 1 : -1));
      const summaries: SessionSummary[] = ordered.map((session) => summaryOf(tool, session, pinned, unseen));
      return {
        path: entry.path,
        missing: false,
        sessions: summaries,
        latest: ordered[0] ? listedAt(ordered[0]) : "",
      };
    })
    .sort((a, b) => (a.latest < b.latest ? 1 : -1))
    .map(({ latest: _latest, ...groupValue }) => groupValue.sessions.some(session => session.pinned)
      ? { ...groupValue, pinned: true } : groupValue);
}

function codexGroups(roots: CatalogRoots, sessions: StoredSession[], createdHere?: (id: string) => boolean): WorkspaceGroup[] {
  const pinned = new Set(pinnedCodexSessionIds(roots.codexSessionsDir));
  const unseen = unseenCodexSessionIds(roots.codexSessionsDir);
  const desktop = codexDesktopState(roots.codexSessionsDir);
  return desktop?.projects.length ? groupCodex(sessions, pinned, unseen, desktop, createdHere) : group("codex", sessions, pinned, unseen);
}

export function readCatalog(roots: CatalogRoots, codexCreatedHere?: (id: string) => boolean): Catalog {
  const indexed = indexSessions(roots);
  const dataDir = claudeDataDir(roots) ?? "";
  const cursorUnseen = new Set(
    listCursorSessions(roots.cursorStateDb, roots.cursorProjectsDir)
      .filter((session) => session.unseen)
      .map((session) => session.id.toLowerCase()),
  );
  const antigravityMeta = listAntigravityMeta(roots.antigravityDirs);
  const antigravityPinned = new Set(antigravityMeta.filter((session) => session.pinned).map((session) => session.id.toLowerCase()));
  const antigravityUnseen = new Set(antigravityMeta.filter((session) => session.unseen).map((session) => session.id.toLowerCase()));
  const claudePinned = new Set(pinnedClaudeSessionIds(dataDir));
  const claudeUnseen = unseenClaudeSessionIds(dataDir);
  for (const session of indexed.claude) {
    if (session.clearedFrom?.some((prior) => claudePinned.has(prior.toLowerCase()))) {
      claudePinned.add(session.id.toLowerCase());
    }
  }
  return {
    claude: group("claude", indexed.claude, claudePinned, claudeUnseen),
    codex: codexGroups(roots, indexed.codex, codexCreatedHere),
    cursor: group("cursor", indexed.cursor, pinnedCursorIds(roots.cursorStateDb), cursorUnseen),
    deepseek: group("deepseek", indexed.deepseek, new Set(), new Set()),
    antigravity: group("antigravity", indexed.antigravity, antigravityPinned, antigravityUnseen),
    quotas: readQuotas(roots),
  };
}

export { antigravitySessionFile };
