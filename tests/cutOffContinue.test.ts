import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AUTO_CONTINUE_TEXT, createSupervisor, type PtyLike } from "../src/process/supervisor";
import { parseClaudeJsonl } from "../src/transcript/claude";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const user = (content: string, timestamp: string) =>
  JSON.stringify({ type: "user", sessionId: "claude-thread", cwd: "C:\work", timestamp, message: { role: "user", content } });
const working = (timestamp: string) => JSON.stringify({
  type: "assistant",
  sessionId: "claude-thread",
  timestamp,
  message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "改到一半" }], usage: { input_tokens: 10, cache_read_input_tokens: 250_000, output_tokens: 5 } },
});
const filler = (timestamp: string) => JSON.stringify({
  type: "assistant",
  sessionId: "claude-thread",
  timestamp,
  message: { id: "s1", role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "No response requested." }], usage: { input_tokens: 0, output_tokens: 0 } },
});

describe("a round cut off by a restart", () => {
  it("is read from Claude Code's own closing reply, which is not shown and does not reset the context size", () => {
    const parsed = parseClaudeJsonl("s.jsonl", [user("改界面", "2026-12-06T12:00:00Z"), working("2026-12-06T12:01:00Z"), filler("2026-12-06T12:10:00Z")].join("\n"), "2026-12-06T12:10:00Z");
    expect(parsed?.cutOffAt).toBe("2026-12-06T12:10:00Z");
    expect(parsed?.turnComplete).toBe(true);
    expect(parsed?.contextTokens).toBe(250_010);
    expect(parsed?.messages.some((message) => message.text === "No response requested.")).toBe(false);
    // Said something since: nothing left to carry on.
    const later = parseClaudeJsonl("s.jsonl", [user("改界面", "2026-12-06T12:00:00Z"), filler("2026-12-06T12:10:00Z"), user("继续", "2026-12-06T12:11:00Z")].join("\n"), "2026-12-06T12:11:00Z");
    expect(later?.cutOffAt).toBeUndefined();
  });

  function resumed(lines: (startedAt: string) => string[]) {
    const root = mkdtempSync(path.join(tmpdir(), "cut-off-"));
    const claudeProjectsDir = path.join(root, "projects");
    const file = path.join(claudeProjectsDir, "fixture", "claude-thread.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, [user("改界面", "2026-12-06T12:00:00Z").replace("C:\\work", root.replace(/\/g, "\\\\"))].join("\n") + "\n");
    const writes: string[] = [];
    let output: (data: string) => void = () => undefined;
    const pty: PtyLike = { pid: 5, write: (data) => void writes.push(data), resize() {}, kill() {}, onData: (callback) => void (output = callback), onExit() {} };
    const supervisor = createSupervisor({
      roots: { codexSessionsDir: path.join(root, "sessions"), claudeProjectsDir, claudeDataDir: "" },
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      spawn: () => pty,
      listProcesses: () => [],
      pollMs: 50,
    });
    supervisor.open("claude", "claude-thread");
    const startedAt = new Date().toISOString();
    writeFileSync(file, lines(startedAt).map((line) => line.replace("C:\\work", root.replace(/\/g, "\\\\"))).join("\n") + "\n");
    output("\u001b[2J\u001b[H● 改到一半\r\n\r\n────\r\n❯ \r\n────\r\n");
    return { supervisor, writes };
  }

  it("is carried on once, as soon as the resumed session takes a message", async () => {
    const { supervisor, writes } = resumed((startedAt) => [user("改界面", "2026-12-06T12:00:00Z"), working("2026-12-06T12:01:00Z"), filler(startedAt)]);
    try {
      for (let waited = 0; waited < 3_000 && !writes.some((data) => data.includes(AUTO_CONTINUE_TEXT)); waited += 50) await pause(50);
      expect(writes.filter((data) => data.includes(AUTO_CONTINUE_TEXT))).toHaveLength(1);
      await pause(300);
      expect(writes.filter((data) => data.includes(AUTO_CONTINUE_TEXT))).toHaveLength(1);
    } finally {
      supervisor.dispose();
    }
  });

  it("is left alone when the cut-off is older than this process", async () => {
    const { supervisor, writes } = resumed(() => [user("改界面", "2026-12-06T12:00:00Z"), working("2026-12-06T12:01:00Z"), filler("2026-12-01T08:00:00Z")]);
    try {
      await pause(500);
      expect(writes.some((data) => data.includes(AUTO_CONTINUE_TEXT))).toBe(false);
    } finally {
      supervisor.dispose();
    }
  });
});
