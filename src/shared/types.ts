export type ToolId = "claude" | "codex" | "cursor" | "deepseek" | "antigravity";

export type SessionStatus =
  | "idle"
  | "starting"
  | "running"
  | "occupied"
  | "exited"
  | "failed"
  | "create_failed";

export interface DiffLine {
  kind: "+" | "-" | " " | "…";
  /** Line number in the new file for "+" and " ", in the old file for "-". */
  no?: number;
  text: string;
}

export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

/**
 * Something the AI tool stopped to ask the person: allow a command or an edit, approve a plan, pick an answer.
 * The page shows it as a card and answers it by `options[].id`, in the terminal or the app window it came from.
 */
export interface ToolPrompt {
  /** Changes whenever the question does, so an answer meant for an earlier question is refused. */
  id: string;
  kind: "permission" | "question" | "plan" | "trust";
  /** The question as the tool words it: "Do you want to proceed?", "Allow this command?". */
  title: string;
  /** What it is about: the command, the file, the plan, shown under the title. */
  detail?: string;
  /** For a question: the short header above it (AskUserQuestion's chip), when there is one. */
  header?: string;
  options: Array<{ id: string; label: string; description?: string; tone?: "yes" | "no"; checked?: boolean }>;
  /** Several of the options may be picked; they are ticked, then sent together. `checked` is the terminal's tick. */
  multi?: boolean;
  /** An answer in the person's own words is taken too: the id of the row it is typed on, and what is on it so far. */
  text?: { id: string; value?: string };
  /** The questions asked together with this one, in order, and which already have an answer. */
  steps?: Array<{ label: string; done: boolean }>;
  /** The last page of several questions: `detail` lists the answers, to be sent or gone back over. */
  review?: boolean;
  /** Esc leaves it unanswered. Absent when Esc would mean something else ("Esc to resume"). */
  cancel?: boolean;
  /** Where it is answered: keys in MirrorMixCloud's own terminal, or a click in the app's window. */
  via: "terminal" | "window";
  /** Seen in the transcript only, with no way to answer from here yet: the card says where to answer. */
  readOnly?: boolean;
}

/** What the person answered on the card: one option, several with ticks, their own words, or a way out of it. */
export interface PromptAnswer {
  optionId?: string;
  optionIds?: string[];
  text?: string;
  /** cancel: leave it unanswered (Esc). back: from the review page to the question before it. */
  action?: "cancel" | "back";
}

/** What a tool call produced, shaped the way the terminal prints it under `⎿`. */
export interface StepResult {
  status: "running" | "ok" | "error";
  /** One line such as "Read 16 lines" that stands in for the output. */
  summary?: string;
  /** The first lines of the output; `more` counts the lines left out. */
  lines?: string[];
  more?: number;
  diff?: DiffLine[];
  todos?: TodoItem[];
}

/**
 * step: one tool call. `tool` is the name shown before the parentheses, `text` what goes inside them.
 * thinking: the model's visible reasoning.
 * turn: closes a round of work. `startedAt` / `endedAt` are ISO times, `tokens` the output tokens of the round.
 * A turn without `endedAt` is the round still running; it is always the last entry.
 */
export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant" | "step" | "thinking" | "turn";
  text: string;
  tool?: string;
  /** The MCP server a tool belongs to. */
  server?: string;
  result?: StepResult;
  startedAt?: string;
  endedAt?: string;
  tokens?: number;
  /** On a turn: closed because its last tool call went past its own time limit with no result and no other record. */
  stalled?: { tool: string; limitMs: number };
  /** On a step that asks the person (AskUserQuestion, ExitPlanMode): what it asks, while it waits for an answer. */
  ask?: { kind: "question" | "plan"; questions: Array<{ header?: string; question: string; options: Array<{ label: string; description?: string }>; multiSelect?: boolean }>; plan?: string };
}

