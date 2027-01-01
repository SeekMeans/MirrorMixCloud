import { createHash, randomUUID } from "node:crypto";
import type { ModelChoice } from "./antigravityModels";
import { countToday, startOfToday, type TodayStats } from "../catalog/todayStats";
import { isCodexHistoryReference } from "../catalog/codexSqliteHistory";
import { appendFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { cursorChatMeta, readCursorQueue } from "../catalog/cursor";
import type { ToolQuota } from "../catalog/quotas";
import { findClaudeSuccessor, indexSessions, listClaudeSessionFiles, listCodexSessionFiles, readCatalog, readSession, resolveClaudeLineage, type Catalog, type CatalogRoots, type StoredSession } from "../catalog/readCatalog";
import { readSchedules } from "../schedule/readSchedules";
import type { LaunchRequest, ParsedSession, PromptAnswer, ScheduleJob, SessionStatus, ToolBins, ToolId, ToolPrompt, TranscriptMessage } from "../shared/types";
import { readScreenPrompt, screenAnswerKeys } from "../transcript/screenPrompt";
import { TERMINAL_KEYS, type TerminalKey } from "../shared/terminalKeys";
import { settleBeforeProcess } from "../transcript/claude";
import { createScreenMirror, type ScreenMirror } from "../transcript/mirror";
import { asksForCodexUpdate, asksForLogin, asksForTrust, messageInBox, promptDraft, screenBusy, trustKeys } from "../transcript/screen";
import { AUTO_COMPACT_NOTE, compactBeforeSendDue, compactionOver, inputBoxEmpty, isAutoCompactCommand } from "./autoCompact";
import { answerOnScreen } from "./promptAnswer";
import { isOccupied, type ProcessInfo } from "./occupancy";
import { desktopAppPids } from "../settings/toolSettings";
import type { DeepseekRun, DeepseekRunResult } from "./deepseekAgent";
import { DeepseekAppError, type DeepseekApp } from "./deepseekApp";
import type { AntigravityRun, AntigravityRunResult } from "./antigravityAgent";
import { antigravitySessionFile, deepseekSessionFile } from "../catalog/readCatalog";
import { appendDesktopStream, type WindowPrompt } from "./desktopComposer";
import { injectClaudeInbox, type ClaudeInbox } from "./claudeInbox";
import { CodexDaemonElevationError } from "./codexQueue";
import { cleanSessionName } from "../settings/sessionNames";
import { codexConfigFix, encodeClaudeProject, exitNote, launchSpec, samePath } from "./launch";
import { createMessageLog } from "../server/messageLog";

/** The latest call in the open round that waits on the person and has no answer yet. */
export function pendingAsk(messages: TranscriptMessage[]): NonNullable<TranscriptMessage["ask"]> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") return undefined;
    if (message.role === "step" && message.ask && message.result?.status === "running") return message.ask;
  }
  return undefined;
}

const promptId = (parts: string[]) => createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 12);
const YES_LABEL = /^(?:allow|always allow|approve|accept|run|yes|proceed|continue|keep planning|trust|允许|始终允许|总是允许|批准|接受|运行|是|继续|信任)/i;
const NO_LABEL = /^(?:deny|reject|decline|don.?t allow|do not allow|skip|no\b|拒绝|跳过|否|不允许|不同意)/i;
const toneOf = (label: string) => (NO_LABEL.test(label) ? { tone: "no" as const } : YES_LABEL.test(label) ? { tone: "yes" as const } : {});

/** A question read off an app window, worded with the transcript's own question when it has one. */
export function promptFromWindow(seen: WindowPrompt, ask?: NonNullable<TranscriptMessage["ask"]>): ToolPrompt {
  const kind: ToolPrompt["kind"] = ask?.kind === "plan" ? "plan" : ask?.kind === "question" ? "question" : "permission";
  const title = seen.title || (kind === "plan" ? "要按这个计划开始吗？" : "需要你确认");
  const detail = seen.detail || (kind === "plan" ? (ask?.plan ?? "") : "");
  return {
    id: promptId(["window", title, detail, ...seen.buttons]),
    kind,
    title,
    ...(detail ? { detail } : {}),
    options: seen.buttons.map((label) => ({ id: label, label, ...toneOf(label) })),
    via: "window",
  };
}

/**
 * A question only the transcript shows. Its choices are clicked by name in the app window when the session is
 * followed there; a plan, or a question of several parts, is answered in the tool itself.
 */
export function promptFromAsk(ask: NonNullable<TranscriptMessage["ask"]>, inWindow: boolean): ToolPrompt {
  if (ask.kind === "plan") {
    return { id: promptId(["plan", ask.plan ?? ""]), kind: "plan", title: "要按这个计划开始吗？", ...(ask.plan ? { detail: ask.plan } : {}), options: [], via: "window", readOnly: true };
  }
  const first = ask.questions[0];
  const many = ask.questions.length;
  const options = first.options.map((option) => ({ id: option.label, label: option.label, ...(option.description ? { description: option.description } : {}) }));
  return {
    id: promptId(["question", ...ask.questions.map((item) => item.question), ...options.map((item) => item.label)]),
    kind: "question",
    title: first.question,
    ...(first.header || many > 1 ? { header: [first.header, many > 1 ? `第 1 / ${many} 题` : ""].filter(Boolean).join(" · ") } : {}),
    options,
    via: "window",
    ...(!inWindow || many > 1 || first.multiSelect ? { readOnly: true } : {}),
  };
}

/** What the session row is allowed to say. A reply that has not finished is "running"; occupancy is not part of that. */
export function shownActivity(
  session: { working: boolean; unseen: boolean },
  pending: boolean,
  streaming: boolean,
): { working: boolean; unseen: boolean } {
  const working = pending || streaming || session.working;
  return { working, unseen: working ? false : session.unseen };
}

export interface PtyLike {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (code: number) => void): void;
}

export type SpawnFn = (spec: LaunchRequest & { cols: number; rows: number }) => PtyLike;

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

export interface SessionView {
  id: string;
  tool: ToolId;
  title: string;
  workspacePath: string;
  status: SessionStatus;
  sendEnabled: boolean;
  queueError?: string;
  attached: "process" | "claude" | "desktop";
  /** The desktop app could not take a message, so MirrorMixCloud resumed the session in its own Claude Code. */
  takenOver?: boolean;
  /** The terminal is asking whether to trust the folder; it takes no message until that is answered. */
  question?: "trust";
  /** The tool is waiting on the person: allow a command, approve a plan, pick an answer. Answered by `answerPrompt`. */
  prompt?: ToolPrompt;
  /** What the process printed before it stopped, when it stopped almost at once. */
  exitNote?: string;
  /** Visible CLI prompt when the terminal is waiting for a choice, not a model reply. */
  inputPrompt?: string;
  readOnlyReason?: string;
  /** The model the session is on, as the tool names it. */
  model?: string;
  /** Codex's reasoning effort. */
  effort?: string;
  /** Current conversation context size, in tokens, as reported by the tool's latest turn. */
  contextTokens?: number;
  /** A message `/model <name>` reaches the tool's own command line, so the page can switch the model. */
  modelSwitch?: boolean;
  /** Created from the MirrorMixCloud page, so the page may delete it. Sessions the tools made themselves are theirs. */
  deletable?: boolean;
  messages: TranscriptMessage[];
}

interface Runtime {
  id: string;
  tool: ToolId;
  cwd: string;
  title: string;
  status: SessionStatus;
  /** When MirrorMixCloud created this session, including one that has yet to write a transcript. */
  createdAt?: string;
  pty?: PtyLike;
  /** When the process now in `pty` started: a round the transcript left open before then is over. */
  ptyStartedAt?: number;
  /**
   * Since when Claude Code's screen has shown its spinner without the transcript having an open round: a request
   * the API is slow to answer (a long context after its cache expired) writes nothing for many minutes.
   */
  cliBusySince?: string;
  /** The last reply after which MirrorMixCloud compacted this session on its own (see autoCompact.ts). */
  autoCompactFor?: string;
  /** When MirrorMixCloud sent the `/compact` that the messages in `webFollowUps` are waiting on. */
  compactingSince?: number;
  /** Last time this Claude PTY was checked for a `/clear` or `/compact` successor transcript. */
  rolloverCheckedAt?: number;
  /** The cut-off round (ParsedSession.cutOffAt) MirrorMixCloud already asked this session to carry on. */
  continuedFor?: string;
  /**
   * Where getting this session out of a stuck request stands (see `recoverStalledRequests`): its CLI was started
   * again and `/compact` is to be sent once it can take it, or the compaction was sent and the work is to be carried
   * on once it is over. `at` is when that step began, so a step that never comes to anything is given up.
   */
  stallRecovery?: { stage: "compact" | "continue"; at: number };
  /** When MirrorMixCloud last started this session's CLI again over a stuck request; it does so at most this often. */
  stallRecoveredAt?: number;
  /** Keys answering a question are on their way into the terminal. */
  answeringPrompt?: boolean;
  /** The message whose Enter is being watched (pressUntilClaudeTook). Cleared by any other key, which ends the watch. */
  enterWatch?: object;
  filePath?: string;
  buffer: string;
  mirror: ScreenMirror;
  sockets: Set<TerminalSocket>;
  inbox?: ClaudeInbox;
  /** Cursor has no terminal. Sending starts one background run and the page reads the transcript file. */
  headless?: boolean;
  stop?: () => void;
  /** Bumped for each Cursor/DeepSeek command-line run so a killed process cannot clear the next message. */
  cliRunId?: number;
  echo?: string;
  /** When the echoed message was sent, so the web can start the round's clock before the transcript catches up. */
  echoAt?: string;
  /** How many times the same words were already in the transcript when the echoed message was sent. */
  echoSeen?: number;
  pendingTurn?: boolean;
  codexSending?: boolean;
  codexPtySending?: boolean;
  /** Keep tracking the launched first prompt even if the send request times out before the transcript appears. */
  codexStartupPrompt?: string;
  /** Follow-ups sent while a round is still running. `seen` is how many times that text was already in the transcript. */
  queued?: QueuedItem[];
  /** Follow-ups owned by MirrorMixCloud's Cursor CLI, independent of the desktop composer queue. */
  cursorCliQueue?: string[];
  webFollowUps?: Array<{ text: string; replaceDraft?: boolean }>;
  webFollowUpTimer?: ReturnType<typeof setInterval>;
  sendingWebFollowUp?: boolean;
  webFollowUpError?: string;
  /** The session the process was asked to resume, kept so it can be started again. */
  resume?: string;
  /** Set once the process has been restarted with a compatibility option, so it is not restarted twice. */
  retried?: boolean;
  /** Restarted once already because its Claude Code came up on the login screen. */
  loginRetried?: boolean;
  loginCheck?: ReturnType<typeof setTimeout>;
  exitNote?: string;
  /**
   * The Claude desktop app could not take the message (the screen was locked, or its window would not send),
   * so MirrorMixCloud resumed the session in its own Claude Code. It keeps that process until the session is closed here.
   */
  takenOver?: boolean;
  /**
   * A new Claude session that exists only here until its first message. That message starts it in the desktop app
   * when it can, so the app lists it too; otherwise in MirrorMixCloud's own Claude Code, under this same id.
   */
  draft?: boolean;
  /** The first message went to the desktop app; its session file has not been found yet. */
  binding?: boolean;
  /**
   * The name given on the page when the session was created. Kept apart from `title`, which is the name the app's
   * window knows the session by and which window automation looks it up with.
   */
  name?: string;
}

export interface TerminalSocket {
  send(data: string): void;
  onMessage(callback: (data: string) => void): void;
  onClose(callback: () => void): void;
}

export interface SupervisorOptions {
  messageLogDir?: string;
  /**
   * Answer a CLI's "do you trust this folder?" with yes as soon as it shows, instead of leaving it to the page's
   * banner. Off unless set, so the banner and `answer` still work as before where it is not wanted.
   */
  autoTrust?: boolean;
  /** How long after the question shows the first answer is sent. Tests shorten it. */
  autoTrustDelayMs?: number;
  /**
   * Whether a session working in `cwd` has its terminal's own menus taken at their default. Only the menus the
   * page cannot read as a question (the ones it shows as "终端在等你操作", with keys to press): the highlighted row,
   * which is the first unless the tool chose otherwise, is confirmed with Enter and nobody is asked. Questions
   * the page does read (a command to allow, a plan, a question from the AI) are still put to the person.
   */
  autoAnswer?: (cwd: string) => boolean;
  /**
   * Told when a round ends in a session working in a folder `watchTurns` names, whether or not any page is
   * showing the session: a 本地工作区 copy is synced back then, which used to hang on the page that had the
   * session open noticing the end of the reply.
   */
  onTurnEnd?: (cwd: string) => void;
  watchTurns?: (cwd: string) => boolean;
  spawn: SpawnFn;
  bins: ToolBins;
  roots: CatalogRoots;
  listProcesses: () => ProcessInfo[];
  pollMs?: number;
  /** Desktop deployments must never silently launch a separate CLI conversation. */
  desktopOnly?: boolean;
  submitCodex?: (title: string, text: string, sessionId: string, replaceDraft?: boolean) => Promise<void>;
  codexReceiptMs?: number;
  codexDesktopSession?: (sessionId: string) => { title: string } | null;
  findClaudeInbox?: (sessionId: string, skipPids: number[]) => ClaudeInbox | null;
  injectClaude?: (inbox: ClaudeInbox, text: string) => Promise<void>;
  submitDesktop?: (title: string, text: string, replaceDraft?: boolean) => Promise<void>;
  /** Whether the Claude Code that MirrorMixCloud starts can be signed in now (the desktop app's sign-in can be found). */
  claudeSignedIn?: () => boolean;
  /** Sessions taken off the list without touching their files (the ones an app keeps). */
  hidden?: import("../settings/hiddenSessions").HiddenSessions;
  /** Sessions created from the MirrorMixCloud page. Only these can be deleted from it. */
  madeHere?: import("../settings/hiddenSessions").HiddenSessions;
  /** Names given to sessions when they were created on the page; shown in place of the tool's own title. */
  names?: import("../settings/sessionNames").SessionNames;
  /**
   * The model picked on the page for a session of a tool that has no terminal to type `/model` into. Antigravity's
   * CLI takes the model per run, so the choice is kept here and passed again on every reply.
   */
  sessionModels?: import("../settings/sessionModels").SessionModels;
  /** The models `agy` offers this account (`agy models`), for the 切换模型 menu. */
  antigravityModels?: () => Promise<ModelChoice[]>;
  /** Moves a deleted session's files somewhere they can still be restored from. */
  trash?: (paths: string[]) => Promise<void>;
  /** Clicks Stop in the Claude or Codex window for the session titled so. Throws "idle" when nothing runs there. */
  stopDesktop?: (title: string) => Promise<void>;
  stopCodex?: (title: string, sessionId: string) => Promise<void>;
  /** Starts a session in the Claude desktop app for a folder it lists, with its first message. Rejects with a reason. */
  createDesktop?: (folder: string, text: string) => Promise<void>;
  /** Whether a new session may wait for the desktop app: the app is open and the screen is not locked. */
  desktopCanCreate?: () => Promise<boolean> | boolean;
  /**
   * The session as the Claude desktop app lists it, when that app is open. A session it lists is driven
   * through its window even when it is not running there yet, so both sides stay on one conversation.
   */
  desktopSession?: (sessionId: string) => { title: string } | null;
  /** The question an app window (Claude or Codex desktop, Cursor) shows in a conversation, by the app's title for it. */
  readWindowPrompt?: (tool: ToolId, title: string) => WindowPrompt | null;
  /** Clicks `label` in that conversation: an answer button, or a question's choice. */
  answerWindowPrompt?: (tool: ToolId, title: string, label: string, sessionId: string) => Promise<void>;
  readDesktopStream?: (title: string) => string;
  /** The Claude desktop app's own usage meter, when its window shows one. Replaces the guess from transcripts. */
  claudeUsage?: () => ToolQuota | null;
  /** Cursor's monthly usage, read from the Cursor CLI's /usage panel. */
  cursorUsage?: () => ToolQuota | null;
  /** Antigravity's 5-hour and weekly usage, read from `agy usage --json`. */
  antigravityUsage?: () => ToolQuota | null;
  disposeExtra?: () => void;
  /** Writes into the Cursor window for this chat. The CLI does not show up there. */
  submitCursor?: (title: string, text: string) => Promise<void>;
  /** Clicks Send now on a queued row, which interrupts the running reply. */
  submitCursorNow?: (title: string, text: string) => Promise<void>;
  /** Starts one Cursor agent reply. `kill` stops that reply only. */
  /** How long a command-line Cursor reply may run before it counts as started (default 5 s). */
  cursorStartWaitMs?: number;
  /** `output` is the tail of what the agent printed, for saying why a run failed. */
  startCursor?: (id: string, cwd: string, text: string, onExit: (code: number, output?: string) => void) => { kill: () => void };
  createCursorChat?: (cwd: string) => Promise<string>;
  /**
   * Starts one DeepSeek Harness reply (`dsh headless`). Without `sessionId` it makes a new session in `cwd`, whose
   * id `session` then gives. The page reads the session file, as for Cursor.
   */
  startDeepseek?: (cwd: string, text: string, sessionId: string | undefined, onExit: (result: DeepseekRunResult) => void) => DeepseekRun;
  /** The running DeepSeek Harness app's own server. Preferred over the command line while the app is open. */
  deepseekApp?: DeepseekApp;
  /**
   * Starts one Antigravity CLI reply (`agy -p ... --output-format stream-json`). Without `sessionId` it creates a new
   * conversation in `cwd` and emits its `conversation_id`.
   */
  startAntigravity?: (
    cwd: string,
    text: string,
    sessionId: string | undefined,
    onExit: (result: AntigravityRunResult) => void,
    /** `antigravity`: continue a conversation of the desktop app, in the app's own data folder. */
    appDataDir?: string,
  ) => AntigravityRun;
  /** Whether the Antigravity CLI (`agy`) is currently available on this computer. */
  antigravityReady?: () => boolean;
  /** Sends a message into an open Antigravity desktop window conversation matched by its title. */
  submitAntigravityDesktop?: (title: string, text: string, replaceDraft?: boolean) => Promise<void>;
  /** Clicks Stop in the open Antigravity desktop window for the conversation titled so. */
  stopAntigravityDesktop?: (title: string) => Promise<void>;
  /** Whether the Antigravity desktop app is currently open on this machine. */
  antigravityDesktopOpen?: () => boolean;
  /** True while the Windows session is locked. The desktop windows stop taking input then. */
  workstationLocked?: () => Promise<boolean> | boolean;
  /** Delivers a Codex message through the local daemon, which keeps running while the terminal is frozen. */
  queueCodex?: (id: string, cwd: string, text: string) => Promise<void>;
  /** Extra Codex options for a session in `cwd`: 用户管理 fences a user's folder in with Codex's sandbox. */
  codexArgsFor?: (cwd: string) => string[];
  /** The models a Claude Code started in `cwd` is kept to (a role of 用户管理); [] or absent for no limit. */
  claudeModelsFor?: (cwd: string) => string[];
}

