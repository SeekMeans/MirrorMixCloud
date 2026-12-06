import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AUTO_COMPACT_NOTE } from "../src/process/autoCompact";
import { createSupervisor, type PtyLike } from "../src/process/supervisor";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a message to a long Claude session", () => {
  it("waits behind a compaction, then goes in", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "compact-send-"));
    const claudeProjectsDir = path.join(root, "projects");
    const file = path.join(claudeProjectsDir, "fixture", "claude-thread.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    const user = (content: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "user", sessionId: "claude-thread", cwd: root, timestamp: "2026-12-06T11:00:00Z", message: { role: "user", content }, ...extra });
    const reply = JSON.stringify({
      type: "assistant",
      sessionId: "claude-thread",
      timestamp: "2026-12-06T11:01:00Z",
      message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "好" }], usage: { input_tokens: 10, cache_read_input_tokens: 300_000, output_tokens: 5 } },
    });
    writeFileSync(file, [user("你好"), reply].join("\n") + "\n");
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
    try {
      supervisor.open("claude", "claude-thread");
      output("\u001b[2J\u001b[H● 好\r\n\r\n────\r\n❯ \r\n────\r\n");
      await pause(60);
      writes.length = 0;
      await supervisor.send("claude", "claude-thread", "下一步");
      expect(writes).toEqual([`/compact ${AUTO_COMPACT_NOTE}`]);
      // The message is on the page, waiting.
      const waiting = supervisor.getSession("claude", "claude-thread");
      expect(waiting.messages.some((message) => message.role === "user" && message.text === "下一步")).toBe(true);
      await pause(700);
      expect(writes).toEqual([`/compact ${AUTO_COMPACT_NOTE}`, "\r"]);
      // The summary comes in: the context is small again and the message goes.
      writeFileSync(file, [user("你好"), reply, user(`<command-name>/compact</command-name>\n<command-args>${AUTO_COMPACT_NOTE}</command-args>`), user("summary", { isCompactSummary: true })].join("\n") + "\n");
      for (let waited = 0; waited < 3_000 && !writes.some((data) => data.includes("下一步")); waited += 50) await pause(50);
      expect(writes.some((data) => data.includes("下一步"))).toBe(true);
    } finally {
      supervisor.dispose();
    }
  });
});
