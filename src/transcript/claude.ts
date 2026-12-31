import type { ParsedSession, TodoItem, TranscriptMessage } from "../shared/types";
import { planOf, todosOf, toolHeader, toolResult } from "./claudeTools";

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  tool_use_id?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

function titleFrom(text: string, fallback: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return fallback;
  return Array.from(flat).slice(0, 42).join("");
}

const PEER_MESSAGE = /^Another Claude session sent a message:\r?\n/;

/**
 * Claude Code wraps slash commands and plugin skills in XML tags:
 * `<command-message>…</command-message>\n<command-name>/skill</command-name>\n<command-args>…</command-args>`.
 * Unwrap them back to what the person actually typed (`/skill …`) so the chat shows clean text and pending echo
 * matching does not leave a duplicate "等待送达" bubble.
 */
function unwrapSlashCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.includes("<command-name>")) return null;
  const rawName = trimmed.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]?.trim();
  if (!rawName) return null;
  const stripped = trimmed
    .replace(/<command-(?:message|name|args)>[\s\S]*?<\/command-(?:message|name|args)>/g, "")
    .trim();
  if (stripped) return null;
  const name = rawName.startsWith("/") ? rawName : `/${rawName}`;
  const args = trimmed.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? "";
  return args ? `${name} ${args}` : name;
}

function ownWords(text: string): string {
  const peer = text.match(/^Another Claude session sent a message:\r?\n([\s\S]*?)\r?\n\r?\nThis came from another Claude session\b/);
  const raw = (peer?.[1] ?? text).trim();
  return unwrapSlashCommand(raw) ?? raw;
}

/**
 * Claude Code's notice that a background task finished. It wakes the AI up, but it is not something the person
 * said: a round only runs if the AI answers it.
 */
function isTaskNotification(text: string): boolean {
  return /^\s*<task-notification>/.test(text);
}

/** How long an open round may go without any record, with no tool still running, before it counts as abandoned. */
export const ABANDONED_MS = 10 * 60_000;

/** Slack past a tool's own limit: Claude Code writes the result a moment after the command stops. */
export const STALL_GRACE_MS = 60_000;
/** Claude Code's own Bash and PowerShell timeouts: 2 minutes unless the call asks for more, 10 at most. */
const SHELL_DEFAULT_MS = 120_000;
const SHELL_MAX_MS = 600_000;
/** Reading, editing, searching, fetching, MCP calls: they answer within minutes. */
const OTHER_TOOL_MS = 10 * 60_000;

/**
 * What a call that waits on the person asks: AskUserQuestion's questions with their choices, or the plan
 * ExitPlanMode wants approved. Kept on the step until the answer comes back.
 */
