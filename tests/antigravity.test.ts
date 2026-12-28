import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { antigravitySessionFile, decodeWorkspaceUri, listAntigravityMeta, parseAnnotationPbtxt, readAntigravitySession } from "../src/catalog/antigravity";
import { indexSessions, readCatalog, readSession } from "../src/catalog/readCatalog";
import { slashCommands } from "../src/catalog/slashCommands";
import { countToday } from "../src/catalog/todayStats";
import { resolveAntigravity, startAntigravityRun } from "../src/process/antigravityAgent";
import { antigravityUsageQuota, parseAntigravityUsage } from "../src/process/antigravityUsage";
import { createSupervisor } from "../src/process/supervisor";
import { cleanAntigravityUserText, parseAntigravityJsonl } from "../src/transcript/antigravity";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function createSummaryDb(root: string, rows: Array<Record<string, unknown>>) {
  mkdirSync(root, { recursive: true });
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require(["node", "sqlite"].join(":")) as {
    DatabaseSync: new (location: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...args: unknown[]): void };
      close(): void;
    };
  };
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      project_id TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      battle_id TEXT NOT NULL DEFAULT "",
      winning_conversation_id TEXT NOT NULL DEFAULT "",
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL DEFAULT "",
      last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
      app_data_dir TEXT NOT NULL DEFAULT "antigravity",
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ""
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, nesting_depth, not_fully_idle, killed, app_data_dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      String(row.conversation_id),
      String(row.title ?? ""),
      String(row.preview ?? ""),
      Number(row.step_count ?? 1),
      String(row.last_modified_time ?? "2026-12-07 06:40:00.000+00:00"),
      String(row.workspace_uris ?? "[]"),
      String(row.status ?? "CASCADE_RUN_STATUS_IDLE"),
      String(row.parent_conversation_id ?? ""),
      Number(row.nesting_depth ?? 0),
      Number(row.not_fully_idle ?? 0),
      Number(row.killed ?? 0),
      String(row.app_data_dir ?? "antigravity-cli"),
    );
  }
  db.close();
}

function writeTranscript(root: string, id: string, entries: unknown[]): string {
  const dir = path.join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "transcript.jsonl");
  writeFileSync(file, entries.map(line).join(""), "utf8");
  return file;
}

describe("Antigravity transcript parser", () => {
  it("strips metadata wrappers and parses thinking, tool calls, results, tokens and turns", () => {
    const sample = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-07T06:35:26Z",
        content: "<USER_REQUEST>\n读一下 README\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-07T06:35:28Z",
        model: "gemini-4-neon-high",
        output_tokens: 120,
        thinking: "先看一下 README.md",
        tool_calls: [
          { name: "read_file", args: { Path: "\"E:\\\\work\\\\README.md\"" } },
          { name: "run_command", args: { CommandLine: "\"npm test\"" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-07T06:35:29Z",
        content: "Created At: 2026-12-07T12:05:29+05:30\nCompleted At: 2026-12-07T12:05:30+05:30\nline one\nline two",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-07T06:35:31Z",
        content: "Created At: 2026-12-07T12:05:31+05:30\nCommand exited with code 1\nboom",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-07T06:35:35Z",
        model: "gemini-4-neon-high",
        output_tokens: 80,
        content: "读完了，测试失败了一次。",
      },
    ]
      .map(line)
      .join("");

    const parsed = parseAntigravityJsonl(sample, {
      id: "conv-1",
      cwd: "E:\\work",
      title: "读 README",
      updatedAt: "2026-12-07T06:35:35Z",
      running: false,
    });

    expect(parsed).toMatchObject({
      id: "conv-1",
      cwd: "E:\\work",
      title: "读 README",
      model: "gemini-4-neon-high",
      turnComplete: true,
    });
    expect(parsed.messages.map((m) => m.role)).toEqual(["user", "thinking", "step", "step", "assistant", "turn"]);
    expect(parsed.messages[0].text).toBe("读一下 README");
    expect(parsed.messages[2]).toMatchObject({
      tool: "Read",
      text: "README.md",
      result: { status: "ok", lines: ["line one", "line two"] },
    });
    expect(parsed.messages[3]).toMatchObject({
      tool: "PowerShell",
      text: "npm test",
      result: { status: "error", lines: ["Command exited with code 1", "boom"] },
    });
    expect(parsed.messages[5]).toMatchObject({ role: "turn", tokens: 200, endedAt: "2026-12-07T06:35:35Z" });
  });

  it("keeps an unfinished round open with running tools", () => {
    const openSample = [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:35:26Z", content: "检查目录" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-07T06:35:27Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"dir\"" } }],
      },
    ]
      .map(line)
      .join("");
    const parsed = parseAntigravityJsonl(openSample, { id: "conv-open", cwd: "E:\\work", updatedAt: "2026-12-07T06:35:27Z", running: true });
    expect(parsed.turnComplete).toBe(false);
    expect(parsed.messages.find((m) => m.role === "step")?.result?.status).toBe("running");
    expect(parsed.messages.at(-1)).toMatchObject({ role: "turn", id: "a-running" });
    expect(cleanAntigravityUserText("plain text\n<USER_SETTINGS_CHANGE>ignore</USER_SETTINGS_CHANGE>")).toBe("plain text");
  });
});

