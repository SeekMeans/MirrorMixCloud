import { describe, expect, it } from "vitest";
import {
  AUTO_COMPACT_NOTE,
  autoCompactDue,
  inputBoxEmpty,
  isAutoCompactCommand,
} from "../src/process/autoCompact";
import { parseClaudeJsonl } from "../src/transcript/claude";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const due = (change: Partial<Parameters<typeof autoCompactDue>[0]> = {}) =>
  autoCompactDue({ contextTokens: 400_000, lastReplyAt: minutesAgo(52), turnComplete: true, idleScreen: true, quiet: true, ...change }, NOW);

describe("compacting a long session while its owner is away", () => {
  it("is due for a long context, quiet for most of the cache's hour", () => {
    expect(due()).toBe(true);
  });

  it("waits for a context worth compacting", () => {
    expect(due({ contextTokens: 150_000 })).toBe(false);
    expect(due({ contextTokens: undefined })).toBe(false);
  });

  it("only runs between 50 minutes and the cache running out", () => {
    expect(due({ lastReplyAt: minutesAgo(30) })).toBe(false);
    // Past the hour the cache is gone: compacting then costs what resuming costs.
    expect(due({ lastReplyAt: minutesAgo(70) })).toBe(false);
  });

  it("never interrupts a round, a question, a draft or a queued message", () => {
    expect(due({ turnComplete: false })).toBe(false);
    expect(due({ idleScreen: false })).toBe(false);
    expect(due({ quiet: false })).toBe(false);
  });

  it("runs once per quiet spell", () => {
    expect(due({ doneFor: minutesAgo(52) })).toBe(false);
  });
});

describe("the terminal's input box", () => {
  it("is empty with nothing after the arrow", () => {
    expect(inputBoxEmpty(["❯ 继续", "", "────", "❯ ", "────", "  Opus 5.5"])).toBe(true);
  });

  it("holds a draft typed in the terminal view", () => {
    expect(inputBoxEmpty(["────", "❯ 写到一半的话", "────"])).toBe(false);
  });
});

describe("the compaction MirrorMixCloud sends", () => {
  const record = (content: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "user", cwd: "C:\\work", timestamp: "2026-12-06T11:00:00Z", message: { role: "user", content }, ...extra });
  const command = `<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>${AUTO_COMPACT_NOTE}</command-args>`;

  it("is told apart from one the person typed", () => {
    expect(isAutoCompactCommand(command)).toBe(true);
    expect(isAutoCompactCommand("<command-name>/compact</command-name>\n<command-args></command-args>")).toBe(false);
  });

  it("leaves the parser with the size of the context and when the last reply came", () => {
    const lines = [
      record("你好"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-06T11:01:00Z",
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "在" }], usage: { input_tokens: 10, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 5_000, output_tokens: 20 } },
      }),
    ];
    const parsed = parseClaudeJsonl("s.jsonl", lines.join("\n"), "2026-12-06T11:01:00Z");
    expect(parsed?.contextTokens).toBe(305_010);
    expect(parsed?.lastReplyAt).toBe("2026-12-06T11:01:00Z");
    // After a compaction the old size no longer stands.
    const compacted = parseClaudeJsonl("s.jsonl", [...lines, record("summary", { isCompactSummary: true })].join("\n"), "2026-12-06T11:02:00Z");
    expect(compacted?.contextTokens).toBe(0);
  });
});
