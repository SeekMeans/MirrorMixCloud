const NUMBERED_CHOICE = /^\s*(?:[›❯>]\s*)?\d+\.\s+\S/;

export function asksForCodexUpdate(lines: string[]): boolean {
  return lines.some((line) => /\bUpdate available\b.*→/i.test(line)) &&
    lines.some((line) => /^\s*(?:[›❯>]\s*)?1\.\s+Update now \(runs\b/i.test(line)) &&
    lines.some((line) => /^\s*(?:[›❯>]\s*)?2\.\s+Skip\s*$/i.test(line));
}

export function screenAllowsInput(lines: string[]): boolean {
  if (lines.some((line) => /This conversation is open in another app|Not logged in.*(?:\/login|Please run)/i.test(line))) return false;
  // Numbered lists in an earlier answer do not block the composer below them.
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[›❯>]/.test(lines[i]) && !NUMBERED_CHOICE.test(lines[i])) { prompt = i; break; }
  }
  return !lines.slice(prompt + 1).some((line) => NUMBERED_CHOICE.test(line));
}

/**
 * Claude Code is in the middle of a round: its spinner line ("✻ Actioning… (5m · esc to interrupt)") or the status
 * row's "· esc to interrupt" sits just above the input box. Only the bottom rows are looked at, so the same words
 * quoted in the conversation higher up the screen do not count.
 *
 * Newer versions (seen 2026-12-06 while compacting) print the spinner bare ("* Compacting conversation… (35s)") and
 * move the hint into the footer under the input box ("⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt"),
 * which shows it only while something runs. Missing that let queued messages go in mid-compaction.
 */
const BUSY_HINT = /(?:…|\.\.\.)[^\n]*esc to interrupt|^\s*·\s*esc to interrupt|^\s*⏵⏵.*·\s*esc to interrupt/i;
/** The spinner row itself: one glyph, a word or two ending in "…", then the running time in brackets. */
const SPINNER_ROW = /^\s*[*·✢✳✶✻✽]\s+\S[^\n]*…\s*\(\d+[ms]/;

export function screenBusy(lines: string[]): boolean {
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end -= 1;
  return lines.slice(Math.max(0, end - 10), end).some((line) => BUSY_HINT.test(line) || SPINNER_ROW.test(line));
}

/**
 * Whether this message is still sitting in Claude Code's input box. Only a "❯" right under the box's top rule counts:
 * a message already sent is printed in the conversation with the same "❯", and a question's highlighted row has it too.
 * A long paste is drawn as "[Pasted text #1 +12 lines]" instead of its words. Spaces and line ends are left out of
 * the comparison: the box wraps at spaces, so "回复 OK 两个字母…" has only "回复 OK" on its first row.
 */
export function messageInBox(lines: string[], text: string): boolean {
  const start = text.replace(/\s+/g, "").slice(0, 20);
  if (!start) return false;
  const rule = /^\s*[─━═]{8,}/;
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const match = /^\s*❯\s?(.*)$/.exec(lines[index] ?? "");
    if (!match || !rule.test(lines[index - 1] ?? "")) continue;
    const end = lines.findIndex((line, at) => at > index && rule.test(line));
    const draft = [match[1], ...lines.slice(index + 1, end < 0 ? undefined : end)].join("").replace(/\s+/g, "");
    return draft.startsWith(start) || /^\[Pastedtext#\d+/.test(draft);
  }
  return false;
}

/**
 * The words in Claude Code's input box ("❯ 1"), or "" when it is empty. Only the bottom rows are looked at, so a
 * "❯" quoted higher up in the conversation does not count, and a numbered menu row is not taken for the box.
 */
export function promptDraft(lines: string[]): string {
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end -= 1;
  for (let index = end - 1; index >= Math.max(0, end - 10); index -= 1) {
    const line = lines[index] ?? "";
    if (NUMBERED_CHOICE.test(line)) continue;
    const match = /^\s*❯\s?(.*)$/.exec(line);
    if (match) return match[1].trim();
  }
  return "";
}

/** Claude Code started without a sign-in: its login menu, or a reply refused for want of one. */
const LOGIN = /Select login method|Anthropic Console account|Claude account with subscription|Please run \/login|Invalid API key|Not logged in/i;

export function asksForLogin(lines: string[]): boolean {
  return lines.some((line) => LOGIN.test(line));
}

/** Claude Code and Codex both stop on this before anything else, the first time their CLI runs in a folder. */
const TRUST_QUESTION = /trust this folder|trust the files in this folder|do you trust|是否信任/i;
const TRUST_YES = /yes,? (?:i trust|proceed)|trust and continue/i;
const TRUST_NO = /no,? exit|^\s*(?:[❯›>]\s*)?(?:\d+\.\s*)?(?:back|exit|quit)\b/i;
const SELECTED = /^\s*[❯›>]/;

export function asksForTrust(lines: string[]): boolean {
  return lines.some((line) => TRUST_QUESTION.test(line)) && lines.some((line) => TRUST_YES.test(line));
}

/**
 * The keys that pick an answer in the trust menu: arrows from the highlighted row to the wanted one, then Enter.
 * Null when the menu is not on screen or the answer is not one of its rows.
 */
export function trustKeys(lines: string[], answer: "trust" | "cancel"): string | null {
  if (!asksForTrust(lines)) return null;
  const options = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => TRUST_YES.test(line) || TRUST_NO.test(line) || SELECTED.test(line));
  const selected = options.findIndex(({ line }) => SELECTED.test(line));
  const wanted = options.findIndex(({ line }) => (answer === "trust" ? TRUST_YES : TRUST_NO).test(line));
  if (wanted < 0) return null;
  const from = selected < 0 ? 0 : selected;
  const step = wanted >= from ? "\u001b[B" : "\u001b[A";
  return step.repeat(Math.abs(wanted - from)) + "\r";
}
