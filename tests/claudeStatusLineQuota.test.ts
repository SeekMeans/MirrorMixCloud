import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readStatusLineQuota } from "../src/catalog/quotas";

const NOW = Date.parse("2026-12-05T12:00:00Z");

function saved(content: unknown): string {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "mm-statusline-")), "claude-usage.json");
  writeFileSync(file, JSON.stringify(content));
  return file;
}

describe("Claude's limits read from the CLI status line", () => {
  it("shows the 5-hour window with the week under it", () => {
    const file = saved({ fiveHour: { usedPercent: 37, resetsAt: NOW + 3_600_000 }, sevenDay: { usedPercent: 12, resetsAt: NOW + 3 * 86_400_000 } });
    const quota = readStatusLineQuota(file, NOW);
    expect(quota).toMatchObject({ label: "5小时 37%", percent: 37, resetsAt: NOW + 3_600_000 });
    expect(quota?.weekly).toMatchObject({ label: "本周 12%", percent: 12 });
  });

  it("reads a 5-hour window that has reset as unused, and keeps the week", () => {
    const file = saved({ fiveHour: { usedPercent: 80, resetsAt: NOW - 60_000 }, sevenDay: { usedPercent: 40, resetsAt: NOW + 86_400_000 } });
    const quota = readStatusLineQuota(file, NOW);
    expect(quota).toMatchObject({ label: "5小时 0%", percent: 0 });
    expect(quota?.weekly).toMatchObject({ label: "本周 40%" });
  });

  it("is null when the status line has never written anything", () => {
    expect(readStatusLineQuota(path.join(os.tmpdir(), "mm-no-such-dir", "claude-usage.json"), NOW)).toBeNull();
  });
});