export function askOf(name: string, input: unknown): Pick<TranscriptMessage, "ask"> {
  const args = (input ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (name === "AskUserQuestion" && Array.isArray(args.questions)) {
    const questions = (args.questions as Array<Record<string, unknown>>)
      .filter((item) => item && typeof item === "object" && text(item.question))
      .map((item) => ({
        ...(text(item.header) ? { header: text(item.header) } : {}),
        question: text(item.question),
        options: (Array.isArray(item.options) ? (item.options as Array<Record<string, unknown>>) : [])
          .filter((option) => option && text(option.label))
          .map((option) => ({ label: text(option.label), ...(text(option.description) ? { description: text(option.description) } : {}) })),
        ...(item.multiSelect === true ? { multiSelect: true } : {}),
      }));
    return questions.length ? { ask: { kind: "question", questions } } : {};
  }
  if (name === "ExitPlanMode") return { ask: { kind: "plan", questions: [], ...(text(args.plan) ? { plan: text(args.plan) } : {}) } };
  return {};
}

/**
 * How long a call can take by its own rules before it has to answer, or null when nothing bounds it: a sub-agent
 * works as long as its task needs, and a question waits on the person.
 */
export function callLimitMs(name: string, input: unknown): number | null {
  const args = (input ?? {}) as { timeout?: unknown; run_in_background?: unknown };
  if (name === "Bash" || name === "PowerShell") {
    // A background command answers at once; it is the task list that follows it.
    if (args.run_in_background === true) return 0;
    const asked = typeof args.timeout === "number" && args.timeout > 0 ? args.timeout : SHELL_DEFAULT_MS;
    return Math.min(asked, SHELL_MAX_MS);
  }
  if (name === "Agent" || name === "Task" || name === "AskUserQuestion" || name === "ExitPlanMode" || /__(start_session|hand_off_to_session)$/.test(name)) return null;
  return OTHER_TOOL_MS;
}

/**
 * A round whose Claude Code went away mid-request (the process was stopped, MirrorMixCloud restarted under it) never
 * gets an end in the transcript. Replies stream records as they come and a running tool keeps its call open, so a
 * round with neither for this long is over. Applied on each read, since parsed transcripts are cached by file time.
 */
export function settleAbandoned(parsed: ParsedSession, now = Date.now()): ParsedSession {
  if (parsed.turnComplete) return parsed;
  if (!parsed.idleSince) return settleStalled(parsed, now);
  const since = Date.parse(parsed.idleSince);
  if (!Number.isFinite(since) || now - since < ABANDONED_MS) return parsed;
  return {
    ...parsed,
    turnComplete: true,
    messages: parsed.messages.map((message) =>
      message.role === "turn" && !message.endedAt ? { ...message, endedAt: parsed.idleSince } : message,
    ),
  };
}

/**
 * A round whose tool calls are past their own time limit with no result and no other record: the call is stuck (or
 * its process went away). Over, its unfinished calls marked, the turn flagged so the page can say the next message
 * carries on.
 */
function settleStalled(parsed: ParsedSession, now: number): ParsedSession {
  const last = parsed.openActivityAt ? Date.parse(parsed.openActivityAt) : NaN;
  const limit = parsed.stallAfter;
  if (!limit || !Number.isFinite(last) || now - last < limit.ms + STALL_GRACE_MS) return parsed;
  return {
    ...parsed,
    turnComplete: true,
    messages: parsed.messages.map((message) => {
      if (message.role === "turn" && !message.endedAt) return { ...message, endedAt: parsed.openActivityAt, stalled: { tool: limit.tool, limitMs: limit.ms } };
      if (message.role === "step" && message.result?.status === "running") return { ...message, result: { status: "error" as const, summary: "超时没有结果" } };
      return message;
    }),
  };
}

/**
 * A round left open by a Claude Code that is no longer there. When MirrorMixCloud starts a session's Claude Code again
 * (after a restart of its own, say), whatever the old process was doing went with it: the new one does not carry on
 * an earlier round, not even a tool call that never got its result. So a round whose last record is older than the
 * process now running the session is over, and its unfinished tool calls were interrupted.
 */
export function settleBeforeProcess(parsed: ParsedSession, processStartedAt: number): ParsedSession {
  if (parsed.turnComplete || !parsed.openActivityAt) return parsed;
  const last = Date.parse(parsed.openActivityAt);
  // A little slack: the process starting and the transcript's clock are not the same instant.
  if (!Number.isFinite(last) || last > processStartedAt - 1_000) return parsed;
  return {
    ...parsed,
    turnComplete: true,
    messages: parsed.messages.map((message) => {
      if (message.role === "turn" && !message.endedAt) return { ...message, endedAt: parsed.openActivityAt };
      if (message.role === "step" && message.result?.status === "running") return { ...message, result: { status: "error" as const, summary: "Interrupted" } };
      return message;
    }),
  };
}

/** A slash command run in the client itself (`/model`, `/clear`): its output, with no AI reply to wait for. */
function isLocalCommandOutput(text: string): boolean {
  return /^<local-command-(stdout|stderr)>/.test(text.trim());
}

/** `/model sonnet` answers "Set model to claude-sonnet-5" (sometimes with terminal colour codes around the name). */
function switchedModel(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;]*m/g, "");
  const found = plain.match(/Set model to\s+([^\s<(]+)/);
  return found?.[1]?.trim() ?? "";
}

