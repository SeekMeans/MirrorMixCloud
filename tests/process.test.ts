import { describe, expect, it } from "vitest";
import { claudeInboxFrames, isClaudePipe } from "../src/process/claudeInbox";
import { appendDesktopStream } from "../src/process/desktopComposer";
import { claudeChildEnv, isDesktopClaudeCommand } from "../src/process/hostAuth";
import { isOccupied, parsePsListing } from "../src/process/occupancy";
import { desktopAppPids } from "../src/settings/toolSettings";
import { launchSpec, projectCliPaths, resolveBins, runnableClaude, terminalEnv } from "../src/process/launch";
import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commandShell } from "../src/process/commandPty";
import { CodexDaemonElevationError, codexQueueSpec, queueCodexMessage } from "../src/process/codexQueue";
import { EventEmitter } from "node:events";

const bins = {
  claudeExe: "C:\\claude\\claude.exe",
  nodeExe: "C:\\node\\node.exe",
  codexJs: "C:\\codex\\codex.js",
};

describe("interactive terminal environment", () => {
  it("repairs inherited TERM=dumb without changing the parent or dropping authentication variables", () => {
    const parent = { TERM: "dumb", PATH: "tools", API_TOKEN: "fixture", UNUSED: undefined };
    expect(terminalEnv(parent)).toEqual({ TERM: "xterm-256color", COLORTERM: "truecolor", PATH: "tools", API_TOKEN: "fixture" });
    expect(parent.TERM).toBe("dumb");
  });
  it("supplies missing values and preserves an explicitly supported terminal type", () => {
    expect(terminalEnv({}).TERM).toBe("xterm-256color");
    expect(terminalEnv({ TERM: "screen-256color", COLORTERM: "24bit" })).toEqual({ TERM: "screen-256color", COLORTERM: "24bit" });
  });
});

describe("isOccupied", () => {
  it("ignores processes this tool owns, including children", () => {
    const processes = [
      { pid: 10, parentPid: 1, commandLine: "claude.exe --resume sess-1" },
      { pid: 11, parentPid: 10, commandLine: "claude.exe --resume sess-1 helper" },
      { pid: 12, parentPid: 1, commandLine: "claude.exe --resume sess-2" },
    ];
    expect(isOccupied("sess-1", processes, [10])).toBe(false);
    expect(isOccupied("sess-2", processes, [10])).toBe(true);
  });

  // The Claude desktop app runs its conversations through the same command line, under its own window process.
  const app = { pid: 20, parentPid: 1, commandLine: String.raw`"C:\Program Files\WindowsApps\Claude_7.3_x64__abc\app\Claude.exe"` };
  const appHelper = { pid: 21, parentPid: 20, commandLine: String.raw`"C:\Program Files\WindowsApps\Claude_7.3_x64__abc\app\Claude.exe" --type=utility --utility-sub-type=node.mojom.NodeService` };
  const appSession = { pid: 22, parentPid: 21, commandLine: String.raw`C:\Claude-Data\claude-code\2.1.331\claude.exe --output-format stream-json --resume=sess-app` };
  const myTerminal = { pid: 30, parentPid: 1, commandLine: "claude.exe --resume sess-mine" };

  it("lets MirrorMixCloud take a session over from a tool's own desktop app", () => {
    const processes = [app, appHelper, appSession, myTerminal];
    const apps = desktopAppPids(processes);
    expect(apps).toContain(20);
    expect(apps).toContain(21);
    // The app's conversation is not held against us: the page resumes it through the CLI instead.
    expect(isOccupied("sess-app", processes, [], apps)).toBe(false);
    // A terminal the person opened themselves still is: two command lines would write the same transcript.
    expect(isOccupied("sess-mine", processes, [], apps)).toBe(true);
    // Without the app's pids it would refuse, which is what it used to do.
    expect(isOccupied("sess-app", processes, [])).toBe(true);
  });

  it("ignores browsers, shells and helper scripts that merely reference the session id in a path", () => {
    const id = "66d51528-6890-4e1d-b12f-23040c3d6b8c";
    const processes = [
      {
        pid: 40,
        parentPid: 1,
        name: "msedge.exe",
        commandLine: `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --user-data-dir=E:/AppData/Temp/claude/10323acc899d475c/${id}/scratchpad/edgeprof`,
      },
      {
        pid: 41,
        parentPid: 1,
        name: "node.exe",
        commandLine: `node.exe E:\\AppData\\Temp\\claude\\10323acc899d475c\\${id}\\scratchpad\\check.js`,
      },
      {
        pid: 42,
        parentPid: 1,
        name: "powershell.exe",
        commandLine: `powershell.exe -Command "Get-Content C:\\Users\\Administrator\\.claude\\projects\\p\\${id}.jsonl"`,
      },
    ];
    expect(isOccupied(id, processes, [])).toBe(false);
    // An actual Codex or Claude CLI resuming the same id still counts as occupied.
    expect(isOccupied(id, [...processes, { pid: 43, parentPid: 1, name: "codex.exe", commandLine: `codex.exe resume ${id}` }], [])).toBe(true);
    expect(isOccupied(id, [...processes, { pid: 44, parentPid: 1, name: "node.exe", commandLine: `node.exe C:\\npm\\@anthropic-ai\\claude-code\\cli.js --resume ${id}` }], [])).toBe(true);
  });
});

