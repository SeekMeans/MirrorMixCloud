import { describe, expect, it } from "vitest";
import { screenBusy } from "../src/transcript/screen";

describe("Claude Code's busy spinner", () => {
  it("is seen just above the input box", () => {
    expect(screenBusy(["❯ 继续", "", "✻ Actioning… (5m 12s · esc to interrupt)", "", "────", "❯ ", "────"])).toBe(true);
    expect(screenBusy(["❯ 继续", "Actioning…", "· esc to interrupt", ""])).toBe(true);
  });

  it("is seen while it compacts, with the interrupt hint moved down into the footer", () => {
    const compacting = (spinner: string) => [
      "❯ /compact （MirrorMixCloud 自动压缩）保留未完成的任务。",
      `${spinner} Compacting conversation… (35s)`,
      "──────────────────────────── mm-2 ─",
      "❯ ",
      "────────────────────────────",
      "  Opus 5.5 · MirrorMixCloud",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · 1 feedback draft",
    ];
    expect(screenBusy(compacting("*"))).toBe(true);
    expect(screenBusy(compacting("·"))).toBe(true);
    // The spinner alone, before the footer has been redrawn.
    expect(screenBusy(compacting("✻").slice(0, 5))).toBe(true);
  });

  it("is not seen in an idle footer", () => {
    expect(screenBusy(["● 改好了", "────", "❯ ", "────", "  Opus 5.5 · MirrorMixCloud", "  ⏵⏵ auto mode on (shift+tab to cycle) · 1 feedback draft"])).toBe(false);
  });

  it("is not read from the same words quoted higher up in the conversation", () => {
    const quoted = ["它显示 Actioning… (esc to interrupt) 了", ...Array.from({ length: 12 }, () => "正文"), "────", "❯ ", "────"];
    expect(screenBusy(quoted)).toBe(false);
  });

  it("is not seen at an idle prompt", () => {
    expect(screenBusy(["❯ 任务应该还没有结束吧", "", "────", "❯ ", "────", "  Opus 5.5 · FitMetric"])).toBe(false);
  });
});
