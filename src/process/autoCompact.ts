/**
 * Compacting a long Claude session before the next message goes in, so the message does not carry the whole context.
 *
 * Claude Code compacts on its own only when the context is close to filling the model's window, which on a
 * million-token window is far too late: every message of a 700k-token session resends all of it, and once the hour-long
 * prompt cache has expired that costs about a seventh of the 5-hour limit and can outlast Claude Code's own wait
 * ("No response from API"). By the owner's decision (2026-12-06) MirrorMixCloud checks the context each time the page
 * sends a message: at 400k tokens or more it first sends `/compact`, keeps the message waiting in its queue, and types
 * it once the compaction is over. The person is not told: the command and its round are hidden from the page.
 * The threshold was 200k (Claude Code's own idle-compaction threshold) until the owner raised it to 400k on 2026-12-08,
 * so a session keeps more of its context before it is summarised.
 */

/** A context smaller than this is cheap enough to send to as it is. */
export const AUTO_COMPACT_MIN_TOKENS = 400_000;
/** A compaction that has not started its spinner by now did not start, or ended at once: the message goes anyway. */
export const AUTO_COMPACT_SETTLE_MS = 20_000;
/** However long a compaction looks busy, the waiting message goes after this. */
export const AUTO_COMPACT_MAX_MS = 15 * 60_000;
/**
 * Sent as `/compact`'s instructions. Claude Code keeps them in the transcript, which is how the page tells this
 * compaction from one the person asked for, across restarts too.
 */
export const AUTO_COMPACT_NOTE = "（MirrorMixCloud 自动压缩）保留未完成的任务、做过的决定、改过的文件和下一步。";
/** This note and the one compactions sent before 2026-12-06 evening carried ("闲置自动压缩"). */
const NOTE_MARK = /（MirrorMixCloud (?:闲置)?自动压缩）/;

export interface AutoCompactState {
  /** The context the last reply was given, in tokens. */
  contextTokens?: number;
  /** When the last reply was written. */
  lastReplyAt?: string;
  turnComplete: boolean;
  /** The terminal is at its empty input box: no round, no question, no draft typed in it. */
  idleScreen: boolean;
  /** Nothing MirrorMixCloud is waiting to see arrive. */
  quiet: boolean;
  /** The last reply a compaction was already sent after: one try per reply, so a failed one does not repeat. */
  doneFor?: string;
}

/** Whether the message about to be sent should wait for a compaction first. */
export function compactBeforeSendDue(state: AutoCompactState): boolean {
  if (!state.turnComplete || !state.idleScreen || !state.quiet) return false;
  if ((state.contextTokens ?? 0) < AUTO_COMPACT_MIN_TOKENS || !state.lastReplyAt) return false;
  return state.doneFor !== state.lastReplyAt;
}

/** Whether the compaction started `startedAt` is over, so the waiting message can go. */
export function compactionOver(
  state: { startedAt: number; busy: boolean; contextTokens?: number; settledAt?: string },
  now = Date.now(),
): boolean {
  const elapsed = now - state.startedAt;
  if (elapsed >= AUTO_COMPACT_MAX_MS) return true;
  if (state.busy) return false;
  // The transcript's compact summary sets the context back to nothing until the next reply.
  if ((state.contextTokens ?? 0) < AUTO_COMPACT_MIN_TOKENS) return true;
  // A local command output ("Not enough messages to compact.", etc.) or compact boundary already landed for this run.
  const settledMs = state.settledAt ? Date.parse(state.settledAt) : NaN;
  if (Number.isFinite(settledMs) && settledMs >= state.startedAt - 2_000) return true;
  return elapsed >= AUTO_COMPACT_SETTLE_MS;
}

/** The lowest "❯" row is Claude Code's input box (earlier ones are messages above it); empty, nobody is typing there. */
export function inputBoxEmpty(lines: string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!/^\s*❯/.test(line) || /^\s*❯\s*\d+\./.test(line)) continue;
    return line.replace(/^\s*❯/, "").trim() === "";
  }
  return false;
}

/** The `/compact` record this module sent, as the transcript stores it (raw XML or unwrapped). */
export function isAutoCompactCommand(text: string | undefined): boolean {
  return Boolean(
    text && (/<command-name>\/compact<\/command-name>/.test(text) || /^\/compact\b/i.test(text.trim())) && NOTE_MARK.test(text),
  );
}