describe("launchSpec", () => {
  it("launches native Codex directly, including resume and config overrides", () => {
    const native = { ...bins, codexExe: "C:\\Codex\\codex.exe" };
    expect(launchSpec("codex", "C:\\work", native, "thread", ["-c", 'service_tier="fast"'])).toEqual({
      file: native.codexExe, args: ["-c", "check_for_update_on_startup=false", "-c", 'service_tier="fast"', "resume", "thread"], cwd: "C:\\work",
    });
    expect(launchSpec("codex", "C:\\work", native)).toEqual({
      file: native.codexExe, args: ["-c", "check_for_update_on_startup=false"], cwd: "C:\\work",
    });
  });
  it("resumes an existing session and starts a new one without an id", () => {
    expect(launchSpec("claude", "D:\\AutoWork", bins, "sess-1")).toEqual({
      file: bins.claudeExe,
      args: ["--resume", "sess-1"],
      cwd: "D:\\AutoWork",
    });
    expect(launchSpec("claude", "D:\\AutoWork", bins, "sess-1", [], undefined, "lockscreen message")).toEqual({
      file: bins.claudeExe,
      args: ["--resume", "sess-1", "lockscreen message"],
      cwd: "D:\\AutoWork",
    });
    expect(launchSpec("codex", "E:\\WM\\efp", bins)).toEqual({
      file: bins.nodeExe,
      args: [bins.codexJs, "-c", "check_for_update_on_startup=false"],
      cwd: "E:\\WM\\efp",
    });
    expect(launchSpec("codex", "E:\\WM\\efp", bins, "codex-1").args).toEqual([
      bins.codexJs,
      "-c",
      "check_for_update_on_startup=false",
      "resume",
      "codex-1",
    ]);
  });
});

describe("appendDesktopStream", () => {
  it("grows the current reply and leaves a finished reply in place", () => {
    const started = appendDesktopStream(
      [{ id: "u", role: "user", text: "hi" }],
      "正在",
    );
    expect(started.at(-1)).toMatchObject({ id: "c-stream", text: "正在" });
    const grown = appendDesktopStream(started, "正在写");
    expect(grown).toHaveLength(2);
    expect(grown.at(-1)?.text).toBe("正在写");
    const done = appendDesktopStream(
      [{ id: "u", role: "user", text: "hi" }, { id: "a", role: "assistant", text: "正在写完" }],
      "正在写",
    );
    expect(done.at(-1)?.id).toBe("a");
  });
});

describe("claudeChildEnv", () => {
  it("fills a missing login from the already running desktop process and keeps an existing value", () => {
    const env = claudeChildEnv(
      { PATH: "C:\\Windows", CLAUDE_CODE_OAUTH_TOKEN: "already" },
      { HTTPS_PROXY: "http://127.0.0.1:7890" },
      { CLAUDE_CODE_OAUTH_TOKEN: "from-desktop", CLAUDE_CODE_USER_EMAIL: "user@example.com", OTHER: "no" },
    );
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("already");
    expect(env.CLAUDE_CODE_USER_EMAIL).toBe("user@example.com");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.OTHER).toBeUndefined();
  });

  it("disables Claude's background updater for MirrorMixCloud launches", () => {
    expect(claudeChildEnv({ DISABLE_AUTOUPDATER: "0" }, {}, {}).DISABLE_AUTOUPDATER).toBe("1");
  });
});

describe("claudeInboxFrames", () => {
  it("authenticates and then sends the same user text the AI tool will show", () => {
    const frames = claudeInboxFrames("token", "你好").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(frames).toEqual([
      { type: "auth", token: "token" },
      { type: "user", message: { role: "user", content: "你好" } },
    ]);
  });
});

