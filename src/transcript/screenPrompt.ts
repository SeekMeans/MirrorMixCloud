import { createHash } from "node:crypto";
import type { ToolPrompt } from "../shared/types";

/**
 * Claude Code and Codex ask in their terminal the same way: a question, what it is about, and a numbered menu with
 * the highlighted row marked by ❯ or ›, at the bottom of the screen.
 *
 *    Bash command
 *      npm test
 *    Do you want to proceed?
 *    ❯ 1. Yes
 *      2. Yes, and don't ask again for npm test commands in E:\work
 *      3. No, and tell Claude what to do differently (esc)
 *
 * The menu is read off the screen and answered with arrow keys and Enter, as a person would.
 */

const BOX = /[│┃║╭╮╰╯─━═┌┐└┘├┤┬┴┼╌╎▌▐]/g;
const OPTION = /^(?:([❯›>▶])\s*)?(\d{1,2})[.)]\s+(.+?)\s*$/;
/** The key hints under a menu: "Enter to select · ↑/↓ to navigate · Esc to cancel", "Press enter to confirm". */
const FOOTER = /^(?:enter to|press enter|esc to|tab\/arrow|↑|↓|\(?esc\)?|ctrl\+|shift\+tab|按 ?enter|回车)/i;
const SELECTED = /^\s*[❯›>▶]/;
const NO = /^(?:no\b|deny|reject|decline|cancel|don't|do not|skip|拒绝|否|不|取消)/i;
const YES = /^(?:yes\b|allow|approve|accept|proceed|run\b|continue|trust|是|允许|批准|同意|继续|运行)/i;
/** Claude Code's own "type your answer" row under an AskUserQuestion: it opens a text box, not an answer. */
const TYPE_SOMETHING = /^(?:type something|chat about this|other)\.?$/i;
const CHAT = /^chat about this\.?$/i;
/** The row of a plan's menu that takes what should change, typed on the row itself. */
const TELL_CHANGE = /^tell claude what to change/i;
/** Only a plan's menu has this row. The one above is no way to know it by: it reads as whatever is typed on it. */
const PLAN_ROW = /manually approve edits/i;
/** A question that takes several answers has a tick box on each option, and a row under them that moves on. */
const TICK = /^\[([ xX✔✓])\]\s*(.*)$/;
const NEXT_ROW = /^(?:([❯›>▶])\s*)?(next|submit)$/i;
/** The questions of one AskUserQuestion, as tabs: "←  ☒ Fruit  ☐ Size  ✔ Submit  →". */
const TABS = /^←\s.*→$/;

/** A rule drawn across the screen, perhaps with a label at its end ("──── FitMetric ─"): Claude Code's input box border. */
const RULE = /^\s*[─━═]{8,}/;

interface Row {
  text: string;
  /** Where the line starts, after box borders: description lines sit further in than their option. */
  indent: number;
  /** A rule across the screen. It reads as blank, and inside a menu it parts its rows rather than ending it. */
  rule?: boolean;
}

function clean(line: string): Row {
  if (RULE.test(line)) return { text: "", indent: 0, rule: true };
  const text = line.replace(BOX, " ").replace(/\s+$/, "");
  const indent = text.length - text.trimStart().length;
  return { text: text.trim(), indent };
}

interface Found {
  rows: Row[];
  /** Index in `rows` of each option, in menu order. */
  options: Array<{ at: number; number: string; label: string; description: string[]; selected: boolean }>;
  /** Index in `rows` of the first option. */
  start: number;
  /** The row that moves on from a question with tick boxes, which has no number of its own. */
  next?: { label: string; selected: boolean };
}

/** The menu at the bottom of the screen, if there is one: nothing but key hints and blank lines may follow it. */
function findMenu(lines: string[]): Found | null {
  const rows = lines.map(clean);
  let end = rows.length - 1;
  while (end >= 0 && (!rows[end].text || FOOTER.test(rows[end].text))) end--;
  if (end < 0) return null;
  // The last option, possibly followed by its own description lines.
  let last = end;
  for (let back = 0; last >= 0 && back < 4 && !OPTION.test(rows[last].text); back++) last--;
  if (last < 0 || !OPTION.test(rows[last].text)) return null;
  // Up from there while the lines are options or the descriptions under them.
  let start = last;
  for (let i = last - 1; i >= 0; i--) {
    const row = rows[i];
    if (OPTION.test(row.text)) {
      start = i;
      continue;
    }
    // Claude Code 2.1.33x draws a rule between an AskUserQuestion's "Type something." and "Chat about this" rows.
    // Stopping there left one option, so the question was never shown on the page. The menu goes on above it only
    // when an option is right there; the rows must still number from 1 for it to count (below).
    if (row.rule && i > 0 && (OPTION.test(rows[i - 1].text) || NEXT_ROW.test(rows[i - 1].text))) continue;
    if (NEXT_ROW.test(row.text)) continue;
    // A description line: indented past the option label above the run, and not blank.
    if (row.text && i > 0 && start - i <= 6) {
      const above = rows.slice(0, i).reverse().find((item) => OPTION.test(item.text));
      if (above && row.indent > above.indent && !/\?$|？$/.test(row.text)) continue;
    }
    break;
  }
  const options: Found["options"] = [];
  let next: Found["next"];
  for (let i = start; i <= end; i++) {
    const match = OPTION.exec(rows[i].text);
    const onward = match || !options.some((option) => TICK.test(option.label)) ? null : NEXT_ROW.exec(rows[i].text);
    if (onward) {
      next = { label: onward[2], selected: Boolean(onward[1]) };
      continue;
    }
    if (match) {
      options.push({ at: i, number: match[2], label: match[3].trim(), description: [], selected: Boolean(match[1]) || SELECTED.test(lines[i].replace(BOX, " ")) });
    } else if (rows[i].text && options.length) {
      options[options.length - 1].description.push(rows[i].text);
    }
  }
  // Numbered in order from 1: a numbered list in a reply is not a menu unless one row is highlighted.
  if (options.length < 2 || !(next?.selected || options.some((option) => option.selected))) return null;
  if (options.some((option, index) => Number(option.number) !== index + 1)) return null;
  return { rows, options, start, ...(next ? { next } : {}) };
}

/** The option that is a text box: typed into on its own row, so what it reads is whatever has been typed so far. */
function textRow(menu: Found): Found["options"][number] | undefined {
  const chat = menu.options.findIndex((option) => CHAT.test(option.label));
  // Claude Code always puts its text box right above "Chat about this", whatever is typed in it by now.
  if (chat > 0) return menu.options[chat - 1];
  if (isPlanMenu(menu)) return menu.options[menu.options.length - 1];
  return menu.options.find((option) => {
    const label = TICK.exec(option.label)?.[2] ?? option.label;
    return TYPE_SOMETHING.test(label) || TELL_CHANGE.test(label);
  });
}

/** One place the highlight can stand in the menu, in the order the arrow keys go through them. */
export interface MenuStop {
  /** The option's number, or "next" for the row that moves on. */
  id: string;
  selected: boolean;
  checked?: boolean;
  text: string;
}

/** The menu on screen as the arrow keys see it, for answering it one key at a time. Null when there is none. */
export function readMenuStops(lines: string[]): MenuStop[] | null {
  const menu = findMenu(lines);
  if (!menu) return null;
  const chat = menu.options.findIndex((option) => CHAT.test(option.label));
  const stops: MenuStop[] = menu.options.map((option) => {
    const tick = TICK.exec(option.label);
    return { id: option.number, selected: option.selected, text: tick ? tick[2] : option.label, ...(tick ? { checked: tick[1] !== " " } : {}) };
  });
  if (menu.next) stops.splice(chat < 0 ? stops.length : chat, 0, { id: "next", selected: menu.next.selected, text: menu.next.label });
  return stops;
}

function kindOf(title: string, detail: string, labels: string[]): ToolPrompt["kind"] {
  const all = `${title}\n${detail}`;
  if (/trust (?:this|the files in this) folder|do you trust|是否信任/i.test(all)) return "trust";
  if (/plan|计划/i.test(title) && /approve|proceed|keep planning|继续|批准/i.test(`${title} ${labels.join(" ")}`)) return "plan";
  if (labels.some((label) => YES.test(label)) && labels.some((label) => NO.test(label))) return "permission";
  return "question";
}

/** Strips a trailing key hint from a label: "Yes, proceed (y)" → "Yes, proceed", "No (esc)" → "No". */
function plainLabel(label: string): string {
  return label.replace(/\s*\((?:[a-z]|esc|enter|shift\+tab|tab)\)\s*$/i, "").trim();
}

/** The question the terminal is asking, or null when its bottom is not a menu. */
export function readScreenPrompt(lines: string[]): ToolPrompt | null {
  if (lines.some((line, index) => /This conversation is open in another app\s+r to retry\s*$/i.test(line) &&
    /Close it there and press R to continue here/i.test(lines[index + 1] ?? ""))) {
    return {
      id: "codex-session-lock",
      kind: "question",
      title: "This conversation is open in another app",
      options: [{ id: "retry", label: "Retry" }],
      via: "terminal",
    };
  }
  const menu = findMenu(lines);
  if (!menu) return null;
  // Above the menu, back to the start of its card: a blank run of two lines, a box's top border, or 14 lines.
  const above: string[] = [];
  // Claude Code 2.1.33x marks an AskUserQuestion's question with a bar down its left side ("│ "), one per screen
  // line, so a long question comes in pieces. The pieces are put back into one line: read one at a time, the title
  // was only the end of the question.
  let barred = false;
  let blanks = 0;
  let tabs = "";
  const plan = isPlanMenu(menu);
  for (let i = menu.start - 1; i >= 0 && above.length < (plan ? 60 : 14); i--) {
    const raw = lines[i];
    if (/[╭┌]/.test(raw)) break;
    const text = menu.rows[i].text;
    // The rule across the top of the card: what is above it is the conversation. A plan's own text sits between two.
    if (menu.rows[i].rule && above.length && !(plan && above.length < 2)) break;
    if (TABS.test(text)) {
      tabs = text;
      break;
    }
    if (!text) {
      barred = false;
      if (plan) continue;
      if (++blanks >= 2 && above.length) break;
      continue;
    }
    // The input line of the conversation above the card ends it too.
    if (/^[❯›>]\s*$/.test(text)) break;
    blanks = 0;
    const bar = /^\s*│/.test(raw) && !/│\s*$/.test(raw);
    if (bar && barred && above.length) {
      const joint = /[　-鿿＀-￯]$/.test(text) && /^[　-鿿＀-￯]/.test(above[0]) ? "" : " ";
      above[0] = text + joint + above[0];
    } else {
      above.unshift(text);
    }
    barred = bar;
  }
  const steps = tabs
    .replace(/^←\s*|\s*→$/g, "")
    .split(/\s{2,}/)
    .map((tab) => /^([☐☒✔])\s*(.+)$/.exec(tab))
    .filter((tab): tab is RegExpExecArray => Boolean(tab) && tab![1] !== "✔")
    .map((tab) => ({ label: tab[2], done: tab[1] === "☒" }));
  const cancel = plan || lines.slice(menu.start).some((line) => /esc to cancel|\(esc\)/i.test(line));
  // After the last of several questions Claude Code lists the answers and asks to send them.
  if (/^submit answers$/i.test(menu.options[0].label) && /^cancel$/i.test(menu.options[1].label)) {
    const from = above.findIndex((line) => /^review your answers/i.test(line));
    const detail = above.slice(from + 1).join("\n");
    return {
      id: idOf(["review", detail]),
      kind: "question",
      title: "检查一下你的回答，没问题就提交",
      review: true,
      ...(detail ? { detail } : {}),
      ...(steps.length ? { steps } : {}),
      options: [{ id: "1", label: "Submit answers", tone: "yes" }, { id: "2", label: "Cancel", tone: "no" }],
      cancel: true,
      via: "terminal",
    };
  }
  // The question is the last line ending in "?"; failing that, the line just above the menu.
  let titleAt = -1;
  for (let i = above.length - 1; i >= 0; i--) {
    if (/[?？]\s*$/.test(above[i])) {
      titleAt = i;
      break;
    }
  }
  if (titleAt < 0) titleAt = above.length - 1;
  const title = titleAt >= 0 ? above[titleAt] : "需要你选择";
  // What it is about: Codex puts it between the question and the menu ("$ npm run build"), Claude Code above the
  // question ("Bash command / npm test"). Lines above Codex's question are the reply before it, not part of the card.
  const before = titleAt > 0 ? above.slice(0, titleAt) : [];
  const after = titleAt >= 0 ? above.slice(titleAt + 1) : [];
  const header = before.length && /^[☐☒✔□■◻◼]\s*/.test(before[before.length - 1]) ? before.pop()!.replace(/^[☐☒✔□■◻◼]\s*/, "") : undefined;
  // Claude Code's advert for its auto mode is not about the command being asked for.
  const detail = (after.length ? after : before).filter((line) => !/^Tip: /.test(line)).join("\n").trim();
  const typed = textRow(menu);
  const multi = menu.options.some((option) => TICK.test(option.label));
  const options = menu.options
    .filter((option) => option !== typed && !TYPE_SOMETHING.test(option.label))
    .map((option) => {
      const tick = TICK.exec(option.label);
      // Gone back to, a question marks the answer it already has: "Large ✔".
      const label = plainLabel(tick ? tick[2] : option.label).replace(/ +✔$/, "");
      return {
        id: option.number,
        label,
        ...(tick ? { checked: tick[1] !== " " } : {}),
        ...(option.description.length ? { description: option.description.join(" ") } : {}),
        ...(NO.test(label) ? { tone: "no" as const } : YES.test(label) ? { tone: "yes" as const } : {}),
      };
    });
  if (options.length < 1) return null;
  const kind = kindOf(title, detail, options.map((option) => option.label));
  // Neither the ticks nor the typed words are part of it: the question stays the same one while it is being answered.
  const id = idOf([title, detail, ...options.map((option) => `${option.id}:${option.label}`)]);
  return {
    id,
    kind,
    title,
    ...(detail ? { detail } : {}),
    ...(header ? { header } : {}),
    options,
    ...(multi ? { multi: true } : {}),
    ...(typed ? { text: { id: typed.number, ...typedSoFar(typed.label) } } : {}),
    ...(steps.length ? { steps } : {}),
    ...(cancel ? { cancel: true } : {}),
    via: "terminal",
  };
}

/** What has been typed on the text row, when it no longer reads as the row's own hint. */
function typedSoFar(label: string): { value?: string } {
  const text = TICK.exec(label)?.[2] ?? label;
  return !text || TYPE_SOMETHING.test(text) || TELL_CHANGE.test(text) ? {} : { value: text };
}

const idOf = (parts: string[]) => createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 12);

const isPlanMenu = (menu: Found) => menu.options.some((option) => PLAN_ROW.test(option.label) || TELL_CHANGE.test(option.label));

/**
 * The keys that pick `optionId` in the menu on screen: arrows from the highlighted row, then Enter. Null when the menu
 * is gone or changed since `promptId` was read.
 */
export function screenAnswerKeys(lines: string[], promptId: string, optionId: string): string | null {
  const prompt = readScreenPrompt(lines);
  if (!prompt || prompt.id !== promptId) return null;
  if (prompt.id === "codex-session-lock") return optionId === "retry" ? "r" : null;
  const menu = findMenu(lines)!;
  const wanted = menu.options.findIndex((option) => option.number === optionId);
  if (wanted < 0) return null;
  const from = Math.max(0, menu.options.findIndex((option) => option.selected));
  const step = wanted >= from ? "\u001b[B" : "\u001b[A";
  return step.repeat(Math.abs(wanted - from)) + "\r";
}
