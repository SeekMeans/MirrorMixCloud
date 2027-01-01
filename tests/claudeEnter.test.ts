import { describe, expect, it } from "vitest";
import { pressUntilClaudeTook } from "../src/process/supervisor";
import { messageInBox } from "../src/transcript/screen";

const rule = "─".repeat(100);
const box = (text: string, above: string[] = []) => [...above, rule, `❯ ${text}`, rule, "  ⏵⏵ auto mode on (shift+tab to cycle)"];
const quick = { limitMs: 300, againMs: 30, stepMs: 5 };

describe("a message whose Enter was lost in Claude Code's box", () => {
  it("is told from one already sent, a question's row and the box's own hint", () => {
    expect(messageInBox([rule, "❯ 请改首页", "  第二行", rule], ["请改首页", "第二行"].join(String.fromCharCode(10)))).toBe(true);
    // Wrapped at the space, as the real box draws it.
    expect(messageInBox([rule, "❯ 回复 OK", "  两个字母，不要做别的。", rule], "回复 OK 两个字母，不要做别的。")).toBe(true);
    expect(messageInBox(box("[Pasted text #1 +12 lines]"), "很长的内容")).toBe(true);
    expect(messageInBox(box("", ["❯ 请改首页", ""]), "请改首页")).toBe(false);
    expect(messageInBox(box('Try "fix lint errors"'), "请改首页")).toBe(false);
    // Enter here would approve the command.
    expect(messageInBox(["❯ 请改首页", "", rule, " Do you want to proceed?", " ❯ 1. Yes", "   2. No"], "请改首页")).toBe(false);
  });

  it("gets Enter again, also when the words are drawn late, and nothing more once it has gone", async () => {
    let screen = box('Try "fix lint errors"');
    const writes: string[] = [];
    setTimeout(() => (screen = box("请改首页")), 40);
    await pressUntilClaudeTook(() => screen, (data) => { writes.push(data); screen = box("", ["❯ 请改首页"]); }, "请改首页", () => true, quick);
    expect(writes).toEqual(["\r"]);
  });

  it("is left alone after Stop put it back, and is not pressed for ever", async () => {
    const writes: string[] = [];
    await pressUntilClaudeTook(() => box("请改首页"), (data) => void writes.push(data), "请改首页", () => false, quick);
    expect(writes).toEqual([]);
    await pressUntilClaudeTook(() => box("请改首页"), (data) => void writes.push(data), "请改首页", () => true, quick);
    expect(writes).toEqual(["\r", "\r", "\r"]);
  });
});