/** What Claude Code writes in place of a reply when the person stops a round ("...by user" or "...for tool use"). */
/** The reply Claude Code writes itself to close a round it finds cut off when the session is resumed. */
function isResumeFiller(message: { model?: unknown; content?: unknown } | undefined): boolean {
  if (message?.model !== "<synthetic>") return false;
  const text = blocksOf(message.content).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
  return (typeof message.content === "string" ? message.content : text).trim() === "No response requested.";
}

function isInterruptMarker(text: string): boolean {
  return /^\[Request interrupted by user[^\]]*\]$/.test(text.trim());
}

function blocksOf(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is ContentBlock => typeof block === "object" && block !== null);
}

function userText(content: unknown): { text: string; toolOnly: boolean; hasToolResult: boolean } {
  if (typeof content === "string") {
    const text = ownWords(content);
    return { text, toolOnly: false, hasToolResult: false };
  }
  if (!Array.isArray(content)) return { text: "", toolOnly: false, hasToolResult: false };
  const blocks = blocksOf(content);
  const text = ownWords(
    blocks
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join(""),
  );
  const hasToolResult = blocks.some((block) => block.type === "tool_result");
  const toolOnly = blocks.length > 0 && blocks.every((block) => block.type === "tool_result");
  return { text, toolOnly, hasToolResult };
}

/** One round of work, from a person's message to the AI's last record before the next one. */
interface Round {
  startedAt: string;
  endedAt: string;
  /** Claude writes one record per content block and repeats the message usage on each, so count by message id. */
  outputById: Map<string, number>;
}

function roundTokens(round: Round): number {
  let total = 0;
  for (const count of round.outputById.values()) total += count;
  return total;
}

/** A tool call waiting for its result. */
interface OpenCall {
  at: number;
  name: string;
  input: unknown;
  todos?: TodoItem[];
}

type LastRecord = "human" | "assistant_text" | "tool_only" | "interrupted" | "local_command" | "none";

/** Everything reading a transcript carries from one record to the next. */
interface ReadState {
  cwd: string;
  /** The name of the folder under `~/.claude/projects` the transcript is kept in, lower-cased; "" when not known. */
  home: string;
  /** Whether `cwd` is a folder Claude Code would keep the transcript under `home` for. */
  anchored: boolean;
  customTitle: string;
  clearedFrom: string[];
  messages: TranscriptMessage[];
  last: LastRecord;
  interruptedAt: number | undefined;
  /** The latest record of the conversation itself (not bookkeeping such as costs or titles). */
  lastActivity: string;
  /** The context the last reply was given (input, cache reads and writes), and when that reply came. */
  contextTokens: number | undefined;
  lastReplyAt: string;
  cutOffAt: string;
  localCommandAt: string;
  /**
   * Requests Claude Code sent for the main thread (`api-request` records) since the last reply came, and when the
   * first of them went. Several with no reply between them is a request the API keeps failing to answer.
   */
  apiAttempts: number;
  apiAttemptSince: string;
  sawHuman: boolean;
  index: number;
  stream: string;
  round: Round | null;
  calls: Map<string, OpenCall>;
  plan: TodoItem[] | undefined;
  model: string;
}

/** The name Claude Code gives a folder's transcripts directory, as `encodeClaudeProject` does for a resolved path. */
function projectName(cwd: string): string {
  return cwd.replace(/[\\/]+$/, "").replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
}

function freshState(home = ""): ReadState {
  return {
    cwd: "",
    home: home.toLowerCase(),
    anchored: false,
    customTitle: "",
    clearedFrom: [],
    messages: [],
    last: "none",
    interruptedAt: undefined,
    lastActivity: "",
    contextTokens: undefined,
    lastReplyAt: "",
    cutOffAt: "",
    localCommandAt: "",
    apiAttempts: 0,
    apiAttemptSince: "",
    sawHuman: false,
    index: 0,
    stream: "",
    round: null,
    calls: new Map(),
    plan: undefined,
    model: "",
  };
}

