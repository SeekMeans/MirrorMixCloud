import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STALL_CONTINUE_TEXT, createSupervisor, type PtyLike } from "../src/process/supervisor";
import { parseClaudeJsonl } from "../src/transcript/claude";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let workDir = "C:/work";
const user = (content: string, timestamp: string) =>
  JSON.stringify({ type: "user", sessionId: "claude-thread", cwd: workDir, timestamp, message: { role: "user", content } });
const reply = (timestamp: string) => JSON.stringify({
  type: "assistant",
  sessionId: "claude-thread",
  timestamp,
  message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "好" }], usage: { input_tokens: 10, cache_read_input_tokens: 50_000, output_tokens: 5 } },
});
const attempt = (timestamp: string, querySource = "repl_main_thread") =>
  JSON.stringify({ type: "api-request", sessionId: "claude-thread", timestamp, querySource });
const at = (ms: number) => new Date(ms).toISOString();

describe("a request stuck in timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is read from the requests Claude Code sent for one reply with nothing back", () => {
    const stuck = parseClaudeJsonl("s.jsonl", [
      user("改", "2026-12-31T14:56:35Z"),
      attempt("2026-12-31T14:56:36Z"),
      attempt("2026-12-31T15:03:20Z"),
      // A title or compaction request is not a try at the reply.
      attempt("2026-12-31T15:04:00Z", "generate_session_title"),
      attempt("2026-12-31T15:09:00Z"),
    ].join("\n"), "2026-12-31T15:09:00Z");
    expect(stuck?.apiStall).toEqual({ since: "2026-12-31T14:56:36Z", attempts: 3 });
    // A reply in between starts the count again; a finished round has none.
    const answered = parseClaudeJsonl("s.jsonl", [
      user("改", "2026-12-31T14:56:35Z"),
      attempt("2026-12-31T14:56:36Z"),
      attempt("2026-12-31T14:57:36Z"),
      reply("2026-12-31T14:58:00Z"),
      user("再改", "2026-12-31T14:59:00Z"),
      attempt("2026-12-31T14:59:01Z"),
    ].join("\n"), "2026-12-31T14:59:01Z");
    expect(answered?.apiStall).toEqual({ since: "2026-12-31T14:59:01Z", attempts: 1 });
    const done = parseClaudeJsonl("s.jsonl", [user("改", "2026-12-31T14:56:35Z"), attempt("2026-12-31T14:56:36Z"), reply("2026-12-31T14:58:00Z")].join("\n"), "2026-12-31T14:58:00Z");
    expect(done?.apiStall).toBeUndefined();
  });

  it("gets the session a new CLI, compacts it, and asks it to carry on", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stalled-"));
    const claudeProjectsDir = path.join(root, "projects");
    const file = path.join(claudeProjectsDir, "fixture", "claude-thread.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    workDir = root;
    writeFileSync(file, [user("改界面", "2026-12-31T10:00:00Z"), reply("2026-12-31T10:01:00Z")].join("\n") + "\n");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const ptys: Array<{ writes: string[]; killed: boolean; output: (data: string) => void }> = [];
    const spawn = (): PtyLike => {
      const made = { writes: [] as string[], killed: false, output: (_data: string) => undefined as void };
      ptys.push(made);
      return { pid: 5 + ptys.length, write: (data) => void made.writes.push(data), resize() {}, kill: () => void (made.killed = true), onData: (callback) => void (made.output = callback), onExit() {} };
    };
    const supervisor = createSupervisor({
      roots: { codexSessionsDir: path.join(root, "sessions"), claudeProjectsDir, claudeDataDir: "" },
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      spawn,
      listProcesses: () => [],
      pollMs: 50,
    });
    const prompt = "\u001b[2J\u001b[H● 好\r\n\r\n────\r\n❯ \r\n────\r\n";
    try {
      supervisor.open("claude", "claude-thread");
      ptys[0].output(prompt);
      // This CLI sends the next message and then only retries, for longer than STALL_AFTER_MS.
      writeFileSync(file, [
        user("改界面", "2026-12-31T10:00:00Z"),
        reply("2026-12-31T10:01:00Z"),
        user("还是一直加载", at(start + 1_000)),
        attempt(at(start + 1_100)),
        attempt(at(start + 330_000)),
        attempt(at(start + 660_000)),
      ].join("\n") + "\n");
      vi.setSystemTime(start + 9 * 60_000);
      await pause(300);
      expect(ptys).toHaveLength(1);
      vi.setSystemTime(start + 11 * 60_000);
      for (let waited = 0; waited < 3_000 && ptys.length < 2; waited += 50) await pause(50);
      expect(ptys).toHaveLength(2);
      expect(ptys[0].killed).toBe(true);
      // The new CLI is compacted once it can take input, and not before.
      ptys[1].output(prompt);
      await pause(300);
      expect(ptys[1].writes.some((data) => data.startsWith("/compact"))).toBe(false);
      vi.setSystemTime(start + 11 * 60_000 + 4_000);
      for (let waited = 0; waited < 3_000 && !ptys[1].writes.some((data) => data.startsWith("/compact")); waited += 50) await pause(50);
      expect(ptys[1].writes.filter((data) => data.startsWith("/compact"))).toHaveLength(1);
      for (let waited = 0; waited < 3_000 && !ptys[1].writes.some((data) => data.includes(STALL_CONTINUE_TEXT)); waited += 50) await pause(50);
      expect(ptys[1].writes.filter((data) => data.includes(STALL_CONTINUE_TEXT))).toHaveLength(1);
      // Once is all: nothing more is restarted or sent.
      await pause(300);
      expect(ptys).toHaveLength(2);
      expect(ptys[1].writes.filter((data) => data.includes(STALL_CONTINUE_TEXT))).toHaveLength(1);
    } finally {
      supervisor.dispose();
    }
  });
});