describe("Antigravity catalog and annotations", () => {
  it("decodes workspace URIs and parses annotation pbtxt metadata", () => {
    expect(decodeWorkspaceUri("file:///e%3A/Me/MirrorMixCloud")).toBe(process.platform === "win32" ? "e:\\Me\\MirrorMixCloud" : "e:/Me/MirrorMixCloud");
    const info = parseAnnotationPbtxt('title:"MMC"  pinned:true  last_user_view_time:{seconds:1796625613  nanos:578000000}');
    expect(info).toMatchObject({ title: "MMC", pinned: true, archived: false, lastUserViewMs: 1796625613578 });
  });

  it("indexes sessions from conversation_summaries.db, skips subagents and archived ones, and marks pinned/unseen", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-"));
    const ws = path.join(root, "proj");
    mkdirSync(ws, { recursive: true });
    const uri = `file:///${ws.replace(/\\/g, "/").replace(/^([a-zA-Z]):/, "$1%3A")}`;

    createSummaryDb(root, [
      {
        conversation_id: "conv-main",
        title: "Main Chat",
        last_modified_time: "2026-12-07 06:45:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
        status: "CASCADE_RUN_STATUS_IDLE",
      },
      {
        conversation_id: "conv-sub",
        title: "Child Subagent",
        last_modified_time: "2026-12-07 06:45:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
        parent_conversation_id: "conv-main",
        nesting_depth: 1,
      },
      {
        conversation_id: "conv-arch",
        title: "Archived Chat",
        last_modified_time: "2026-12-07 06:45:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
      },
      {
        conversation_id: "conv-app",
        title: "",
        last_modified_time: "2026-12-07 06:43:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
        app_data_dir: "antigravity",
      },
    ]);

    mkdirSync(path.join(root, "annotations"), { recursive: true });
    writeFileSync(
      path.join(root, "annotations", "conv-main.pbtxt"),
      'title:"Renamed Main"  pinned:true  last_user_view_time:{seconds:1700000000  nanos:0}\n',
    );
    writeFileSync(path.join(root, "annotations", "conv-arch.pbtxt"), "archived:true\n");

    const file = writeTranscript(root, "conv-main", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:44:00Z", content: "<USER_REQUEST>\nHello\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T06:45:00Z", content: "Hi!", output_tokens: 15 },
    ]);
    writeTranscript(root, "conv-sub", [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:44:00Z", content: "Sub" }]);
    writeTranscript(root, "conv-arch", [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:44:00Z", content: "Arch" }]);
    writeTranscript(root, "conv-app", [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:43:00Z", content: "<USER_REQUEST>\nDesktop prompt\n</USER_REQUEST>" }]);

    const meta = listAntigravityMeta([root]);
    expect(meta.map((item) => item.id).sort()).toEqual(["conv-app", "conv-main"]);
    expect(meta.find((item) => item.id === "conv-app")?.appOnly).toBe(true);
    expect(meta.find((item) => item.id === "conv-main")?.appOnly).toBe(false);
    expect(antigravitySessionFile([root], "conv-main")).toBe(file);

    const roots = {
      claudeProjectsDir: path.join(root, "none-c"),
      codexSessionsDir: path.join(root, "none-x"),
      claudeDataDir: "",
      antigravityDirs: [root],
    };
    const indexed = indexSessions(roots);
    expect(indexed.antigravity).toHaveLength(2);
    expect(indexed.antigravity.find((s) => s.id === "conv-main")).toMatchObject({ id: "conv-main", title: "Renamed Main", turnComplete: true });
    expect(indexed.antigravity.find((s) => s.id === "conv-app")).toMatchObject({ id: "conv-app", title: "Desktop prompt", antigravityAppOnly: true });
    expect(readSession("antigravity", file)?.title).toBe("Renamed Main");

    const catalog = readCatalog(roots);
    expect(catalog.antigravity).toHaveLength(1);
    expect(catalog.antigravity[0].sessions.find((s) => s.id === "conv-main")).toMatchObject({
      tool: "antigravity",
      id: "conv-main",
      title: "Renamed Main",
      pinned: true,
      unseen: true,
      working: false,
    });

    const stats = countToday({ antigravity: indexed.antigravity }, Date.parse("2026-12-07T08:00:00Z"));
    expect(stats.byTool.antigravity).toMatchObject({ messages: 2, conversations: 2, started: 2, tokens: 15 });
  });
});

describe("Antigravity CLI runner and supervisor integration", () => {
  it("resolves agy from explicit file, folder, PATH, or default install directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-bin-"));
    const localApp = path.join(root, "LocalApp");
    const defaultExe = path.join(localApp, "agy", "bin", "agy.exe");
    mkdirSync(path.dirname(defaultExe), { recursive: true });
    writeFileSync(defaultExe, "");
    expect(resolveAntigravity(undefined, () => [], root, localApp)).toEqual({ exe: defaultExe });
    expect(resolveAntigravity(path.join(localApp, "agy"), () => [], root, "")).toEqual({ exe: defaultExe });
    expect(resolveAntigravity(defaultExe, () => [], root, "")).toEqual({ exe: defaultExe });
    expect(resolveAntigravity(undefined, () => [defaultExe], root, "")).toEqual({ exe: defaultExe });
  });

  it("streams conversation_id and classifies auth errors from startAntigravityRun", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-run-"));
    const script = path.join(root, "fake-agy.mjs");
    writeFileSync(
      script,
      `
const args = process.argv.slice(2);
if (args.includes("fail-auth")) {
  process.stderr.write("Error: Not logged in. Run agy to authenticate.\\n");
  process.exit(1);
}
console.log(JSON.stringify({ event: "init", conversation_id: "11111111-2222-3333-4444-555555555555" }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));
`,
    );

    const okResult = await new Promise<{ code: number; sessionId: string }>((resolve) => {
      let sid = "";
      const run = startAntigravityRun({ exe: process.execPath, args: [script] }, root, "hello", undefined, (result) => {
        resolve({ code: result.code, sessionId: sid });
      });
      void run.session.then((id) => {
        sid = id;
      });
    });
    expect(okResult).toEqual({ code: 0, sessionId: "11111111-2222-3333-4444-555555555555" });

    const authResult = await new Promise<{ code: number; errorCode?: string }>((resolve) => {
      startAntigravityRun({ exe: process.execPath, args: [script] }, root, "fail-auth", undefined, (result) => {
        resolve({ code: result.code, errorCode: result.errorCode });
      });
    });
    expect(authResult).toMatchObject({ code: 1, errorCode: "AUTH" });
  });

  it("creates, sends, stops, and discovers slash commands for Antigravity via supervisor", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-sup-"));
    const ws = path.join(root, "project");
    mkdirSync(path.join(ws, ".agent", "skills", "custom-check"), { recursive: true });
    writeFileSync(path.join(ws, ".agent", "skills", "custom-check", "SKILL.md"), "---\nname: custom-check\ndescription: Run custom checks\n---\n");

    const cmds = slashCommands("antigravity", ws, root);
    expect(cmds.some((c) => c.name === "custom-check" && c.source === "project")).toBe(true);
    expect(cmds.some((c) => c.name === "plan" && c.source === "builtin")).toBe(true);

    let killed = false;
    const calls: Array<{ cwd: string; text: string; sessionId: string | undefined }> = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "", nodeExe: process.execPath, codexJs: "" },
      roots: { claudeProjectsDir: path.join(root, "c"), codexSessionsDir: path.join(root, "x"), claudeDataDir: "", antigravityDirs: [root] },
      listProcesses: () => [],
      cursorStartWaitMs: 20,
      spawn: () => {
        throw new Error("should not spawn pty");
      },
      startAntigravity: (cwd, text, sessionId, onExit) => {
        calls.push({ cwd, text, sessionId });
        const id = sessionId ?? "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        return {
          session: Promise.resolve(id),
          kill: () => {
            killed = true;
            onExit({ code: 0 });
          },
        };
      },
    });

    try {
      expect(supervisor.capabilities().create.antigravity).toBe(true);
      const created = await supervisor.create("antigravity", ws, { allowNew: true, name: "AGY Task" });
      expect(created).toMatchObject({ tool: "antigravity", title: "AGY Task", sendEnabled: true });

      await supervisor.send("antigravity", created.id, "你好");
      expect(calls).toEqual([{ cwd: ws, text: "你好", sessionId: undefined }]);

      await supervisor.interrupt("antigravity", created.id);
      expect(killed).toBe(true);
    } finally {
      supervisor.dispose();
    }
  });

  it("sends and stops desktop-app Antigravity conversations through the desktop window when open, and falls back to read-only when closed", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-desk-"));
    const ws = path.join(root, "proj");
    mkdirSync(ws, { recursive: true });
    const uri = `file:///${ws.replace(/\\/g, "/").replace(/^([a-zA-Z]):/, "$1%3A")}`;

    createSummaryDb(root, [
      {
        conversation_id: "desk-1",
        title: "MMC",
        last_modified_time: "2026-12-07 06:45:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
        status: "CASCADE_RUN_STATUS_IDLE",
        app_data_dir: "antigravity",
      },
    ]);
    writeTranscript(root, "desk-1", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:44:00Z", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T06:45:00Z", content: "hello" },
    ]);

    let desktopOpen = true;
    const sent: Array<{ title: string; text: string; replaceDraft?: boolean }> = [];
    const stopped: string[] = [];
    let nextSendError: Error | null = null;
    const supervisor = createSupervisor({
      bins: { claudeExe: "", nodeExe: process.execPath, codexJs: "" },
      roots: { claudeProjectsDir: path.join(root, "c"), codexSessionsDir: path.join(root, "x"), claudeDataDir: "", antigravityDirs: [root] },
      listProcesses: () => [],
      spawn: () => {
        throw new Error("should not spawn pty");
      },
      submitAntigravityDesktop: async (title, text, replaceDraft) => {
        if (nextSendError) {
          const err = nextSendError;
          nextSendError = null;
          throw err;
        }
        sent.push({ title, text, replaceDraft });
      },
      stopAntigravityDesktop: async (title) => {
        stopped.push(title);
      },
      antigravityDesktopOpen: () => desktopOpen,
    });

    try {
      const opened = supervisor.open("antigravity", "desk-1");
      expect(opened).toMatchObject({ id: "desk-1", title: "MMC", sendEnabled: true });
      expect(opened.readOnlyReason).toBeUndefined();

      await supervisor.send("antigravity", "desk-1", "从网页发送");
      expect(sent).toEqual([{ title: "MMC", text: "从网页发送", replaceDraft: false }]);

      await supervisor.interrupt("antigravity", "desk-1");
      expect(stopped).toEqual(["MMC"]);

      nextSendError = new Error("locked");
      await expect(supervisor.send("antigravity", "desk-1", "锁屏测试")).rejects.toMatchObject({ code: "antigravity_desktop_locked" });

      nextSendError = new Error("draft");
      await expect(supervisor.send("antigravity", "desk-1", "草稿测试")).rejects.toMatchObject({ code: "desktop_draft" });

      desktopOpen = false;
      const closedView = supervisor.getSession("antigravity", "desk-1");
      expect(closedView).toMatchObject({ sendEnabled: false, readOnlyReason: "antigravity_app_session" });
    } finally {
      supervisor.dispose();
    }
  });

  it("continues a desktop-app conversation with agy in the app's data folder when the window cannot take it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-agy-locked-"));
    const ws = path.join(root, "proj");
    mkdirSync(ws, { recursive: true });
    const uri = `file:///${ws.replace(/\\/g, "/").replace(/^([a-zA-Z]):/, "$1%3A")}`;
    createSummaryDb(root, [
      {
        conversation_id: "desk-2",
        title: "MMC",
        last_modified_time: "2026-12-07 06:45:00.000+00:00",
        workspace_uris: JSON.stringify([uri]),
        status: "CASCADE_RUN_STATUS_IDLE",
        app_data_dir: "antigravity",
      },
    ]);
    writeTranscript(root, "desk-2", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:44:00Z", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T06:45:00Z", content: "hello" },
    ]);

    let locked = true;
    let desktopOpen = true;
    let windowError: Error | null = null;
    const typed: string[] = [];
    const runs: Array<{ text: string; sessionId?: string; appDataDir?: string }> = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "", nodeExe: process.execPath, codexJs: "" },
      roots: { claudeProjectsDir: path.join(root, "c"), codexSessionsDir: path.join(root, "x"), claudeDataDir: "", antigravityDirs: [root] },
      listProcesses: () => [],
      cursorStartWaitMs: 20,
      spawn: () => {
        throw new Error("should not spawn pty");
      },
      workstationLocked: () => locked,
      antigravityDesktopOpen: () => desktopOpen,
      submitAntigravityDesktop: async (_title, text) => {
        if (windowError) throw windowError;
        typed.push(text);
      },
      startAntigravity: (_cwd, text, sessionId, onExit, appDataDir) => {
        runs.push({ text, sessionId, appDataDir });
        setTimeout(() => onExit({ code: 0 }), 5);
        return { session: Promise.resolve(sessionId ?? "x"), kill: () => {} };
      },
    });

    try {
      supervisor.open("antigravity", "desk-2");
      // Screen locked: straight to agy, the window is not tried.
      await supervisor.send("antigravity", "desk-2", "锁屏时发送");
      expect(typed).toEqual([]);
      expect(runs).toEqual([{ text: "锁屏时发送", sessionId: "desk-2", appDataDir: "antigravity" }]);

      // Unlocked: the window again; when it turns out it cannot be typed into, the same words go through agy.
      locked = false;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await supervisor.send("antigravity", "desk-2", "窗口发送");
      expect(typed).toEqual(["窗口发送"]);
      windowError = new Error("locked");
      await supervisor.send("antigravity", "desk-2", "窗口失败");
      expect(runs.at(-1)).toEqual({ text: "窗口失败", sessionId: "desk-2", appDataDir: "antigravity" });
      // Typed but not submitted reached the window: not sent a second time.
      windowError = new Error("unsent");
      await expect(supervisor.send("antigravity", "desk-2", "没提交")).rejects.toMatchObject({ code: "antigravity_desktop_unsent" });
      expect(runs).toHaveLength(2);

      // The app closed: still writable, through agy.
      windowError = null;
      desktopOpen = false;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const view = supervisor.getSession("antigravity", "desk-2");
      expect(view.readOnlyReason).toBeUndefined();
      await supervisor.send("antigravity", "desk-2", "应用已关");
      expect(runs.at(-1)).toEqual({ text: "应用已关", sessionId: "desk-2", appDataDir: "antigravity" });
    } finally {
      supervisor.dispose();
    }
  });

  it("parses agy usage --json into 5-hour and weekly quotas", () => {
    const now = Date.parse("2026-12-07T11:00:00Z");
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-14T06:35:37Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.6, reset_time: "2026-12-07T11:35:37Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.53, reset_time: "2026-12-14T07:34:50Z" },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.05, reset_time: "2026-12-07T12:34:50Z" },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAntigravityUsage(sample);
    expect(parsed?.groups).toHaveLength(2);
    const quota = antigravityUsageQuota({ ...parsed!, at: now }, now);
    expect(quota).toMatchObject({
      label: "5小时 40%",
      percent: 40,
      level: "ok",
      resetsAt: Date.parse("2026-12-07T11:35:37Z"),
      weekly: {
        label: "本周 10%",
        percent: 10,
        level: "ok",
        resetsAt: Date.parse("2026-12-14T06:35:37Z"),
      },
    });
    expect(quota?.title).toContain("Gemini Models");
    expect(quota?.title).toContain("Claude and GPT models");
    expect(quota?.title).toContain("95%");
  });
});

describe("Antigravity transcripts read again", () => {
  it("are parsed once while the file stays the same, and again once it grows", () => {
    const root = path.join(mkdtempSync(path.join(tmpdir(), "agy-again-")), "antigravity-cli");
    const logs = path.join(root, "brain", "c-1", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = path.join(logs, "transcript.jsonl");
    writeFileSync(file, line({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-28T01:00:00Z", content: "第一句" }));
    const first = readAntigravitySession(file, undefined, "E:\\work");
    expect(first?.messages.some((message) => message.role === "user" && message.text === "第一句")).toBe(true);
    expect(readAntigravitySession(file, undefined, "E:\\work")).toBe(first);
    appendFileSync(file, line({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-28T01:01:00Z", content: "第二句" }));
    const grown = readAntigravitySession(file, undefined, "E:\\work");
    expect(grown?.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["第一句", "第二句"]);
  });
});
