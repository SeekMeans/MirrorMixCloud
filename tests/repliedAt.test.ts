import { describe, expect, it } from "vitest";
import { repliedAtOf } from "../src/catalog/readCatalog";
import { parseClaudeJsonl } from "../src/transcript/claude";

describe("the time beside a session in the list", () => {
  it("is when the last round ended, not an earlier round's end or one still going", () => {
    expect(repliedAtOf([
      { id: "u1", role: "user", text: "一" },
      { id: "t1", role: "turn", text: "", startedAt: "2026-12-08T01:00:00.000Z", endedAt: "2026-12-08T01:05:00.000Z" },
      { id: "u2", role: "user", text: "二" },
      { id: "t2", role: "turn", text: "", startedAt: "2026-12-08T02:00:00.000Z", endedAt: "2026-12-08T02:09:00.000Z" },
    ])).toBe("2026-12-08T02:09:00.000Z");
    expect(repliedAtOf([
      { id: "t1", role: "turn", text: "", startedAt: "2026-12-08T01:00:00.000Z", endedAt: "2026-12-08T01:05:00.000Z" },
      { id: "u2", role: "user", text: "还在回" },
      { id: "t2", role: "turn", text: "", startedAt: "2026-12-08T02:00:00.000Z" },
    ])).toBeUndefined();
    expect(repliedAtOf([])).toBeUndefined();
  });

  it("stays at a Claude reply's end when the transcript gets more records after it", () => {
    const records = [
      { type: "user", timestamp: "2026-12-08T03:00:00.000Z", cwd: "C:\\p", message: { role: "user", content: "问" } },
      { type: "assistant", timestamp: "2026-12-08T03:02:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "答" }] } },
      // Written later, with no reply: not a new round of work.
      { type: "system", subtype: "turn_duration", timestamp: "2026-12-08T03:40:00.000Z" },
    ];
    const parsed = parseClaudeJsonl("s", records.map((record) => JSON.stringify(record)).join("\n"), "2026-12-08T03:40:00.000Z");
    expect(parsed?.turnComplete).toBe(true);
    expect(repliedAtOf(parsed!.messages)).toBe("2026-12-08T03:02:00.000Z");
    expect(parsed!.updatedAt >= "2026-12-08T03:02:00.000Z").toBe(true);
  });
});
