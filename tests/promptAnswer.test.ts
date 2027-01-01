import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PromptCard } from "../client/src/PromptCard";
import { answerOnScreen } from "../src/process/promptAnswer";
import { readPromptAnswer } from "../src/server/app";
import { readScreenPrompt } from "../src/transcript/screenPrompt";

const rule = "─".repeat(100);
const quick = { move: 120, taken: 120 };

/** Claude Code 2.1.335's own question with tick boxes, followed by a one-answer question, as drawn on 2026-12-31. */
function terminal(options: { dropEnters?: number } = {}) {
  const fruits = ["Apple", "Pear", "Plum"];
  const ticks = [false, false, false, false];
  const writes: string[] = [];
  const state = { page: "fruit" as "fruit" | "size" | "done", at: 0, text: "", dropped: 0 };
  const mark = (index: number) => (state.at === index ? "❯" : " ");
  const lines = () => {
    if (state.page === "done") return ["● Answered Claude's questions:", rule, "❯ ", rule];
    const tabs = `←  ${state.page === "fruit" ? "☐" : "☒"} Fruit  ☐ Size  ✔ Submit  →`;
    if (state.page === "size") {
      return [rule, tabs, "", "Which size?", "", `${mark(0)} 1. Small`, `${mark(1)} 2. Large`, `${mark(2)} 3. ${state.text || "Type something."}`, rule, `${mark(3)} 4. Chat about this`, "", "Enter to select · Esc to cancel"];
    }
    return [
      rule, tabs, "", "Which fruits?", "",
      ...fruits.flatMap((name, index) => [`${mark(index)} ${index + 1}. [${ticks[index] ? "✔" : " "}] ${name}`, `         ${name}`]),
      `${mark(3)} 4. [${ticks[3] ? "✔" : " "}] ${state.text || "Type something"}`,
      `${mark(4)}    Next`, rule, `${mark(5)} 5. Chat about this`, "", "Enter to select · Esc to cancel",
    ];
  };
  const write = (data: string) => {
    writes.push(data);
    if (/^(?:\u001b\[[AB])+$/.test(data)) for (const key of data.match(/\u001b\[[AB]/g)!) state.at += key.endsWith("B") ? 1 : -1;
    else if (data === "\u001b") state.page = "done";
    else if (data === "\r") {
      if (state.dropped < (options.dropEnters ?? 0)) state.dropped += 1;
      else if (state.page === "size") state.page = "done";
      else if (state.at === 4) Object.assign(state, { page: "size", at: 0, text: "" });
      else ticks[state.at] = !ticks[state.at];
    } else {
      state.text += data;
      if (state.page === "fruit") ticks[3] = true;
    }
  };
  return { write, lines, alive: () => true, state, ticks, writes };
}

describe("answering a terminal question from its card", () => {
  it("reads tick boxes, the row for own words, and the questions asked together", () => {
    const prompt = readScreenPrompt(terminal().lines())!;
    expect(prompt).toMatchObject({ title: "Which fruits?", multi: true, text: { id: "4" }, cancel: true, steps: [{ label: "Fruit", done: false }, { label: "Size", done: false }] });
    expect(prompt.options.map((option) => [option.label, option.checked])).toEqual([["Apple", false], ["Pear", false], ["Plum", false]]);
    expect(prompt.detail).toBeUndefined();
  });

  it("ticks what was picked, types the person's own words, and moves on", async () => {
    const screen = terminal();
    const { id } = readScreenPrompt(screen.lines())!;
    await answerOnScreen(screen, id, { optionIds: ["1", "3"], text: "芒\n果" }, quick);
    expect(screen.ticks).toEqual([true, false, true, true]);
    // A line break would have been Enter, sending half the answer.
    expect(screen.writes).toContain("芒 果");
    expect(screen.state.page).toBe("size");
    await answerOnScreen(screen, readScreenPrompt(screen.lines())!.id, { optionId: "2" }, quick);
    expect(screen.state.page).toBe("done");
  });

  it("presses Enter again when the first was dropped, and says so when none is taken", async () => {
    const once = terminal({ dropEnters: 1 });
    once.state.page = "size";
    await answerOnScreen(once, readScreenPrompt(once.lines())!.id, { optionId: "1" }, quick);
    expect(once.state.page).toBe("done");
    const deaf = terminal({ dropEnters: 99 });
    deaf.state.page = "size";
    await expect(answerOnScreen(deaf, readScreenPrompt(deaf.lines())!.id, { optionId: "1" }, quick)).rejects.toThrow("not_taken");
  });

  it("leaves a question with Esc, and types nothing for one that has changed", async () => {
    const screen = terminal();
    await expect(answerOnScreen(screen, "another", { optionId: "1" }, quick)).rejects.toThrow("prompt_changed");
    expect(screen.writes).toEqual([]);
    await answerOnScreen(screen, readScreenPrompt(screen.lines())!.id, { action: "cancel" }, quick);
    expect(screen.writes).toEqual(["\u001b"]);
  });

  it("keeps a plan the same question while a change is typed on its last row", () => {
    const plan = (last: string) => [rule, " Ready to code?", " Here is Claude's plan:", " 1. Create hello.txt", rule, " Claude has written up a plan and is ready to execute. Would you like to proceed?", " ❯ 1. Yes, and use auto mode", "   2. Yes, manually approve edits", `   3. ${last}`];
    const before = readScreenPrompt(plan("Tell Claude what to change"))!;
    const after = readScreenPrompt(plan("改成 bye.txt"))!;
    expect(before).toMatchObject({ kind: "plan", text: { id: "3" }, cancel: true });
    expect(before.detail).toContain("Create hello.txt");
    expect(after).toMatchObject({ id: before.id, text: { id: "3", value: "改成 bye.txt" } });
  });

  it("takes only the shapes an answer can have", () => {
    expect(readPromptAnswer({ optionId: "1" })).toEqual({ optionId: "1" });
    expect(readPromptAnswer({ optionIds: ["1"], text: "x" })).toEqual({ optionIds: ["1"], text: "x" });
    expect(readPromptAnswer({ action: "cancel" })).toEqual({ action: "cancel" });
    for (const bad of [{}, { optionIds: [] }, { optionIds: [1] }, { text: " " }, { action: "rm" }]) expect(readPromptAnswer(bad)).toBeNull();
  });

  it("draws ticks, a box for own words and a cross in the corner", () => {
    const html = renderToStaticMarkup(createElement(PromptCard, { tool: "claude", sessionId: "s", prompt: readScreenPrompt(terminal().lines())! }));
    expect(html.match(/role="checkbox"/g)).toHaveLength(3);
    for (const part of ["prompt-close", 'aria-label="关闭"', "prompt-own", "prompt-steps", "选好了"]) expect(html).toContain(part);
  });
});