/** A copy to read on from without touching this one. Message objects are shared: they are replaced, never changed. */
function copyState(state: ReadState): ReadState {
  return {
    ...state,
    clearedFrom: [...state.clearedFrom],
    messages: state.messages.slice(),
    calls: new Map(state.calls),
    round: state.round ? { ...state.round, outputById: new Map(state.round.outputById) } : null,
  };
}

/**
 * A tool call that never got its result stops spinning. The step is replaced rather than changed in place, because a
 * session handed out by an earlier read still holds the old object and must not change under whoever has it.
 */
function interruptCall(messages: TranscriptMessage[], at: number): void {
  const step = messages[at];
  if (step?.result?.status !== "running") return;
  const { ask: _unanswered, ...rest } = step;
  messages[at] = { ...rest, result: { status: "error", summary: "Interrupted" } };
}

/**
 * Reads a Claude Code transcript as it grows. Claude Code only ever appends whole records, so what has been read
 * stays read. A long session's file passes a hundred megabytes; parsing one whole took over half a second, and it was
 * parsed whole on every poll while a reply was being written (each write changes the file), which starved the
 * server: sends waited, the live view fell behind.
 */
export interface ClaudeTranscriptReader {
  /** Reads the records in `content`, which starts at the beginning of a record and ends at the end of one. */
  feed(content: string): void;
  /** A reader that carries on from this one without changing it: for a last record whose newline is not written yet. */
  fork(): ClaudeTranscriptReader;
  /** The session as read so far, without changing the reader. */
  result(updatedAt: string): ParsedSession | null;
}

function readerOver(fileName: string, state: ReadState): ClaudeTranscriptReader {
  return {
    feed: (content) => readRecords(state, fileName, content),
    fork: () => readerOver(fileName, copyState(state)),
    result: (updatedAt) => finishRead(state, fileName, updatedAt),
  };
}

/** `projectDir` is the name of the folder the transcript sits in, which tells the session's folder from a `cd`. */
export function claudeTranscriptReader(fileName: string, projectDir = ""): ClaudeTranscriptReader {
  return readerOver(fileName, freshState(projectDir));
}

export function parseClaudeJsonl(fileName: string, content: string, updatedAt: string, projectDir = ""): ParsedSession | null {
  const reader = claudeTranscriptReader(fileName, projectDir);
  reader.feed(content);
  return reader.result(updatedAt);
}

