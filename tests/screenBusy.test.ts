import { describe, expect, it } from "vitest";
import { screenBusy } from "../src/transcript/screen";

describe("Claude Code's busy spinner", () => {
  it("is seen just above the input box", () => {
    expect(screenBusy(["❯ 继续", "", "✻ Actioning… (5m 12s · esc to interrupt)", "", "────", "❯ ", "────"])).toBe(true);
    expect(screenBusy(["❯ 继续", "Actioning…", "· esc to interrupt", ""])).toBe(true);
  });

  it("is not read from the same words quoted higher up in the conversation", () => {
    const quoted = ["它显示 Actioning… (esc to interrupt) 了", ...Array.from({ length: 12 }, () => "正文"), "────", "❯ ", "────"];
    expect(screenBusy(quoted)).toBe(false);
  });

  it("is not seen at an idle prompt", () => {
    expect(screenBusy(["❯ 任务应该还没有结束吧", "", "────", "❯ ", "────", "  Opus 5.5 · FitMetric"])).toBe(false);
  });
});
