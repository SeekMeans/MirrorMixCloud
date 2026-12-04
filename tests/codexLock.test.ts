import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSupervisor, type PtyLike } from "../src/process/supervisor";

const sessionId = "11111111-1111-4111-8111-111111111111";

function codexFixture(locked: boolean, replyToEnter = "") {
  const root = mkdtempSync(path.join(tmpdir(), "aimiss-codex-lock-"));
  const cwd = path.join(root, "work");
  const sessions = path.join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    path.join(sessions, "thread.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } }) + "\n" +
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "你好" } }),
  );
  const writes: string[] = [];
  const queued: string[] = [];
  let output = (_data: string) => {};
  const pty: PtyLike = {
    pid: 4,
    write(data) {
      writes.push(data);
      if (data === "\r" && replyToEnter) output(replyToEnter);
    },
    resize() {},
    kill() {},
    onData(listener) { output = listener; },
    onExit() {},
  };
  const supervisor = createSupervisor({
    bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
    roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: sessions, claudeDataDir: "" },
    listProcesses: () => [],
    workstationLocked: () => locked,
    queueCodex: async (_id, _cwd, text) => {
      queued.push(text);
    },
    spawn: () => pty,
  });
  const event = (payload: Record<string, unknown>) => appendFileSync(path.join(sessions, "thread.jsonl"),
    "\n" + JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload }));
  return { supervisor, writes, queued, event, writeScreen: (data: string) => output(data) };
}

it("holds Codex follow-ups until each reply ends and sends them in order without a live page", async () => {
  const { supervisor, writes, queued, event } = codexFixture(true);
  try {
    event({ type: "task_started" });
    supervisor.open("codex", sessionId);
    await supervisor.send("codex", sessionId, "second");
    await supervisor.send("codex", sessionId, "third");
    expect(writes).toEqual([]);
    expect(queued).toEqual([]);
    expect(supervisor.getSession("codex", sessionId).messages.filter((message) => message.id.startsWith("queued-"))
      .map((message) => message.text)).toEqual(["second", "third"]);
    event({ type: "task_complete" });
    await expect.poll(() => queued.slice()).toEqual(["second"]);
    event({ type: "task_started" });
    event({ type: "user_message", message: "second" });
    expect(queued).toEqual(["second"]);
    event({ type: "task_complete" });
    await expect.poll(() => queued.slice()).toEqual(["second", "third"]);
  } finally {
    supervisor.dispose();
  }
});

it("retries a Codex session lock on send, then delivers once the terminal is writable", async () => {
  const { supervisor, writes, writeScreen } = codexFixture(false);
  try {
    supervisor.open("codex", sessionId);
    writeScreen("This conversation is open in another app    r to retry\r\nClose it there and press R to continue here.");
    await expect.poll(() => supervisor.getSession("codex", sessionId).sendEnabled).toBe(false);
    const sending = supervisor.send("codex", sessionId, "继续");
    expect(writes).toEqual(["r"]);
    writeScreen("\u001b[2J\u001b[H› ");
    await sending;
    expect(writes).toEqual(["r", "\u001b[200~继续\u001b[201~", "\r"]);
  } finally {
    supervisor.dispose();
  }
});

it("rejects a send that the Codex terminal reports as read-only", async () => {
  const { supervisor } = codexFixture(false, "This conversation is read-only or unavailable; no\r\noperation was sent.");
  try {
    supervisor.open("codex", sessionId);
    await expect(supervisor.send("codex", sessionId, "发送失败")).rejects.toMatchObject({ code: "codex_read_only" });
    expect(supervisor.getSession("codex", sessionId).messages).not.toContainEqual(
      expect.objectContaining({ text: "发送失败" }),
    );
  } finally {
    supervisor.dispose();
  }
});

it("skips the Codex startup update menu before submitting a message", async () => {
  const { supervisor, writes, writeScreen } = codexFixture(false);
  try {
    supervisor.open("codex", sessionId);
    writeScreen("Update available · 0.172.0 → 0.173.0\r\n");
    writeScreen("› 1. Update now (runs `npm install -g @openai/codex`)\r\n  2. Skip\r\n  3. Skip until next version");
    await expect.poll(() => writes.slice()).toEqual(["\u001b"]);
    await expect(supervisor.send("codex", sessionId, "继续")).rejects.toMatchObject({ code: "not_idle" });
    writeScreen("\u001b[2J\u001b[H› ");
    await expect.poll(() => supervisor.getSession("codex", sessionId).sendEnabled).toBe(true);
    await supervisor.send("codex", sessionId, "继续");
    expect(writes).toEqual(["\u001b", "\u001b[200~继续\u001b[201~", "\r"]);
  } finally {
    supervisor.dispose();
  }
});

it("queues through the daemon when another app keeps the Codex session lock after retry", async () => {
  const { supervisor, writes, queued, writeScreen } = codexFixture(false);
  try {
    supervisor.open("codex", sessionId);
    writeScreen("This conversation is open in another app    r to retry\r\nClose it there and press R to continue here.");
    await expect.poll(() => supervisor.getSession("codex", sessionId).sendEnabled).toBe(false);
    await supervisor.send("codex", sessionId, "桌面占着也发出去");
    expect(writes).toEqual(["r"]);
    expect(queued).toEqual(["桌面占着也发出去"]);
    const session = supervisor.catalog().codex.flatMap((group) => group.sessions).find((item) => item.id === sessionId);
    expect(session?.working).toBe(true);
    expect(session?.asking).toBeFalsy();
  } finally {
    supervisor.dispose();
  }
});

describe("Codex while the screen is locked", () => {
  it("queues the message with the daemon instead of typing into the frozen terminal", async () => {
    const { supervisor, writes, queued } = codexFixture(true);
    supervisor.open("codex", sessionId);
    await supervisor.send("codex", sessionId, "锁屏也要发出去");
    expect(queued).toEqual(["锁屏也要发出去"]);
    expect(writes).toEqual([]);
    // Codex keeps the words as a pending user line until the daemon writes them into the transcript.
    expect(supervisor.getSession("codex", sessionId).messages).toContainEqual(
      expect.objectContaining({ id: "pending-user", role: "user", text: "锁屏也要发出去" }),
    );
    expect(supervisor.catalog().codex.flatMap((group) => group.sessions)).toContainEqual(
      expect.objectContaining({ id: sessionId, working: true }),
    );
    supervisor.dispose();
  });

  it("still types into the terminal when the screen is unlocked", async () => {
    const { supervisor, writes, queued } = codexFixture(false);
    supervisor.open("codex", sessionId);
    await supervisor.send("codex", sessionId, "正常发送");
    // Codex takes the text as a bracketed paste, then Enter on its own.
    expect(writes).toEqual(["\u001b[200~正常发送\u001b[201~", "\r"]);
    expect(queued).toEqual([]);
    supervisor.dispose();
  });
});