const MAX_TEXT = 100_000;
/** A command-line Cursor reply that has not failed within this long is taken as started. */
const CURSOR_EARLY_EXIT_MS = 5_000;
/** How long a resumed Claude Code may take to draw its input line before the message is typed into it. */
const TAKEOVER_READY_MS = 20_000;
/** Output that has been quiet this long, after the first screen, means the terminal is waiting for input. */
const TAKEOVER_QUIET_MS = 1_200;
/** How long to look for the session file the desktop app writes for a session started there. */
const DESKTOP_BIND_MS = 120_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Stopping Claude Code puts the messages typed while it replied back into its input box, for the person to edit
 * and send again. In MirrorMixCloud's own terminal nobody sees that box, so the words would sit there unsent while the
 * page kept showing them as queued (seen 2026-12-08). They go back to the page's box instead, and this empties the
 * terminal's: Esc, then Esc again for its "esc again to clear". Esc is pressed only while the box visibly holds the
 * returned words, because two Esc on an empty box open Claude Code's rewind menu.
 */
export async function clearReturnedDraft(
  lines: () => string[],
  write: (data: string) => void,
  returned: string,
  { limitMs = 4_000, stepMs = 100 }: { limitMs?: number; stepMs?: number } = {},
): Promise<boolean> {
  const start = returned.split("\n")[0].trim().slice(0, 20);
  if (!start) return false;
  let pressed = 0;
  for (let waited = 0; waited <= limitMs; waited += stepMs) {
    const screen = lines();
    const draft = promptDraft(screen);
    if (!screenBusy(screen) && draft.startsWith(start)) {
      if (pressed >= 3) return false;
      write("\u001b");
      pressed += 1;
    } else if (pressed > 0 && !draft) {
      return true;
    }
    await pause(stepMs);
  }
  return false;
}

/**
 * Types a message into Claude Code and submits it. Written as one burst, a long message reaches Claude Code as a
 * paste, and the Enter at its end becomes part of the pasted text instead of sending it: the words sit in the box
 * and no turn starts. So the text goes in as a bracketed paste, and Enter follows on its own once it has been read.
 */
async function typeIntoClaude(terminal: { write(data: string): void }, text: string, stillOpen: () => boolean) {
  terminal.write(`\u001b[200~${text}\u001b[201~`);
  await pause(200);
  if (!stillOpen()) throw new ApiError(409, "not_idle");
  terminal.write("\r");
}

/**
 * Presses Enter again while the message just typed still sits in Claude Code's box. On 2026-12-31 the first message of
 * a session made a moment before stayed there: its Enter was lost, and the page said 等待送达 for good. A busy PC draws
 * the words a second or two late, so the screen is watched for a while and not looked at once.
 *
 * It ends for good once the message has left the box. `stillOurs` ends it too: after Stop, Claude Code puts the message
 * back in the box, and Enter would then send what the person had just called off.
 */
export async function pressUntilClaudeTook(
  lines: () => string[],
  write: (data: string) => void,
  text: string,
  stillOurs: () => boolean,
  { limitMs = 15_000, againMs = 1_000, stepMs = 100 }: { limitMs?: number; againMs?: number; stepMs?: number } = {},
): Promise<void> {
  const started = Date.now();
  let since = 0;
  let pressed = 0;
  while (Date.now() - started < limitMs) {
    await pause(stepMs);
    if (!stillOurs()) return;
    const screen = lines();
    if (!messageInBox(screen, text)) {
      if (since) return;
      continue;
    }
    since ||= Date.now();
    if (Date.now() - since < againMs) continue;
    if (pressed >= 3) return;
    write("\r");
    pressed += 1;
    since = Date.now();
  }
}

/** A follow-up just handed to Cursor can take a moment to show up in its queue. */
const QUEUE_HOLD_MS = 2_000;

export interface QueuedItem {
  text: string;
  seen: number;
  at?: number;
}

/**
 * The tray follows Cursor's queue. A message that has started is no longer in that list,
 * so it leaves the tray even when the transcript has not repeated its text yet.
 * For the first moments after sending, the local copy stays up until Cursor writes its own.
 */
export function reconcileQueue(local: QueuedItem[], client: string[] | null, userTexts: string[], now: number): QueuedItem[] {
  const count = (text: string) => userTexts.reduce((total, item) => total + (item === text ? 1 : 0), 0);
  if (client) {
    const optimistic = local.filter((item) => {
      if (client.includes(item.text)) return false;
      if (now - (item.at ?? 0) >= QUEUE_HOLD_MS) return false;
      return count(item.text) <= item.seen;
    });
    return [...client, ...optimistic.map((item) => item.text)].map((text) => {
      const prior = local.find((item) => item.text === text);
      return { text, seen: prior && !client.includes(text) ? prior.seen : count(text), at: prior?.at ?? now };
    });
  }
  const pending = new Map<string, number>();
  for (const text of userTexts) pending.set(text, (pending.get(text) ?? 0) + 1);
  const kept: QueuedItem[] = [];
  for (const item of local) {
    const have = pending.get(item.text) ?? 0;
    if (have <= item.seen) {
      kept.push(item);
      continue;
    }
    pending.set(item.text, have - 1);
  }
  return kept;
}

/**
 * The marker of the round still running belongs under everything else on screen.
 * A message just sent has no round in the transcript yet; `pendingSince` starts one so the clock runs right away.
 */
function withRound(messages: TranscriptMessage[], running?: TranscriptMessage, pendingSince?: string): TranscriptMessage[] {
  if (running) return [...messages, running];
  if (!pendingSince) return messages;
  return [...messages, { id: "pending-turn", role: "turn", text: "", startedAt: pendingSince, tokens: 0 }];
}
const CREATE_TIMEOUT_MS = 20_000;
/** A new terminal that has been quiet this long after its first output is waiting for input. */
const CREATE_QUIET_MS = 1_500;
/** How long a new Codex session is watched for its session file, which appears with the first message. */
const FOLLOW_NEW_MS = 6 * 3_600_000;
/** How long a sent message may stay unseen in the transcript before a finished transcript is believed instead. */
const ECHO_GRACE_MS = 15_000;
/** What MirrorMixCloud says to a Claude session whose round its own restart cut off. Shown on the page as sent. */
export const AUTO_CONTINUE_TEXT = "（MirrorMixCloud 自动继续）上一轮被服务重启打断了，请接着把没做完的做完。";
/** How long Enter is pressed again on a message left in Codex's box, and how long its words may take to be drawn. */
const CODEX_ENTER_MS = 12_000;
const CODEX_DRAW_MS = 600;
/** A Codex process this young may still be starting. */
const CODEX_FRESH_MS = 20_000;
/** How long the context sizes looked up for Codex sessions are reused before every session is scanned again. */
const CODEX_CONTEXTS_MS = 5_000;
/** A resumed session is asked to carry on only this soon after it was started again. */
const CUT_OFF_WINDOW_MS = 10 * 60_000;
/**
 * A Claude request stuck in timeouts: by the owner's decision (2026-12-31) a session whose CLI has sent this many
 * requests for one reply over this long with nothing back has its CLI killed and started again, is compacted, and is
 * asked to carry on. Seen 2026-12-31 on a 360k-token session: a new try every five to six minutes for over half an
 * hour, nothing ever answered, and Esc on the page did not get it out. One slow answer is a single request, and
 * retries after an overloaded API answer within minutes, so neither comes near this.
 */
const STALL_MIN_ATTEMPTS = 3;
const STALL_AFTER_MS = 10 * 60_000;
/** A session that sticks again this soon after being got out is left to the person, so a lasting outage is no loop. */
const STALL_RECOVERY_GAP_MS = 30 * 60_000;
/** How long a recovery step may wait (the new CLI to be ready, the compaction to end) before it is given up. */
const STALL_STEP_MS = 15 * 60_000;
export const STALL_CONTINUE_TEXT = "（MirrorMixCloud 自动继续）上一轮请求一直超时没有回复，已重启并压缩了会话，请接着把没做完的做完。";
/** The resume's own closing reply may carry a time a little before the process start was noted. */
const CUT_OFF_SLACK_MS = 5_000;
/** A fresh Codex process can need extra time to start and write its first user message. */
const CODEX_STARTUP_RECEIPT_MS = 45_000;
/** How long output may settle before the screen is checked for Claude Code's login menu. */
const LOGIN_CHECK_MS = 400;

/**
 * What a sent message is recognised by in the tool's own record. All spacing is left out, not just tidied: Codex on
 * Windows has dropped the line breaks of a pasted message, so "附件：⏎[图片] C:\a.png" came back as
 * "附件：[图片] C:\a.png". A new session is only found by its first message, so one missing space left the page
 * blank although Codex had answered.
 */
function sameWords(text: string): string {
  return text.replace(/\s+/g, "");
}

/** Ctrl+J, pressed and released, as Windows' console takes a key from a terminal (win32-input-mode). */
const CONSOLE_CTRL_J = "\u001b[74;36;10;1;8;1_\u001b[74;36;10;0;8;1_";

/**
 * A message as Codex's terminal takes it: a bracketed paste, without the Enter that sends it. On Windows Codex drops
 * the line breaks inside a paste (\n and \r alike), which ran the lines of a message together and glued several
 * attachments into one path. Its own key for a new line, Ctrl+J, is kept, so there each line is pasted on its own.
 */
export function codexPaste(text: string, platform: NodeJS.Platform = process.platform): string {
  const paste = (part: string) => `\u001b[200~${part}\u001b[201~`;
  if (platform !== "win32") return paste(text);
  return text.split(/\r\n|\r|\n/).map((line) => (line ? paste(line) : "")).join(CONSOLE_CTRL_J);
}

/**
 * Where a message typed into Codex is on its screen: still in the input box (the last "›" row), already sent (an
 * earlier "›" row), or not to be seen. A Codex that has just started can take the Enter after a paste as part of the
 * paste: the words then sit in the box and no reply ever starts.
 */
export function codexMessageAt(lines: string[], text: string): "box" | "sent" | "unseen" {
  const first = sameWords(text.split(/\r?\n/).find((line) => line.trim()) ?? "");
  // A long first line wraps, so the row holds only its beginning.
  const holds = lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith("›"))
    .map((line) => sameWords(line.slice(1)))
    .map((shown) => Boolean(shown) && first.startsWith(shown));
  return holds.at(-1) ? "box" : holds.includes(true) ? "sent" : "unseen";
}

export interface Supervisor {
  activeWorkspaces?(): string[];
  capabilities(): { create: Record<ToolId, boolean> };
  catalog(): Catalog;
  /** Messages sent today, per AI tool. */
  todayStats?(): TodayStats;
  /** The day that `at` falls in (local time), split by whose each session is: `ownerOf` its folder (null: left out). */
  dayStatsBy?(at: number, ownerOf: (cwd: string) => string | null): Record<string, TodayStats>;
  schedules(): ScheduleJob[];
  getSession(tool: ToolId, id: string): SessionView;
  open(tool: ToolId, id: string): SessionView;
  /**
   * `allowNew`: the folder may be one no tool knows yet (a user's own folder under 用户管理).
   * `name`: what the page calls the session from now on, in place of the title the tool gives it.
   */
  create(tool: ToolId, workspacePath: string, options?: { allowNew?: boolean; name?: string }): Promise<SessionView>;
  close(tool: ToolId, id: string): SessionView;
  /** `replaceDraft`: the sender chose to send over a draft in the desktop app's input box. */
  send(tool: ToolId, id: string, text: string, options?: { replaceDraft?: boolean }): Promise<void>;
  sendNow(tool: ToolId, id: string, text: string): Promise<void>;
  /**
   * Stops the reply under way, the way the person would in the tool itself. `returned` holds the messages that were
   * still queued behind it, unsent, for the page to put back in its input box.
   */
  interrupt(tool: ToolId, id: string): Promise<{ returned: string[] } | void>;
  answer(tool: ToolId, id: string, choice: "trust" | "cancel"): SessionView;
  /** Answers what the tool is asking (`SessionView.prompt`) with one of its options; refused once the question changed. */
  answerPrompt(tool: ToolId, id: string, promptId: string, answer: PromptAnswer): Promise<SessionView>;
  /** One menu key into the session's own terminal, for a question the page cannot show as a menu. */
  pressKey(tool: ToolId, id: string, key: TerminalKey): void;
  /** "trash": its files went to the Recycle Bin. "hidden": an app keeps it, so it only left this list. */
  remove(tool: ToolId, id: string): Promise<{ removed: "trash" | "hidden" }>;
  /** Names a session on the page only (the tool's own title is left alone); an empty name goes back to the tool's. */
  rename(tool: ToolId, id: string, name: string): { title: string };
  connectTerminal(tool: ToolId, id: string, socket: TerminalSocket): void;
  subscribe(tool: ToolId, id: string, listener: (view: SessionView) => void): () => void;
  dispose(): void;
}