function readRecords(state: ReadState, fileName: string, content: string): void {
  let { cwd, anchored, customTitle, last, interruptedAt, lastActivity, contextTokens, lastReplyAt, cutOffAt, localCommandAt, sawHuman, index, stream, round, plan, model } = state;
  const { clearedFrom, messages, calls } = state;

  const closeRound = () => {
    if (round) {
      messages.push({
        id: `c-${index++}`,
        role: "turn",
        text: "",
        startedAt: round.startedAt,
        endedAt: round.endedAt,
        tokens: roundTokens(round),
      });
    }
    // Calls that never got a result (the round was interrupted) stop spinning.
    for (const call of calls.values()) interruptCall(messages, call.at);
    calls.clear();
    round = null;
  };

  for (const line of content.split(/\n/)) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    // The folder the session is in now, not the one it began in: a desktop-app session can move to another folder
    // mid-way, and a fork copies its parent's records (with the parent's folder) ahead of its own. Claude Code keeps
    // the transcript under the latest folder and resumes it there, and grouping by a first folder that has since been
    // renamed or deleted dropped the session from the list. A sub-agent's record may name its own worktree, so only
    // the main thread counts.
    //
    // But a `cd` in the session's own shell also changes the folder its records name, while the transcript stays
    // where it is: a session that had moved into `HVAC/Service` showed only that folder in the file browser and was
    // resumed there, under another transcripts directory. So once a record names a folder whose transcripts
    // directory is the one this file is in (`home`), only such folders count; until then, and when the directory is
    // not known, the latest one stands as before.
    if (typeof record.cwd === "string" && record.cwd && record.isSidechain !== true) {
      const fits = !!state.home && projectName(record.cwd) === state.home;
      if (fits || !anchored) cwd = record.cwd;
      if (fits) anchored = true;
    }
    if (record.type === "custom-title" && typeof record.customTitle === "string" && record.customTitle.trim()) {
      customTitle = record.customTitle.trim();
    }
    // `/clear` (or a cross-file `/compact` rollover) starts a new transcript that names the one it replaced.
    // Resuming writes the same record with `via: "resume"` naming the session itself; only cross-file clear/compact links two transcripts.
    if (record.type === "derived-from" && Array.isArray(record.sessions)) {
      const selfId = fileName.replace(/\.jsonl$/i, "").toLowerCase();
      for (const source of record.sessions as Array<{ id?: unknown; via?: unknown }>) {
        if ((source?.via !== "clear" && source?.via !== "compact") || typeof source.id !== "string") continue;
        const prior = source.id.toLowerCase();
        if (prior !== selfId && !clearedFrom.includes(prior)) clearedFrom.push(prior);
      }
    }
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : "";
    // Sub-agent records belong to their own transcript; only the call that started them shows here.
    const sidechain = record.isSidechain === true;
    // Each try at the main thread's next reply, a retry after a timeout included. Requests of its own (a title, a
    // compaction) carry another querySource and say nothing about whether the conversation is answered.
    if (record.type === "api-request" && !sidechain) {
      if (record.querySource === undefined || record.querySource === "repl_main_thread") {
        if (!state.apiAttempts) state.apiAttemptSince = timestamp;
        state.apiAttempts += 1;
      }
      continue;
    }
    if (record.type === "assistant" && !sidechain) state.apiAttempts = 0;
    // Claude Code 2.1 writes local slash-command output (`/compact`, `/clear`, `/model`…) and compaction boundaries as `type: "system"`.
    if (record.type === "system" && !sidechain) {
      if (record.subtype === "local_command") {
        const text = typeof record.content === "string" ? record.content : "";
        if (text) model = switchedModel(text) || model;
        if (timestamp) {
          lastActivity = timestamp;
          localCommandAt = timestamp;
          if (round) round.endedAt = timestamp;
        }
        closeRound();
        last = "local_command";
        state.apiAttempts = 0;
        continue;
      }
      if (record.subtype === "compact_boundary") {
        contextTokens = 0;
        cutOffAt = "";
        if (timestamp) {
          lastActivity = timestamp;
          localCommandAt = timestamp;
          if (round) round.endedAt = timestamp;
        }
        if (calls.size === 0) {
          closeRound();
          last = "local_command";
        }
        continue;
      }
    }
    // When the context fills up, Claude Code writes its own long summary as a user message. Nobody typed it.
    if (record.isCompactSummary === true) {
      // The context it replaces is gone; the next reply says how big the new one is.
      contextTokens = 0;
      cutOffAt = "";
      if (timestamp) {
        lastActivity = timestamp;
        localCommandAt = timestamp;
        if (round) round.endedAt = timestamp;
      }
      if (calls.size === 0) {
        closeRound();
        last = "local_command";
      }
      continue;
    }
    const message = record.message as { id?: string; role?: string; content?: unknown; usage?: { output_tokens?: number } } | undefined;
    if (record.type === "user" && message?.role === "user" && !sidechain) {
      const extracted = userText(message.content);
      for (const block of blocksOf(message.content)) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        calls.delete(block.tool_use_id);
        let result = toolResult(call.name, call.input, block as Record<string, unknown>, record.toolUseResult, cwd);
        // The terminal shows the list itself under a todo update, not the tool's acknowledgement.
        if (call.todos && result.status === "ok") result = { status: "ok", todos: call.todos };
        // Answered: what it asked is in the result now.
        const { ask: _answered, ...step } = messages[call.at];
        messages[call.at] = { ...step, result };
      }
      // Claude Code's own notes ("the command below was run directly…") are not something the person said.
      // A message sent from MirrorMixCloud arrives through Claude's inbox and is stored as a meta record too, but it is the
      // person's own words and starts a round; only skip the meta records nobody typed.
      const rawText = typeof message.content === "string"
        ? message.content
        : blocksOf(message.content).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
      if (record.isMeta === true && !extracted.hasToolResult && !PEER_MESSAGE.test(rawText)) continue;
      if (!extracted.hasToolResult && isTaskNotification(rawText)) continue;
      if (timestamp) lastActivity = timestamp;
      if (extracted.text && isLocalCommandOutput(extracted.text)) {
        model = switchedModel(extracted.text) || model;
        // The command finished in the client; nothing is running and no reply is coming.
        if (timestamp) localCommandAt = timestamp;
        if (round && timestamp) round.endedAt = timestamp;
        closeRound();
        last = "local_command";
        state.apiAttempts = 0;
        continue;
      }
      if (extracted.text && isInterruptMarker(extracted.text)) {
        // Stopping a round is not something the person said. It ends the round, and the session can take input again.
        if (round && timestamp) round.endedAt = timestamp;
        closeRound();
        last = "interrupted";
        interruptedAt = messages.length;
        state.apiAttempts = 0;
      } else if (extracted.text) {
        // A message typed while the AI is mid-round rides along with tool results; it does not start a new round.
        if (!extracted.hasToolResult) {
          closeRound();
          if (timestamp) round = { startedAt: timestamp, endedAt: timestamp, outputById: new Map() };
        }
        messages.push({ id: `c-${index++}`, role: "user", text: extracted.text });
        last = "human";
        sawHuman = true;
        cutOffAt = "";
      } else if (extracted.toolOnly) {
        last = "tool_only";
      }
      if (round && timestamp) round.endedAt = timestamp;
    }
    if (record.type === "stream_event") {
      const event = (record.event ?? record) as { type?: string; delta?: { type?: string; text?: string } };
      const delta = event.delta ?? (record.delta as { type?: string; text?: string } | undefined);
      if (event.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
        stream += delta.text;
      }
    }
    if (record.type === "assistant" && !sidechain) {
      stream = "";
      if (timestamp) lastActivity = timestamp;
      // Resuming a session whose last round was cut off (its process killed mid-round), Claude Code closes that round
      // with a reply of its own. Nobody wrote it and it says nothing; the round is over, and it was not finished.
      if (isResumeFiller(message)) {
        if (round && timestamp) round.endedAt = timestamp;
        closeRound();
        last = "assistant_text";
        cutOffAt = timestamp || cutOffAt;
        continue;
      }
      cutOffAt = "";
      const usage = (message as { usage?: Record<string, unknown> } | undefined)?.usage;
      if (usage && typeof usage.input_tokens === "number") {
        const count = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
        contextTokens = count("input_tokens") + count("cache_read_input_tokens") + count("cache_creation_input_tokens");
        if (timestamp) lastReplyAt = timestamp;
      }
      // Error notices Claude Code writes itself carry "<synthetic>" in place of a model.
      const used = (message as { model?: unknown } | undefined)?.model;
      if (typeof used === "string" && used && !used.startsWith("<")) model = used;
      const blocks = blocksOf(message?.content);
      let hasText = false;
      let hasTool = false;
      let text = "";
      const flushText = () => {
        if (!text.trim()) return;
        messages.push({ id: `c-${index++}`, role: "assistant", text });
        hasText = true;
        text = "";
      };
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string") {
          text += block.text;
        } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          flushText();
          messages.push({ id: `c-${index++}`, role: "thinking", text: block.thinking });
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          flushText();
          hasTool = true;
          const header = toolHeader(block.name, block.input, cwd);
          const call: OpenCall = { at: messages.length, name: block.name, input: block.input };
          if (block.name === "TodoWrite") call.todos = todosOf(block.input);
          if (/^mcp__.+__update_plan$/.test(block.name)) {
            plan = planOf(block.input, plan);
            call.todos = plan;
          }
          messages.push({
            id: `c-${index++}`,
            role: "step",
            tool: header.tool,
            ...(header.server ? { server: header.server } : {}),
            text: header.text,
            result: { status: "running" },
            ...askOf(block.name, block.input),
          });
          if (block.id) calls.set(block.id, call);
        }
      }
      flushText();
      if (hasText) last = "assistant_text";
      else if (hasTool) last = "tool_only";
      if (round) {
        if (timestamp) round.endedAt = timestamp;
        const output = message?.usage?.output_tokens;
        if (typeof output === "number" && message?.id) {
          round.outputById.set(message.id, Math.max(round.outputById.get(message.id) ?? 0, output));
        }
      }
    }
  }

  Object.assign(state, { cwd, anchored, customTitle, last, interruptedAt, lastActivity, contextTokens, lastReplyAt, cutOffAt, localCommandAt, sawHuman, index, stream, round, plan, model });
}

