import { execFile, execFileSync } from "node:child_process";
import { LocalWorkspaces } from "../local/workspaces";
import { chmodSync, existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { commandPtyCompatibility, commandShell } from "../process/commandPty";
import path from "node:path";
import * as pty from "node-pty";
import { createCursorUsageReader, cursorUsageQuota } from "../process/cursorUsage";
import { connectTarget, sshKeyTools } from "../ssh/connect";
import { createSshManager } from "../ssh/manager";
import { createSshStore } from "../ssh/store";
import { dpapiBox } from "../settings/secrets";
import { parsePsListing, type ProcessInfo } from "../process/occupancy";
import type { ToolId } from "../shared/types";
import { createCursorComposer } from "../process/cursorComposer";
import { createDesktopComposer } from "../process/desktopComposer";
import { createAntigravityComposer } from "../process/antigravityComposer";
import { terminalElevation } from "../process/terminalPrivilege";
import { claudeChildEnv, claudeHostAuthForLaunch, claudeHostSignedIn, readClaudeSettingsEnv } from "../process/hostAuth";
import { queueCodexMessage } from "../process/codexQueue";
import { moveToRecycleBin } from "../process/recycleBin";
import { createHiddenSessions } from "../settings/hiddenSessions";
import { createSessionNames } from "../settings/sessionNames";
import { createCursorChat, defaultCursorAgentRoot, defaultCursorStateDb, resolveCursorAgent, startCursorRun } from "../process/cursorAgent";
import { createDeepseekApp } from "../process/deepseekApp";
import { deepseekExeFrom, readDeepseekKey, resolveDeepseek, startDeepseekRun, type DeepseekBins } from "../process/deepseekAgent";
import { resolveAntigravity, startAntigravityRun, type AntigravityBins } from "../process/antigravityAgent";
import { antigravityUsageQuota, createAntigravityUsageReader } from "../process/antigravityUsage";
import { defaultAntigravityDirs } from "../catalog/antigravity";
import { createWorkstationLock } from "../process/workstationLock";
import { projectCliPaths, resolveBins, runnableClaude, terminalEnv } from "../process/launch";
import { createSupervisor } from "../process/supervisor";
import { bundledFrpcFile, createTunnel, loadRemoteServer } from "../remote/tunnel";
import { DATA_DIR_NAME, dataDir, LEGACY_DATA_DIR_NAME, migrateDataDir } from "../settings/dataDir";
import { readServerConfig, serverMode as mode, serverPorts } from "../settings/serverConfig";
import { createSettingsStore, detectTools } from "../settings/toolSettings";
import { readStatusLineQuota } from "../catalog/quotas";
import { codexDesktopSession } from "../catalog/codexDesktop";
import { resolveClaudeDataDir } from "../catalog/claudeData";
import { createApp, listenLocal, type PageServer } from "./app";
import { createCommandTasks } from "../tasks/commandTasks";
import { createServiceManager } from "../services/serviceManager";
import { createSkillManager } from "../skills/skillManager";
import { createGitManager } from "../git/gitManager";
import { createWorkflowEngine } from "../workflow/engine";
import { toolSkills } from "../catalog/slashCommands";
import { supervisorAi } from "../workflow/aiBridge";
import { createModelStore } from "../models/modelStore";
import { createUserStore, insideFolder } from "../users/userStore";
import { createUsageStore } from "../users/usageStore";
import { readCodexConfig, usesLegacySandbox } from "../users/codexGuard";
import { createPreview, htmlFileAt, htmlFilesIn, listeningPorts, localPreviewOrigin, previewTargetLabel } from "./preview";

const PROCESS_QUERY = [
  "-NoProfile",
  "-Command",
  "$windows = @{}; Get-Process | Where-Object MainWindowTitle | ForEach-Object { $windows[$_.Id] = $_.MainWindowTitle }; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name,@{Name='WindowTitle';Expression={$windows[[int]$_.ProcessId]}} | ConvertTo-Json -Compress",
];
const PROCESS_TTL_MS = 1500;
const isWindows = process.platform === "win32";

/**
 * macOS: started from Finder, a launcher or a tray app, MirrorMixCloud inherits launchd's bare PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), so `which` finds no codex, agy or cursor-agent and the CLIs it starts cannot find
 * node or git either. The usual install folders (Homebrew on Apple silicon and Intel, the native installers'
 * ~/.local/bin) are added after whatever PATH already holds, so a PATH set up by the person still wins.
 */
if (!isWindows) {
  const have = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extra = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", path.join(os.homedir(), ".local", "bin")].filter(
    (dir) => !have.includes(dir) && existsSync(dir),
  );
  if (extra.length) process.env.PATH = [...have, ...extra].join(path.delimiter);
}