export function createSupervisor(options: SupervisorOptions): Supervisor {
  const pollMs = options.pollMs ?? 500;
  const runtimes = new Map<string, Runtime>();
  const timers = new Set<NodeJS.Timeout>();

  const keyOf = (tool: ToolId, id: string) => `${tool}:${id}`;
  const aliases = new Map<string, string>();
  const runtimeFor = (tool: ToolId, id: string) => {
    const key = keyOf(tool, id);
    return runtimes.get(aliases.get(key) ?? key);
  };

  const ownedPids = () =>
    [...runtimes.values()].flatMap((runtime) => (runtime.pty && runtime.status !== "exited" ? [runtime.pty.pid] : []));

  const findStored = (tool: ToolId, id: string) => {
    const stored = indexSessions(options.roots)[tool].find((session) => session.id === id);
    if (stored) {
      if (!isCodexHistoryReference(stored.filePath)) return stored;
      const fresh = readSession(tool, stored.filePath);
      if (!fresh) return undefined;
      return fresh.contextTokens === undefined && stored.contextTokens !== undefined
        ? { ...fresh, contextTokens: stored.contextTokens }
        : fresh;
    }
    if (tool === "claude") return resolveClaudeLineage(options.roots, id) ?? undefined;
    return undefined;
  };

  const messageLog = options.messageLogDir && createMessageLog(options.messageLogDir, (tool, id) => {
    const runtime = runtimeFor(tool, id);
    const stored = runtime?.filePath ? readSession(tool, runtime.filePath, options.roots.cursorStateDb) : undefined;
    return stored ?? findStored(tool, runtime?.id ?? id);
  }, sameWords);

  const workspaceKnown = (tool: ToolId, workspacePath: string) =>
    indexSessions(options.roots)[tool].some((session) => samePath(session.cwd, workspacePath)) ||
    // A project the tool lists with no sessions yet is still somewhere a session can be started.
    readCatalog(options.roots)[tool].some((entry) => !entry.label && samePath(entry.path, workspacePath));

  /** The transcript as the Claude Code now running the session sees it: rounds left by an earlier process are over. */
  const currentRound = <T extends ParsedSession>(runtime: Runtime, stored: T | null | undefined): T | null | undefined =>
    stored && runtime.tool === "claude" && runtime.pty && runtime.ptyStartedAt
      ? (settleBeforeProcess(stored, runtime.ptyStartedAt) as T)
      : stored;

  /** The name the app's window knows a session by, for a session followed in that window; null for any other. */
  const windowTitleOf = (runtime: Runtime, storedTitle?: string): string | null => {
    if (runtime.tool === "cursor" && runtime.headless && !runtime.takenOver) return storedTitle || runtime.title;
    if (runtime.inbox && !runtime.pty && (runtime.tool === "claude" || runtime.tool === "codex")) {
      const own = runtime.tool === "claude" ? options.desktopSession?.(runtime.id)?.title : options.codexDesktopSession?.(runtime.id)?.title;
      return own || storedTitle || runtime.title;
    }
    return null;
  };

  /**
   * What the session is waiting on the person for, if anything. A terminal's own menu is read off its screen; an app
   * window's question by its buttons; a question only the transcript shows (AskUserQuestion, a plan) by its words.
   */
  const promptFor = (runtime: Runtime, stored: ParsedSession | null | undefined, open: boolean): ToolPrompt | undefined => {
    if (runtime.pty) {
      const screen = readScreenPrompt(runtime.mirror.lines());
      // The trust question has its own banner, which also holds back the message box.
      if (!screen || screen.kind === "trust") return undefined;
      // A plan longer than the terminal is cut off there; the transcript has all of it.
      const plan = screen.kind === "plan" && stored ? pendingAsk(stored.messages)?.plan : undefined;
      return plan ? { ...screen, detail: plan } : screen;
    }
    if (!open) return undefined;
    const ask = stored ? pendingAsk(stored.messages) : undefined;
    const title = windowTitleOf(runtime, stored?.title);
    const seen = title ? (options.readWindowPrompt?.(runtime.tool, title) ?? null) : null;
    if (seen) return promptFromWindow(seen, ask);
    if (ask) return promptFromAsk(ask, Boolean(title && options.answerWindowPrompt));
    return undefined;
  };

  /** Answers the session's question with one of its options, where it was asked: keys in the terminal, a click in the window. */
  const answerPrompt = async (tool: ToolId, id: string, promptId: string, answer: PromptAnswer): Promise<SessionView> => {
    const runtime = runtimeFor(tool, id);
    if (!runtime) throw new ApiError(404, "unknown_session");
    const stored = currentRound(runtime, runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb) : null);
    const prompt = promptFor(runtime, stored, true);
    if (!prompt) throw new ApiError(409, "no_question");
    // The question on screen changed since the page showed it: an answer meant for the earlier one is not given.
    if (prompt.id !== promptId) throw new ApiError(409, "prompt_changed");
    if (prompt.readOnly) throw new ApiError(409, "no_option");
    if (prompt.via === "terminal") {
      const terminal = runtime.pty;
      if (!terminal) throw new ApiError(409, "prompt_changed");
      // One answer at a time: the keys of two (a double click, the phone and the computer) would mix.
      if (runtime.answeringPrompt) throw new ApiError(409, "answer_running");
      runtime.answeringPrompt = true;
      try {
        const lock = promptId === "codex-session-lock" ? screenAnswerKeys(runtime.mirror.lines(), promptId, answer.optionId ?? "") : null;
        if (lock) terminal.write(lock);
        else {
          await answerOnScreen(
            { write: (data) => terminal.write(data), lines: () => runtime.mirror.lines(), alive: () => runtime.pty === terminal },
            promptId,
            answer,
          );
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (reason === "prompt_changed" || reason === "no_option") throw new ApiError(409, reason === "no_option" ? "option_gone" : reason);
        throw new ApiError(502, "answer_not_taken");
      } finally {
        runtime.answeringPrompt = false;
      }
    } else {
      const option = prompt.options.find((item) => item.id === answer.optionId);
      if (!option) throw new ApiError(409, "no_option");
      const title = windowTitleOf(runtime, stored?.title);
      if (!title || !options.answerWindowPrompt) throw new ApiError(409, "no_option");
      try {
        await options.answerWindowPrompt(tool, title, option.label, runtime.id);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (reason === "locked") throw new ApiError(502, "answer_locked");
        if (reason === "minimized") throw new ApiError(502, "cursor_minimized");
        if (reason === "no_option") throw new ApiError(409, "option_missing");
        if (reason === "missing") throw new ApiError(502, "answer_window_missing");
        throw new ApiError(502, "answer_failed");
      }
    }
    emit(tool, id);
    return viewOf(runtime);
  };

  /**
   * When Claude Code rolls a resumed session over to a new transcript (`derived-from` via `clear` or `compact`),
   * move the running PTY's runtime onto that new file so echoes, replies and auto-compact never stall on the old file.
   */
  const followClaudeRollover = (runtime: Runtime, force = false): boolean => {
    if (runtime.tool !== "claude" || !runtime.pty || !runtime.filePath || !runtime.ptyStartedAt) return false;
    const now = Date.now();
    if (!force && runtime.rolloverCheckedAt && now - runtime.rolloverCheckedAt < 1_000) return false;
    runtime.rolloverCheckedAt = now;
    const successor = findClaudeSuccessor(path.dirname(runtime.filePath), runtime.id, runtime.ptyStartedAt - 5_000);
    if (!successor || successor.id.toLowerCase() === runtime.id.toLowerCase()) return false;
    const oldId = runtime.id;
    const oldName = nameOf("claude", oldId, runtime);
    const wasMadeHere = madeHere("claude", oldId);
    runtime.id = successor.id;
    runtime.filePath = successor.filePath;
    runtime.resume = successor.id;
    runtime.autoCompactFor = undefined;
    runtime.compactingSince = undefined;
    if (wasMadeHere) rememberMade("claude", successor.id, runtime);
    if (oldName) {
      try {
        options.names?.set("claude", successor.id, oldName);
      } catch {
        /* best effort */
      }
    }
    const oldKey = keyOf("claude", oldId);
    const newKey = keyOf("claude", successor.id);
    runtimes.delete(oldKey);
    runtimes.set(newKey, runtime);
    aliases.set(oldKey, newKey);
    // Point any earlier aliases that targeted oldKey to newKey as well.
    for (const [aliasKey, targetKey] of aliases) {
      if (targetKey === oldKey) aliases.set(aliasKey, newKey);
    }
    emit("claude", oldId);
    emit("claude", successor.id);
    return true;
  };

  const viewOf = (runtime: Runtime): SessionView => {
    if (runtime.tool === "claude") {
      followClaudeRollover(runtime);
      if (runtime.compactingSince !== undefined && compactionFinished(runtime)) {
        runtime.compactingSince = undefined;
      }
    }
    if (runtime.tool === "codex" && runtime.filePath && !isCodexHistoryReference(runtime.filePath) && !existsSync(runtime.filePath)) {
      const found = findStored("codex", runtime.id);
      if (found) runtime.filePath = found.filePath;
    }
    if (runtime.tool === "cursor" && runtime.filePath?.startsWith("cursor:")) {
      const found = findStored("cursor", runtime.id);
      if (found && !found.filePath.startsWith("cursor:")) runtime.filePath = found.filePath;
    }
    if (runtime.tool === "deepseek" && !runtime.filePath && !runtime.id.startsWith("new-")) {
      runtime.filePath = deepseekSessionFile(options.roots.deepseekSessionsDir, runtime.id) ?? undefined;
    }
    if (runtime.tool === "antigravity" && !runtime.filePath && !runtime.id.startsWith("new-")) {
      runtime.filePath = antigravitySessionFile(options.roots.antigravityDirs, runtime.id) ?? undefined;
    }
    const stored = currentRound(runtime, runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb, runtime.cwd) : null) ?? undefined;
    if (stored?.title) runtime.title = stored.title;
    // A compaction MirrorMixCloud ran while the person was away is not shown: neither the command nor its round.
    const storedMessages = stored?.messages ?? [];
    const lastUser = [...storedMessages].reverse().find((message) => message.role === "user");
    const compactingQuietly = isAutoCompactCommand(lastUser?.text);
    let afterAutoCompact = false;
    const shownStored = storedMessages.filter((message) => {
      if (message.role === "user" && isAutoCompactCommand(message.text)) {
        afterAutoCompact = true;
        return false;
      }
      const roundOfIt = afterAutoCompact && message.role === "turn";
      afterAutoCompact = false;
      return !roundOfIt;
    });
    // The running round's marker is put back at the very end once everything else is in place.
    const messages = shownStored.filter((message) => message.role !== "turn" || message.endedAt);
    const running = compactingQuietly ? undefined : storedMessages.find((message) => message.role === "turn" && !message.endedAt);
    // The transcript can look settled while Claude Code still waits on the API: after ten quiet minutes a round is
    // taken as abandoned (settleAbandoned), yet a 700k-token context resumed after its cache expired can take longer
    // than that to answer. The spinner on screen says otherwise, so the round stays open and messages sent meanwhile
    // wait in MirrorMixCloud's queue instead of being typed into the busy terminal and then taken for lost.
    const screenLines = runtime.pty ? runtime.mirror.lines() : [];
    const cliBusy = runtime.tool === "claude" && Boolean(runtime.pty) && runtime.status === "running" && screenBusy(screenLines);
    if (!cliBusy) runtime.cliBusySince = undefined;
    else runtime.cliBusySince ??= new Date().toISOString();
    if (runtime.echo) {
      // The tool may store the message with its spacing tidied, so compare the words, not the exact bytes.
      const sent = sameWords(runtime.echo);
      // The same words may have been said before. Only a copy that was not there when this one was sent counts.
      const copies: number[] = [];
      messages.forEach((message, index) => {
        if (message.role === "user" && sameWords(message.text) === sent) copies.push(index);
      });
      const echoed = copies.length > (runtime.echoSeen ?? 0) ? copies[copies.length - 1] : -1;
      const answered = echoed >= 0 && messages.slice(echoed + 1).some((message) => message.role === "assistant" && message.text);
      // Stopped by hand in the tool itself: no reply is coming, so stop waiting for one.
      const stopped = echoed >= 0 && stored?.interruptedAt !== undefined && stored.interruptedAt > echoed;
      // The round the message started is over according to the transcript, whatever it ended with.
      const finished = echoed >= 0 && stored?.turnComplete === true;
      // The message never showed up in a recognisable form, yet the transcript has moved on and is at rest.
      // Waiting longer would leave this side "running" for good.
      const sentAt = runtime.echoAt ? Date.parse(runtime.echoAt) : 0;
      const lost =
        echoed < 0 &&
        !cliBusy &&
        stored?.turnComplete === true &&
        sentAt > 0 &&
        Date.now() - sentAt > ECHO_GRACE_MS &&
        Date.parse(stored.updatedAt) > sentAt;
      const unconfirmedCodex = runtime.tool === "codex" && !runtime.codexSending && echoed < 0 &&
        sentAt > 0 && Date.now() - sentAt > ECHO_GRACE_MS;
      // A message typed into Claude's PTY that never landed in the transcript while the terminal is already back at an
      // empty idle prompt (e.g. swallowed by a startup/confirmation screen) must not leave the session stuck forever.
      const unconfirmedClaudePty =
        runtime.tool === "claude" &&
        Boolean(runtime.pty) &&
        !runtime.inbox &&
        runtime.status === "running" &&
        echoed < 0 &&
        !cliBusy &&
        stored?.turnComplete === true &&
        sentAt > 0 &&
        Date.now() - sentAt > ECHO_GRACE_MS &&
        !readScreenPrompt(screenLines) &&
        inputBoxEmpty(screenLines);
      // A Cursor/DeepSeek command-line reply keeps its own process; the chat file can look idle before that process
      // exits, so the pending markers stay until `stop` is cleared.
      const cliReplying = Boolean(runtime.takenOver && runtime.stop);
      if ((answered || stopped || finished || lost || unconfirmedCodex || unconfirmedClaudePty) && !cliReplying) {
        runtime.echo = undefined;
        runtime.pendingTurn = false;
      } else if (echoed < 0) {
        messages.push({ id: "pending-user", role: "user", text: runtime.echo });
      }
    }
    const live =
      runtime.tool === "claude" && runtime.inbox && !runtime.pty
        ? options.readDesktopStream?.(options.desktopSession?.(runtime.id)?.title || stored?.title || runtime.title) ?? ""
        : "";
    const userTexts = messages.filter((message) => message.role === "user").map((message) => message.text);
    const clientQueue = runtime.tool === "cursor" ? readCursorQueue(options.roots.cursorStateDb, runtime.id) : null;
    const now = Date.now();
    const pendingQueue = runtime.tool === "codex" && !running
      ? runtime.queued?.filter((item) => now - (item.at ?? 0) <= ECHO_GRACE_MS) : runtime.queued;
    const queued = reconcileQueue(pendingQueue ?? [], clientQueue, userTexts, now);
    runtime.queued = queued.length ? queued : undefined;
    // Cursor and DeepSeek reply in a separate command line: keep a live turn for Stop / “responding” while it runs,
    // even when the stored chat already marked its own round complete.
    const cliReplying = Boolean(runtime.takenOver && runtime.stop);
    // Follow-ups sit after the message in flight and before the round clock — never below “responding”.
    const body = appendDesktopStream(messages, live);
    const followUps = [
      ...queued.map((item) => item.text),
      ...(runtime.cursorCliQueue ?? []),
      ...(runtime.webFollowUps ?? []).map((item) => item.text),
    ];
    const withFollowUps = followUps.length
      ? [...body, ...followUps.map((text, index) => ({ id: `queued-${index}`, role: "user" as const, text }))]
      : body;
    const shown = withRound(
      withFollowUps,
      // withRound prefers `running` over a pending turn; while our CLI owns the reply, force the pending marker.
      cliReplying ? undefined : running,
      cliReplying || (runtime.pendingTurn && !runtime.codexSending)
        ? (runtime.echoAt ?? new Date().toISOString())
        // A message held for a compaction shows as under way, so the page does not look stuck meanwhile. A compaction
        // nobody is waiting on (the one run as a reply ends) stays out of sight, as its command and round do.
        : runtime.compactingSince !== undefined && runtime.webFollowUps?.length ? new Date(runtime.compactingSince).toISOString()
        : cliBusy && !running && !compactingQuietly && runtime.compactingSince === undefined ? runtime.cliBusySince : undefined,
    );
    const withQueue = shown;
    const turnComplete = (stored?.turnComplete ?? runtime.status !== "running") && !runtime.pendingTurn && !live.trim() && !cliBusy;
    const trusting = Boolean(runtime.pty) && asksForTrust(screenLines);
    const promptOpen = runtime.tool === "claude" && Boolean(runtime.pty) && Boolean(readScreenPrompt(screenLines));
    const screenReady = runtime.inbox || runtime.headless ? true : runtime.mirror.allowsInput() && !trusting && !promptOpen;
    // A running round still accepts a follow-up. The client queues it instead of starting a second reply.
    // A DeepSeek session made in its desktop app can only go on there: the command line refuses its preset.
    // An Antigravity session made in its desktop app lives in ~/.gemini/antigravity: sent through the desktop window while open.
    const agyDesktopAvailable = Boolean(options.submitAntigravityDesktop) && (options.antigravityDesktopOpen ? options.antigravityDesktopOpen() : true);
    const dshAppOnly = runtime.tool === "deepseek" && Boolean(stored?.agentPreset) && !options.deepseekApp?.available();
    const agyAppOnly = runtime.tool === "antigravity" && Boolean(stored?.antigravityAppOnly) && !agyDesktopAvailable && !options.startAntigravity;
    const appOnly = dshAppOnly || agyAppOnly;
    const sendEnabled = runtime.status === "running" && screenReady && !runtime.binding && !appOnly &&
      !runtime.codexSending && !runtime.codexStartupPrompt;
    return {
      id: runtime.id,
      tool: runtime.tool,
      title: nameOf(runtime.tool, runtime.id, runtime) || stored?.title || runtime.title,
      workspacePath: runtime.cwd,
      status: runtime.status,
      sendEnabled,
      ...(runtime.webFollowUpError ? { queueError: runtime.webFollowUpError } : {}),
      // The trust question has its banner (or is answered here): its menu is not also shown as a terminal question.
      ...(!screenReady && !trusting && runtime.status === "running" ? { inputPrompt: runtime.mirror.prompt() } : {}),
      ...(runtime.exitNote && runtime.status !== "running" ? { exitNote: runtime.exitNote } : {}),
      attached: runtime.inbox && !runtime.pty ? (runtime.tool === "codex" ? "desktop" : "claude") : "process",
      ...(runtime.takenOver ? { takenOver: true } : {}),
      ...(dshAppOnly ? { readOnlyReason: "deepseek_app_session" } : agyAppOnly ? { readOnlyReason: "antigravity_app_session" } : {}),
      // With auto trust the question is being answered here; the page is not asked, and only sees a session starting.
      ...(trusting && !options.autoTrust ? { question: "trust" as const } : {}),
      ...((() => {
        const prompt = trusting ? undefined : promptFor(runtime, stored, !turnComplete || Boolean(running));
        return prompt ? { prompt } : {};
      })()),
      ...modelOf(runtime.tool, runtime.id, stored),
      // Only Claude Code's own terminal takes `/model <name>` as a command. The desktop apps and Codex's picker do not.
      ...(runtime.tool === "claude" && runtime.pty && runtime.status === "running" ? { modelSwitch: true } : {}),
      ...(madeHere(runtime.tool, runtime.id) ? { deletable: true } : {}),
      messages: withQueue,
    };
  };

  /**
   * The context size of a Codex session whose own record does not say (a new one, until its first reply is under way).
   * Finding it takes a scan of every tool's sessions, and an open page asks five times a second: with two or three
   * new sessions open the scans took all of the server's time, and a 7 MB attachment then needed over 20 seconds.
   * So every page shares one scan, done again only after a few seconds.
   */
  let codexContexts = { at: 0, byId: new Map<string, number | undefined>() };
  const codexContextOf = (id: string): number | undefined => {
    if (Date.now() - codexContexts.at >= CODEX_CONTEXTS_MS) {
      const byId = new Map(indexSessions(options.roots).codex.map((session) => [session.id, session.contextTokens]));
      codexContexts = { at: Date.now(), byId };
    }
    return codexContexts.byId.get(id);
  };

  /** Types the message and sends it. The check that it left the box goes on behind, so sending is not held up by it. */
  const submitToClaude = async (runtime: Runtime, terminal: PtyLike, text: string) => {
    const watch = {};
    runtime.enterWatch = watch;
    await typeIntoClaude(terminal, text, () => runtime.pty === terminal);
    void pressUntilClaudeTook(
      () => runtime.mirror.lines(),
      (data) => terminal.write(data),
      text,
      () => runtime.pty === terminal && runtime.enterWatch === watch,
    );
  };

  /**
   * Presses Enter again while the message is still in Codex's box. Once a second at most: presses a busy Codex has yet
   * to read add up, and one too many could answer a question that comes after the message.
   */
  const pressUntilSent = async (runtime: Runtime, terminal: PtyLike, text: string) => {
    const started = Date.now();
    let pressedAt = started;
    // A Codex that is still starting may not have drawn the words yet; a long-running one draws them at once.
    const drawnBy = started - (runtime.ptyStartedAt ?? 0) < CODEX_FRESH_MS ? started + CODEX_DRAW_MS : started;
    while (runtime.pty === terminal && Date.now() - started < CODEX_ENTER_MS) {
      const at = codexMessageAt(runtime.mirror.lines(), text);
      if (at === "sent" || (at === "unseen" && Date.now() >= drawnBy)) return;
      if (at === "box" && Date.now() - pressedAt >= 1_000) {
        terminal.write("\r");
        pressedAt = Date.now();
      }
      await pause(100);
    }
  };

  const modelOf = (tool: ToolId, id: string, stored: { model?: string; effort?: string; contextTokens?: number } | undefined) => {
    const cursorMeta = tool === "cursor" ? cursorChatMeta(options.roots.cursorStateDb, id) : null;
    const model = stored?.model || cursorMeta?.model || "";
    const contextTokens =
      stored?.contextTokens ??
      cursorMeta?.contextTokens ??
      (tool === "codex" ? codexContextOf(id) : undefined);
    return {
      ...(model ? { model, ...(stored?.effort ? { effort: stored.effort } : {}) } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    };
  };

  const catalog = (): Catalog => {
    const disk = readCatalog(options.roots, (id) => madeHere("codex", id) && !options.hidden?.has("codex", id));
    const meter = options.claudeUsage?.();
    // A limit already hit (from the transcript) says more than the meter until its window resets.
    if (meter && disk.quotas.claude.level !== "full") disk.quotas = { ...disk.quotas, claude: meter };
    const month = options.cursorUsage?.();
    if (month) disk.quotas = { ...disk.quotas, cursor: month };
    const agyQuota = options.antigravityUsage?.();
    if (agyQuota) disk.quotas = { ...disk.quotas, antigravity: agyQuota };
    for (const tool of ["claude", "codex", "cursor", "deepseek", "antigravity"] as const) {
      const listed = new Set<string>();
      for (const group of disk[tool]) {
        if (options.hidden) group.sessions = group.sessions.filter((session) => !options.hidden!.has(tool, session.id));
        group.sessions = group.sessions.map((session) => {
          listed.add(session.id);
          const runtime = runtimeFor(tool, session.id);
          // Asked for under the same name the session view uses, so the window is read once for both.
          const live =
            tool === "claude" && runtime?.inbox && !runtime.pty
              ? options.readDesktopStream?.(options.desktopSession?.(runtime.id)?.title || runtime.title || session.title) ?? ""
              : "";
          if (runtime && session.title && runtime.status !== "starting") runtime.title = session.title;
          // A message sent from this page keeps the row "running" until its reply is seen in the transcript. That check
          // used to happen only when the conversation was opened, so a finished reply stayed "running" on the list.
          if (runtime?.pendingTurn) viewOf(runtime);
          const stale =
            session.working && runtime?.pty && runtime.filePath
              ? currentRound(runtime, readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb))?.turnComplete === true
              : false;
          const prompt = runtime && (session.working || runtime.pendingTurn) ? promptFor(runtime, null, true) : undefined;
          const asking = session.asking || Boolean(prompt && prompt.id !== "codex-session-lock");
          const activity = shownActivity(stale ? { ...session, working: false } : session, Boolean(runtime?.pendingTurn && !runtime.codexSending), live.trim().length > 0);
          return {
            ...session,
            title: nameOf(tool, session.id, runtime) || session.title || runtime?.title || "",
            working: activity.working || Boolean(asking),
            unseen: activity.unseen,
            ...(asking ? { asking: true } : {}),
            ...(madeHere(tool, session.id) ? { deletable: true } : {}),
            status: runtime?.status === "starting" || runtime?.status === "failed" || runtime?.status === "create_failed"
              ? runtime.status : session.status,
          };
        });
      }
      for (const runtime of runtimes.values()) {
        if (runtime.tool !== tool || !runtime.createdAt || listed.has(runtime.id) ||
          options.hidden?.has(tool, runtime.id)) continue;
        let group = disk[tool].find((item) => !item.label && samePath(item.path, runtime.cwd));
        if (!group) {
          if (!existsSync(runtime.cwd)) continue;
          group = { path: runtime.cwd, missing: false, sessions: [] };
          disk[tool].push(group);
        }
        const summary = {
          tool,
          id: runtime.id,
          title: nameOf(tool, runtime.id, runtime) || runtime.title,
          updatedAt: runtime.createdAt,
          status: runtime.status,
          pinned: false,
          working: Boolean(runtime.pendingTurn && !runtime.codexSending),
          unseen: false,
          deletable: true,
        };
        group.sessions.unshift(summary);
        listed.add(runtime.id);
      }
    }
    return disk;
  };

  /** Options the installed Codex CLI turned out to need, learned from its own error and kept for later launches. */
  let codexOptions: string[] = [];

  const attach = (runtime: Runtime, pty: PtyLike, initialPrompt?: string) => {
    runtime.pty = pty;
    runtime.ptyStartedAt = Date.now();
    runtime.mirror.replyWith((data) => runtime.pty?.write(data));
    let skippedUpdate = false;
    // The owner's decision (2026-12-22): a folder a CLI has not run in is trusted without asking, so a first
    // session is not held up by a question most people only click through. The answer is not sent the moment the
    // menu shows: Claude Code ignores Enter for an instant after drawing a dialog (seen 2026-12-22 on 2.1.332: the
    // arrow moved the highlight and the Enter was dropped, leaving the question up for good). So it is sent a
    // moment later, from the screen as it is then, and again while the menu is still there.
    let trusting: ReturnType<typeof setTimeout> | undefined;
    let trustTries = 0;
    const answerTrustSoon = (delay: number) => {
      if (trusting || trustTries >= 8) return;
      trusting = setTimeout(() => {
        trusting = undefined;
        timers.delete(timer);
        if (runtime.pty !== pty) return;
        const keys = trustKeys(runtime.mirror.lines(), "trust");
        if (!keys) return;
        trustTries += 1;
        pty.write(keys);
        answerTrustSoon(1500);
      }, delay);
      const timer = trusting;
      timers.add(timer);
    };
    // The owner's decision (2026-12-23), for the projects `autoAnswer` names: a menu of the terminal that the page
    // can only show as rows and keys is confirmed as it stands. It is sent a moment after the menu shows, for the
    // reason given above, from the screen as it is then, and only while a numbered row is highlighted: without
    // one this is a numbered list in a reply, and Enter would send whatever is in the message box.
    const menuWaiting = () => {
      const lines = runtime.mirror.lines();
      if (runtime.mirror.allowsInput() || asksForTrust(lines) || readScreenPrompt(lines)) return false;
      let box = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/^\s*[›❯>]/.test(lines[i]) && !/^\s*[›❯>]\s*\d+\.\s+\S/.test(lines[i])) { box = i; break; }
      }
      return lines.slice(box + 1).some((line) => /^\s*[›❯>]\s*\d+\.\s+\S/.test(line));
    };
    const answersMenus = Boolean(options.autoAnswer?.(runtime.cwd));
    let answering: ReturnType<typeof setTimeout> | undefined;
    let answerTries = 0;
    const answerMenuSoon = (delay: number) => {
      if (answering || answerTries >= 5) return;
      answering = setTimeout(() => {
        answering = undefined;
        timers.delete(timer);
        if (runtime.pty !== pty) return;
        if (!menuWaiting()) {
          answerTries = 0;
          return;
        }
        answerTries += 1;
        pty.write("\r");
        answerMenuSoon(1500);
      }, delay);
      const timer = answering;
      timers.add(timer);
    };
    pty.onData((data) => {
      runtime.buffer = (runtime.buffer + data).slice(-2_000_000);
      runtime.mirror.write(data, runtime.tool === "codex" || options.autoTrust || answersMenus ? () => {
        if (runtime.pty !== pty) return;
        if (options.autoTrust && asksForTrust(runtime.mirror.lines())) {
          answerTrustSoon(options.autoTrustDelayMs ?? 900);
          return;
        }
        if (answersMenus) {
          if (menuWaiting()) answerMenuSoon(options.autoTrustDelayMs ?? 900);
          // The menu went: the next one, whenever it comes, gets its own tries.
          else if (!answering) answerTries = 0;
        }
        if (runtime.tool !== "codex" || skippedUpdate || !asksForCodexUpdate(runtime.mirror.lines())) return;
        // Escape selects Skip for this invocation. Enter would select the highlighted update.
        skippedUpdate = true;
        pty.write("\u001b");
      } : undefined);
      for (const socket of runtime.sockets) socket.send(data);
      // Started without the sign-in (it could not be found at that moment): once it can be, start it again with it.
      // The screen copy takes output in a moment later, so it is looked at once the output settles.
      if (runtime.tool === "claude" && !runtime.loginRetried && runtime.pty === pty) {
        clearTimeout(runtime.loginCheck);
        runtime.loginCheck = setTimeout(() => {
          if (runtime.loginRetried || runtime.pty !== pty || !asksForLogin(runtime.mirror.lines())) return;
          runtime.loginRetried = true;
          if (!options.claudeSignedIn?.()) return;
          console.warn(`[claude] ${runtime.id} started signed out; starting it again with the desktop app's sign-in`);
          runtime.buffer = "";
          runtime.mirror = createScreenMirror();
          try {
            const next = launch(runtime.tool, runtime.cwd, runtime.resume);
            pty.kill();
            attach(runtime, next);
            emit(runtime.tool, runtime.id);
          } catch {
            /* keep the one that is running; the page shows its login screen */
          }
        }, LOGIN_CHECK_MS);
      }
    });
    pty.onExit(() => {
      // A process that was replaced (started again, or handed to the desktop app) says nothing about the session.
      if (runtime.pty !== pty) return;
      runtime.pty = undefined;
      if (runtime.inbox) return;
      // An older Codex CLI stops at once on a setting the desktop app wrote. Start it again with that setting overridden.
      const fix = runtime.tool === "codex" && !runtime.retried ? codexConfigFix(runtime.buffer) : null;
      if (fix && (runtime.status === "running" || runtime.status === "starting")) {
        runtime.retried = true;
        codexOptions = fix;
        runtime.buffer = "";
        runtime.mirror = createScreenMirror();
        try {
          const prompt = runtime.resume ? undefined : initialPrompt;
          attach(runtime, launch(runtime.tool, runtime.cwd, runtime.resume, undefined, prompt), prompt);
          return;
        } catch {
          /* fall through: the session is reported as exited with what the first attempt printed */
        }
      }
      runtime.exitNote = exitNote(runtime.buffer) || undefined;
      if (runtime.status === "starting") runtime.status = "create_failed";
      else if (runtime.status === "running") runtime.status = "exited";
    });
  };

  /** The CLI for `tool` is installed on this PC. */
  const hasCli = (tool: ToolId) =>
    tool === "claude" ? Boolean(options.bins.claudeExe) : tool === "codex" ? Boolean(options.bins.codexExe || options.bins.codexJs) : true;

  const launch = (tool: ToolId, cwd: string, sessionId?: string, newSessionId?: string, initialPrompt?: string) => {
    if (!hasCli(tool)) throw new ApiError(409, tool === "claude" ? "claude_cli_missing" : "codex_cli_missing");
    let pty: PtyLike;
    try {
      const extra = tool === "codex" ? options.codexArgsFor?.(cwd) ?? [] : [];
      pty = options.spawn({ ...launchSpec(tool, cwd, options.bins, sessionId, [...codexOptions, ...extra], newSessionId, initialPrompt, tool === "claude" ? options.claudeModelsFor?.(cwd) ?? [] : []), cols: 100, rows: 28 });
    } catch {
      throw new ApiError(500, "failed");
    }
    return pty;
  };

  /**
   * A command line of the person's own is holding this session, so resuming it here would write into the same
   * transcript twice. A session the tool's own app runs does not count: MirrorMixCloud takes those over.
   */
  const heldElsewhere = (id: string, ours: number[]) => {
    const processes = options.listProcesses();
    return isOccupied(id, processes, ours, desktopAppPids(processes));
  };

  const externalInbox = (tool: ToolId, id: string) =>
    tool === "claude" && !options.desktopOnly ? options.findClaudeInbox?.(id, ownedPids()) ?? null : null;

  /** Stands in for an inbox when the desktop app lists the session but has not started it: sending goes through its window. */
  const VIA_WINDOW: ClaudeInbox = { pipe: "", token: "" };

  const usableInbox = (inbox: ClaudeInbox | undefined): ClaudeInbox | null =>
    inbox?.pipe && inbox.token ? inbox : null;

  /** Set when the Claude desktop app is open, lists this session, and messages can be typed into its window. */
  const desktopRow = (tool: ToolId, id: string) =>
    tool === "codex" && options.submitCodex ? (options.codexDesktopSession ? options.codexDesktopSession(id) : { title: "" }) :
      tool === "claude" && options.submitDesktop ? options.desktopSession?.(id) ?? null : null;

  const followTool = (tool: ToolId, id: string, stored: { cwd: string; title: string; filePath: string }, inbox: ClaudeInbox) => {
    const existing = runtimeFor(tool, id);
    if (existing) {
      existing.inbox = inbox;
      existing.takenOver = false;
      existing.status = "running";
      existing.pty?.kill();
      existing.pty = undefined;
      return viewOf(existing);
    }
    const relay: Runtime = {
      id,
      tool,
      cwd: stored.cwd,
      title: stored.title,
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      filePath: stored.filePath,
      inbox,
    };
    runtimes.set(keyOf(tool, id), relay);
    return viewOf(relay);
  };

  const openHeadless = (stored: { id: string; cwd: string; title: string; filePath: string }, tool: ToolId = "cursor"): SessionView => {
    const existing = runtimeFor(tool, stored.id);
    if (existing?.status === "running") return viewOf(existing);
    const runtime: Runtime = {
      id: stored.id,
      tool,
      cwd: stored.cwd,
      title: stored.title,
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      filePath: stored.filePath,
      headless: true,
    };
    runtimes.set(keyOf(tool, stored.id), runtime);
    return viewOf(runtime);
  };

  const open = (tool: ToolId, id: string): SessionView => {
    const requestedId = id;
    const existingRuntime = runtimeFor(tool, id);
    id = existingRuntime?.id ?? id;
    const stored = findStored(tool, id);
    if (!stored && existingRuntime?.createdAt) return viewOf(existingRuntime);
    if (!stored) throw new ApiError(404, "unknown_session");
    if (!existsSync(stored.cwd)) throw new ApiError(409, "missing_workspace");
    if (stored.id !== id) {
      id = stored.id;
      const existingWinner = runtimeFor(tool, id);
      if (existingWinner) {
        aliases.set(keyOf(tool, requestedId), keyOf(tool, id));
        if (existingWinner.pty && (existingWinner.status === "running" || existingWinner.status === "starting")) return viewOf(existingWinner);
      }
    }
    if (tool === "cursor" || tool === "deepseek" || tool === "antigravity") return openHeadless(stored, tool);
    const held = runtimes.get(keyOf(tool, id));
    if (held?.takenOver && held.pty) return viewOf(held);
    const inbox = externalInbox(tool, id);
    if (inbox) return followTool(tool, id, stored, inbox);
    // Starting a separate process here would fork the conversation away from the desktop app, which would
    // never show what is written from this side. Follow the app's own session instead.
    if (desktopRow(tool, id)) return followTool(tool, id, stored, VIA_WINDOW);
    if (options.desktopOnly) return getSession(tool, id);
    const existing = runtimeFor(tool, id);
    if (existing?.pty && (existing.status === "running" || existing.status === "starting")) return viewOf(existing);
    if (heldElsewhere(id, ownedPids())) throw new ApiError(409, "occupied");
    const pty = launch(tool, stored.cwd, id);
    const runtime: Runtime = {
      id,
      tool,
      cwd: stored.cwd,
      title: stored.title,
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      filePath: stored.filePath,
      resume: id,
    };
    attach(runtime, pty);
    runtimes.set(keyOf(tool, id), runtime);
    if (!runtime.pty) {
      runtime.status = "failed";
      throw new ApiError(500, "failed");
    }
    return viewOf(runtime);
  };

  const madeHere = (tool: ToolId, id: string) => Boolean(runtimeFor(tool, id)?.createdAt || options.madeHere?.has(tool, id));
  const rememberMade = (tool: ToolId, id: string, runtime?: Runtime) => {
    if (runtime) runtime.createdAt ??= new Date().toISOString();
    try {
      options.madeHere?.add(tool, id);
    } catch (error) {
      console.warn(`[create] could not record new ${tool} session ${id}: ${error instanceof Error ? error.message : error}`);
    }
    // A session moving from its stand-in id to the real one takes its name along.
    if (runtime?.name) {
      try {
        options.names?.set(tool, id, runtime.name);
      } catch (error) {
        console.warn(`[create] could not name ${tool} session ${id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  };
  /** The page's name for a session, from the running session or the store; empty when it was given none. */
  const nameOf = (tool: ToolId, id: string, runtime?: Runtime | null) => runtime?.name || options.names?.get(tool, id) || "";

  const filesFor = (tool: ToolId) =>
    tool === "claude" ? listClaudeSessionFiles(options.roots.claudeProjectsDir) : listCodexSessionFiles(options.roots.codexSessionsDir);

  /**
   * A new DeepSeek Harness session exists only once its first message runs: the tool names it then. Until that, the
   * page holds it under a stand-in id, which keeps answering after the real one is known.
   */
  const createDeepseek = async (workspacePath: string, allowNew = false, name = ""): Promise<SessionView> => {
    if (!allowNew && !workspaceKnown("deepseek", workspacePath)) throw new ApiError(404, "unknown_workspace");
    if (!existsSync(workspacePath)) throw new ApiError(409, "missing_workspace");
    let made: string | null = null;
    if (options.deepseekApp?.available()) {
      try {
        made = await options.deepseekApp.create(workspacePath);
      } catch (error) {
        if (error instanceof DeepseekAppError && error.reason === "refused") throw new ApiError(502, "create_failed");
      }
    }
    if (!made && !options.startDeepseek) throw new ApiError(500, "failed");
    const standIn = made ?? `new-${randomUUID()}`;
    const runtime: Runtime = {
      id: standIn,
      tool: "deepseek",
      cwd: workspacePath,
      title: "新会话",
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      headless: true,
      ...(name ? { name } : {}),
    };
    rememberMade("deepseek", standIn, runtime);
    runtimes.set(keyOf("deepseek", standIn), runtime);
    return viewOf(runtime);
  };

  /**
   * A new Antigravity session exists once its first CLI run emits a `conversation_id`. Until then, the page holds it
   * under a stand-in id, which keeps answering after the real id is known.
   */
  const createAntigravity = async (workspacePath: string, allowNew = false, name = ""): Promise<SessionView> => {
    if (!allowNew && !workspaceKnown("antigravity", workspacePath)) throw new ApiError(404, "unknown_workspace");
    if (!existsSync(workspacePath)) throw new ApiError(409, "missing_workspace");
    if (!options.startAntigravity) throw new ApiError(500, "failed");
    const standIn = `new-${randomUUID()}`;
    const runtime: Runtime = {
      id: standIn,
      tool: "antigravity",
      cwd: workspacePath,
      title: "新会话",
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      headless: true,
      ...(name ? { name } : {}),
    };
    rememberMade("antigravity", standIn, runtime);
    runtimes.set(keyOf("antigravity", standIn), runtime);
    return viewOf(runtime);
  };

  const createCursor = async (workspacePath: string, allowNew = false, name = ""): Promise<SessionView> => {
    if (!allowNew && !workspaceKnown("cursor", workspacePath)) throw new ApiError(404, "unknown_workspace");
    if (!existsSync(workspacePath)) throw new ApiError(409, "missing_workspace");
    if (!options.createCursorChat) throw new ApiError(500, "failed");
    let id: string;
    try {
      id = await options.createCursorChat(workspacePath);
    } catch {
      throw new ApiError(504, "create_failed");
    }
    const runtime: Runtime = {
      id,
      tool: "cursor",
      cwd: workspacePath,
      title: "新会话",
      status: "running",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      filePath: `cursor:${id}`,
      headless: true,
      ...(name ? { name } : {}),
    };
    rememberMade("cursor", id, runtime);
    runtimes.set(keyOf("cursor", id), runtime);
    return viewOf(runtime);
  };

  /**
   * Starts a new session in a folder and hands it back as soon as its terminal is up.
   * Claude Code is given the session's id up front. Codex writes its session file only once the first message
   * is sent, so its session goes by a stand-in id until that file appears, then by the real one; the stand-in
   * keeps answering, so a page that still uses it follows along.
   */
  const create = async (tool: ToolId, workspacePath: string, createOptions: { allowNew?: boolean; name?: string } = {}): Promise<SessionView> => {
    const allowNew = createOptions.allowNew === true;
    const name = createOptions.name?.trim() ?? "";
    if (tool === "cursor") return createCursor(workspacePath, allowNew, name);
    if (tool === "deepseek") return createDeepseek(workspacePath, allowNew, name);
    if (tool === "antigravity") return createAntigravity(workspacePath, allowNew, name);
    if (options.desktopOnly) throw new ApiError(409, "desktop_create_required");
    if (!allowNew && !workspaceKnown(tool, workspacePath)) throw new ApiError(404, "unknown_workspace");
    if (!existsSync(workspacePath)) throw new ApiError(409, "missing_workspace");
    if (tool === "claude" && options.createDesktop && (await desktopMayCreate())) {
      // Nothing starts yet: the first message decides where the session lives.
      const draftId = randomUUID();
      const draft: Runtime = {
        id: draftId,
        tool,
        cwd: workspacePath,
        title: "新会话",
        status: "running",
        buffer: "",
        mirror: createScreenMirror(),
        sockets: new Set(),
        draft: true,
        ...(name ? { name } : {}),
      };
      rememberMade(tool, draftId, draft);
      runtimes.set(keyOf(tool, draftId), draft);
      return viewOf(draft);
    }
    const before = new Set(filesFor(tool));
    const beforeThreads = tool === "codex" ? new Set(indexSessions(options.roots).codex.map((session) => session.id)) : new Set<string>();
    const newId = tool === "claude" ? randomUUID() : undefined;
    const pty = launch(tool, workspacePath, undefined, newId);
    const runtime: Runtime = {
      id: newId ?? `pending-${pty.pid}`,
      tool,
      cwd: workspacePath,
      title: "新会话",
      status: "starting",
      buffer: "",
      mirror: createScreenMirror(),
      sockets: new Set(),
      ...(newId
        ? { filePath: path.join(options.roots.claudeProjectsDir, encodeClaudeProject(workspacePath), `${newId}.jsonl`), resume: newId }
        : {}),
      ...(name ? { name } : {}),
    };
    attach(runtime, pty);
    if (newId) rememberMade(tool, newId, runtime);
    else runtime.createdAt = new Date().toISOString();
    runtimes.set(keyOf(tool, runtime.id), runtime);

    if (!newId) {
      // Find the Codex session file once it exists and move the session over to its real id.
      const standIn = runtime.id;
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (Date.now() - startedAt > FOLLOW_NEW_MS) {
          clearInterval(timer);
          timers.delete(timer);
          return;
        }
        // Another Codex in the same folder can write a session file meanwhile. Only the file that starts with
        // the message sent from here is this one.
        const sent = runtime.codexStartupPrompt ?? runtime.echo;
        const appeared = sent ? new Set(filesFor(tool).filter((file) => !before.has(file))) : undefined;
        const stored = sent && appeared && indexSessions(options.roots)[tool].find(
          (session) =>
            (appeared.has(session.filePath) || (tool === "codex" && isCodexHistoryReference(session.filePath) && !beforeThreads.has(session.id))) &&
            samePath(session.cwd, workspacePath) &&
            (isCodexHistoryReference(session.filePath) ? readSession(tool, session.filePath)?.messages ?? [] : session.messages)
              .some((message) => message.role === "user" && sameWords(message.text) === sameWords(sent)),
        );
        if (!stored && runtime.pty && (runtime.status === "running" || runtime.status === "starting")) return;
        clearInterval(timer);
        timers.delete(timer);
        if (!stored) return;
        runtime.id = stored.id;
        runtime.filePath = stored.filePath;
        runtime.resume = stored.id;
        runtime.codexStartupPrompt = undefined;
        if (stored.title) runtime.title = stored.title;
        rememberMade(tool, stored.id, runtime);
        runtimes.set(keyOf(tool, stored.id), runtime);
        // The stand-in stays as a second name for the same session.
        runtimes.set(keyOf(tool, standIn), runtime);
        emit(tool, standIn);
      }, pollMs);
      timers.add(timer);
    }

    // Wait for its first screen: either ready for a message, or asking whether to trust the folder.
    const started = Date.now();
    let seen = 0;
    let quietSince = Date.now();
    for (;;) {
      if (!runtime.pty) {
        runtime.status = "create_failed";
        throw new ApiError(504, "create_failed");
      }
      const length = runtime.buffer.length;
      if (length !== seen) {
        seen = length;
        quietSince = Date.now();
      }
      // A terminal that prints nothing at all is handed over anyway; the page follows its screen from there.
      const quiet = Date.now() - quietSince >= CREATE_QUIET_MS;
      if (seen > 0 ? asksForTrust(runtime.mirror.lines()) || quiet : Date.now() - started >= CREATE_QUIET_MS * 2) break;
      if (Date.now() - started > CREATE_TIMEOUT_MS) break;
      await pause(150);
    }
    if (runtime.status === "starting") runtime.status = "running";
    return viewOf(runtime);
  };

  /** Answers the question the terminal is asking (for now: whether to trust the folder). */
  const answer = (tool: ToolId, id: string, choice: "trust" | "cancel"): SessionView => {
    const runtime = runtimes.get(keyOf(tool, id));
    if (!runtime?.pty) throw new ApiError(404, "unknown_session");
    const keys = trustKeys(runtime.mirror.lines(), choice);
    if (!keys) throw new ApiError(409, "no_question");
    runtime.pty.write(keys);
    return viewOf(runtime);
  };

  /**
   * One menu key into the session's own terminal, for a question the page cannot read as a menu (several questions in
   * tabs, ticks to set). Only the keys in TERMINAL_KEYS: nothing that types text or leaves the tool.
   */
  const pressKey = (tool: ToolId, id: string, key: TerminalKey) => {
    // By the id the page holds, which is an earlier one once Claude Code has continued the session under a new
    // id: looked up plainly, the keys of the card were refused there and pressing them did nothing.
    const runtime = runtimeFor(tool, id);
    if (!runtime?.pty || runtime.status !== "running") throw new ApiError(404, "unknown_session");
    runtime.enterWatch = undefined;
    runtime.pty.write(TERMINAL_KEYS[key]);
  };

  const close = (tool: ToolId, id: string): SessionView => {
    const runtime = runtimeFor(tool, id);
    if (!runtime) throw new ApiError(404, "unknown_session");
    if (runtime.headless) {
      runtime.stop?.();
      runtime.stop = undefined;
      runtime.pendingTurn = false;
      runtime.status = "exited";
      const view = viewOf(runtime);
      runtimes.delete(keyOf(tool, id));
      return { ...view, status: "exited", sendEnabled: false };
    }
    if (runtime.inbox && !runtime.pty) {
      const view = viewOf(runtime);
      runtimes.delete(keyOf(tool, id));
      return { ...view, status: "occupied", sendEnabled: false };
    }
    runtime.pty?.kill();
    if (runtime.status === "running" || runtime.status === "starting") runtime.status = "exited";
    return viewOf(runtime);
  };

  const watchWebFollowUps = (runtime: Runtime) => {
    if (runtime.webFollowUpTimer) return;
    const { tool, id } = runtime;
    const timer = setInterval(() => {
      const next = runtime.webFollowUps?.[0];
      if (!next || runtime.status !== "running" || runtimeFor(tool, id) !== runtime || runtime.webFollowUpError) {
        clearInterval(timer);
        timers.delete(timer);
        runtime.webFollowUpTimer = undefined;
        return;
      }
      if (runtime.sendingWebFollowUp || runtime.codexPtySending || runtime.codexSending) return;
      if (tool === "claude") followClaudeRollover(runtime, true);
      if (runtime.compactingSince !== undefined) {
        if (!compactionFinished(runtime)) return;
        runtime.compactingSince = undefined;
      }
      const view = viewOf(runtime);
      if (view.messages.some((message) => message.role === "turn" && !message.endedAt)) return;
      const codexLock = tool === "codex" && view.prompt?.id === "codex-session-lock";
      if (!view.sendEnabled && !codexLock) return;
      runtime.sendingWebFollowUp = true;
      void send(tool, id, next.text, { replaceDraft: next.replaceDraft }, true).then(
        () => { runtime.webFollowUps?.shift(); },
        (error: unknown) => {
          const code = error instanceof ApiError ? error.code : "failed";
          if (code !== "not_idle") runtime.webFollowUpError = code;
        },
      ).finally(() => {
        runtime.sendingWebFollowUp = false;
        emit(tool, id);
      });
    }, pollMs);
    timer.unref();
    timers.add(timer);
    runtime.webFollowUpTimer = timer;
  };

  const send = async (tool: ToolId, id: string, text: string, sendOptions: { replaceDraft?: boolean } = {}, fromQueue = false) => {
    if (!text.trim() || text.length > MAX_TEXT) throw new ApiError(400, "bad_request");
    let runtime = runtimeFor(tool, id);
    if (runtime?.status === "running" && (tool === "claude" || tool === "codex")) {
      const turnActive = viewOf(runtime).messages.some((message) => message.role === "turn" && !message.endedAt);
      const replying = runtime.sendingWebFollowUp || runtime.codexPtySending || runtime.codexSending || turnActive ||
        runtime.compactingSince !== undefined;
      // A long context is compacted first; the message waits in the queue and goes once that is over.
      // Never auto-compact right before the person's own `/compact` or `/clear`.
      const manualReset = /^\/(compact|clear)\b/i.test(text.trim());
      const compacting = !replying && !manualReset && startAutoCompact(runtime);
      if (compacting && fromQueue) throw new ApiError(409, "not_idle");
      if (!fromQueue && (replying || compacting || runtime.webFollowUps?.length)) {
        if (tool === "claude" && runtime.pty && !runtime.mirror.allowsInput()) throw new ApiError(409, "not_idle");
        (runtime.webFollowUps ??= []).push({ text, replaceDraft: sendOptions.replaceDraft });
        runtime.webFollowUpError = undefined;
        watchWebFollowUps(runtime);
        emit(tool, id);
        return;
      }
      if (fromQueue && turnActive) {
        throw new ApiError(409, "not_idle");
      }
    }
    if (runtime?.codexPtySending) throw new ApiError(409, "not_idle");
    // A session taken over here keeps its own process; going back to the window would drop it.
    const inbox = runtime?.pty && !runtime.takenOver ? externalInbox(tool, id) ?? (desktopRow(tool, id) ? VIA_WINDOW : null) : null;
    if (runtime && inbox) {
      followTool(tool, id, { cwd: runtime.cwd, title: runtime.title, filePath: runtime.filePath ?? "" }, inbox);
      runtime = runtimeFor(tool, id);
    }
    // Codex keeps a single writer per thread. When its desktop app (or another CLI) holds it, resume shows a
    // lock card: press R once in case the owner just left, and if the card stays, hand the text to the local
    // daemon instead — the interactive TUI cannot type, but queue still reaches the same thread.
    if (tool === "codex" && runtime?.pty && !runtime.codexSending) {
      const terminal = runtime.pty;
      const retry = screenAnswerKeys(runtime.mirror.lines(), "codex-session-lock", "retry");
      if (retry) {
        runtime.codexSending = true;
        try {
          terminal.write(retry);
          for (let waited = 0; waited < 2_000 && runtime.pty === terminal && !runtime.mirror.allowsInput(); waited += 100) {
            await pause(100);
          }
          if (screenAnswerKeys(runtime.mirror.lines(), "codex-session-lock", "retry")) {
            if (!options.queueCodex) throw new ApiError(409, "codex_session_in_use");
            try {
              await options.queueCodex(runtime.id, runtime.cwd, text);
            } catch (error) {
              console.warn(`[codex] could not queue while another app holds the session: ${error instanceof Error ? error.message : "failed"}`);
              if (error instanceof CodexDaemonElevationError) throw new ApiError(502, "codex_daemon_elevated");
              throw new ApiError(409, "codex_session_in_use");
            }
            const locked = viewOf(runtime);
            runtime.echo = text;
            runtime.echoSeen = locked.messages.filter(
              (message) => message.role === "user" && message.id !== "pending-user" && !message.id.startsWith("queued-") &&
                sameWords(message.text) === sameWords(text),
            ).length;
            runtime.echoAt = new Date().toISOString();
            runtime.pendingTurn = true;
            emit(tool, id);
            return;
          }
        } finally {
          runtime.codexSending = false;
        }
      }
    }
    const current = runtime ? viewOf(runtime) : null;
    if (!runtime || !current?.sendEnabled) throw new ApiError(409, "not_idle");
    const inTurn = Boolean(current.messages.some((message) => message.role === "turn" && !message.endedAt));
    const desktopHistory = tool === "codex" && isCodexHistoryReference(runtime.filePath ?? "");
    const remember = () => {
      if (inTurn) {
        const seen = current.messages.filter((message) => message.role === "user" && message.text === text).length;
        runtime.queued = [...(runtime.queued ?? []), { text, seen, at: Date.now() }];
        return;
      }
      runtime.echo = text;
      runtime.echoSeen = current.messages.filter(
        (message) => message.role === "user" && message.id !== "pending-user" && !message.id.startsWith("queued-") &&
          sameWords(message.text) === sameWords(text),
      ).length;
      runtime.echoAt = new Date().toISOString();
      runtime.pendingTurn = true;
    };
    const forget = () => {
      if (runtime.queued?.at(-1)?.text === text) {
        runtime.queued = runtime.queued.slice(0, -1);
        if (!runtime.queued.length) runtime.queued = undefined;
      }
      if (runtime.echo === text) {
        runtime.echo = undefined;
        runtime.pendingTurn = false;
      }
    };
    const screenLocked = async () => {
      try {
        return Boolean(await options.workstationLocked?.());
      } catch {
        return false;
      }
    };
    /**
     * Runs the reply with Cursor's command-line agent. A run that fails at once (not signed in, say) is reported to
     * the page instead of letting the message vanish; one still going after a few seconds is treated as started.
     * Follow-ups are queued rather than killing the active run (that used to wipe the next message's echo).
     */
    const startCursorReply = async (target: Runtime, reply: string) => {
      if (!options.startCursor) return false;
      const runId = (target.cliRunId = (target.cliRunId ?? 0) + 1);
      const previous = target.stop;
      target.stop = undefined;
      previous?.();
      target.takenOver = true;
      let settle: (result: { code: number; output: string } | null) => void = () => {};
      const early = new Promise<{ code: number; output: string } | null>((resolve) => {
        settle = resolve;
      });
      const wait = setTimeout(() => settle(null), options.cursorStartWaitMs ?? CURSOR_EARLY_EXIT_MS);
      const run = options.startCursor(target.id, target.cwd, reply, (code, output = "") => {
        if (target.cliRunId !== runId) return;
        clearTimeout(wait);
        settle({ code, output });
        if (target.stop === run.kill) target.stop = undefined;
        if (code !== 0) {
          target.takenOver = false;
          target.pendingTurn = false;
          // Keep echo when send already returned: the draft is gone from the box, so the words must stay in the chat.
          console.warn(`[cursor agent] reply failed (exit ${code}): ${output.trim().slice(-400)}`);
          emit(tool, id);
          return;
        }
        target.takenOver = false;
        target.echo = undefined;
        target.pendingTurn = false;
        emit(tool, id);
        const next = target.cursorCliQueue?.shift();
        if (next === undefined) return;
        const stored = target.filePath ? readSession("cursor", target.filePath, options.roots.cursorStateDb) : null;
        target.echo = next;
        target.echoSeen = stored?.messages.filter((message) => message.role === "user" && sameWords(message.text) === sameWords(next)).length ?? 0;
        target.echoAt = new Date().toISOString();
        target.pendingTurn = true;
        emit(tool, id);
        void startCursorReply(target, next).catch((error) => {
          target.cursorCliQueue = [next, ...(target.cursorCliQueue ?? [])];
          target.echo = undefined;
          target.pendingTurn = false;
          console.warn(`[cursor agent] queued reply failed: ${error instanceof Error ? error.message : "failed"}`);
          emit(tool, id);
        });
      });
      target.stop = run.kill;
      emit(tool, id);
      const result = await early;
      if (result && result.code !== 0) {
        target.takenOver = false;
        forget();
        if (/authentication required|agent login|not logged in|unauthori[sz]ed/i.test(result.output)) throw new ApiError(502, "cursor_login");
        throw new ApiError(502, "cursor_cli_failed");
      }
      return true;
    };
    /**
     * Runs one DeepSeek Harness reply. A run that fails at once (no API key, say) is reported to the page instead of
     * letting the message vanish; one still going after a few seconds is treated as started. A new session moves
     * over to the id the tool gives it.
     */
    const startDeepseekReply = async (target: Runtime, reply: string) => {
      if (!options.startDeepseek) throw new ApiError(500, "failed");
      target.stop?.();
      target.takenOver = true;
      const standIn = target.filePath ? undefined : target.id;
      let settle: (result: DeepseekRunResult | null) => void = () => {};
      const early = new Promise<DeepseekRunResult | null>((resolve) => {
        settle = resolve;
      });
      const wait = setTimeout(() => settle(null), options.cursorStartWaitMs ?? CURSOR_EARLY_EXIT_MS);
      const run = options.startDeepseek(target.cwd, reply, standIn ? undefined : target.id, (result) => {
        clearTimeout(wait);
        settle(result);
        if (target.stop === run.kill) target.stop = undefined;
        if (result.code !== 0) {
          target.echo = undefined;
          target.pendingTurn = false;
          console.warn(`[deepseek] reply failed (${result.errorCode || result.code}): ${(result.error ?? "").slice(-400)}`);
        }
        emit("deepseek", standIn ?? target.id);
      });
      target.stop = run.kill;
      if (standIn) {
        run.session.then(
          (sessionId) => {
            target.id = sessionId;
            target.filePath = deepseekSessionFile(options.roots.deepseekSessionsDir, sessionId) ?? undefined;
            rememberMade("deepseek", sessionId, target);
            runtimes.set(keyOf("deepseek", sessionId), target);
            emit("deepseek", standIn);
          },
          () => {},
        );
      }
      emit("deepseek", standIn ?? target.id);
      const result = await early;
      if (result && result.code !== 0) {
        target.takenOver = false;
        forget();
        if (result.errorCode === "MISSING_CREDENTIAL") throw new ApiError(502, "deepseek_key");
        if (result.errorCode === "AUTH") throw new ApiError(502, "deepseek_auth");
        throw new ApiError(502, "deepseek_failed");
      }
    };
    const startAntigravityReply = async (target: Runtime, reply: string, appDataDir?: string) => {
      if (!options.startAntigravity) throw new ApiError(500, "failed");
      target.stop?.();
      target.takenOver = true;
      const standIn = target.id.startsWith("new-") ? target.id : undefined;
      let settle: (result: AntigravityRunResult | null) => void = () => {};
      const early = new Promise<AntigravityRunResult | null>((resolve) => {
        settle = resolve;
      });
      const wait = setTimeout(() => settle(null), options.cursorStartWaitMs ?? 15_000);
      const run = options.startAntigravity(target.cwd, reply, standIn ? undefined : target.id, (result) => {
        clearTimeout(wait);
        settle(result);
        if (target.stop === run.kill) target.stop = undefined;
        if (result.code !== 0) {
          target.echo = undefined;
          target.pendingTurn = false;
          console.warn(`[antigravity] reply failed (${result.errorCode || result.code}): ${(result.error ?? "").slice(-400)}`);
        }
        emit("antigravity", standIn ?? target.id);
      }, appDataDir);
      target.stop = run.kill;
      run.started?.then(() => {
        clearTimeout(wait);
        settle(null);
      });
      if (standIn) {
        run.session.then(
          (sessionId) => {
            target.id = sessionId;
            target.filePath = antigravitySessionFile(options.roots.antigravityDirs, sessionId) ?? undefined;
            rememberMade("antigravity", sessionId, target);
            runtimes.set(keyOf("antigravity", sessionId), target);
            emit("antigravity", standIn);
          },
          () => {},
        );
      }
      emit("antigravity", standIn ?? target.id);
      const result = await early;
      if (result && result.code !== 0) {
        target.takenOver = false;
        forget();
        if (result.errorCode === "AUTH") throw new ApiError(502, "antigravity_login");
        if (result.errorCode === "NOT_FOUND") throw new ApiError(409, "antigravity_app_session");
        throw new ApiError(502, "antigravity_failed");
      }
    };
    if (tool === "antigravity") {
      if (!runtime.filePath && !runtime.id.startsWith("new-")) {
        runtime.filePath = antigravitySessionFile(options.roots.antigravityDirs, runtime.id) ?? undefined;
      }
      const stored = runtime.filePath ? readSession("antigravity", runtime.filePath, undefined, runtime.cwd) : null;
      if (stored?.antigravityAppOnly) {
        // The app's window is the way in while it can be used, so the reply shows there as it is written. With the
        // screen locked (no window can be typed into), the app closed, or its window not to be found, agy continues
        // the same conversation in the app's own data folder instead, and the page follows it from there.
        const viaCli = () => {
          if (!options.startAntigravity) throw new ApiError(409, "antigravity_app_session");
          console.warn(`[antigravity] ${runtime.id}: the desktop window cannot take it; continuing with agy in the app's data folder`);
          return startAntigravityReply(runtime, text, "antigravity");
        };
        const windowUsable = Boolean(options.submitAntigravityDesktop) &&
          (options.antigravityDesktopOpen ? options.antigravityDesktopOpen() : true) && !options.workstationLocked?.();
        if (!windowUsable) {
          remember();
          await viaCli();
          emit(tool, id);
          return;
        }
        remember();
        try {
          await options.submitAntigravityDesktop!(stored.title || runtime.title, text, sendOptions.replaceDraft === true);
          runtime.takenOver = false;
          emit(tool, id);
          return;
        } catch (error) {
          const reason = error instanceof Error ? error.message : "failed";
          // Nothing reached the window: the same words go through agy. ("unsent" did reach it, so it is not sent twice.)
          if ((reason === "locked" || reason === "missing" || reason === "unavailable") && options.startAntigravity) {
            await viaCli();
            emit(tool, id);
            return;
          }
          forget();
          if (reason === "draft") throw new ApiError(409, "desktop_draft");
          // Typed into the window but never submitted: the words are on the computer, so say that rather than
          // letting the page believe the message went.
          if (reason === "unsent") throw new ApiError(502, "antigravity_desktop_unsent");
          if (reason === "locked") throw new ApiError(502, "antigravity_desktop_locked");
          if (reason === "missing") throw new ApiError(502, "antigravity_desktop_missing");
          if (reason === "unavailable") throw new ApiError(502, "antigravity_desktop_unavailable");
          throw new ApiError(502, "antigravity_desktop_failed");
        }
      }
      remember();
      await startAntigravityReply(runtime, text);
      emit(tool, id);
      return;
    }
    if (tool === "deepseek") {
      // The file of a session started from here is only known once the tool has written it.
      if (!runtime.filePath && !runtime.id.startsWith("new-")) runtime.filePath = deepseekSessionFile(options.roots.deepseekSessionsDir, runtime.id) ?? undefined;
      remember();
      const app = options.deepseekApp;
      if (app?.available()) {
        try {
          if (runtime.id.startsWith("new-")) {
            const standIn = runtime.id;
            const made = await app.create(runtime.cwd);
            runtime.id = made;
            rememberMade("deepseek", made, runtime);
            runtimes.set(keyOf("deepseek", made), runtime);
            emit("deepseek", standIn);
          }
          // A message sent while a reply runs waits for the next turn, as one typed into the app does.
          await app.prompt(runtime.id, text, "queue");
          runtime.takenOver = false;
          emit(tool, id);
          return;
        } catch (error) {
          if (error instanceof DeepseekAppError && error.reason === "refused") {
            forget();
            console.warn(`[deepseek app] refused (${error.code}): ${error.message}`);
            throw new ApiError(502, "deepseek_app_refused");
          }
          // Unreachable: the command line below can still answer the sessions it may continue.
        }
      }
      const stored = runtime.filePath ? readSession("deepseek", runtime.filePath) : null;
      if (stored?.agentPreset) {
        forget();
        throw new ApiError(409, "deepseek_app_session");
      }
      await startDeepseekReply(runtime, text);
      emit(tool, id);
      return;
    }
    if (runtime.draft) {
      await startDraft(runtime, text);
      remember();
      emit(tool, id);
      return;
    }
    if (runtime.headless) {
      // Without the window transport (MirrorMixCloud wires none) the reply runs in Cursor's command-line agent.
      if (!options.submitCursor) {
        // A second send while the agent is still running used to kill that run and wipe the new echo; queue instead.
        if (runtime.takenOver && runtime.stop) {
          (runtime.cursorCliQueue ??= []).push(text);
          emit(tool, id);
          return;
        }
        remember();
        emit(tool, id);
        if (await startCursorReply(runtime, text)) return;
        forget();
        emit(tool, id);
        throw new ApiError(502, "cursor_failed");
      }
      const title = (runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb)?.title : "") || runtime.title;
      remember();
      emit(tool, id);
      try {
        await options.submitCursor(title, text);
        runtime.takenOver = false;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        // The window cannot be typed into (the screen is locked, it is minimized while someone is at the computer, or
        // it would not send): run the reply with Cursor's command-line agent instead, which needs no window.
        if ((reason === "locked" || reason === "failed" || reason === "minimized") && (await startCursorReply(runtime, text))) return;
        forget();
        if (reason === "busy") throw new ApiError(409, "not_idle");
        if (reason === "locked") throw new ApiError(502, "cursor_locked");
        if (reason === "minimized") throw new ApiError(502, "cursor_minimized");
        if (reason === "missing") throw new ApiError(502, "cursor_unavailable");
        throw new ApiError(502, "cursor_failed");
      }
      emit(tool, id);
      return;
    }
    // Whether the page was already shown the message (as sent, its round under way) before it was delivered.
    let shownEarly = false;
    const abandonEarly = () => {
      if (!shownEarly) return;
      forget();
      shownEarly = false;
      emit(tool, id);
    };
    if (runtime.inbox && !runtime.pty) {
      // Typing into the desktop window takes a few seconds. The page shows the message at once and the round's clock
      // starts now, so the wait counts as part of the reply; it is taken back if the window and every fallback refuse.
      remember();
      shownEarly = true;
      emit(tool, id);
      // The desktop app's own name for the session is what its sidebar shows, so that is what to look for there.
      const title =
        (tool === "claude" ? options.desktopSession?.(id)?.title : options.codexDesktopSession?.(id)?.title) ||
        (runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb)?.title : "") ||
        runtime.title;
      try {
        if (tool === "codex" && options.submitCodex) {
          runtime.codexSending = true;
          const copies = runtime.echoSeen ?? 0;
          await options.submitCodex(title, text, runtime.id, ...(sendOptions.replaceDraft ? [true] : []));
          if (desktopHistory && !inTurn) {
            const deadline = Date.now() + (options.codexReceiptMs ?? ECHO_GRACE_MS);
            const sent = sameWords(text);
            for (;;) {
              const observed = readSession("codex", runtime.filePath!)?.messages.filter(
                (message) => message.role === "user" && sameWords(message.text) === sent,
              ).length ?? 0;
              if (observed > copies) break;
              const left = deadline - Date.now();
              if (left <= 0) throw new ApiError(502, "codex_delivery_unconfirmed");
              await pause(Math.min(pollMs, left));
            }
          }
        } else if (options.submitDesktop) await options.submitDesktop(title, text, ...(sendOptions.replaceDraft ? [true] : []));
        else await (options.injectClaude ?? injectClaudeInbox)(runtime.inbox, text);
      } catch (error) {
        if (error instanceof ApiError) {
          abandonEarly();
          throw error;
        }
        const reason = error instanceof Error ? error.message : "";
        if (reason === "busy") {
          abandonEarly();
          throw new ApiError(409, "not_idle");
        }
        if (reason === "draft") {
          abandonEarly();
          throw new ApiError(409, "desktop_draft");
        }
        // The app's list does not show the session (an old one, say). Nobody at a phone can go and click it open
        // there, so MirrorMixCloud runs it itself; only desktop-only mode, which never starts a CLI, gives up.
        if (reason === "missing" && options.desktopOnly) {
          abandonEarly();
          throw new ApiError(502, tool === "codex" ? "codex_unavailable" : "desktop_unavailable");
        }
        if (reason === "missing" && tool === "claude" && runtime.inbox === VIA_WINDOW) {
          try {
            await takeOver(runtime, text, "desktop_unavailable");
          } catch (fallbackError) {
            abandonEarly();
            throw fallbackError;
          }
        } else if (reason === "missing" && tool === "claude") {
          throw new ApiError(502, "desktop_unavailable");
        } else if (tool === "codex") {
          // The fallback depends on whether the screen can accept terminal input.
          if (options.desktopOnly) {
            abandonEarly();
            throw new ApiError(502, reason === "locked" ? "codex_locked" : reason === "missing" ? "codex_unavailable" : "codex_failed");
          }
          // While the screen is locked Codex's background service takes it without a terminal of its own.
          let queued = false;
          if (reason === "locked" && options.queueCodex) {
            try {
              await options.queueCodex(runtime.id, runtime.cwd, text);
              queued = true;
            } catch (error) {
              console.warn(`[codex] could not queue while the screen is locked: ${error instanceof Error ? error.message : "failed"}`);
              if (error instanceof CodexDaemonElevationError) {
                abandonEarly();
                throw new ApiError(502, "codex_daemon_elevated");
              }
            }
          }
          if (!queued) {
            if (reason === "locked" || desktopHistory || inTurn) {
              abandonEarly();
              throw new ApiError(502, reason === "locked" ? "codex_locked" : reason === "missing" ? "codex_unavailable" : "codex_failed");
            }
            try {
              await takeOver(runtime, text, reason === "locked" ? "codex_locked" : "codex_failed");
            } catch (fallbackError) {
              abandonEarly();
              throw fallbackError;
            }
          }
        } else if (reason === "locked") {
          // The screen is locked, so the window cannot take the text. A process that is already running still
          // accepts it on its own pipe, which does not need the desktop.
          const pipe = usableInbox(runtime.inbox) ?? externalInbox(tool, id);
          if (pipe) {
            try {
              await (options.injectClaude ?? injectClaudeInbox)(pipe, text);
            } catch {
              try {
                await takeOver(runtime, text, "desktop_locked");
              } catch (fallbackError) {
                abandonEarly();
                throw fallbackError;
              }
            }
          } else {
            try {
              await takeOver(runtime, text, "desktop_locked");
            } catch (fallbackError) {
              abandonEarly();
              throw fallbackError;
            }
          }
        }
        // The window took the words but would not send them (no Send button showed, say). A Claude Code that is
        // running for the session still takes the message on its own pipe, as when the screen is locked; only
        // without one does the session run here, or the error reach the page.
        else {
          const pipe = tool === "claude" ? usableInbox(runtime.inbox) ?? externalInbox(tool, id) : null;
          let delivered = false;
          if (pipe) {
            try {
              await (options.injectClaude ?? injectClaudeInbox)(pipe, text);
              delivered = true;
            } catch (error) {
              console.warn(`[claude] the window and the pipe both refused the message: ${error instanceof Error ? error.message : "failed"}`);
            }
          }
          if (!delivered) {
            if (runtime.inbox === VIA_WINDOW) {
              try {
                await takeOver(runtime, text, "inbox_failed");
              } catch (fallbackError) {
                abandonEarly();
                throw fallbackError;
              }
            } else {
              abandonEarly();
              throw new ApiError(502, "inbox_failed");
            }
          }
        }
      } finally {
        runtime.codexSending = false;
        if (tool === "codex") emit(tool, id);
      }
    } else if (runtime.pty) {
      // The Codex terminal stops reading keystrokes while the screen is locked. The daemon still accepts a queued message.
      if (runtime.tool === "codex" && (await screenLocked())) {
        if (!runtime.resume) {
          // Codex creates a thread when it receives its first prompt. Start with that prompt so no keys
          // need to reach the locked terminal, then let the new-session watcher bind the saved thread.
          if (!runtime.pty || runtime.status !== "running" || runtime.codexSending || runtime.pendingTurn) {
            throw new ApiError(409, "not_idle");
          }
          const previous = runtime.pty;
          const next = launch("codex", runtime.cwd, undefined, undefined, text);
          runtime.codexSending = true;
          runtime.codexStartupPrompt = text;
          runtime.buffer = "";
          runtime.mirror = createScreenMirror();
          remember();
          attach(runtime, next, text);
          previous.kill();
          emit(tool, id);
          try {
            const deadline = Date.now() + (options.codexReceiptMs ?? CODEX_STARTUP_RECEIPT_MS);
            while (!runtime.resume) {
              const left = deadline - Date.now();
              if (left <= 0) throw new ApiError(502, "codex_delivery_unconfirmed");
              await pause(Math.min(pollMs, left));
              if (asksForTrust(runtime.mirror.lines())) throw new ApiError(409, "codex_start_trust");
              if (!runtime.resume && !runtime.pty) throw new ApiError(502, "codex_failed");
            }
            return;
          } finally {
            runtime.codexSending = false;
            emit(tool, id);
          }
        }
        if (!options.queueCodex) throw new ApiError(502, "codex_locked");
        try {
          await options.queueCodex(runtime.id, runtime.cwd, text);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "failed";
          console.warn(`[codex] could not queue while the screen is locked: ${reason}`);
          throw new ApiError(502, error instanceof CodexDaemonElevationError ? "codex_daemon_elevated" : "codex_locked");
        }
      } else if (tool === "codex") {
        const terminal = runtime.pty;
        runtime.codexPtySending = true;
        try {
          terminal.write(codexPaste(text));
          // Codex treats a fast text+Enter burst as pasted input. End the bracketed paste first,
          // then submit a separate key event once its input loop has consumed the text.
          await pause(200);
          if (runtime.pty !== terminal || runtime.status !== "running") throw new ApiError(409, "not_idle");
          if (asksForCodexUpdate(runtime.mirror.lines())) throw new ApiError(409, "not_idle");
          terminal.write("\r");
          // Let the terminal mirror render an immediate refusal before accepting the send.
          await pause(200);
          if (/This conversation is read-only or unavailable[;,.]?\s+no\s+operation\s+was\s+sent/i.test(runtime.mirror.lines().join(" "))) {
            throw new ApiError(409, "codex_read_only");
          }
          await pressUntilSent(runtime, terminal, text);
        } finally {
          runtime.codexPtySending = false;
        }
      } else {
        const terminal = runtime.pty;
        await submitToClaude(runtime, terminal, text);
      }
    } else {
      throw new ApiError(409, "not_idle");
    }
    if (!shownEarly) remember();
    emit(tool, id);
  };

  const desktopMayCreate = async () => {
    try {
      return Boolean(await (options.desktopCanCreate?.() ?? true));
    } catch {
      return false;
    }
  };

  /**
   * Sends the first message of a new Claude session. The desktop app is asked first, so the session shows in its
   * list; the session file it writes is then found by that message and followed like any other desktop session.
   * When the app cannot take it, MirrorMixCloud's own Claude Code starts the session under the id it already has.
   */
  const startDraft = async (runtime: Runtime, text: string) => {
    runtime.draft = false;
    const draftId = runtime.id;
    const before = new Set(filesFor("claude"));
    let reason = "";
    try {
      await options.createDesktop!(runtime.cwd, text);
    } catch (error) {
      reason = error instanceof Error ? error.message : "failed";
    }
    if (!reason) {
      runtime.binding = true;
      runtime.inbox = VIA_WINDOW;
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (!runtime.binding) {
          clearInterval(timer);
          timers.delete(timer);
          return;
        }
        const appeared = filesFor("claude").filter((file) => !before.has(file));
        const stored = appeared.length
          ? indexSessions(options.roots).claude.find(
              (session) =>
                appeared.includes(session.filePath) &&
                samePath(session.cwd, runtime.cwd) &&
                session.messages.some((message) => message.role === "user" && sameWords(message.text) === sameWords(text)),
            )
          : undefined;
        if (!stored) {
          if (Date.now() - startedAt > DESKTOP_BIND_MS) {
            clearInterval(timer);
            timers.delete(timer);
            runtime.binding = false;
            runtime.inbox = undefined;
            runtime.status = "exited";
            runtime.exitNote = "消息已经交给 Claude 桌面版，但没有找到它新建的会话。请在桌面版里查看。";
            emit("claude", draftId);
          }
          return;
        }
        clearInterval(timer);
        timers.delete(timer);
        runtime.binding = false;
        runtime.id = stored.id;
        runtime.filePath = stored.filePath;
        runtime.resume = stored.id;
        if (stored.title) runtime.title = stored.title;
        rememberMade("claude", stored.id, runtime);
        runtimes.set(keyOf("claude", stored.id), runtime);
        // The draft's id stays a second name for the same session, so a page still using it follows along.
        runtimes.set(keyOf("claude", draftId), runtime);
        emit("claude", draftId);
        emit("claude", stored.id);
      }, pollMs);
      timers.add(timer);
      return;
    }
    console.warn(`[claude] new session not started in the desktop app (${reason}); starting it here instead`);
    let pty: PtyLike;
    try {
      pty = launch("claude", runtime.cwd, undefined, draftId);
    } catch {
      throw new ApiError(502, "create_failed");
    }
    runtime.filePath = path.join(options.roots.claudeProjectsDir, encodeClaudeProject(runtime.cwd), `${draftId}.jsonl`);
    runtime.resume = draftId;
    attach(runtime, pty);
    const started = Date.now();
    let seen = 0;
    let quietSince = Date.now();
    for (;;) {
      if (!runtime.pty) throw new ApiError(502, "create_failed");
      // A folder Claude Code has not run in asks to be trusted first. The page shows that question; the message
      // stays in the box to be sent again once it is answered.
      if (asksForTrust(runtime.mirror.lines())) throw new ApiError(409, "trust_first");
      const length = runtime.buffer.length;
      if (length !== seen) {
        seen = length;
        quietSince = Date.now();
      }
      const ready = seen > 0 && (/for shortcuts/i.test(runtime.buffer) || Date.now() - quietSince >= TAKEOVER_QUIET_MS);
      if (ready && runtime.mirror.allowsInput()) break;
      if (Date.now() - started > TAKEOVER_READY_MS) throw new ApiError(504, "create_failed");
      await pause(150);
    }
    const terminal = runtime.pty;
    await submitToClaude(runtime, terminal, text);
  };

  /**
   * Resumes a desktop-app session in MirrorMixCloud's own Claude Code (or Codex) and types the message there.
   * The conversation file is the same one, so this page keeps showing it; the desktop app shows the new turns
   * only once the session is opened there again.
   */
  const takeOver = async (runtime: Runtime, text: string, failure: string) => {
    const claudePromptAtLaunch = runtime.tool === "claude" && failure === "desktop_locked";
    let pty: PtyLike;
    try {
      pty = launch(runtime.tool === "codex" ? "codex" : "claude", runtime.cwd, runtime.id, undefined, claudePromptAtLaunch ? text : undefined);
    } catch {
      throw new ApiError(502, failure);
    }
    runtime.inbox = undefined;
    runtime.takenOver = true;
    runtime.resume = runtime.id;
    runtime.buffer = "";
    runtime.mirror = createScreenMirror();
    runtime.status = "running";
    attach(runtime, pty);
    // A lockscreen Claude takeover receives its prompt at launch, avoiding an unprompted desktop-session resume.
    if (claudePromptAtLaunch) return;
    const started = Date.now();
    let seen = 0;
    let quietSince = Date.now();
    for (;;) {
      if (!runtime.pty) {
        runtime.takenOver = false;
        throw new ApiError(502, failure);
      }
      const length = runtime.buffer.length;
      if (length !== seen) {
        seen = length;
        quietSince = Date.now();
      }
      const ready = seen > 0 && (/for shortcuts|send\s+.*newline/i.test(runtime.buffer) || Date.now() - quietSince >= TAKEOVER_QUIET_MS);
      if (ready && runtime.mirror.allowsInput()) break;
      if (Date.now() - started > TAKEOVER_READY_MS) {
        runtime.pty.kill();
        runtime.takenOver = false;
        throw new ApiError(504, failure);
      }
      await pause(150);
    }
    if (runtime.tool === "codex") {
      // Codex takes the text as a bracketed paste, then Enter on its own once it has read the paste.
      const terminal = runtime.pty;
      terminal.write(codexPaste(text));
      await pause(200);
      if (runtime.pty !== terminal || asksForCodexUpdate(runtime.mirror.lines())) throw new ApiError(502, failure);
      terminal.write("\r");
      await pause(200);
      await pressUntilSent(runtime, terminal, text);
    } else {
      const terminal = runtime.pty;
      await submitToClaude(runtime, terminal, text);
    }
  };

  const interrupt = async (tool: ToolId, id: string) => {
    const runtime = runtimeFor(tool, id);
    if (!runtime) throw new ApiError(404, "unknown_session");
    // A reply run by Cursor's command-line agent for this page is a process of ours.
    // A DeepSeek reply running in the app is stopped there, as its own Stop button does.
    if (tool === "deepseek" && !(runtime.takenOver && runtime.stop) && options.deepseekApp?.available()) {
      try {
        await options.deepseekApp.cancel(runtime.id);
      } catch {
        throw new ApiError(502, "stop_failed");
      }
      runtime.echo = undefined;
      runtime.pendingTurn = false;
      emit(tool, id);
      return;
    }
    if (tool === "antigravity" && !(runtime.takenOver && runtime.stop) && options.stopAntigravityDesktop) {
      const stored = runtime.filePath ? readSession("antigravity", runtime.filePath, undefined, runtime.cwd) : null;
      if (stored?.antigravityAppOnly) {
        try {
          await options.stopAntigravityDesktop(stored.title || runtime.title);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "failed";
          if (reason === "idle") throw new ApiError(409, "not_running");
          if (reason === "missing") throw new ApiError(502, "desktop_missing");
          throw new ApiError(502, "stop_failed");
        }
        runtime.echo = undefined;
        runtime.pendingTurn = false;
        emit(tool, id);
        return;
      }
    }
    if ((tool === "cursor" || tool === "deepseek" || tool === "antigravity") && runtime.takenOver && runtime.stop) {
      runtime.stop();
      runtime.stop = undefined;
      runtime.echo = undefined;
      runtime.pendingTurn = false;
      emit(tool, id);
      return;
    }
    // MirrorMixCloud's own Claude Code or Codex terminal: Esc stops the reply in both.
    if (runtime.pty) {
      // Esc also answers a question on screen, with whatever that question makes its default: Claude Code's
      // "Resume this conversation?" takes Esc as Resume. With nothing running there is nothing to stop, so the
      // question is left for the person to answer on its card instead of being answered for them.
      if (tool === "claude" && readScreenPrompt(runtime.mirror.lines()) && !screenBusy(runtime.mirror.lines())) {
        throw new ApiError(409, "prompt_open");
      }
      runtime.enterWatch = undefined;
      runtime.pty.write("\u001b");
      if (tool === "codex") {
        runtime.echo = undefined;
        runtime.pendingTurn = false;
      }
      // Messages typed in while the reply ran come back to the page's box (see clearReturnedDraft).
      const returned = tool === "claude" ? (runtime.queued ?? []).map((item) => item.text) : [];
      if (returned.length) runtime.queued = undefined;
      emit(tool, id);
      if (returned.length) {
        const terminal = runtime.pty;
        await clearReturnedDraft(() => (runtime.pty === terminal ? runtime.mirror.lines() : []), (data) => terminal.write(data), returned[0]);
        return { returned };
      }
      return;
    }
    if (runtime.inbox && (tool === "claude" || tool === "codex")) {
      if (tool === "codex" ? !options.stopCodex : !options.stopDesktop) throw new ApiError(409, "stop_unsupported");
      const title =
        (tool === "claude" ? options.desktopSession?.(id)?.title : options.codexDesktopSession?.(id)?.title) ||
        (runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb)?.title : "") ||
        runtime.title;
      try {
        if (tool === "codex") await options.stopCodex!(title, runtime.id);
        else await options.stopDesktop!(title);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (tool === "codex" && !runtime.codexSending && (reason === "idle" || reason === "missing") &&
          !viewOf(runtime).messages.some((message) => message.role === "turn" && !message.endedAt)) {
          runtime.echo = undefined;
          runtime.pendingTurn = false;
          runtime.queued = undefined;
          emit(tool, id);
          return;
        }
        if (reason === "idle") throw new ApiError(409, "not_running");
        if (reason === "locked") throw new ApiError(502, "desktop_locked");
        if (reason === "missing") throw new ApiError(502, "desktop_missing");
        throw new ApiError(502, "stop_failed");
      }
      emit(tool, id);
      return;
    }
    throw new ApiError(409, "stop_unsupported");
  };

  const sendNow = async (tool: ToolId, id: string, text: string) => {
    if (tool !== "cursor" || !text.trim() || text.length > MAX_TEXT) throw new ApiError(400, "bad_request");
    const runtime = runtimeFor(tool, id);
    if (!runtime) throw new ApiError(404, "unknown_session");
    if (!options.submitCursorNow) throw new ApiError(500, "failed");
    const title = (runtime.filePath ? readSession(runtime.tool, runtime.filePath, options.roots.cursorStateDb)?.title : "") || runtime.title;
    try {
      await options.submitCursorNow(title, text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "missing") throw new ApiError(502, "cursor_unavailable");
      if (reason === "minimized") throw new ApiError(502, "cursor_minimized");
      throw new ApiError(502, "queue_send");
    }
    emit(tool, id);
  };

  const listeners = new Map<string, Set<(view: SessionView) => void>>();

  const emit = (tool: ToolId, id: string) => {
    const group = listeners.get(keyOf(tool, id));
    if (!group?.size) return;
    let view: SessionView;
    try {
      view = getSession(tool, id);
    } catch {
      return;
    }
    for (const listener of group) listener(view);
  };

  const subscribe = (tool: ToolId, id: string, listener: (view: SessionView) => void) => {
    const key = keyOf(tool, id);
    const group = listeners.get(key) ?? new Set();
    group.add(listener);
    listeners.set(key, group);
    const timer = setInterval(() => emit(tool, id), 200);
    timers.add(timer);
    try {
      listener(getSession(tool, id));
    } catch {
      listener({
        id,
        tool,
        title: "",
        workspacePath: "",
        status: "failed",
        sendEnabled: false,
        attached: "process",
        messages: [],
      });
    }
    return () => {
      clearInterval(timer);
      timers.delete(timer);
      group.delete(listener);
    };
  };

  const connectTerminal = (tool: ToolId, id: string, socket: TerminalSocket) => {
    const runtime = runtimeFor(tool, id);
    if (!runtime || runtime.status !== "running" || !runtime.pty) {
      socket.send("");
      return;
    }
    runtime.sockets.add(socket);
    if (runtime.buffer) socket.send(runtime.buffer);
    socket.onMessage((data) => {
      if (!runtime.pty) return;
      const resize = readResize(data);
      if (resize) {
        runtime.pty.resize(resize.cols, resize.rows);
        runtime.mirror.resize(resize.cols, resize.rows);
        return;
      }
      runtime.enterWatch = undefined;
      runtime.pty.write(data);
    });
    socket.onClose(() => runtime.sockets.delete(socket));
  };

  const getSession = (tool: ToolId, id: string): SessionView => {
    const runtime = runtimeFor(tool, id);
    if (runtime) return viewOf(runtime);
    const stored = findStored(tool, id);
    if (!stored) throw new ApiError(404, "unknown_session");
    // Cursor, DeepSeek and Antigravity replies run as separate processes per message; none of them holds the session.
    const occupied = tool !== "cursor" && tool !== "deepseek" && tool !== "antigravity" && heldElsewhere(id, ownedPids());
    const agyDesktopAvailable = Boolean(options.submitAntigravityDesktop) && (options.antigravityDesktopOpen ? options.antigravityDesktopOpen() : true);
    const readOnlyReason = tool === "deepseek"
      ? (stored.agentPreset && !options.deepseekApp?.available() ? "deepseek_app_session" : undefined)
      : tool === "antigravity"
        ? (stored.antigravityAppOnly && !agyDesktopAvailable && !options.startAntigravity ? "antigravity_app_session" : undefined)
        : options.desktopOnly && tool !== "cursor" && !desktopRow(tool, id)
          ? (tool === "codex" ? "codex_history_only" : "claude_history_only") : undefined;
    return {
      id: stored.id,
      tool,
      title: stored.title,
      workspacePath: stored.cwd,
      status: occupied ? "occupied" : "idle",
      sendEnabled: false,
      ...(readOnlyReason ? { readOnlyReason } : {}),
      attached: "process",
      ...modelOf(tool, id, stored),
      ...(madeHere(tool, id) ? { deletable: true } : {}),
      messages: stored.messages,
    };
  };

  /**
   * Deletes a session from the page. Files only MirrorMixCloud and the command line use go to the Recycle Bin. A session an
   * app keeps (the Claude or Codex desktop app, Cursor) is only taken off this list: its files are that app's data,
   * and deleting them underneath it would break the app's own list.
   */
  const rename = (tool: ToolId, id: string, given: string): { title: string } => {
    const name = cleanSessionName(given);
    if (!options.names) throw new ApiError(501, "rename_unavailable");
    const runtime = runtimeFor(tool, id);
    const realId = runtime?.id ?? id;
    if (!runtime && !findStored(tool, realId)) throw new ApiError(404, "unknown_session");
    try {
      options.names.set(tool, realId, name);
    } catch {
      throw new ApiError(500, "rename_failed");
    }
    // Kept on the running session too, so it follows a Codex stand-in to its real id.
    if (runtime) runtime.name = name || undefined;
    emit(tool, realId);
    const title = nameOf(tool, realId, runtime) || (runtime ? viewOf(runtime).title : findStored(tool, realId)?.title) || "";
    return { title };
  };

  const remove = async (tool: ToolId, id: string): Promise<{ removed: "trash" | "hidden" }> => {
    const runtime = runtimeFor(tool, id);
    id = runtime?.id ?? id;
    // Only a reply under way stops it: its work would be lost. A process MirrorMixCloud merely holds open for the
    // session (it opens one for any session looked at) is closed here first.
    const replying =
      runtime &&
      (runtime.status === "starting" || runtime.pendingTurn || runtime.codexSending || runtime.codexPtySending || runtime.codexStartupPrompt ||
        runtime.stop ||
        (runtime.pty && runtime.status === "running" && viewOf(runtime).messages.some((message) => message.role === "turn" && !message.endedAt)));
    if (replying) throw new ApiError(409, "session_running");
    const stored = findStored(tool, id);
    if (!stored && !runtime) throw new ApiError(404, "unknown_session");
    // A session the tool made itself belongs to the tool: only what the page created can be deleted from it.
    if (!madeHere(tool, id)) throw new ApiError(403, "not_made_here");
    const closing = runtime?.pty ?? null;
    if (runtime && closing) {
      closing.kill();
      if (runtime.status === "running" || runtime.status === "starting") runtime.status = "exited";
      // Let it go before its files are moved: Windows will not move a file a process still has open.
      for (let waited = 0; waited < 2_000 && runtime.pty === closing; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The process just closed may still be on the process list for a moment; it is ours, not another program's.
    const ours = closing ? [...ownedPids(), closing.pid] : ownedPids();
    if (tool !== "cursor" && tool !== "deepseek" && tool !== "antigravity" && heldElsewhere(id, ours)) throw new ApiError(409, "occupied");
    const forget = () => {
      for (const [key, held] of runtimes) if (held === runtime || key === keyOf(tool, id)) runtimes.delete(key);
      emit(tool, id);
    };
    const appOwned =
      tool === "cursor" ||
      tool === "deepseek" ||
      tool === "antigravity" ||
      (tool === "claude" && Boolean(options.desktopSession?.(id))) ||
      (tool === "codex" && Boolean(options.codexDesktopSession?.(id)));
    if (tool === "codex" && runtime?.createdAt && !runtime.resume && !stored) {
      forget();
      return { removed: "hidden" };
    }
    if (appOwned || !stored?.filePath || isCodexHistoryReference(stored.filePath) || !options.trash) {
      if (!options.hidden) throw new ApiError(500, "delete_failed");
      options.hidden.add(tool, id);
      forget();
      return { removed: "hidden" };
    }
    const paths = [stored.filePath];
    // Claude Code keeps a session's subagent transcripts and large tool results in a folder named after it.
    if (tool === "claude") {
      const folder = path.join(path.dirname(stored.filePath), id);
      if (existsSync(folder)) paths.push(folder);
    }
    try {
      await options.trash(paths);
    } catch (error) {
      console.warn(`[delete] could not move ${tool} session ${id} to the Recycle Bin: ${error instanceof Error ? error.message : error}`);
      throw new ApiError(500, "delete_failed");
    }
    forget();
    return { removed: "trash" };
  };

  /** Counts the day `at` is in, a past day up to its end and today up to now, once for each owner. */
  const dayStatsBy = (at: number, ownerOf: (cwd: string) => string | null): Record<string, TodayStats> => {
    const index = indexSessions(options.roots);
    const since = startOfToday(at);
    const now = Math.min(Date.now(), since + 24 * 3_600_000 - 1);
    const full = (tool: ToolId, session: StoredSession): ParsedSession =>
      tool === "codex" ? (isCodexHistoryReference(session.filePath) ? readSession("codex", session.filePath) ?? session : session)
        : tool === "cursor" ? readSession("cursor", session.filePath, options.roots.cursorStateDb) ?? session
          : session;
    const owners = new Map<string, Partial<Record<ToolId, ParsedSession[]>>>();
    for (const tool of ["claude", "codex", "cursor", "deepseek", "antigravity"] as const) {
      for (const session of index[tool]) {
        // A session not touched since the day began has nothing from that day.
        if (Date.parse(session.updatedAt) < since) continue;
        const owner = ownerOf(session.cwd);
        if (owner === null) continue;
        const sessions = owners.get(owner) ?? {};
        // Counted from the whole transcript, but named as the session list names it: the name given on the page,
        // then the tool's own (a Codex thread or Cursor chat renamed in its app). Reading the transcript again
        // only yields the title guessed from the first message, so the two lists showed different names.
        const read = full(tool, session);
        const title = nameOf(tool, session.id, runtimeFor(tool, session.id)) || session.title || read.title;
        (sessions[tool] ??= []).push(title === read.title ? read : { ...read, title });
        owners.set(owner, sessions);
      }
    }
    return Object.fromEntries([...owners].map(([owner, sessions]) => [owner, countToday(sessions, now)]));
  };
  const dayStats = (at: number) => dayStatsBy(at, () => "all").all ?? countToday({}, Math.min(Date.now(), startOfToday(at) + 24 * 3_600_000 - 1));

  /**
   * Sends `/compact` to a Claude session MirrorMixCloud runs when its context is 400k tokens or more (see
   * autoCompact.ts), once per reply. True when it was just sent; a message sent meanwhile waits in `webFollowUps`
   * until `compactionFinished`. Called as each reply ends (`compactAfterReply`) and, as a fallback, before a message.
   */
  const startAutoCompact = (runtime: Runtime): boolean => {
    if (runtime.tool !== "claude" || !runtime.pty || runtime.status !== "running" || runtime.inbox || !runtime.filePath) return false;
    followClaudeRollover(runtime, true);
    const stored = currentRound(runtime, readSession("claude", runtime.filePath));
    if (!stored) return false;
    const lines = runtime.mirror.lines();
    const idleScreen = runtime.mirror.allowsInput() && !screenBusy(lines) && !readScreenPrompt(lines) && !asksForTrust(lines) && inputBoxEmpty(lines);
    const quiet = !runtime.echo && !runtime.pendingTurn && !runtime.binding;
    const state = { contextTokens: stored.contextTokens, lastReplyAt: stored.lastReplyAt, turnComplete: stored.turnComplete, idleScreen, quiet, doneFor: runtime.autoCompactFor };
    if (!compactBeforeSendDue(state)) return false;
    runtime.autoCompactFor = stored.lastReplyAt;
    runtime.compactingSince = Date.now();
    const terminal = runtime.pty;
    terminal.write(`/compact ${AUTO_COMPACT_NOTE}`);
    // Enter on its own, once the line is in: typed with the text, it can be taken as part of a paste.
    const enter = setTimeout(() => {
      timers.delete(enter);
      if (runtime.pty === terminal) terminal.write("\r");
    }, 500);
    timers.add(enter);
    return true;
  };

  /** The compaction the waiting messages are held for is over: its summary is in, or it gave up, or took too long. */
  const compactionFinished = (runtime: Runtime): boolean => {
    if (runtime.compactingSince === undefined) return true;
    if (!runtime.pty) return true;
    if (followClaudeRollover(runtime, true)) return true;
    const stored = runtime.filePath ? currentRound(runtime, readSession("claude", runtime.filePath)) : null;
    return compactionOver({
      startedAt: runtime.compactingSince,
      busy: screenBusy(runtime.mirror.lines()),
      contextTokens: stored?.contextTokens,
      settledAt: stored?.localCommandAt,
    });
  };

  /**
   * A round cut off because its process was killed (MirrorMixCloud's own server restarting kills every terminal it
   * started) is closed by Claude Code with an empty reply when the session is resumed, and the work just stops. By the
   * owner's decision (2026-12-06) MirrorMixCloud then asks it to carry on, once, as soon as the resumed session can
   * take a message. Only a cut-off this very process wrote counts: one left in the transcript from an earlier day is
   * the person's to pick up.
   */
  /** Why a cut-off round is still waiting to be carried on, written down once per change so a miss can be traced. */
  const continueNotes = new Map<string, string>();
  const noteContinue = (runtime: Runtime, note: string) => {
    const key = keyOf(runtime.tool, runtime.id);
    if (continueNotes.get(key) === note) return;
    continueNotes.set(key, note);
    if (!options.messageLogDir) return;
    const screen = runtime.mirror.lines().filter((line) => line.trim()).slice(-8);
    try {
      appendFileSync(path.join(options.messageLogDir, "auto-continue.log"), JSON.stringify({ at: new Date().toISOString(), id: runtime.id, note, screen }) + "\n");
    } catch {
      /* a note that cannot be written changes nothing */
    }
  };

  const continueCutOff = () => {
    const now = Date.now();
    for (const runtime of runtimes.values()) {
      try {
        if (runtime.tool !== "claude" || !runtime.pty || runtime.status !== "running" || runtime.inbox || !runtime.filePath || !runtime.ptyStartedAt) continue;
        if (now - runtime.ptyStartedAt > CUT_OFF_WINDOW_MS) continue;
        const stored = readSession("claude", runtime.filePath);
        const cutOffAt = stored?.cutOffAt;
        if (!cutOffAt || runtime.continuedFor === cutOffAt) continue;
        // Got out of a stuck request: that carries on by itself once the session is compacted.
        if (runtime.stallRecovery) continue;
        if (Date.parse(cutOffAt) < runtime.ptyStartedAt - CUT_OFF_SLACK_MS) continue;
        if (runtime.echo || runtime.pendingTurn || runtime.webFollowUps?.length || runtime.sendingWebFollowUp || runtime.compactingSince !== undefined) {
          noteContinue(runtime, "busy");
          continue;
        }
        if (!viewOf(runtime).sendEnabled) {
          noteContinue(runtime, "not_ready");
          continue;
        }
        runtime.continuedFor = cutOffAt;
        noteContinue(runtime, "sent");
        const { tool, id } = runtime;
        const carryOn = () => send(tool, id, AUTO_CONTINUE_TEXT);
        void (messageLog ? messageLog.send(tool, id, AUTO_CONTINUE_TEXT, "send", carryOn) : carryOn()).catch((error: unknown) => {
          noteContinue(runtime, `failed: ${error instanceof Error ? error.message : "unknown"}`);
        });
      } catch (error) {
        // One session that cannot be read must not keep the others from being looked at.
        noteContinue(runtime, `error: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
  };

  /** What getting a session out of a stuck request did, written down for each step so it can be traced. */
  const noteStall = (runtime: Runtime, note: string, extra: Record<string, unknown> = {}) => {
    console.warn(`[claude] ${runtime.id} stuck request: ${note}`);
    if (!options.messageLogDir) return;
    try {
      appendFileSync(
        path.join(options.messageLogDir, "stalled-requests.log"),
        JSON.stringify({ at: new Date().toISOString(), id: runtime.id, note, ...extra }) + "\n",
      );
    } catch {
      /* a note that cannot be written changes nothing */
    }
  };

  /**
   * By the owner's decision (2026-12-31): a Claude request stuck in timeouts and retries (`apiStall`, see
   * STALL_MIN_ATTEMPTS) is not waited out. Its CLI is killed and the session resumed in a new one, which closes the
   * stuck round; once that CLI can take input it is sent `/compact`, since the size of the context is what kept the
   * request from being answered; once the compaction is over it is asked to carry on, unless a message of the
   * person's is already queued to go then.
   */
  const recoverStalledRequests = () => {
    const now = Date.now();
    for (const runtime of runtimes.values()) {
      try {
        if (runtime.tool !== "claude" || !runtime.pty || runtime.status !== "running" || runtime.inbox || !runtime.filePath) continue;
        const recovery = runtime.stallRecovery;
        if (recovery) {
          if (now - recovery.at > STALL_STEP_MS) {
            noteStall(runtime, `gave up waiting to ${recovery.stage}`);
            runtime.stallRecovery = undefined;
            continue;
          }
          if (recovery.stage === "compact") {
            const lines = runtime.mirror.lines();
            const ready = runtime.mirror.allowsInput() && !screenBusy(lines) && !readScreenPrompt(lines) && !asksForTrust(lines) && inputBoxEmpty(lines);
            if (!ready || runtime.sendingWebFollowUp || now - (runtime.ptyStartedAt ?? now) < 3_000) continue;
            const terminal = runtime.pty;
            runtime.compactingSince = now;
            runtime.stallRecovery = { stage: "continue", at: now };
            noteStall(runtime, "compacting");
            terminal.write(`/compact ${AUTO_COMPACT_NOTE}`);
            // Enter on its own, once the line is in: typed with the text, it can be taken as part of a paste.
            const enter = setTimeout(() => {
              timers.delete(enter);
              if (runtime.pty === terminal) terminal.write("\r");
            }, 500);
            timers.add(enter);
            emit(runtime.tool, runtime.id);
            continue;
          }
          // The compaction's end is noticed by compactAfterReply, which clears compactingSince.
          if (runtime.compactingSince !== undefined || runtime.sendingWebFollowUp) continue;
          runtime.stallRecovery = undefined;
          // The round the new CLI closed on resuming is carried on here, not a second time by continueCutOff.
          const closed = readSession("claude", runtime.filePath)?.cutOffAt;
          if (closed) runtime.continuedFor = closed;
          if (runtime.webFollowUps?.length) {
            noteStall(runtime, "compacted; the person's queued message goes next");
            continue;
          }
          noteStall(runtime, "compacted; carrying on");
          const { tool, id } = runtime;
          const carryOn = () => send(tool, id, STALL_CONTINUE_TEXT);
          void (messageLog ? messageLog.send(tool, id, STALL_CONTINUE_TEXT, "send", carryOn) : carryOn()).catch((error: unknown) => {
            noteStall(runtime, `could not carry on: ${error instanceof Error ? error.message : "unknown"}`);
          });
          continue;
        }
        if (runtime.compactingSince !== undefined) continue;
        const stall = readSession("claude", runtime.filePath)?.apiStall;
        if (!stall || stall.attempts < STALL_MIN_ATTEMPTS) continue;
        const since = Date.parse(stall.since);
        if (!Number.isFinite(since) || now - since < STALL_AFTER_MS) continue;
        // Only a request this very CLI sent: one left by an earlier process is closed when this one resumed it.
        if (runtime.ptyStartedAt && since < runtime.ptyStartedAt - CUT_OFF_SLACK_MS) continue;
        if (runtime.stallRecoveredAt !== undefined && now - runtime.stallRecoveredAt < STALL_RECOVERY_GAP_MS) continue;
        let next: PtyLike;
        try {
          next = launch(runtime.tool, runtime.cwd, runtime.resume ?? runtime.id);
        } catch (error) {
          noteStall(runtime, `could not start the CLI again: ${error instanceof Error ? error.message : "unknown"}`);
          runtime.stallRecoveredAt = now;
          continue;
        }
        noteStall(runtime, "restarting the CLI", { since: stall.since, attempts: stall.attempts });
        runtime.stallRecoveredAt = now;
        const old = runtime.pty;
        // The request it was waiting on went with the old process: nothing it sent is still to be answered.
        runtime.echo = undefined;
        runtime.pendingTurn = false;
        runtime.buffer = "";
        runtime.mirror = createScreenMirror();
        attach(runtime, next);
        old.kill();
        runtime.stallRecovery = { stage: "compact", at: now };
        emit(runtime.tool, runtime.id);
      } catch (error) {
        // One session that cannot be read must not keep the others from being looked at.
        noteStall(runtime, `error: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
  };

  /**
   * By the owner's decision (2026-12-08) a long Claude session is compacted as soon as a reply ends, not when the next
   * message is sent: the compaction then runs while the person reads, and their next message goes straight in instead
   * of waiting behind it. Only a reply this very terminal gave counts, so opening an old long session just to read it
   * sends nothing to the model.
   */
  const compactAfterReply = () => {
    for (const runtime of runtimes.values()) {
      try {
        if (runtime.tool !== "claude" || !runtime.pty || runtime.status !== "running" || runtime.inbox || !runtime.filePath || !runtime.ptyStartedAt) continue;
        if (runtime.compactingSince !== undefined) {
          // Nobody may be viewing the session to clear this in viewOf, and while it stands no later reply is looked at.
          if (compactionFinished(runtime)) {
            runtime.compactingSince = undefined;
            emit(runtime.tool, runtime.id);
          }
          continue;
        }
        if (runtime.webFollowUps?.length || runtime.sendingWebFollowUp) continue;
        const replyAt = Date.parse(readSession("claude", runtime.filePath)?.lastReplyAt ?? "");
        if (!(replyAt >= runtime.ptyStartedAt)) continue;
        if (startAutoCompact(runtime)) emit(runtime.tool, runtime.id);
      } catch {
        // One session that cannot be read must not keep the others from being looked at.
      }
    }
  };

  /** Which watched sessions had a round open when last looked at, by runtime. */
  const openRounds = new WeakMap<Runtime, boolean>();
  const noticeTurnEnds = () => {
    if (!options.onTurnEnd || !options.watchTurns) return;
    for (const runtime of runtimes.values()) {
      try {
        if (!runtime.pty || runtime.status !== "running" || !options.watchTurns(runtime.cwd)) continue;
        const open = viewOf(runtime).messages.some((message) => message.role === "turn" && !message.endedAt);
        if (openRounds.get(runtime) && !open) options.onTurnEnd(runtime.cwd);
        openRounds.set(runtime, open);
      } catch {
        // One session that cannot be read must not keep the others from being looked at.
      }
    }
  };

  const continueTimer = setInterval(() => {
    continueCutOff();
    recoverStalledRequests();
    compactAfterReply();
    noticeTurnEnds();
  }, Math.min(pollMs, 2_000));
  continueTimer.unref();
  timers.add(continueTimer);

  return {
    remove,
    rename,
    todayStats: () => dayStats(Date.now()),
    dayStatsBy,
    // A new Claude session can still start in the desktop app without the CLI; a new Codex one cannot.
    capabilities: () => ({
      create: {
        claude: !options.desktopOnly && (hasCli("claude") || Boolean(options.createDesktop)),
        codex: !options.desktopOnly && hasCli("codex"),
        cursor: Boolean(options.createCursorChat),
        deepseek: Boolean(options.startDeepseek),
        antigravity: Boolean(options.startAntigravity) && (options.antigravityReady ? options.antigravityReady() : true),
      },
    }),
    catalog,
    activeWorkspaces: () => [...new Set([...runtimes.values()]
      .filter((runtime) => runtime.pty || runtime.stop || runtime.pendingTurn)
      .map((runtime) => runtime.cwd))],
    schedules: () => readSchedules(options.roots),
    getSession,
    open,
    create,
    close,
    send: messageLog ? (tool, id, text, sendOptions) =>
      messageLog.send(tool, id, text, "send", () => send(tool, id, text, sendOptions)) : send,
    sendNow: messageLog ? (tool, id, text) =>
      messageLog.send(tool, id, text, "send-now", () => sendNow(tool, id, text)) : sendNow,
    interrupt,
    answer,
    answerPrompt,
    pressKey,
    connectTerminal,
    subscribe,
    dispose() {
      if (messageLog) messageLog.dispose();
      for (const timer of timers) {
        clearInterval(timer);
        clearTimeout(timer);
      }
      timers.clear();
      for (const runtime of runtimes.values()) {
        runtime.pty?.kill();
        runtime.stop?.();
      }
      options.disposeExtra?.();
    },
  };
}

function readResize(data: string): { cols: number; rows: number } | null {
  if (!data.startsWith("{")) return null;
  try {
    const value = JSON.parse(data) as { type?: string; cols?: unknown; rows?: unknown };
    if (value.type === "resize" && Number.isInteger(value.cols) && Number.isInteger(value.rows)) {
      return { cols: value.cols as number, rows: value.rows as number };
    }
  } catch {
    return null;
  }
  return null;
}

export function sessionFileDir(tool: ToolId, cwd: string, roots: CatalogRoots): string {
  return tool === "claude"
    ? path.join(roots.claudeProjectsDir, encodeClaudeProject(cwd))
    : roots.codexSessionsDir;
}
