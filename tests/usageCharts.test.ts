import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { setLanguage } from "../client/src/i18n";

let charts: typeof import("../client/src/Usage");

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  charts = await import("../client/src/Usage");
});

const history = [
  { date: "2026-11-20" },
  { date: "2026-11-21" },
  { date: "2026-11-22" },
  { date: "2026-11-23" },
  { date: "2026-11-24" },
  { date: "2026-11-25" },
  { date: "2026-11-26" },
  { date: "2026-11-27" },
];

const day = (tokens: Record<string, number>) => ({
  users: Object.fromEntries(
    Object.entries(tokens).map(([slug, value]) => [
      slug,
      { total: 0, conversations: 0, started: 0, busyMs: 0, tokens: value, byTool: {} as never },
    ]),
  ),
});

describe("统计时间段", () => {
  it("takes the last day, week or month of what was counted", () => {
    expect(charts.daysInRange(history, "day", null).map((item) => item.date)).toEqual(["2026-11-27"]);
    expect(charts.daysInRange(history, "week", null)).toHaveLength(7);
    expect(charts.daysInRange(history, "week", null)[0].date).toBe("2026-11-21");
    // Only 8 days were counted, so a month is all of them rather than an error.
    expect(charts.daysInRange(history, "month", null)).toHaveLength(8);
    expect(charts.daysInRange([], "month", null)).toEqual([]);
  });

  it("takes a period picked by hand, both ends included and either way round", () => {
    const picked = { from: "2026-11-22", to: "2026-11-24" };
    expect(charts.daysInRange(history, "custom", picked).map((item) => item.date)).toEqual(["2026-11-22", "2026-11-23", "2026-11-24"]);
    expect(charts.daysInRange(history, "custom", { from: picked.to, to: picked.from }).map((item) => item.date)).toEqual([
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
    ]);
    // A period with nothing counted in it is empty, not the whole history.
    expect(charts.daysInRange(history, "custom", { from: "2026-10-01", to: "2026-10-05" })).toEqual([]);
  });
});

describe("图表刻度", () => {
  it("rounds the top of the axis up to a round number", () => {
    expect(charts.niceTop(0)).toBe(1);
    expect(charts.niceTop(9)).toBe(10);
    expect(charts.niceTop(100)).toBe(100);
    expect(charts.niceTop(21_815_929_707)).toBe(25_000_000_000);
  });

  it("shortens large counts for the axis in the interface language", async () => {
    expect(charts.compact(12_345)).toBe("1.2万");
    await setLanguage("en");
    try {
      expect(charts.compact(21_815_929_707)).toBe("21.8B");
    } finally {
      await setLanguage("zh-CN");
    }
  });
});

describe("各用户 token 柱状图", () => {
  it("draws one bar per user, each in its own colour", () => {
    const svg = renderToStaticMarkup(
      createElement(charts.TokensByUser, {
        bars: [
          { slug: "ann", name: "Ann", tint: 0, tokens: 900 },
          { slug: "bob", name: "", tint: 1, tokens: 300 },
        ],
      }),
    );
    expect(svg.match(/class="usage-bar t\d"/g)).toHaveLength(2);
    expect(svg).toContain("usage-bar t0");
    expect(svg).toContain("usage-bar t1");
    // A user with no name of their own is listed by their identifier.
    expect(svg).toContain("bob");
    expect(svg).toContain("Ann");
  });
});

describe("每天各用户 token 堆叠柱状图", () => {
  const people = [
    { slug: "ann", name: "Ann", tint: 0 },
    { slug: "bob", name: "Bob", tint: 1 },
  ];
  const days = [
    { date: "2026-11-25", ...day({ ann: 100, bob: 50 }) },
    { date: "2026-11-26", ...day({ ann: 200 }) },
    { date: "2026-11-27", ...day({}) },
  ];

  it("stacks each day by user and leaves out whoever used nothing", () => {
    const svg = renderToStaticMarkup(createElement(charts.TokensByDay, { days, people }));
    // Three stacked pieces in all: two on the first day, one on the second, none on the third.
    expect(svg.match(/class="usage-seg t\d"/g)).toHaveLength(3);
    expect(svg.match(/class="usage-column"/g)).toHaveLength(3);
    // Every column answers the pointer, even the empty one.
    expect(svg.match(/class="usage-hit"/g)).toHaveLength(3);
  });

  it("names the days along the axis", () => {
    const svg = renderToStaticMarkup(createElement(charts.TokensByDay, { days, people }));
    expect(svg).toContain("11/25");
    expect(svg).toContain("11/27");
  });
});
