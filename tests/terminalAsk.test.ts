import { readFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TerminalAskCard, screenTail } from "../client/src/TerminalAskCard";
import { createSupervisor, type PtyLike } from "../src/process/supervisor";
import { isTerminalKey } from "../src/shared/terminalKeys";

const sessionId = "33333333-3333-4333-8333-333333333333";
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("a terminal question the page cannot read as a menu", () => {
  const screen = ["● 我先问几个问题", "☐ 范围  ☐ 方式  ✔ 提交", "选哪些？", "❯ [ ] 前端", "  [ ] 服务端", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n");

  it("sits above the message box with the bottom of the screen and the keys that answer it", () => {
    const html = renderToStaticMarkup(createElement(TerminalAskCard, { tool: "claude", sessionId, screen, mobile: true, onOpenTerminal: () => undefined }));
    expect(html).toContain("terminal-ask");
    expect(html).toContain('<span class="is-selected">❯ [ ] 前端');
    for (const label of ["↑", "↓", "空格", "确定", "Esc", "打开会话终端"]) expect(html).toContain(label);
    const app = readFileSync(path.join(__dirname, "../client/src/App.tsx"), "utf8");
    // Not a banner over the conversation any more: it comes after the messages, next to the question card.
    expect(app.indexOf("<TerminalAskCard")).toBeGreaterThan(app.indexOf("<MessageList"));
    expect(app).not.toContain("会话终端暂时无法接收消息");
  });

  it("shows only the bottom rows of a long screen", () => {
    const long = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    expect(screenTail(long)).toEqual(Array.from({ length: 14 }, (_, index) => `line ${index + 16}`));
  });

  it("only lets menu keys through", () => {
    expect(["up", "down", "enter", "esc", "space", "3"].every(isTerminalKey)).toBe(true);
    expect(["rm -rf /", "\u0003", "a", "0", "toString"].some(isTerminalKey)).toBe(false);
  });

  it("types the key into the session's own terminal", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-ask-"));
    const cwd = path.join(root, "work");
    const sessions = path.join(root, "sessions");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, "thread.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } }) + "\n");
    const writes: string[] = [];
    const pty: PtyLike = { pid: 9, write: (data) => void writes.push(data), resize() {}, kill() {}, onData() {}, onExit() {} };
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: sessions, claudeDataDir: "" },
      listProcesses: () => [],
      spawn: () => pty,
    });
    supervisor.open("codex", sessionId);
    await settle();
    writes.length = 0;
    supervisor.pressKey("codex", sessionId, "down");
    supervisor.pressKey("codex", sessionId, "enter");
    expect(writes).toEqual(["\u001b[B", "\r"]);
    expect(() => supervisor.pressKey("codex", "missing", "up")).toThrow("unknown_session");
    supervisor.dispose();
  });
});
