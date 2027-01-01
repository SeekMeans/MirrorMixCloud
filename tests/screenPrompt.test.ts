import { describe, expect, it } from "vitest";
import { readScreenPrompt, screenAnswerKeys } from "../src/transcript/screenPrompt";

it("offers Codex retry only while its session lock card is visible", () => {
  const lock = [
    "■ This conversation is read-only or unavailable; no operation was sent.",
    "  🔒   This conversation is open in another app          r to retry",
    "      Close it there and press R to continue here.",
  ];
  const prompt = readScreenPrompt(lock)!;
  expect(prompt.options).toEqual([{ id: "retry", label: "Retry" }]);
  expect(screenAnswerKeys(lock, prompt.id, "retry")).toBe("r");
  expect(screenAnswerKeys(["›"], prompt.id, "retry")).toBeNull();
});

const claudeBash = [
  "● I'll run the tests.",
  "",
  "╭──────────────────────────────────────────────────────────────╮",
  "│ Bash command                                                 │",
  "│                                                              │",
  "│   npm test                                                   │",
  "│   Run the unit tests                                         │",
  "│                                                              │",
  "│ Do you want to proceed?                                      │",
  "│ ❯ 1. Yes                                                     │",
  "│   2. Yes, and don't ask again for npm test commands in E:\\w  │",
  "│   3. No, and tell Claude what to do differently (esc)        │",
  "╰──────────────────────────────────────────────────────────────╯",
  "",
];

const codexExec = [
  "• Running the build",
  "",
  "  Would you like to run the following command?",
  "",
  "  $ npm run build",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for this command (a)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
];

const ask = [
  " ☐ Scope",
  "",
  "Which confirmations should the web handle?",
  "",
  "❯ 1. Terminal first",
  "     Full support for terminal sessions.",
  "  2. All tools",
  "     Terminal and every desktop app.",
  "  3. Type something.",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

describe("a question on the terminal screen", () => {
  it("reads Claude Code's permission box: what, the question, and the answers", () => {
    const prompt = readScreenPrompt(claudeBash)!;
    expect(prompt).toMatchObject({ kind: "permission", title: "Do you want to proceed?", via: "terminal" });
    expect(prompt.detail).toBe("Bash command\nnpm test\nRun the unit tests");
    expect(prompt.options.map((option) => [option.id, option.tone])).toEqual([
      ["1", "yes"],
      ["2", "yes"],
      ["3", "no"],
    ]);
    expect(prompt.options[2].label).toBe("No, and tell Claude what to do differently");
  });

  it("reads Codex's approval and drops the key hints from the labels", () => {
    const prompt = readScreenPrompt(codexExec)!;
    expect(prompt).toMatchObject({ kind: "permission", title: "Would you like to run the following command?", detail: "$ npm run build" });
    expect(prompt.options.map((option) => option.label)).toEqual([
      "Yes, proceed",
      "Yes, and don't ask again for this command",
      "No, and tell Codex what to do differently",
    ]);
  });

  it("reads an AskUserQuestion with its header and descriptions, leaving out the free-text row", () => {
    const prompt = readScreenPrompt(ask)!;
    expect(prompt).toMatchObject({ kind: "question", header: "Scope", title: "Which confirmations should the web handle?" });
    expect(prompt.options).toEqual([
      { id: "1", label: "Terminal first", description: "Full support for terminal sessions." },
      { id: "2", label: "All tools", description: "Terminal and every desktop app." },
    ]);
  });

  it("reads Claude Code 2.1.33x's AskUserQuestion, with its rule before “Chat about this” and its barred question", () => {
    // As seen 2026-12-31 while another tool ran in the same round: the rule made it one option, so no card showed.
    const screen = [
      "● 对方改的是手机键盘和按钮位置，和我的不冲突。",
      "",
      "─".repeat(100),
      "←  ☐ 上线  ☐ 打包版  ✔ Submit  →",
      "",
      "│ 在问助手里选“制定训练计划”、用一段话说要求就直接出计划，这个改好了。现在上线到 wm100fm ",
      "│ 吗？后端会重启几秒，会先确认没有人正在生成。",
      "     ",
      "❯ 1. 现在上线（推荐）",
      "     复制代码、重启后端，数据库不用改",
      "  2. 先不上线",
      "     代码留在独立目录里，等你说再上",
      "  3. Type something.",
      "─".repeat(100),
      "  4. Chat about this",
      "",
      "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
      "─".repeat(88) + " FitMetric ─",
    ];
    const prompt = readScreenPrompt(screen)!;
    expect(prompt).toMatchObject({
      kind: "question",
      title: "在问助手里选“制定训练计划”、用一段话说要求就直接出计划，这个改好了。现在上线到 wm100fm 吗？后端会重启几秒，会先确认没有人正在生成。",
    });
    expect(prompt.options.map((option) => option.label)).toEqual(["现在上线（推荐）", "先不上线"]);
    expect(screenAnswerKeys(screen, prompt.id, "2")).toBe("\u001b[B\r");
    // A rule under a reply's list, over the input box, still makes no menu.
    expect(readScreenPrompt(["● Steps:", "  1. Build", "  2. Test", "─".repeat(100), "❯ ", "─".repeat(100)])).toBeNull();
  });

  it("does not take a numbered list in a reply for a menu", () => {
    expect(readScreenPrompt(["● Steps:", "  1. Build", "  2. Test", "", "❯ "])).toBeNull();
    expect(readScreenPrompt(["● Steps:", "  1. Build", "  2. Test"])).toBeNull();
  });

  it("answers with arrows from the highlighted row, and refuses once the question changed", () => {
    const prompt = readScreenPrompt(claudeBash)!;
    expect(screenAnswerKeys(claudeBash, prompt.id, "3")).toBe("\u001b[B\u001b[B\r");
    expect(screenAnswerKeys(claudeBash, prompt.id, "1")).toBe("\r");
    const moved = claudeBash.map((line) => line.replace("❯ 1.", "  1.").replace("  2. Yes", "❯ 2. Yes"));
    expect(screenAnswerKeys(moved, prompt.id, "1")).toBe("\u001b[A\r");
    expect(screenAnswerKeys(claudeBash, "stale", "1")).toBeNull();
    expect(screenAnswerKeys(["all done", "❯ "], prompt.id, "1")).toBeNull();
  });
});