/**
 * The session as read so far. It works on copies: closing a round that is still open, or adding the reply being
 * streamed, describes this moment only, and the reader carries on from where the records left it.
 */
function finishRead(state: ReadState, fileName: string, updatedAt: string): ParsedSession | null {
  const { cwd, customTitle, clearedFrom, calls, interruptedAt, lastActivity, contextTokens, lastReplyAt, cutOffAt, localCommandAt, sawHuman, index, stream, model } = state;
  const messages = state.messages.slice();
  let last = state.last;
  if (stream.trim()) {
    messages.push({ id: "c-stream", role: "assistant", text: stream });
    if (sawHuman) last = "tool_only";
  }

  if (!cwd) return null;
  const firstUser =
    messages.find((message) => message.role === "user" && !/^\s*(?:<command-name>|\/(?:clear|compact|login|model|status|help)\s*$)/i.test(message.text))?.text ??
    messages.find((message) => message.role === "user")?.text ??
    "";
  const id = fileName.replace(/\.jsonl$/i, "");
  const turnComplete = !sawHuman || last === "assistant_text" || last === "interrupted" || last === "local_command";
  // Waiting on nothing: every tool call has its result, yet no reply has come.
  const idleSince = !turnComplete && calls.size === 0 && lastActivity ? lastActivity : undefined;
  const openActivityAt = !turnComplete && lastActivity ? lastActivity : undefined;
  let stallAfter: { ms: number; tool: string } | undefined;
  if (!turnComplete && calls.size) {
    for (const call of calls.values()) {
      const ms = callLimitMs(call.name, call.input);
      if (ms === null) {
        stallAfter = undefined;
        break;
      }
      if (!stallAfter || ms >= stallAfter.ms) stallAfter = { ms, tool: messages[call.at]?.tool ?? call.name };
    }
  }
  const open = state.round;
  if (open && turnComplete) {
    // The round ends here, exactly as reading would close it, without closing the reader's own.
    messages.push({ id: `c-${index}`, role: "turn", text: "", startedAt: open.startedAt, endedAt: open.endedAt, tokens: roundTokens(open) });
    for (const call of calls.values()) interruptCall(messages, call.at);
  } else if (open) {
    messages.push({ id: "c-running", role: "turn", text: "", startedAt: open.startedAt, tokens: roundTokens(open) });
  }
  return {
    id,
    cwd,
    title: customTitle || titleFrom(firstUser, id),
    updatedAt,
    messages,
    turnComplete,
    ...(interruptedAt === undefined ? {} : { interruptedAt }),
    ...(idleSince ? { idleSince } : {}),
    ...(openActivityAt ? { openActivityAt } : {}),
    ...(stallAfter ? { stallAfter } : {}),
    ...(model ? { model } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(lastReplyAt ? { lastReplyAt } : {}),
    ...(cutOffAt ? { cutOffAt } : {}),
    ...(!turnComplete && state.apiAttempts && state.apiAttemptSince ? { apiStall: { since: state.apiAttemptSince, attempts: state.apiAttempts } } : {}),
    ...(clearedFrom.length ? { clearedFrom: [...clearedFrom] } : {}),
    ...(localCommandAt ? { localCommandAt } : {}),
  };
}