export interface ParsedSession {
  id: string;
  cwd: string;
  title: string;
  updatedAt: string;
  messages: TranscriptMessage[];
  turnComplete: boolean;
  /** Set when a round was stopped by hand: how many messages the transcript held at the latest stop. */
  interruptedAt?: number;
  /**
   * An open round waiting on nothing (no tool still running): when it last did anything. A round quiet for long is
   * one whose process went away mid-request, and is treated as over (see settleAbandoned).
   */
  idleSince?: string;
  /** An open round, tools still running or not: when it last did anything. */
  openActivityAt?: string;
  /**
   * An open round whose unfinished tool calls all have a time limit of their own (a shell command's timeout, say):
   * the longest of them, and the step it belongs to. Past it with no record, the call is stuck (see settleAbandoned).
   */
  stallAfter?: { ms: number; tool: string };
  /** The model the session last used or was switched to, as the tool names it (`claude-opus-5-5`, `gpt-6.1-sol`). */
  model?: string;
  /** Codex's reasoning effort for that model (`low` … `xhigh`). */
  effort?: string;
  /**
   * DeepSeek Harness: the agent preset the session runs under. The desktop app sets one on every session it makes;
   * its one-shot command line only continues sessions without one.
   */
  agentPreset?: string;
  /**
   * Antigravity: true when the conversation belongs to the desktop app's own store (`~/.gemini/antigravity`),
   * which the `agy` CLI (`~/.gemini/antigravity-cli`) cannot continue.
   */
  antigravityAppOnly?: boolean;
  /** Claude Code: the context the last reply was given, in tokens; 0 once the session has been compacted since. */
  contextTokens?: number;
  /** Claude Code: when the last reply was written. Long quiet sessions are compacted before their cache expires. */
  lastReplyAt?: string;
  /**
   * Claude Code: when it closed a round it found cut off on resuming the session (its own "No response requested.",
   * model "<synthetic>"), if nothing has been said since. MirrorMixCloud then asks it to carry on.
   */
  cutOffAt?: string;
  /**
   * Claude Code, while a round is open: the requests it sent for the reply since the last one came, and when the
   * first went. Many over a long time with nothing back is a request stuck in timeouts and retries; MirrorMixCloud
   * then starts the CLI again and compacts the session (see `recoverStalledRequests` in supervisor.ts).
   */
  apiStall?: { since: string; attempts: number };
  /**
   * Claude Code: the sessions this one was started from by `/clear` or `/compact` rollover (`derived-from`).
   * Claude Code writes the new session into a new transcript that keeps the old title, so the list folds the two into one.
   */
  clearedFrom?: string[];
  /** Claude Code: timestamp of the latest local command output or compaction boundary, used to release auto-compact waits. */
  localCommandAt?: string;
}

export interface SessionSummary {
  tool: ToolId;
  id: string;
  title: string;
  updatedAt: string;
  /**
   * When the latest reply finished: the end of the session's last round. The list shows how long ago this was beside a
   * finished session (anything written after a reply, such as a message still queued, does not move it). Absent when
   * the tool's record has no rounds to read it from, or the last round has not ended; the list then shows `updatedAt`.
   */
  repliedAt?: string;
  status: SessionStatus;
  pinned: boolean;
  /** The latest reply has not finished. Shown as “运行中”. */
  working: boolean;
  /** The reply finished, and the AI tool still marks it unseen. Shown as a green dot. */
  unseen: boolean;
  /** The reply is waiting on the person: a permission, a plan or a question. Shown as “等你确认”. */
  asking?: boolean;
  /** Rounds of conversation started today (this PC's day), shown on the 工作台 card. Absent when there were none. */
  todayTurns?: number;
  /** Started from this page, so it can be deleted here. */
  deletable?: boolean;
}

export interface WorkspaceGroup {
  path: string;
  localId?: string;
  localMode?: import("./local").LocalSettings["mode"];
  projectName?: string;
  /** The 用户管理 user whose folder this workspace is in, when it is in one. Absent for the owner's own projects. */
  owner?: { slug: string; name: string };
  /**
   * Only in a 用户管理 user's own catalog: where this folder sits inside their folder, "" for their folder itself.
   * The page names the group by it, so the folder named after the user (their user id) is never shown to them.
   */
  memberPath?: string;

  /** The tool pins this project, or at least one of its conversations. */
  pinned?: boolean;
  /** Shown instead of the folder name, for groups that are not a folder in the tool's own list. */
  label?: string;
  missing: boolean;
  sessions: SessionSummary[];
}

export interface ToolBins {
  claudeExe: string;
  nodeExe: string;
  codexJs: string;
  /** Native desktop/standalone installs expose codex.exe instead of an npm JavaScript shim. */
  codexExe?: string;
  codexArgs?: string[];
  /** Present when the Cursor agent CLI is installed. */
  cursorNode?: string;
  cursorJs?: string;
}

export interface ScheduleJob {
  tool: ToolId;
  id: string;
  name: string;
  kind: string;
  status: string;
  cadence: string;
  prompt: string;
  location: string;
  updatedAt: string;
}

export interface LaunchRequest {
  file: string;
  args: string[];
  cwd: string;
}

/** One WeChat account bound to an address. An address can have several. */
export interface WechatAccount {
  /**
   * The forwarding server's own id for it, named to unlink just this one. Missing when that server still keeps a single
   * account per address: binding another there replaces it.
   */
  id?: string;
  nickname: string;
  avatarUrl?: string;
  boundAt?: number;
}

/** The WeChat accounts bound to an address. Beside `accounts`, the fields describe the one bound last. */
export interface WechatBinding {
  bound: boolean;
  nickname: string;
  avatarUrl?: string;
  boundAt?: number;
  /** All of them, the first bound first. */
  accounts: WechatAccount[];
  /** False when the server the address is on cannot bind WeChat: the page offers nothing then. */
  available?: boolean;
}
