import type { ParsedSession, StepResult, TodoItem, TranscriptMessage } from "../shared/types";
import { clip, toolHeader, withLines } from "./claudeTools";

export interface AntigravityToolCall {
  name?: unknown;
  args?: unknown;
}

export interface AntigravityRecord {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  thinking?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
  tool_calls?: unknown;
}

export interface AntigravityParseMeta {
  id: string;
  cwd?: string;
  title?: string;
  updatedAt: string;
  /** From conversation_summaries.db (`CASCADE_RUN_STATUS_RUNNING` / `not_fully_idle`). */
  running?: boolean;
  /** True when the conversation belongs to the desktop app's store rather than `antigravity-cli`. */
  appOnly?: boolean;
}

type Fields = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const TITLE_LIMIT = 60;

/**
 * Antigravity wraps explicit user prompts in `<USER_REQUEST>...</USER_REQUEST>` alongside runtime metadata tags.
 * Extract the person's actual text when wrapped, or strip the injected metadata blocks.
 */
export function cleanAntigravityUserText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

/** Tool arguments in `transcript.jsonl` are stored as JSON-encoded strings per field. */
function decodeArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function decodeArgs(raw: unknown): Fields {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Fields = {};
  for (const [key, value] of Object.entries(raw as Fields)) {
    out[key] = decodeArgValue(value);
  }
  return out;
}

function normalizeToolCall(name: string, args: Fields, cwd: string): { tool: string; server?: string; text: string; todos?: TodoItem[] } {
  const filePath = str(args.Path) || str(args.AbsolutePath) || str(args.TargetFile) || str(args.file_path) || str(args.path);
  switch (name) {
    case "read_file":
    case "view_file":
      return toolHeader("Read", { file_path: filePath }, cwd);
    case "write_file":
    case "write_to_file":
      return toolHeader("Write", { file_path: filePath }, cwd);
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return toolHeader("Edit", { file_path: filePath }, cwd);
    case "run_command":
      return toolHeader("PowerShell", { command: str(args.CommandLine) || str(args.command) }, cwd);
    case "search_web":
      return toolHeader("WebSearch", { query: str(args.query) || str(args.Query) }, cwd);
    case "read_url_content":
    case "web_fetch":
      return toolHeader("WebFetch", { url: str(args.Url) || str(args.url) }, cwd);
    case "grep_search":
      return toolHeader("Grep", { pattern: str(args.Query) || str(args.pattern), path: str(args.SearchPath) || str(args.path) }, cwd);
    case "find_by_name":
    case "list_dir":
      return toolHeader("Glob", { pattern: str(args.Pattern) || str(args.pattern) || "*", path: str(args.SearchDirectory) || str(args.DirectoryPath) || str(args.path) }, cwd);
    case "invoke_subagent":
      return toolHeader("Agent", { subagent_type: str(args.TypeName) || str(args.Role), description: str(args.Role) || str(args.Prompt) }, cwd);
    case "update_steps": {
      const steps = Array.isArray(args.steps) ? (args.steps as Fields[]) : [];
      const todos: TodoItem[] = steps
        .filter((item) => item && typeof item === "object" && str(item.title))
        .map((item) => ({
          text: str(item.title),
          status: item.status === "done" || item.status === "completed" ? "completed" : item.status === "in_progress" ? "in_progress" : "pending",
        }));
      return { ...toolHeader("TodoWrite", {}, cwd), ...(todos.length ? { todos } : {}) };
    }
    default:
      return toolHeader(name, args, cwd);
  }
}

/** Strips Antigravity's repeated Created At / Completed At timestamp headers from generic tool outputs. */
function cleanToolOutput(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length && /^(?:Created At|Completed At):\s/.test(lines[start])) start += 1;
  return lines.slice(start).join("\n").trim();
}

function isErrorStatus(status: string, text: string): boolean {
  const upper = status.toUpperCase();
  if (upper === "ERROR" || upper === "FAILED" || upper === "CANCELLED" || upper === "CANCELED") return true;
  const exit = text.match(/^Command exited with code (\d+)/m);
  return Boolean(exit && exit[1] !== "0");
}

function isDoneStatus(status: string): boolean {
  const upper = status.toUpperCase();
  return !upper || upper === "DONE" || upper === "COMPLETED";
}

export function readAntigravityRecords(content: string): AntigravityRecord[] {
  const records: AntigravityRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as AntigravityRecord;
      if (parsed && typeof parsed === "object") records.push(parsed);
    } catch {
      /* partial line while the transcript is being written */
    }
  }
  return records;
}