/**
 * Windows: started from a terminal inside the Claude app (or any shell Claude Code runs), MirrorMixCloud inherits
 * NoDefaultCurrentDirectoryInExePath=1, and with it every cmd.exe it starts stops looking in the working folder: a
 * 服务管理 command `reeye.cmd restart` with cwd set to that script's folder fails with "'reeye.cmd' 不是内部或外部命令",
 * as do the same commands in 任务 and the page terminals. Started from Explorer or the tray it never has the variable,
 * so drop it here to make the commands behave the same however the server was launched.
 */
if (isWindows) delete process.env.NoDefaultCurrentDirectoryInExePath;

let processCache: { at: number; rows: ProcessInfo[] } = { at: 0, rows: [] };
let processQueryRunning = false;

function keepProcesses(output: string) {
  type ProcessRow = { ProcessId: number; ParentProcessId: number; CommandLine: string | null; Name?: string; WindowTitle?: string };
  const parsed = JSON.parse(output) as ProcessRow | ProcessRow[];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  processCache = {
    at: Date.now(),
    rows: rows.map((row) => ({
      pid: row.ProcessId,
      parentPid: row.ParentProcessId,
      commandLine: row.CommandLine ?? "",
      name: row.Name,
      windowTitle: row.WindowTitle,
    })),
  };
}

// macOS and Linux read the list with `ps` instead of PowerShell (see parsePsListing).
const PS_OPTIONS = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024 };
const PS_NAMES = ["-axo", "pid=,ppid=,comm="];
const PS_COMMANDS = ["-axww", "-o", "pid=,args="];

/**
 * The process list takes a few hundred milliseconds to read. Asking for it never waits: the last list is
 * returned at once and a fresh one is fetched in the background, so the server keeps answering meanwhile.
 */
function listProcesses(): ProcessInfo[] {
  if (Date.now() - processCache.at >= PROCESS_TTL_MS && !processQueryRunning) {
    processQueryRunning = true;
    // A failed read is not retried in a tight loop either.
    const settle = () => {
      processQueryRunning = false;
      if (Date.now() - processCache.at >= PROCESS_TTL_MS) processCache = { ...processCache, at: Date.now() };
    };
    if (isWindows) {
      execFile("powershell.exe", PROCESS_QUERY, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        try {
          if (!error) keepProcesses(stdout);
        } catch {
          /* keep the previous list */
        }
        settle();
      });
    } else {
      execFile("ps", PS_NAMES, PS_OPTIONS, (nameError, names) => {
        if (nameError) return settle();
        execFile("ps", PS_COMMANDS, PS_OPTIONS, (commandError, commands) => {
          if (!commandError) processCache = { at: Date.now(), rows: parsePsListing(names, commands) };
          settle();
        });
      });
    }
  }
  return processCache.rows;
}

// The first list is read before the server starts answering, so nothing is decided on an empty one.
try {
  if (isWindows) keepProcesses(execFileSync("powershell.exe", PROCESS_QUERY, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }));
  else processCache = { at: Date.now(), rows: parsePsListing(execFileSync("ps", PS_NAMES, PS_OPTIONS), execFileSync("ps", PS_COMMANDS, PS_OPTIONS)) };
} catch {
  /* the background refresh will try again */
}

