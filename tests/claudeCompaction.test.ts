import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findClaudeSuccessor, foldClearedClaude, readCatalog, type StoredSession } from "../src/catalog/readCatalog";
import { encodeClaudeProject } from "../src/process/launch";
import { createSupervisor, type PtyLike } from "../src/process/supervisor";

class FakePty implements PtyLike {
  writes: string[] = [];
  killed = false;
  private dataHandlers: Array<(data: string) => void> = [];
  private exitHandlers: Array<(code: number) => void> = [];

  constructor(readonly pid: number) {}

  write(data: string) {
    this.writes.push(data);
  }

  resize() {}

  kill() {
    this.killed = true;
    for (const handler of this.exitHandlers) handler(0);
  }

  onData(callback: (data: string) => void) {
    this.dataHandlers.push(callback);
  }

  onExit(callback: (code: number) => void) {
    this.exitHandlers.push(callback);
  }

  emit(data: string) {
    for (const handler of this.dataHandlers) handler(data);
  }
}

function fakeStored(partial: Partial<StoredSession> & Pick<StoredSession, "id" | "updatedAt">): StoredSession {
  return {
    title: "mmc-2",
    cwd: "E:\\Me\\MirrorMixCloud",
    filePath: `C:\\claude\\${partial.id}.jsonl`,
    messages: [],
    turnComplete: true,
    ...partial,
  };
}

