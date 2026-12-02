import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { ToolQuota } from "../client/src/api";

let CardQuota: typeof import("../client/src/Settings").CardQuota;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ CardQuota } = await import("../client/src/Settings"));
});

const hour = 3_600_000;
const fiveHour = (weekly?: ToolQuota): ToolQuota => ({
  label: "5小时 80%",
  title: "5小时限额已用 80%",
  level: "high",
  percent: 80,
  resetsAt: Date.now() + 2 * hour,
  ...(weekly ? { weekly } : {}),
});
const week: ToolQuota = {
  label: "本周 57%",
  title: "本周限额已用 57%",
  level: "ok",
  percent: 57,
  resetsAt: Date.now() + 50 * hour,
};

const card = (quota: ToolQuota | null) => renderToStaticMarkup(createElement(CardQuota, { quota }));

describe("AI 工具卡片里的限额", () => {
  it("puts the weekly window under the 5-hour one, written the same way", () => {
    const html = card(fiveHour(week));
    // Two rows of the same kind, each with its own used figure, countdown and bar.
    expect(html.match(/class="card-quota is-/g)).toHaveLength(2);
    expect(html).toContain("5小时限额");
    expect(html).toContain("本周限额");
    expect(html).toContain("已用 80%");
    expect(html).toContain("已用 57%");
    expect(html.match(/class="card-quota-bar"/g)).toHaveLength(2);
    expect(html).toContain("2小时后重置");
    expect(html).toContain("2天2小时后重置");
    // The 5-hour window stays on top.
    expect(html.indexOf("5小时限额")).toBeLessThan(html.indexOf("本周限额"));
  });

  it("shows the 5-hour window alone when there is no weekly one", () => {
    const html = card(fiveHour());
    expect(html.match(/class="card-quota is-/g)).toHaveLength(1);
    expect(html).not.toContain("本周限额");
  });

  it("still names the model for a tool that reports one instead of a limit", () => {
    const html = card({ label: "Grok 4.7", title: "当前模型 Grok 4.7", level: "ok", percent: null });
    expect(html).toContain("当前模型");
    expect(html).toContain("Grok 4.7");
  });
});