/**
 * node-pty starts every PTY on macOS through its `spawn-helper`. pnpm (and some unzips) leave that file without its
 * execute bit, and then every Claude, Codex and terminal launch fails with "posix_spawnp failed".
 */
if (!isWindows) {
  try {
    const ptyRoot = path.dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    for (const helper of [
      path.join(ptyRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      path.join(ptyRoot, "build", "Release", "spawn-helper"),
    ]) {
      if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
    }
  } catch (error) {
    console.warn(`[setup] node-pty 的 spawn-helper 无法设为可执行：${error instanceof Error ? error.message : error}`);
  }
}

const dev = mode === "dev";
const configFile = path.resolve(process.env.MIRRORMIX_CONFIG || "mirrormix.config.json");
const config = readServerConfig(configFile);
const { port, previewPort } = serverPorts(config, mode);
const home = os.homedir();
// Migrate the parent before dev creates its subfolder. Never copy a live tunnel into a dev instance.
const baseDir = dataDir(home, process.env, "start");
if ((!dev || !process.env.AIMISS_DATA_DIR) && migrateDataDir(baseDir, path.join(home, LEGACY_DATA_DIR_NAME))) {
  console.log(`[setup] 已把 ~/${LEGACY_DATA_DIR_NAME} 复制到 ${baseDir}，此后两者分开保存。`);
}
const dataHome = dataDir(home);
console.log(`[config] ${configFile} (${mode}) port=${port} previewPort=${previewPort} dataDir=${dataHome}`);
// MirrorMixCloud sends through the command-line tools only. Typing into the desktop apps' windows kept failing
// ("发不出去"), so it is not wired in at all: whatever connection-mode.json says, sessions are resumed in a CLI here.
const connectionMode = "legacy" as const;
const desktopOnly = false;
const roots = {
  claudeProjectsDir: process.env.AIMISS_CLAUDE_ROOT || path.join(home, ".claude", "projects"),
  codexSessionsDir: process.env.AIMISS_CODEX_ROOT || path.join(home, ".codex", "sessions"),
  claudeDataDir: resolveClaudeDataDir(),
  cursorStateDb: process.env.AIMISS_CURSOR_DB || defaultCursorStateDb(),
  cursorProjectsDir: process.env.AIMISS_CURSOR_PROJECTS || path.join(home, ".cursor", "projects"),
  deepseekSessionsDir: process.env.AIMISS_DEEPSEEK_ROOT || path.join(home, ".dsh", "sessions"),
  antigravityDirs: process.env.AIMISS_ANTIGRAVITY_ROOT
    ? process.env.AIMISS_ANTIGRAVITY_ROOT.split(path.delimiter).filter(Boolean)
    : defaultAntigravityDirs(home),
  hiddenSessionsFile: path.join(dataHome, "deleted-sessions.json"),
};
const cursorBins = resolveCursorAgent(process.env.AIMISS_CURSOR_AGENT || defaultCursorAgentRoot());
// Cursor's monthly usage, from the CLI's own /usage panel (it signs in with its own login). Off in desktop-only mode,
// which starts no CLI.
const cursorUsage =
  cursorBins && !desktopOnly
    ? createCursorUsageReader({
        bins: cursorBins,
        usageDir: path.join(dataHome, "cursor-usage"),
        chatsDir: path.join(home, ".cursor", "chats"),
        cacheFile: path.join(dataHome, "cursor-usage.json"),
        spawn: (file, args, cwd) => {
          const terminal = pty.spawn(file, args, { name: "xterm-256color", cols: 110, rows: 40, cwd, env: process.env as Record<string, string>, useConptyDll: process.platform === "win32" });
          return {
            write: (data) => terminal.write(data),
            kill: () => terminal.kill(),
            onData: (callback) => void terminal.onData(callback),
            onExit: (callback) => void terminal.onExit(() => callback()),
          };
        },
      })
    : null;

let deepseekFound: DeepseekBins | null | undefined;
function deepseekBins(): DeepseekBins | null {
  if (deepseekFound) return deepseekFound;
  const running = listProcesses().map((item) => deepseekExeFrom(item.commandLine ?? "")).find(Boolean);
  deepseekFound = resolveDeepseek(process.env.AIMISS_DEEPSEEK_HOME, running);
  return deepseekFound;
}

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const projectClaudeBins = projectCliPaths(appRoot, "claude", process.arch, process.platform, realpathSync).filter((file) => runnableClaude(file));

function where(name: string): string[] {
  let onPath: string[] = [];
  try {
    // where.exe's own "not found" goes to stderr in the console's code page; a missing CLI is reported below instead.
    // macOS and Linux have `which -a` for the same list.
    onPath = execFileSync(isWindows ? "where.exe" : "which", isWindows ? [name] : ["-a", name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch { /* nothing on PATH; the project dependency below may still be there */ }
  const local = (name === "claude" ? projectClaudeBins : projectCliPaths(appRoot, name)).filter(existsSync);
  return name === "claude" ? [...local, ...onPath] : [...onPath, ...local];
}
let antigravityFound: AntigravityBins | null | undefined;
function antigravityBins(): AntigravityBins | null {
  if (antigravityFound && existsSync(antigravityFound.exe)) return antigravityFound;
  antigravityFound = resolveAntigravity(process.env.AIMISS_ANTIGRAVITY_CLI, where, home);
  return antigravityFound;
}
const antigravityUsage = createAntigravityUsageReader({
  getBins: antigravityBins,
  cacheFile: path.join(dataHome, "antigravity-usage.json"),
});
// Desktop mode neither requires CLI installs nor reads their authentication.
const installedBins = desktopOnly ? { claudeExe: "", nodeExe: "", codexJs: "" } : resolveBins(where, process.execPath, file =>
  execFileSync(file, ["--help"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }), existsSync);
const bins = {
  ...installedBins,
  get claudeExe() {
    if (desktopOnly) return "";
    return projectClaudeBins.find(existsSync) ?? (existsSync(installedBins.claudeExe) ? installedBins.claudeExe : "");
  },
};
if (!desktopOnly) {
  if (!bins.claudeExe) console.warn("[setup] Claude Code 命令行没找到（在项目目录运行 npm install）。桌面版和其他功能照常可用。");
  if (!bins.codexJs && !("codexExe" in bins && bins.codexExe)) console.warn("[setup] Codex 命令行没找到（在项目目录运行 npm install）。桌面版和其他功能照常可用。");
}

function plainEnv(): Record<string, string> {
  return terminalEnv(process.env);
}

const desktop = createDesktopComposer("claude", path.join(dataHome, "claude-desktop-usage.json"));
const codexDesktop = createDesktopComposer("codex");
const cursorDesktop = createCursorComposer();
const antigravityDesktop = createAntigravityComposer();
const workstation = createWorkstationLock();
/**
 * 用户管理: a Codex started in a user's folder is fenced in with Codex's own sandbox. Which form depends on whether
 * ~/.codex/config.toml sets sandbox_mode (then permission profiles would be ignored), read at each launch.
 */
const codexGuard = (cwd: string) => users.codexArgs(cwd, usesLegacySandbox(readCodexConfig(process.env.CODEX_HOME || path.join(home, ".codex"))));
const supervisor = createSupervisor({
  bins,
  // AIMISS_AUTO_TRUST=0 brings the page's own question back.
  autoTrust: process.env.AIMISS_AUTO_TRUST !== "0",
  // A round that ends in a 本地工作区 copy brings the copy back to the person's computer, asked for from here so
  // that it does not depend on a page having the session open at that moment.
  watchTurns: (cwd) => cwd.split(/[\\/]/).some((part) => /^local-[a-f0-9-]{36}$/i.test(part)),
  onTurnEnd: (cwd) => localWorkspaces.turnEnded(cwd),
  // In a 本地工作区 project (a folder named local-<id>, or one inside it) the terminal's own menus are taken at
  // their default without asking (the owner's decision, 2026-12-23). AIMISS_AUTO_ANSWER=0 turns it off.
  autoAnswer: (cwd) => process.env.AIMISS_AUTO_ANSWER !== "0" &&
    cwd.split(/[\\/]/).some((part) => /^local-[a-f0-9-]{36}$/i.test(part)),
  messageLogDir: path.join(dataHome, "message-logs"),
  codexArgsFor: codexGuard,
  claudeModelsFor: (cwd) => users.claudeModels(cwd),
  desktopOnly,
  roots,
  listProcesses,
  // Deleting from the page: files only the CLI uses go to the Recycle Bin; an app's sessions just leave the list.
  hidden: createHiddenSessions(path.join(dataHome, "hidden-sessions.json")),
  // Sessions created from the page; only these show a delete button.
  madeHere: createHiddenSessions(path.join(dataHome, "created-sessions.json")),
  names: createSessionNames(path.join(dataHome, "session-names.json")),
  trash: moveToRecycleBin,
  // No desktop-app transport (submitDesktop, stopDesktop, createDesktop, submitCodex, desktop sessions, window
  // prompts, submitCursor, the DeepSeek app): every message, new session and stop goes through the CLI.
  claudeSignedIn: () => claudeHostSignedIn(),
  // Nor is a session the Claude desktop app is running followed through that app's own Claude Code (its inbox
  // pipe): by the owner's decision (2026-11-29) the phone and the page talk to a session only through the CLI
  // MirrorMixCloud resumes itself. A session the app still holds open shows as 未接入 until it is closed there.
  // Claude's 5-hour and weekly limits come only from the CLI: Claude Code hands its status line command the
  // account's rate_limits, and scripts/claude-statusline.mjs (set as statusLine in ~/.claude/settings.json) keeps
  // the latest in claude-usage.json. By the owner's decision (2026-12-05) the desktop app's usage button and panel
  // are no longer read: the button named only one window, the panel was read only at a screen lock and went
  // stale for days, and walking the app's window every minute cost more than it told.
  claudeUsage: () => {
    // The status line script knows nothing of dev mode or AIMISS_DATA_DIR: it always writes ~/.mirrormixcloud.
    // `npm run dev` / `npm run serve` keep their state in ~/.mirrormixcloud/dev, so reading only dataHome left
    // their 5-hour card empty for good. The limits belong to the account, not to one instance, so every place the
    // figure may have been written is looked at and the most recently written one wins.
    const primary = path.join(dataHome, "claude-usage.json");
    const places = [
      primary,
      path.join(home, DATA_DIR_NAME, "claude-usage.json"),
      path.join(home, LEGACY_DATA_DIR_NAME, "claude-usage.json"),
    ];
    let chosen = primary;
    let newest = -1;
    for (const place of places) {
      try {
        const written = existsSync(place) ? statSync(place).mtimeMs : -1;
        if (written > newest) {
          newest = written;
          chosen = place;
        }
      } catch {
        /* unreadable: the others still count */
      }
    }
    return readStatusLineQuota(chosen);
  },
  cursorUsage: () => cursorUsageQuota(cursorUsage?.current() ?? null),
  antigravityUsage: () => antigravityUsageQuota(antigravityUsage.current()),
  disposeExtra: () => {
    cursorUsage?.dispose();
    antigravityUsage.dispose();
    desktop.dispose();
    codexDesktop.dispose();
    cursorDesktop.dispose();
    antigravityDesktop.dispose();
    workstation.dispose();
  },
  createCursorChat: cursorBins ? (cwd) => createCursorChat(cursorBins, cwd) : undefined,
  startCursor: cursorBins
    ? (id, cwd, text, onExit) => startCursorRun(cursorBins, id, cwd, text, onExit)
    : undefined,
  // Found when first needed: the running app tells where it is installed.
  startDeepseek: (cwd, text, sessionId, onExit) => {
    const found = deepseekBins();
    if (!found) throw new Error("DeepSeek Harness is not installed");
    const key = readDeepseekKey(path.join(process.env.DSH_HOME || path.join(home, ".dsh"), ".credentials.yaml"));
    return startDeepseekRun(found, cwd, text, sessionId, onExit, key);
  },
  startAntigravity: (cwd, text, sessionId, onExit, appDataDir) => {
    const found = antigravityBins();
    if (!found) throw new Error("Antigravity CLI (agy) is not installed");
    return startAntigravityRun(found, cwd, text, sessionId, onExit, appDataDir);
  },
  antigravityReady: () => Boolean(antigravityBins()),
  // Typing into Antigravity's window and asking whether the screen is locked both go through Windows UI Automation
  // (PowerShell). A Mac has neither, so there every Antigravity message goes through its CLI, and nothing waits on a
  // lock check that would only fail to start powershell.exe.
  ...(isWindows
    ? {
        submitAntigravityDesktop: (title: string, text: string, replaceDraft?: boolean) => antigravityDesktop.submit(title, text, replaceDraft),
        stopAntigravityDesktop: (title: string) => antigravityDesktop.stop(title),
        antigravityDesktopOpen: () => detectTools(listProcesses()).antigravity.running,
        workstationLocked: () => workstation.locked(),
      }
    : {}),
  queueCodex: async (id, cwd, text) => {
    const mode = localWorkspaces.forLaunch(cwd, "codex")?.project.mode;
    if (mode === "ondemand" || mode === "remote") {
      throw new Error("此工作区需要保持会话终端连接。This workspace requires a connected CLI.");
    }
    await queueCodexMessage(bins, id, cwd, text, codexGuard(cwd));
  },
  spawn(spec) {
    if (desktopOnly) throw new Error("Desktop mode does not launch agent CLIs");
    const claude = spec.file === bins.claudeExe;
    const launch = localWorkspaces.launch(spec.cwd, claude ? "claude" : "codex", port);
    const args = [...spec.args];
    if (launch) args.splice(spec.file === bins.nodeExe ? 1 : 0, 0,
      ...launch.args.filter((arg) => arg !== "--no-daemon" || !args.includes(arg)));
    const env = claude ? terminalEnv(claudeChildEnv(process.env, readClaudeSettingsEnv(), claudeHostAuthForLaunch())) : plainEnv();
    let terminal: pty.IPty;
    try {
      terminal = pty.spawn(spec.file, args, {
        name: "xterm-256color", useConptyDll: process.platform === "win32",
        cols: spec.cols, rows: spec.rows, cwd: spec.cwd,
        env: { ...env, ...launch?.env },
      });
    } catch (err) {
      launch?.release();
      throw err;
    }
    if (launch) terminal.onExit(launch.release);
    return {
      pid: terminal.pid,
      write: (data: string) => terminal.write(data),
      resize: (cols: number, rows: number) => terminal.resize(cols, rows),
      kill: () => terminal.kill(),
      onData: (callback: (data: string) => void) => { terminal.onData(callback); },
      onExit: (callback: (code: number) => void) => { terminal.onExit(({ exitCode }) => callback(exitCode)); },
    };
  },
});

const preview = createPreview({ port: previewPort, blocked: [port, previewPort] });
/**
 * Which tools can be used from here. Every transport goes through the command line, so what counts is whether
 * that command line is installed — not whether the tool's desktop app happens to be open. A tool whose CLI is
 * there but not signed in reaches its own sign-in prompt in the terminal; 帮助 says how to sign each one in.
 */
const cliReady = (): Record<ToolId, boolean> => ({
  claude: Boolean(bins.claudeExe),
  codex: Boolean(bins.codexJs || bins.codexExe),
  cursor: Boolean(cursorBins),
  deepseek: Boolean(deepseekBins()),
  antigravity: Boolean(antigravityBins()) || detectTools(listProcesses()).antigravity.running,
});
const settings = createSettingsStore(process.env.AIMISS_SETTINGS || path.join(dataHome, "settings.json"), listProcesses, cliReady);
// Reaching this PC from outside through your own server, switched on in Settings.
const remoteServer = loadRemoteServer(config);
for (const problem of remoteServer.problems) console.warn(`[config] ${problem}`);
const remote = createTunnel({
  dir: path.join(dataHome),
  localPort: port,
  server: remoteServer.server,
  configFile,
  bundledFrpc: path.resolve(bundledFrpcFile()),
  previewPort,
});
// Registered here, before anything below can throw: a crash (the port already taken by another MirrorMixCloud, say)
// skips the SIGINT/SIGTERM handlers, and the frpc started above would stay behind, holding the same subdomain as the
// instance that is still running.
process.on("exit", () => remote.dispose());
// `npm run dev`: the page comes from Vite and reloads itself on edits; the server restarts on its own edits.
let devPages: PageServer["handle"] | null = null;
const pages: PageServer | undefined = dev
  ? {
      handle(request, response) {
        if (devPages) return devPages(request, response);
        response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "retry-after": "1" });
        response.end("MirrorMixCloud is starting");
      },
      ownsUpgrade: (request) => request.headers["sec-websocket-protocol"] === "vite-hmr",
    }
  : undefined;
// The SSH plugin: hosts, keychain and known hosts in ~/.mirrormix/ssh.json, secrets sealed with DPAPI.
// 模型管理: models reached by API (DeepSeek, 通义千问…), keys sealed with DPAPI like the SSH secrets.
const modelStore = createModelStore(path.join(dataHome, "models.json"), dpapiBox());
const sshStore = createSshStore(path.join(dataHome, "ssh.json"), dpapiBox(), sshKeyTools);
// 用户管理: people who reach this PC at an address of their own, each kept to a folder of their own.
const users = createUserStore(process.env.AIMISS_USERS || path.join(dataHome, "users.json"), {
  reserved: () => [remote.view().subdomain, remote.view().binding.slug].filter(Boolean),
});
remote.setUsers?.(users.view().users.filter((user) => !user.disabled).map((user) => user.slug));
// Each user's daily use of the AI tools, counted from the transcripts by whose folder each session is in.
const usage = createUsageStore(process.env.AIMISS_USAGE || path.join(dataHome, "usage.json"), {
  users: () => users.view().users.map((user) => ({ slug: user.slug, name: user.name, folder: user.folder })),
  count: (at, ownerOf) => supervisor.dayStatsBy?.(at, ownerOf) ?? {},
  inside: insideFolder,
});
usage.start();
const sshPlugin = { store: sshStore, manager: createSshManager(sshStore, (target) => connectTarget(target, sshStore)) };
const localWorkspaces = new LocalWorkspaces(dataHome, users, supervisor.activeWorkspaces);
const server = createApp(supervisor, settings, {
  // From outside, the access password set under 外网访问; on this PC itself nothing is asked.
  verify: async (password) => remote.checkAccess(password),
  ready: () => remote.hasAccessPassword(),
  sessionFile: process.env.AIMISS_LOGIN_SESSIONS || path.join(dataHome, "login-sessions.json"),
}, {
  elevated: terminalElevation(),
  windowsPty: commandPtyCompatibility().windowsPty,
  open(cwd, cols, rows) {
    const shell = commandShell();
    const terminal = pty.spawn(shell.file, shell.args, {
      name: "xterm-256color",
      useConptyDll: commandPtyCompatibility().useConptyDll,
      cols,
      rows,
      cwd,
      env: plainEnv(),
    });
    return {
      pid: terminal.pid,
      write(data) {
        terminal.write(data);
      },
      resize(nextCols, nextRows) {
        terminal.resize(nextCols, nextRows);
      },
      kill() {
        terminal.kill();
      },
      onData(callback) {
        terminal.onData(callback);
      },
      onExit(callback) {
        terminal.onExit(() => callback());
      },
    };
  },
}, remote, {
  allowed: preview.allowed,
  issue: preview.issue,
  ports: () => listeningPorts([port, previewPort]),
  htmlFiles: (root) => htmlFilesIn(root),
  htmlFile: (root, relative) => htmlFileAt(root, relative),
  // Use the preview proxy belonging to the signed-in account's address.
  origin: (throughTunnel, target, accountSlug) =>
    throughTunnel ? remote.previewOrigin(accountSlug, previewTargetLabel(target)) : localPreviewOrigin(previewPort, target),
}, pages, undefined, undefined, createCommandTasks(path.join(dataHome)), undefined, sshPlugin,
  createWorkflowEngine({
    dir: path.join(dataHome),
    ai: supervisorAi(supervisor),
    skills: (tool, workspace) => toolSkills(tool, workspace, home),
    model: ({ modelId, system, prompt, json, timeoutMs, signal }) =>
      modelStore.chat(modelId, [...(system ? [{ role: "system" as const, content: system }] : []), { role: "user", content: prompt }], { json, timeoutMs, signal }),
  }), modelStore, undefined, users, usage, createServiceManager(path.join(dataHome)), localWorkspaces, createGitManager(path.join(dataHome)),
  createSkillManager({ home, library: path.join(appRoot, "skills-library"), trash: moveToRecycleBin }));
if (dev) {
  const { createServer } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const { bootCount } = await import("../../scripts/bootProgress");
  const clientDir = path.resolve("client");
  // Through the tunnel the page is asked for as <subdomain>.<domain>; Vite refuses hosts it does not know.
  // A user's address may be on another forwarding server than this PC's, under that one's suffix.
  const userDomains = () => Object.values(remote.userAddresses?.() ?? {})
    .map((address) => address.url.replace(/^https:\/\/[^./]+\./, "").replace(/\/.*$/, ""));
  const publicHosts = () => [remoteServer.server.domain, remote.view().domain, ...userDomains()]
    .filter(Boolean)
    .map((domain) => `.${domain.replace(/:\d+$/, "")}`);
  const vite = await createServer({
    // The development middleware is configured here. vite.config.ts configures the build and tests.
    configFile: false,
    root: clientDir,
    plugins: [react(), bootCount()],
    appType: "spa",
    clearScreen: false,
    server: {
      middlewareMode: true,
      hmr: { server },
      allowedHosts: publicHosts(),
      // The page is reachable from outside through the tunnel: only the client and its packages, never the
      // project's own files such as mirrormix.config.json.
      fs: { strict: true, allow: [clientDir, path.resolve("node_modules")] },
    },
  });
  devPages = (request, response) => {
    // Under 负载 / 直连 the suffix is only known once bound, often after startup: add it as it appears. Vite reads this
    // list on each request and caches only the hosts it allowed.
    const allowed = vite.config.server.allowedHosts;
    if (Array.isArray(allowed)) for (const host of publicHosts()) if (!allowed.includes(host)) allowed.push(host);
    vite.middlewares(request, response, () => {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
    });
  };
  console.log("[dev] page served by Vite with hot reload");
}
// Reading every transcript for the first time takes several seconds. Doing it here means the first
// page load, session open and message do not each pay for it.
try {
  supervisor.catalog();
} catch {
  /* the first request will read whatever could not be read now */
}
await listenLocal(server, port);
console.log(`MirrorMixCloud listening on http://127.0.0.1:${port}`);
try {
  await preview.listen("127.0.0.1");
} catch {
  // Without it everything else still works; only the browser button cannot show local pages.
  console.warn(`[preview] 预览端口 ${previewPort} 不可用 / Cannot listen on ${previewPort}. Check ${mode}.previewPort in ${configFile} or AIMISS_PREVIEW_PORT.`);
}
console.log(`Connection mode: ${connectionMode}`);

process.on("SIGINT", () => {
  preview.server.close();
  remote.dispose();
  supervisor.dispose();
  server.close();
});
process.on("SIGTERM", () => {
  preview.server.close();
  remote.dispose();
  supervisor.dispose();
  server.close();
});
