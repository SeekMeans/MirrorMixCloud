import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { clearReturnedDraft, createSupervisor } from "../src/process/supervisor";
import { promptDraft } from "../src/transcript/screen";
import type { LaunchRequest } from "../src/shared/types";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "interrupt-"));
  const codexSessionsDir = path.join(root, "sessions");
  const claudeProjectsDir = path.join(root, "projects");
  mkdirSync(codexSessionsDir);
  mkdirSync(path.join(claudeProjectsDir, "fixture"), { recursive: true });
  writeFileSync(
    path.join(codexSessionsDir, "thread.jsonl"),
    [
      { type: "session_meta", payload: { id: "codex-thread", cwd: root } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex title" }] } },
    ].map((row) => JSON.stringify(row)).join("\n"),
  );
  writeFileSync(
    path.join(claudeProjectsDir, "fixture", "claude-thread.jsonl"),
    JSON.stringify({ type: "user", sessionId: "claude-thread", cwd: root, message: { role: "user", content: "Claude title" } }),
  );
  return { roots: { codexSessionsDir, claudeProjectsDir, claudeDataDir: "" } };
}

describe("stopping a reply from the page", () => {
  it("presses Esc in MirrorMixCloud's own terminal", async () => {
    const f = fixture();
    const writes: string[] = [];
    const spawn = vi.fn((_spec: LaunchRequest) => ({ pid: 1, write: (data: string) => void writes.push(data), resize() {}, kill() {}, onData() {}, onExit() {} }));
    const supervisor = createSupervisor({ roots: f.roots, bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" }, spawn, listProcesses: () => [] });
    try {
      supervisor.open("codex", "codex-thread");
      await supervisor.interrupt("codex", "codex-thread");
      expect(writes.at(-1)).toBe("\u001b");
    } finally {
      supervisor.dispose();
    }
  });

  it("reads the words left in Claude Code's input box from its bottom rows only", () => {
    expect(promptDraft(["● 回复", "", "❯ 1                    ", "", "esc again to clear", ""])).toBe("1");
    expect(promptDraft(["❯ 引用的旧输入", ...Array(12).fill("回复正文"), "❯ ", "? for shortcuts"])).toBe("");
    expect(promptDraft(["选哪个？", "❯ 1. Yes", "  2. No"])).toBe("");
  });

  it("empties the terminal's box of a returned message, and never presses Esc on an empty one", async () => {
    let screen = ["✻ Misting… (12s · esc to interrupt)", "❯ ", ""];
    const writes: string[] = [];
    const write = (data: string) => {
      writes.push(data);
      // The first Esc shows Claude Code's hint; the second empties the box.
      screen = writes.length === 1 ? ["● 回复", "❯ 1", "esc again to clear"] : ["● 回复", "❯ ", ""];
    };
    // Still replying: nothing is pressed until the stopped reply has put the words back.
    setTimeout(() => (screen = ["● 回复", "❯ 1", ""]), 15);
    await expect(clearReturnedDraft(() => screen, write, "1", { limitMs: 500, stepMs: 5 })).resolves.toBe(true);
    expect(writes).toEqual(["\u001b", "\u001b"]);

    const none: string[] = [];
    await expect(clearReturnedDraft(() => ["● 回复", "❯ ", ""], (data) => void none.push(data), "1", { limitMs: 50, stepMs: 5 })).resolves.toBe(false);
    expect(none).toEqual([]);
  });

  it("clicks Stop in the desktop window, and says so when nothing is running there", async () => {
    const f = fixture();
    const stopDesktop = vi.fn(async () => {});
    const supervisor = createSupervisor({
      roots: f.roots,
      bins: { claudeExe: "", nodeExe: "", codexJs: "" },
      desktopOnly: true,
      spawn: vi.fn(() => {
        throw new Error("CLI must never start");
      }),
      listProcesses: () => [],
      submitDesktop: async () => {},
      stopDesktop,
      desktopSession: () => ({ title: "Native Claude title" }),
    });
    try {
      supervisor.open("claude", "claude-thread");
      await supervisor.interrupt("claude", "claude-thread");
      expect(stopDesktop).toHaveBeenCalledWith("Native Claude title");
      stopDesktop.mockRejectedValueOnce(new Error("idle"));
      await expect(supervisor.interrupt("claude", "claude-thread")).rejects.toMatchObject({ status: 409, code: "not_running" });
    } finally {
      supervisor.dispose();
    }
  });
});
