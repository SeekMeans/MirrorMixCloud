import { describe, expect, it } from "vitest";
import {
  AUTO_COMPACT_MAX_MS,
  AUTO_COMPACT_NOTE,
  compactBeforeSendDue,
  compactionOver,
  inputBoxEmpty,
  isAutoCompactCommand,
} from "../src/process/autoCompact";
import { parseClaudeJsonl } from "../src/transcript/claude";

const due = (change: Partial<Parameters<typeof compactBeforeSendDue>[0]> = {}) =>
  compactBeforeSendDue({ contextTokens: 400_000, lastReplyAt: "2026-12-06T11:00:00Z", turnComplete: true, idleScreen: true, quiet: true, ...change });

describe("compacting a long session before the next message goes in", () => {
  it("is due for a context of 400k tokens or more, however recent the last reply", () => {
    expect(due()).toBe(true);
    expect(due({ contextTokens: 500_000 })).toBe(true);
  });

  it("waits for a context worth compacting", () => {
    expect(due({ contextTokens: 399_999 })).toBe(false);
    expect(due({ contextTokens: 200_000 })).toBe(false);
    expect(due({ contextTokens: undefined })).toBe(false);
  });

  it("never interrupts a round, a question, a draft or a message in flight", () => {
    expect(due({ turnComplete: false })).toBe(false);
    expect(due({ idleScreen: false })).toBe(false);
    expect(due({ quiet: false })).toBe(false);
  });

  it("tries once per reply, so a failed compaction does not hold every message", () => {
    expect(due({ doneFor: "2026-12-06T11:00:00Z" })).toBe(false);
  });

  it("lets the waiting message go once the compaction is over", () => {
    const startedAt = 1_000_000;
    expect(compactionOver({ startedAt, busy: true, contextTokens: 400_000 }, startedAt + 60_000)).toBe(false);
    // The summary is in: the context is small again.
    expect(compactionOver({ startedAt, busy: false, contextTokens: 0 }, startedAt + 60_000)).toBe(true);
    // Not started yet, a moment after it was typed.
    expect(compactionOver({ startedAt, busy: false, contextTokens: 400_000 }, startedAt + 2_000)).toBe(false);
    // Never started, or failed: the message goes anyway.
    expect(compactionOver({ startedAt, busy: false, contextTokens: 400_000 }, startedAt + 30_000)).toBe(true);
    // Settled immediately by a local_command / compact_boundary record (e.g. "Not enough messages to compact.").
    expect(
      compactionOver(
        { startedAt, busy: false, contextTokens: 400_000, settledAt: new Date(startedAt + 500).toISOString() },
        startedAt + 1_000,
      ),
    ).toBe(true);
    // An older local command from before compaction started does not end it early.
    expect(
      compactionOver(
        { startedAt, busy: false, contextTokens: 400_000, settledAt: new Date(startedAt - 10_000).toISOString() },
        startedAt + 1_000,
      ),
    ).toBe(false);
    expect(compactionOver({ startedAt, busy: true, contextTokens: 400_000 }, startedAt + AUTO_COMPACT_MAX_MS)).toBe(true);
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
    // The note compactions carried before this change still counts.
    expect(isAutoCompactCommand("<command-name>/compact</command-name>\n<command-args>（MirrorMixCloud 闲置自动压缩）保留</command-args>")).toBe(true);
    // Unwrapped form produced by parseClaudeJsonl also counts.
    expect(isAutoCompactCommand(`/compact ${AUTO_COMPACT_NOTE}`)).toBe(true);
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
