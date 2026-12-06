/**
 * Compacting a long Claude session while the person is away, so coming back costs little.
 *
 * Claude Code keeps a conversation's context in the API's prompt cache for an hour. Past that, the next message sends
 * the whole context again: for a 700k-token session that is about a seventh of the 5-hour limit, and long enough to
 * outlast Claude Code's own wait so the reply fails ("No response from API"). Claude Code can compact idle sessions
 * itself ("idleCompaction"), but it did not on the sessions MirrorMixCloud runs, so MirrorMixCloud does it shortly
 * before the hour is up, while the cache still makes the compaction cheap. By the owner's decision (2026-12-06) this
 * happens without telling the person: the command and its round are hidden from the page.
 */

/** A context smaller than this is cheap enough to resume; it is Claude Code's own threshold for idle compaction. */
export const AUTO_COMPACT_MIN_TOKENS = 200_000;
/** Quiet this long since the last reply, the person has most likely stepped away. */
export const AUTO_COMPACT_AFTER_MS = 50 * 60_000;
/** After this the hour-long cache may be gone, and compacting would cost what resuming costs. */
export const AUTO_COMPACT_BEFORE_MS = 58 * 60_000;
/** How often the sessions are looked at. */
export const AUTO_COMPACT_CHECK_MS = 60_000;
/**
 * Sent as `/compact`'s instructions. Claude Code keeps them in the transcript, which is how the page tells this
 * compaction from one the person asked for, across restarts too.
 */
export const AUTO_COMPACT_NOTE = "（MirrorMixCloud 闲置自动压缩）保留未完成的任务、做过的决定、改过的文件和下一步。";

export interface AutoCompactState {
  /** The context the last reply was given, in tokens. */
  contextTokens?: number;
  /** When the last reply was written. */
  lastReplyAt?: string;
  turnComplete: boolean;
  /** The terminal is at its empty input box: no round, no question, no draft typed in it. */
  idleScreen: boolean;
  /** Nothing MirrorMixCloud is about to send or waiting to see arrive. */
  quiet: boolean;
  /** The last reply a compaction was already sent after. */
  doneFor?: string;
}

export function autoCompactDue(state: AutoCompactState, now = Date.now()): boolean {
  if (!state.turnComplete || !state.idleScreen || !state.quiet) return false;
  if ((state.contextTokens ?? 0) < AUTO_COMPACT_MIN_TOKENS || !state.lastReplyAt) return false;
  if (state.doneFor === state.lastReplyAt) return false;
  const quietFor = now - Date.parse(state.lastReplyAt);
  return Number.isFinite(quietFor) && quietFor >= AUTO_COMPACT_AFTER_MS && quietFor < AUTO_COMPACT_BEFORE_MS;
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

/** The `/compact` record this module sent, as the transcript stores it. */
export function isAutoCompactCommand(text: string | undefined): boolean {
  return Boolean(text && /<command-name>\/compact<\/command-name>/.test(text) && text.includes(AUTO_COMPACT_NOTE));
}