describe("isDesktopClaudeCommand", () => {
  it("matches the desktop binary and skips the npm shim", () => {
    expect(
      isDesktopClaudeCommand(
        String.raw`C:\Users\Administrator\AppData\Local\Claude-Data\claude_x\claude-code\2.1.322\claude.exe --resume abc`,
      ),
    ).toBe(true);
    expect(
      isDesktopClaudeCommand(String.raw`C:\nvm4w\nodejs\node_modules\@anthropic-ai\claude-code\bin\claude.exe`),
    ).toBe(false);
  });
});

describe("isClaudePipe", () => {
  it("accepts a local pipe, including one extra path segment", () => {
    expect(isClaudePipe("\\\\.\\pipe\\claude-session")).toBe(true);
    expect(isClaudePipe("\\\\.\\pipe\\LOCAL\\claude-session")).toBe(true);
    expect(isClaudePipe("C:\\temp\\sock")).toBe(false);
  });
});

describe("resolveBins", () => {
  it("uses the packaged Codex for queueing when the native TUI runs without the daemon", () => {
    const script = "C:\\app\\node_modules\\@openai\\codex\\bin\\codex.js";
    const native = "C:\\Codex\\codex.exe";
    const resolved = resolveBins((name) => name === "codex" ? [native, script] : [], "node.exe", () => "--no-daemon");
    const cwd = "C:\\work";
    const args = ["queue", "--thread", "thread", "--message=-这条消息\n第二行", "--resume", "-C", cwd, "-c", 'approval_policy="never"'];
    expect(launchSpec("codex", cwd, resolved)).toMatchObject({ file: native, args: ["--no-daemon", "-c", "check_for_update_on_startup=false"] });
    expect(codexQueueSpec(resolved, "thread", cwd, "-这条消息\n第二行", ["-c", 'approval_policy="never"'])).toEqual({
      file: "node.exe", args: [script, ...args],
    });
    expect(codexQueueSpec({ ...resolved, codexJs: "" }, "thread", cwd, "-这条消息\n第二行", ["-c", 'approval_policy="never"'])).toEqual({
      file: native, args,
    });
  });
  it("skips a stale project Claude shim and resolves the next installed CLI", () => {
    const installed = "C:\\tools\\claude.exe";
    const where = (name: string) => name === "claude" ? ["E:\\app\\node_modules\\.bin\\claude.cmd", installed] : [];
    expect(resolveBins(where, "node.exe", undefined, (file) => file === installed).claudeExe).toBe(installed);
  });
  it("preselects standalone mode only when a native CLI advertises it", () => {
    const where = (name: string) => name === "claude" ? "C:\\claude.exe" : "C:\\codex.exe";
    const resolved = resolveBins(where, "node.exe", () => "Options: --no-daemon");
    expect(launchSpec("codex", "C:\\work", resolved).args).toEqual(["--no-daemon", "-c", "check_for_update_on_startup=false"]);
    expect(launchSpec("codex", "C:\\work", resolved, "thread", ["-c", 'service_tier="fast"']).args).toEqual([
      "--no-daemon", "-c", "check_for_update_on_startup=false", "-c", 'service_tier="fast"', "resume", "thread",
    ]);
    expect(resolveBins(where, "node.exe", () => "older CLI help").codexArgs).toBeUndefined();
  });
  it("recognizes the executable shipped by the desktop app", () => {
    const resolved = resolveBins((name) => name === "claude" ? "C:\\tools\\claude.exe" : "C:\\Codex\\codex.exe", "C:\\node.exe");
    expect(resolved.codexExe).toBe("C:\\Codex\\codex.exe");
    expect(launchSpec("codex", "C:\\work", resolved).file).toBe(resolved.codexExe);
  });
  it("finds the real executables next to the npm shims", () => {
    const where = (name: string) =>
      name === "claude" ? "C:\\nvm4w\\nodejs\\claude.ps1" : "C:\\nvm4w\\nodejs\\codex.cmd";
    expect(resolveBins(where, "C:\\node.exe")).toEqual({
      claudeExe: "C:\\nvm4w\\nodejs\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      nodeExe: "C:\\node.exe",
      codexJs: "C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.js",
    });
  });
  it("finds the same executables behind a project node_modules/.bin shim", () => {
    const where = (name: string) =>
      name === "claude" ? "E:\\app\\node_modules\\.bin\\claude.cmd" : "E:\\app\\node_modules\\.bin\\codex.cmd";
    expect(resolveBins(where, "C:\\node.exe")).toEqual({
      claudeExe: "E:\\app\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      nodeExe: "C:\\node.exe",
      codexJs: "E:\\app\\node_modules\\@openai\\codex\\bin\\codex.js",
    });
    expect(projectCliPaths("E:\\app", "claude", "x64")).toEqual([
      "E:\\app\\node_modules\\@anthropic-ai\\claude-code\\node_modules\\@anthropic-ai\\claude-code-win32-x64\\claude.exe",
      "E:\\app\\node_modules\\@anthropic-ai\\claude-code-win32-x64\\claude.exe",
      "E:\\app\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    ]);
    const installed = "E:\\app\\node_modules\\@anthropic-ai\\claude-code-win32-arm64\\claude.exe";
    const actual = resolveBins((tool) => projectCliPaths("E:\\app", tool, "arm64"), "node.exe", undefined, (file) => file === installed);
    expect(actual.claudeExe).toBe(installed);
    expect(projectCliPaths("E:\\app", "codex")).toEqual(["E:\\app\\node_modules\\@openai\\codex\\bin\\codex.js"]);
    expect(projectCliPaths("E:\\app", "cursor")).toEqual([]);
  });
  it("leaves a CLI that is not installed empty instead of stopping the start", () => {
    expect(resolveBins(() => null, "C:\\node.exe")).toEqual({ claudeExe: "", nodeExe: "C:\\node.exe", codexJs: "" });
    expect(resolveBins((name) => (name === "claude" ? "C:\\tools\\claude.exe" : null), "C:\\node.exe")).toEqual({
      claudeExe: "C:\\tools\\claude.exe",
      nodeExe: "C:\\node.exe",
      codexJs: "",
    });
  });
});

describe("Codex background delivery", () => {
  it("reports Windows daemon elevation refusals before submitting any message", async () => {
    const calls: string[][] = [];
    await expect(queueCodexMessage(bins, "thread", "C:\\work", "锁屏消息", [], {
      spawnFn: (_file, args) => {
        calls.push(args);
        const stderr = new EventEmitter();
        const child = Object.assign(new EventEmitter(), { stderr, kill() {} });
        queueMicrotask(() => {
          stderr.emit("data", "Error: start the Windows daemon from a non-elevated terminal; shared clients must not inherit administrator privileges");
          child.emit("close", 1);
        });
        return child;
      },
    })).rejects.toBeInstanceOf(CodexDaemonElevationError);
    expect(calls).toEqual([[bins.codexJs, "app-server", "daemon", "start"]]);
  });

  it("starts the daemon before queueing a message it needs to resume", async () => {
    const calls: string[][] = [];
    await queueCodexMessage(bins, "thread", "C:\\work", "锁屏消息", [], {
      spawnFn: (_file, args) => {
        calls.push(args);
        const child = Object.assign(new EventEmitter(), { kill() {} });
        queueMicrotask(() => child.emit("close", 0));
        return child;
      },
    });
    expect(calls).toEqual([
      [bins.codexJs, "app-server", "daemon", "start"],
      [bins.codexJs, "queue", "--thread", "thread", "--message=锁屏消息", "--resume", "-C", "C:\\work"],
    ]);
  });
});

describe("a PC without the CLIs", () => {
  it("opens nothing it cannot start, says which CLI is missing, and offers no new sessions for it", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const nodePath = await import("node:path");
    const { encodeClaudeProject } = await import("../src/process/launch");
    const { createSupervisor } = await import("../src/process/supervisor");
    const root = mkdtempSync(nodePath.join(tmpdir(), "aimiss-nocli-"));
    const cwd = nodePath.join(root, "work");
    const project = nodePath.join(root, "projects", encodeClaudeProject(cwd));
    mkdirSync(cwd, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(nodePath.join(project, "s1.jsonl"), JSON.stringify({ type: "user", sessionId: "s1", cwd, message: { role: "user", content: "以前的会话" } }));
    let spawned = 0;
    const supervisor = createSupervisor({
      bins: { claudeExe: "", nodeExe: "C:\\node.exe", codexJs: "" },
      roots: { claudeProjectsDir: nodePath.join(root, "projects"), codexSessionsDir: nodePath.join(root, "sessions"), claudeDataDir: "" },
      listProcesses: () => [],
      spawn: () => {
        spawned += 1;
        throw new Error("must not start");
      },
    });
    expect(supervisor.capabilities().create).toMatchObject({ claude: false, codex: false });
    expect(() => supervisor.open("claude", "s1")).toThrow("claude_cli_missing");
    // Reading the history still works.
    expect(supervisor.getSession("claude", "s1").messages[0].text).toBe("以前的会话");
    expect(spawned).toBe(0);
    supervisor.dispose();
  });
});

describe("macOS", () => {
  it("reads the process list from ps, names and command lines that hold spaces included", () => {
    const names = [
      "  501     1 /Applications/Claude.app/Contents/MacOS/Claude",
      " 4321   501 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper",
      " 7000  6999 claude",
    ].join("\n");
    const commands = [
      "  501 /Applications/Claude.app/Contents/MacOS/Claude",
      " 4321 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process",
      " 7000 claude --resume 0aea821f-e5d5-4949-99d5-1bd1ae08cb5c",
    ].join("\n");
    const rows = parsePsListing(names, commands);
    expect(rows).toEqual([
      { pid: 501, parentPid: 1, name: "Claude", commandLine: "/Applications/Claude.app/Contents/MacOS/Claude" },
      {
        pid: 4321,
        parentPid: 501,
        name: "Claude Helper",
        commandLine: "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process",
      },
      { pid: 7000, parentPid: 6999, name: "claude", commandLine: "claude --resume 0aea821f-e5d5-4949-99d5-1bd1ae08cb5c" },
    ]);
    // A claude the person started in their own terminal holds the session; the app's own processes do not.
    expect(isOccupied("0aea821f-e5d5-4949-99d5-1bd1ae08cb5c", rows, [], desktopAppPids(rows))).toBe(true);
    expect(desktopAppPids(rows)).toContain(501);
  });

  it("looks for the darwin Claude package, pnpm's store copy included, before the wrapper's stub", () => {
    const app = path.join("/srv", "app");
    const scope = path.join(app, "node_modules", "@anthropic-ai");
    const store = path.join(app, "node_modules", ".pnpm", "@anthropic-ai+claude-code@2.1.347", "node_modules", "@anthropic-ai");
    const realPath = (file: string) => (file === path.join(scope, "claude-code") ? path.join(store, "claude-code") : file);
    expect(projectCliPaths(app, "claude", "arm64", "darwin", realPath)).toEqual([
      path.join(scope, "claude-code-darwin-arm64", "claude"),
      path.join(scope, "claude-code", "node_modules", "@anthropic-ai", "claude-code-darwin-arm64", "claude"),
      path.join(store, "claude-code-darwin-arm64", "claude"),
      path.join(scope, "claude-code", "bin", "claude.exe"),
    ]);
  });

  it("runs what which finds as is, without looking for a claude.exe behind it", () => {
    const where = (name: string) => (name === "claude" ? ["/Users/me/.local/bin/claude"] : []);
    expect(resolveBins(where, "/usr/local/bin/node", undefined, () => true, "darwin").claudeExe).toBe("/Users/me/.local/bin/claude");
  });

  it("skips the wrapper's stub and a platform folder an interrupted install left without package.json", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mm-claude-"));
    const stub = path.join(dir, "claude.exe");
    writeFileSync(stub, "#!/usr/bin/env node\nconsole.error('native binary not installed')\n");
    const broken = path.join(dir, "claude-code-darwin-arm64");
    const good = path.join(dir, "pnpm", "claude-code-darwin-arm64");
    mkdirSync(broken, { recursive: true });
    mkdirSync(good, { recursive: true });
    writeFileSync(path.join(good, "package.json"), "{}");
    for (const folder of [broken, good]) {
      writeFileSync(path.join(folder, "claude"), "");
      truncateSync(path.join(folder, "claude"), 2_000_000);
    }
    expect(runnableClaude(stub, "darwin")).toBe(false);
    expect(runnableClaude(path.join(broken, "claude"), "darwin")).toBe(false);
    expect(runnableClaude(path.join(good, "claude"), "darwin")).toBe(true);
    // Windows keeps taking every candidate, as before.
    expect(runnableClaude(stub, "win32")).toBe(true);
  });
});

describe("commandShell", () => {
  it("keeps cmd.exe on Windows and runs the person's own login shell elsewhere", () => {
    expect(commandShell("win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" })).toEqual({ file: "C:\\Windows\\system32\\cmd.exe", args: [] });
    expect(commandShell("win32", {})).toEqual({ file: "cmd.exe", args: [] });
    expect(commandShell("darwin", { SHELL: "/opt/homebrew/bin/fish" })).toEqual({ file: "/opt/homebrew/bin/fish", args: ["-l"] });
    expect(commandShell("darwin", {})).toEqual({ file: "/bin/zsh", args: ["-l"] });
    expect(commandShell("linux", { SHELL: " " })).toEqual({ file: "/bin/bash", args: ["-l"] });
  });
});