/** Parses one Antigravity `transcript.jsonl` into the common MirrorMixCloud transcript shape. */
export function parseAntigravityJsonl(content: string, meta: AntigravityParseMeta): ParsedSession {
  const records = readAntigravityRecords(content);
  const cwd = meta.cwd ?? "";
  const messages: TranscriptMessage[] = [];
  const pendingSteps: TranscriptMessage[] = [];
  let firstUser = "";
  let model = "";
  let roundStart = "";
  let lastAt = "";
  let outputTokens = 0;
  let contextTokens: number | undefined;
  let index = 0;
  let sawFinalResponse = false;

  const closeRound = (endedAt: string) => {
    if (!roundStart) return;
    messages.push({
      id: `a-${index++}`,
      role: "turn",
      text: "",
      startedAt: roundStart,
      endedAt,
      ...(outputTokens ? { tokens: outputTokens } : {}),
    });
    for (const step of pendingSteps) {
      if (step.result?.status === "running") step.result = { ...step.result, status: "ok" };
    }
    pendingSteps.length = 0;
    roundStart = "";
    outputTokens = 0;
    sawFinalResponse = false;
  };

  for (const record of records) {
    const type = str(record.type).toUpperCase();
    const source = str(record.source).toUpperCase();
    const status = str(record.status);
    const at = str(record.created_at);
    if (at) lastAt = at;

    if (type === "USER_INPUT") {
      if (source && source !== "USER_EXPLICIT" && source !== "USER") continue;
      const text = cleanAntigravityUserText(str(record.content));
      if (!text) continue;
      if (roundStart && sawFinalResponse) closeRound(lastAt || at || meta.updatedAt);
      if (!firstUser) firstUser = text;
      if (!roundStart) roundStart = at || meta.updatedAt;
      sawFinalResponse = false;
      messages.push({ id: `a-${index++}`, role: "user", text });
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      if (!roundStart) roundStart = at || meta.updatedAt;
      const nextModel = str(record.model);
      if (nextModel) model = nextModel;
      outputTokens += num(record.output_tokens);
      if (typeof record.input_tokens === "number" || typeof record.cache_read_tokens === "number") {
        contextTokens = num(record.input_tokens) + num(record.cache_read_tokens);
      }

      const thinking = str(record.thinking).trim();
      if (thinking) {
        messages.push({ id: `a-${index++}`, role: "thinking", text: thinking });
      }

      const text = str(record.content).trim();
      if (text) {
        messages.push({ id: `a-${index++}`, role: "assistant", text });
      }

      const calls = Array.isArray(record.tool_calls) ? (record.tool_calls as AntigravityToolCall[]) : [];
      for (const call of calls) {
        const name = str(call?.name);
        if (!name) continue;
        const header = normalizeToolCall(name, decodeArgs(call.args), cwd);
        const step: TranscriptMessage = {
          id: `a-${index++}`,
          role: "step",
          tool: header.tool,
          text: header.text,
          ...(header.server ? { server: header.server } : {}),
          result: { status: "running", ...(header.todos ? { todos: header.todos } : {}) },
        };
        messages.push(step);
        pendingSteps.push(step);
      }

      if (calls.length === 0 && isDoneStatus(status) && pendingSteps.length === 0) {
        sawFinalResponse = true;
      } else {
        sawFinalResponse = false;
      }
      continue;
    }

    if (type === "GENERIC") {
      const cleaned = cleanToolOutput(str(record.content));
      const step = pendingSteps.shift();
      if (step) {
        const nextStatus: StepResult["status"] = isErrorStatus(status, cleaned) ? "error" : "ok";
        const base: StepResult = { ...(step.result ?? { status: nextStatus }), status: nextStatus };
        step.result = withLines(base, cleaned);
      }
      continue;
    }
  }

  const hasRunningTools = pendingSteps.some((step) => step.result?.status === "running");
  let open = false;
  if (roundStart) {
    if (meta.running === true) {
      open = true;
    } else if (meta.running === false) {
      closeRound(lastAt || meta.updatedAt);
    } else if (sawFinalResponse && !hasRunningTools) {
      closeRound(lastAt || meta.updatedAt);
    } else {
      open = true;
    }
  }

  if (open && roundStart) {
    messages.push({ id: "a-running", role: "turn", text: "", startedAt: roundStart });
  }

  const title = (meta.title || firstUser || meta.id).replace(/\s+/g, " ").trim();
  return {
    id: meta.id,
    cwd,
    title: clip(title, TITLE_LIMIT),
    updatedAt: lastAt && lastAt > meta.updatedAt ? lastAt : meta.updatedAt,
    messages,
    turnComplete: !open,
    ...(open && !hasRunningTools ? { idleSince: lastAt || meta.updatedAt } : {}),
    ...(open ? { openActivityAt: lastAt || meta.updatedAt } : {}),
    ...(model ? { model } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(meta.appOnly ? { antigravityAppOnly: true } : {}),
  };
}