function writeJsonl(filePath: string, records: Array<Record<string, unknown>>, mtimeIso: string) {
  writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  const at = new Date(mtimeIso);
  utimesSync(filePath, at, at);
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

describe("folding cleared and compacted Claude session lineages", () => {
  it("keeps only the most recently updated transcript in each cleared lineage", () => {
    const oldRoot = fakeStored({ id: "64fddc57-5e96-4fe1-bc85-dd3f5fc8ec34", updatedAt: "2026-12-07T13:43:00.000Z" });
    const cleared1 = fakeStored({
      id: "e0c1c838-4925-409c-b6e6-d38279a22855",
      updatedAt: "2026-12-07T14:00:46.399Z",
      clearedFrom: [oldRoot.id],
    });
    const cleared2 = fakeStored({
      id: "acc693e5-0591-452c-8af7-a27abca42d4b",
      updatedAt: "2026-12-07T14:19:51.122Z",
      clearedFrom: [oldRoot.id],
    });
    const { visible, winnerById } = foldClearedClaude([oldRoot, cleared1, cleared2]);
    expect(visible.map((s) => s.id)).toEqual([cleared2.id]);
    expect(winnerById.get(oldRoot.id)?.id).toBe(cleared2.id);
    expect(winnerById.get(cleared1.id)?.id).toBe(cleared2.id);
  });

  it("keeps the parent when an older cleared child points to a newer resumed parent", () => {
    const newerParent = fakeStored({
      id: "6fabf05c-3856-445d-b5b9-c7814b06533a",
      title: "mmc-1",
      updatedAt: "2026-12-07T14:00:46.383Z",
    });
    const olderChild = fakeStored({
      id: "cc1276f2-0170-4df9-8a65-c811dfb7ca4e",
      title: "mmc-1",
      updatedAt: "2026-12-02T09:00:00.000Z",
      clearedFrom: [newerParent.id],
    });
    const { visible, winnerById } = foldClearedClaude([newerParent, olderChild]);
    expect(visible.map((s) => s.id)).toEqual([newerParent.id]);
    expect(winnerById.get(olderChild.id)?.id).toBe(newerParent.id);
  });

  it("propagates pinned state from folded predecessors to the visible successor in readCatalog", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mmc-claude-fold-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const projects = path.join(root, "projects");
    const project = path.join(projects, encodeClaudeProject(cwd));
    mkdirSync(project, { recursive: true });
    const dataDir = path.join(root, "claude-data");
    const oldId = "11111111-1111-1111-1111-111111111111";
    const newId = "22222222-2222-2222-2222-222222222222";
    writeJsonl(
      path.join(project, `${oldId}.jsonl`),
      [
        { type: "custom-title", customTitle: "mmc-2", sessionId: oldId },
        { type: "user", cwd, timestamp: "2026-12-07T13:00:00.000Z", message: { role: "user", content: "old" } },
        { type: "assistant", cwd, timestamp: "2026-12-07T13:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      ],
      "2026-12-07T13:01:00.000Z",
    );
    writeJsonl(
      path.join(project, `${newId}.jsonl`),
      [
        { type: "derived-from", sessions: [{ type: "claude_code_session", id: oldId, via: "clear" }] },
        { type: "custom-title", customTitle: "mmc-2", sessionId: newId },
        { type: "user", cwd, timestamp: "2026-12-07T14:00:00.000Z", message: { role: "user", content: "new" } },
        { type: "assistant", cwd, timestamp: "2026-12-07T14:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
      "2026-12-07T14:01:00.000Z",
    );
    const localSessionDir = path.join(dataDir, "local-agent-mode-sessions", "org", "acc");
    mkdirSync(localSessionDir, { recursive: true });
    writeFileSync(
      path.join(localSessionDir, "local_1.json"),
      JSON.stringify({ cliSessionId: oldId, title: "mmc-2", isStarred: true }),
      "utf8",
    );

    const catalog = readCatalog({
      claudeProjectsDir: projects,
      claudeDataDir: dataDir,
      codexSessionsDir: path.join(root, "codex"),
    });
    const sessions = catalog.claude.flatMap((group) => group.sessions);
    expect(sessions.map((s) => ({ id: s.id, title: s.title, pinned: s.pinned }))).toEqual([
      { id: newId, title: "mmc-2", pinned: true },
    ]);
    const successor = findClaudeSuccessor(project, oldId, new Date("2026-12-07T13:30:00.000Z").getTime());
    expect(successor?.id).toBe(newId);
  });
});

describe("live Claude PTY rollover and compaction handling in supervisor", () => {
  it("follows a live PTY rollover onto the new transcript and skips bogus auto-compact", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mmc-claude-rollover-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const projects = path.join(root, "projects");
    const project = path.join(projects, encodeClaudeProject(cwd));
    mkdirSync(project, { recursive: true });
    const oldId = "33333333-3333-3333-3333-333333333333";
    const newId = "44444444-4444-4444-4444-444444444444";
    const oldFile = path.join(project, `${oldId}.jsonl`);
    const newFile = path.join(project, `${newId}.jsonl`);
    const nowIso = new Date().toISOString();

    writeJsonl(
      oldFile,
      [
        { type: "custom-title", customTitle: "mmc-2", sessionId: oldId },
        { type: "user", cwd, timestamp: nowIso, message: { role: "user", content: "heavy task" } },
        {
          type: "assistant",
          cwd,
          timestamp: nowIso,
          message: {
            id: "m1",
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            usage: { input_tokens: 100, cache_read_input_tokens: 260_000, output_tokens: 50 },
          },
        },
      ],
      nowIso,
    );

    const ptys: FakePty[] = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: projects, codexSessionsDir: path.join(root, "codex") },
      pollMs: 25,
      listProcesses: () => [],
      spawn: () => {
        const pty = new FakePty(100 + ptys.length);
        ptys.push(pty);
        return pty;
      },
    });
    cleanups.push(() => supervisor.dispose());

    await supervisor.open("claude", oldId);
    const pty = ptys[0]!;
    pty.emit("────\r\n❯ \r\n────\r\n");

    // Simulate Claude Code auto-clearing on resume and writing a new transcript derived from oldId.
    const rolloverIso = new Date(Date.now() + 100).toISOString();
    writeJsonl(
      newFile,
      [
        { type: "derived-from", sessions: [{ type: "claude_code_session", id: oldId, via: "clear" }] },
        { type: "custom-title", customTitle: "mmc-2", sessionId: newId },
        { type: "user", cwd, timestamp: rolloverIso, message: { role: "user", content: "<command-name>/clear</command-name>" } },
        { type: "system", subtype: "local_command", cwd, timestamp: rolloverIso, content: "<local-command-stdout></local-command-stdout>" },
      ],
      rolloverIso,
    );

    // Sending via the old ID should follow the rollover onto newId and send the user's message directly (no /compact).
    await supervisor.send("claude", oldId, "continue after clear");
    const sent = pty.writes.join("");
    expect(sent).toContain("continue after clear");
    expect(sent).not.toContain("/compact");

    // Append the user message and reply to the new file; oldId view should immediately show it and finish cleanly.
    const replyIso = new Date(Date.now() + 200).toISOString();
    appendFileSync(
      newFile,
      [
        JSON.stringify({ type: "user", cwd, timestamp: replyIso, message: { role: "user", content: "continue after clear" } }),
        JSON.stringify({
          type: "assistant",
          cwd,
          timestamp: replyIso,
          message: { id: "m2", role: "assistant", content: [{ type: "text", text: "all set" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const view = supervisor.getSession("claude", oldId);
    expect(view.id).toBe(newId);
    expect(view.messages.some((m) => m.role === "assistant" && m.text === "all set")).toBe(true);
    expect(view.messages.some((m) => m.role === "turn" && !m.endedAt)).toBe(false);
  });

  it("resolves a folded predecessor id to its visible successor on open and skips auto-compact on manual /compact", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mmc-claude-manual-compact-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const projects = path.join(root, "projects");
    const project = path.join(projects, encodeClaudeProject(cwd));
    mkdirSync(project, { recursive: true });
    const oldId = "55555555-5555-5555-5555-555555555555";
    const newId = "66666666-6666-6666-6666-666666666666";

    writeJsonl(
      path.join(project, `${oldId}.jsonl`),
      [
        { type: "user", cwd, timestamp: "2026-12-07T10:00:00.000Z", message: { role: "user", content: "first" } },
        { type: "assistant", cwd, timestamp: "2026-12-07T10:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      ],
      "2026-12-07T10:01:00.000Z",
    );
    writeJsonl(
      path.join(project, `${newId}.jsonl`),
      [
        { type: "derived-from", sessions: [{ type: "claude_code_session", id: oldId, via: "compact" }] },
        { type: "user", cwd, timestamp: "2026-12-07T11:00:00.000Z", message: { role: "user", content: "second" } },
        {
          type: "assistant",
          cwd,
          timestamp: "2026-12-07T11:01:00.000Z",
          message: {
            id: "m1",
            role: "assistant",
            content: [{ type: "text", text: "big reply" }],
            usage: { input_tokens: 100, cache_read_input_tokens: 250_000, output_tokens: 50 },
          },
        },
      ],
      "2026-12-07T11:01:00.000Z",
    );

    const ptys: FakePty[] = [];
    const resumedIds: string[] = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: projects, codexSessionsDir: path.join(root, "codex") },
      pollMs: 25,
      listProcesses: () => [],
      spawn: (spec) => {
        const resumeIdx = spec.args.indexOf("--resume");
        if (resumeIdx >= 0 && spec.args[resumeIdx + 1]) resumedIds.push(spec.args[resumeIdx + 1]!);
        const pty = new FakePty(200 + ptys.length);
        ptys.push(pty);
        return pty;
      },
    });
    cleanups.push(() => supervisor.dispose());

    const opened = await supervisor.open("claude", oldId);
    expect(opened.id).toBe(newId);
    expect(resumedIds).toEqual([newId]);

    const pty = ptys[0]!;
    pty.emit("────\r\n❯ \r\n────\r\n");
    await supervisor.send("claude", newId, "/compact");
    const writes = pty.writes.join("");
    expect(writes).toContain("/compact");
    // Must not double-send MirrorMixCloud's auto-compact note when the user manually sent /compact.
    expect(writes).not.toContain("MirrorMixCloud");
  });

  it("blocks sending while Resume this conversation menu is visible after long scrollback", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mmc-claude-resume-menu-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const projects = path.join(root, "projects");
    const project = path.join(projects, encodeClaudeProject(cwd));
    mkdirSync(project, { recursive: true });
    const id = "77777777-7777-7777-7777-777777777777";
    const nowIso = new Date().toISOString();

    writeJsonl(
      path.join(project, `${id}.jsonl`),
      [
        { type: "user", cwd, timestamp: nowIso, message: { role: "user", content: "old" } },
        { type: "assistant", cwd, timestamp: nowIso, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
      nowIso,
    );

    const ptys: FakePty[] = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: projects, codexSessionsDir: path.join(root, "codex") },
      pollMs: 25,
      listProcesses: () => [],
      spawn: () => {
        const pty = new FakePty(300 + ptys.length);
        ptys.push(pty);
        return pty;
      },
    });
    cleanups.push(() => supervisor.dispose());

    await supervisor.open("claude", id);
    const pty = ptys[0]!;
    const scrollback = Array.from({ length: 50 }, (_, i) => `previous output ${i}`).join("\r\n");
    pty.emit(
      `${scrollback}\r\nResume this conversation?\r\n❯ 1. Resume\r\n  2. Start a new conversation\r\nEnter to confirm · Esc to resume`,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    const blocked = supervisor.getSession("claude", id);
    expect(blocked.sendEnabled).toBe(false);
    expect(blocked.prompt?.title).toContain("Resume this conversation");
    await expect(supervisor.send("claude", id, "should not be swallowed")).rejects.toThrow("not_idle");
  });
});
