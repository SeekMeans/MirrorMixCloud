import { execFile, spawn as nodeSpawn, spawnSync } from "node:child_process";
import { isWindows, posix } from "../process/posix";
import { decodeConsoleLog } from "../process/consoleText";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describePorts, describeTrees, readSnapshot, type TreeInfo } from "../tasks/processTree";

export type ServiceCommandMode = "command" | "script";
export type ScriptShell = "auto" | "powershell" | "cmd";
export type ServiceRunStatus = "idle" | "running" | "exited" | "failed" | "stopped";

export interface ServiceCommandDefinition {
  id: string;
  name: string;
  mode: ServiceCommandMode;
  /** Shell command line (when mode="command") or script path / inline script body (when mode="script"). */
  command: string;
  /** Interpreter preference for inline scripts when mode="script". */
  scriptShell?: ScriptShell;
  /** Optional TCP ports configured by the user to monitor (and stop/restart) for this command. */
  watchPorts?: number[];
  cwd: string;
}

export interface ManagedServiceDefinition {
  id: string;
  name: string;
  description?: string;
  /** Optional default directory pre-filled when adding startup commands to this service. */
  cwd?: string;
  commands: ServiceCommandDefinition[];
}

export interface ServiceCommandView extends ServiceCommandDefinition {
  status: ServiceRunStatus;
  pid?: number;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number | null;
  /** Listening TCP ports discovered on the running process tree. */
  ports?: number[];
  /** True if the running process tree contains this MirrorMixCloud server. */
  self?: boolean;
}

export interface ManagedServiceView extends Omit<ManagedServiceDefinition, "commands"> {
  commands: ServiceCommandView[];
}

export interface ServiceLaunchSpec {
  kind: "command" | "file";
  cwd: string;
  command?: string;
  file?: string;
  args?: string[];
}

export interface ServiceRestartJob {
  dir: string;
  commandId: string;
  label: string;
  launch: ServiceLaunchSpec;
  oldPid: number;
  oldPids: number[];
}

export class ServiceManagerError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

export interface SpawnedService {
  pid: number | undefined;
  onExit(callback: (code: number | null) => void): void;
}

export interface ServiceHost {
  spawn(launch: ServiceLaunchSpec, logFd: number, exitFile: string): SpawnedService;
  alive(pid: number): boolean;
  killTree(pid: number): Promise<void>;
  describe(roots: number[]): Promise<Map<number, TreeInfo>>;
  describePorts?(ports: number[]): Promise<Map<number, { pids: number[]; self: boolean }>>;
  handOffRestart(job: ServiceRestartJob): void;
  /**
   * When this PC last started (ms since epoch). A run recorded before then cannot still be going, whatever now holds
   * its PID: Windows hands PIDs out again after a reboot, and stopping that stranger would kill someone else's program.
   */
  bootedAt?(): number;
}

interface RunState {
  pid: number;
  /** Surviving descendant PIDs if a launcher script spawned background daemons and exited. */
  childPids?: number[];
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stopped?: boolean;
}

const runner = fileURLToPath(new URL("./serviceRunner.cjs", import.meta.url));
const restarter = fileURLToPath(new URL("./serviceRestart.cjs", import.meta.url));

const alivePid = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const windowsServiceHost: ServiceHost = {
  /**
   * The runner is started by a short-lived launcher that exits at once, so its parent is gone and it belongs to no
   * MirrorMixCloud process tree: quitting MirrorMixCloud, `taskkill /T` on it or a `tsx watch` restart leaves the
   * service running. The launcher reports the runner's PID through a file, not a pipe: a pipe handle would be
   * inherited by the runner on Windows and keep spawnSync waiting for as long as the service lives.
   */
  spawn(launch, logFd, exitFile) {
    const pidFile = `${exitFile}.pid`;
    try {
      unlinkSync(pidFile);
    } catch {
      /* none */
    }
    const payload = Buffer.from(JSON.stringify({ ...launch, exitFile, pidFile }), "utf8").toString("base64");
    spawnSync(process.execPath, [runner, "--detach", payload], {
      cwd: launch.cwd,
      windowsHide: true,
      stdio: ["ignore", "ignore", logFd],
      timeout: 15_000,
    });
    let pid: number | undefined;
    try {
      const text = readFileSync(pidFile, "utf8").trim();
      pid = /^\d+$/.test(text) ? Number(text) : undefined;
      unlinkSync(pidFile);
    } catch {
      pid = undefined;
    }
    return {
      pid,
      // Not our child any more, so no exit event: watch the PID and read the code the runner leaves behind.
      onExit(callback) {
        if (!pid) return;
        const timer = setInterval(() => {
          if (alivePid(pid!)) return;
          clearInterval(timer);
          let code: number | null = null;
          try {
            const text = readFileSync(exitFile, "utf8").trim();
            code = /^-?\d+$/.test(text) ? Number(text) : null;
          } catch {
            /* killed before it could write one */
          }
          callback(code);
        }, 1000);
        timer.unref();
      },
    };
  },
  bootedAt: () => Date.now() - os.uptime() * 1000,
  alive: alivePid,
  killTree(pid) {
    if (!isWindows) return posix.killTree(pid);
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
  },
  async describe(roots) {
    return describeTrees(await readSnapshot(), roots, process.pid);
  },
  async describePorts(ports) {
    return describePorts(await readSnapshot(), ports, process.pid);
  },
  handOffRestart(job) {
    const payload = Buffer.from(JSON.stringify(job), "utf8").toString("base64");
    nodeSpawn(process.execPath, [restarter, "--hand-off", payload], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
  },
};

const MAX_SERVICES = 100;
const MAX_COMMANDS_PER_SERVICE = 50;
const MAX_WATCH_PORTS = 20;
const LOG_TAIL = 64 * 1024;
const LOG_LIMIT = 4 * 1024 * 1024;
const SCRIPT_EXTS = new Set([".ps1", ".bat", ".cmd", ".js", ".mjs", ".cjs", ".py", ".sh"]);

function parseWatchPorts(value: unknown): number[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  let tokens: unknown[];
  if (Array.isArray(value)) {
    tokens = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    tokens = trimmed.split(/[\s,，;；]+/).filter(Boolean);
  } else {
    throw new ServiceManagerError(400, "service_cmd_ports");
  }
  const ports: number[] = [];
  for (const item of tokens) {
    const num = typeof item === "number" ? item : typeof item === "string" && /^\d+$/.test(item.trim()) ? Number(item.trim()) : NaN;
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new ServiceManagerError(400, "service_cmd_ports");
    }
    if (!ports.includes(num)) ports.push(num);
  }
  if (ports.length > MAX_WATCH_PORTS) throw new ServiceManagerError(400, "service_cmd_ports");
  return ports.length ? ports.sort((a, b) => a - b) : undefined;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return fallback;
  }
}

function validateService(value: unknown, existing?: ManagedServiceDefinition): ManagedServiceDefinition {
  if (!value || typeof value !== "object") throw new ServiceManagerError(400, "service_invalid");
  const row = value as Record<string, unknown>;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const description = typeof row.description === "string" ? row.description.trim() : "";
  const cwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
  if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) throw new ServiceManagerError(400, "service_name");
  if (description.length > 200 || /[\x00-\x1f]/.test(description)) throw new ServiceManagerError(400, "service_description");
  let resolvedCwd: string | undefined;
  if (cwd) {
    if (!path.isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd) || !isDirectory(cwd)) {
      throw new ServiceManagerError(400, "service_cwd");
    }
    resolvedCwd = path.resolve(cwd);
  }
  return {
    id: existing?.id ?? randomBytes(6).toString("hex"),
    name,
    ...(description ? { description } : {}),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    commands: existing?.commands ?? [],
  };
}

function validateCommand(value: unknown, existingId?: string): ServiceCommandDefinition {
  if (!value || typeof value !== "object") throw new ServiceManagerError(400, "service_cmd_invalid");
  const row = value as Record<string, unknown>;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const mode: ServiceCommandMode | null = row.mode === "script" ? "script" : row.mode === "command" ? "command" : null;
  const rawCommand = typeof row.command === "string" ? row.command : "";
  const command = mode === "script" ? rawCommand.trim() : rawCommand.trim();
  const cwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
  const rawShell = row.scriptShell;
  const scriptShell: ScriptShell | undefined =
    mode === "script"
      ? rawShell === "powershell" || rawShell === "cmd" || rawShell === "auto"
        ? rawShell
        : "auto"
      : undefined;
  if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) throw new ServiceManagerError(400, "service_cmd_name");
  if (!mode) throw new ServiceManagerError(400, "service_cmd_invalid");
  if (mode === "command") {
    if (!command || command.length > 4000 || /[\x00-\x1f]/.test(command)) throw new ServiceManagerError(400, "service_cmd_command");
  } else {
    if (!command || command.length > 16000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(command)) throw new ServiceManagerError(400, "service_cmd_command");
  }
  if (!cwd || !path.isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd) || !isDirectory(cwd)) {
    throw new ServiceManagerError(400, "service_cwd");
  }
  const watchPorts = parseWatchPorts(row.watchPorts);
  return {
    id: existingId ?? randomBytes(6).toString("hex"),
    name,
    mode,
    command,
    ...(scriptShell ? { scriptShell } : {}),
    ...(watchPorts ? { watchPorts } : {}),
    cwd: path.resolve(cwd),
  };
}

/** Splits a single-line script invocation into a candidate path and trailing arguments. */
function splitFirstToken(line: string): { head: string; rest: string } {
  const trimmed = line.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    if (end > 1) return { head: trimmed.slice(1, end), rest: trimmed.slice(end + 1).trim() };
  }
  const space = trimmed.search(/\s/);
  if (space < 0) return { head: trimmed, rest: "" };
  return { head: trimmed.slice(0, space), rest: trimmed.slice(space + 1).trim() };
}

function splitArgs(rest: string): string[] {
  if (!rest.trim()) return [];
  const args: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rest)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

/** Resolves a command or script definition into a concrete background launch spec. */
export function resolveLaunchSpec(cmd: ServiceCommandDefinition, scriptsDir: string, platform: NodeJS.Platform = process.platform): ServiceLaunchSpec {
  if (cmd.mode === "command") {
    return { kind: "command", cwd: cmd.cwd, command: cmd.command };
  }
  const text = cmd.command.trim();
  // Single-line script input: check if it points to an existing script file on disk (absolute or relative to cwd).
  if (!/[\r\n]/.test(text)) {
    const unquoted = text.replace(/^(['"])(.*)\1$/, "$2");
    const directPath = path.isAbsolute(unquoted) ? unquoted : path.resolve(cmd.cwd, unquoted);
    if (isFile(directPath)) {
      return { kind: "file", cwd: cmd.cwd, file: directPath, args: [] };
    }
    const { head, rest } = splitFirstToken(text);
    if (head) {
      const candidate = path.isAbsolute(head) ? head : path.resolve(cmd.cwd, head);
      const ext = path.extname(candidate).toLowerCase();
      if (SCRIPT_EXTS.has(ext) && isFile(candidate)) {
        return { kind: "file", cwd: cmd.cwd, file: candidate, args: splitArgs(rest) };
      }
    }
  }
  // Inline script body: materialize to a dedicated file in scriptsDir and run it asynchronously.
  mkdirSync(scriptsDir, { recursive: true });
  // macOS and Linux: an inline script is a shell script (.sh, run by bash in the login shell's environment). A Mac has
  // neither cmd.exe nor Windows PowerShell; PowerShell is used only when it was chosen by name (pwsh, if installed).
  if (platform !== "win32" && cmd.scriptShell !== "powershell") {
    const file = path.join(scriptsDir, `${cmd.id}.sh`);
    writeFileSync(file, `${text.replace(/\r\n/g, "\n")}\n`, "utf8");
    return { kind: "file", cwd: cmd.cwd, file, args: [] };
  }
  if (cmd.scriptShell === "cmd") {
    const file = path.join(scriptsDir, `${cmd.id}.cmd`);
    const body = /^\s*@echo\s+off/i.test(text) ? text : `@echo off\r\nchcp 65001>nul\r\n${text}`;
    writeFileSync(file, `${body.replace(/\r?\n/g, "\r\n")}\r\n`, "utf8");
    return { kind: "file", cwd: cmd.cwd, file, args: [] };
  }
  const file = path.join(scriptsDir, `${cmd.id}.ps1`);
  // UTF-8 BOM ensures Windows PowerShell 5.1 decodes non-ASCII script text and paths accurately.
  writeFileSync(file, `\uFEFF${text.replace(/\r?\n/g, "\r\n")}\r\n`, "utf8");
  return { kind: "file", cwd: cmd.cwd, file, args: [] };
}

export interface ServiceManager {
  list(): ManagedServiceView[];
  inspect(views: ManagedServiceView[]): Promise<ManagedServiceView[]>;
  createService(value: unknown): ManagedServiceView;
  updateService(serviceId: string, value: unknown): ManagedServiceView;
  removeService(serviceId: string): Promise<void>;
  addCommand(serviceId: string, value: unknown): ServiceCommandView;
  updateCommand(serviceId: string, commandId: string, value: unknown): ServiceCommandView;
  removeCommand(serviceId: string, commandId: string): Promise<void>;
  startCommand(serviceId: string, commandId: string): ServiceCommandView;
  stopCommand(serviceId: string, commandId: string): Promise<ServiceCommandView>;
  restartCommand(serviceId: string, commandId: string): Promise<ServiceCommandView>;
  startService(serviceId: string): ManagedServiceView;
  stopService(serviceId: string): Promise<ManagedServiceView>;
  restartService(serviceId: string): Promise<ManagedServiceView>;
  commandLog(serviceId: string, commandId: string): { text: string; truncated: boolean };
}

/**
 * Service manager plugin store & background runner.
 * Services group multiple async background startup commands (CLI command or script), each with its own working
 * directory, persisted PID tracking across restarts, live listening port inspection, and start/stop/restart actions.
 */
export function createServiceManager(dir: string, host: ServiceHost = windowsServiceHost): ServiceManager {
  const servicesFile = path.join(dir, "service-manager.json");
  const runsFile = path.join(dir, "service-manager-runs.json");
  const logDir = path.join(dir, "service-manager-logs");
  const scriptsDir = path.join(dir, "service-manager-scripts");

  let services = readJson<ManagedServiceDefinition[]>(servicesFile, []).filter(
    (item) => item && typeof item.id === "string" && Array.isArray(item.commands),
  );
  const runs = new Map<string, RunState>(Object.entries(readJson<Record<string, RunState>>(runsFile, {})));
  const watched = new Set<string>();

  const saveServices = () => writeJson(servicesFile, services);
  const saveRuns = () => writeJson(runsFile, Object.fromEntries(runs));
  const logFile = (cmdId: string) => path.join(logDir, `${cmdId}.log`);
  const exitFile = (cmdId: string) => path.join(logDir, `${cmdId}.exit`);
  const scriptFiles = (cmdId: string) => [path.join(scriptsDir, `${cmdId}.ps1`), path.join(scriptsDir, `${cmdId}.cmd`), path.join(scriptsDir, `${cmdId}.sh`)];

  const savedExit = (cmdId: string): number | null => {
    try {
      const text = readFileSync(exitFile(cmdId), "utf8").trim();
      return /^-?\d+$/.test(text) ? Number(text) : null;
    } catch {
      return null;
    }
  };

  const findService = (serviceId: string) => {
    const service = services.find((item) => item.id === serviceId);
    if (!service) throw new ServiceManagerError(404, "service_missing");
    return service;
  };

  const findCommand = (serviceId: string, commandId: string) => {
    const service = findService(serviceId);
    const command = service.commands.find((item) => item.id === commandId);
    if (!command) throw new ServiceManagerError(404, "service_cmd_missing");
    return { service, command };
  };

  const trackedPids = (run: RunState): number[] => {
    const all = [run.pid, ...(run.childPids ?? [])];
    return [...new Set(all.filter((pid) => Number.isInteger(pid) && pid > 0))];
  };

  /** A minute of slack, because the boot time is worked out from an uptime counter rather than read. */
  const beforeBoot = (run: RunState): boolean => {
    const booted = host.bootedAt?.();
    return booted !== undefined && Date.parse(run.startedAt) < booted - 60_000;
  };

  const anyAlive = (run: RunState): boolean => !beforeBoot(run) && trackedPids(run).some((pid) => host.alive(pid));

  const settle = (cmdId: string): RunState | undefined => {
    const run = runs.get(cmdId);
    if (run && !run.endedAt && !watched.has(cmdId) && !anyAlive(run)) {
      runs.set(cmdId, { ...run, endedAt: new Date().toISOString(), exitCode: savedExit(cmdId) });
      saveRuns();
      return runs.get(cmdId);
    }
    return run;
  };

  const commandView = (cmd: ServiceCommandDefinition): ServiceCommandView => {
    const run = settle(cmd.id);
    if (!run) return { ...cmd, status: "idle" };
    const status: ServiceRunStatus = !run.endedAt
      ? "running"
      : run.stopped
        ? "stopped"
        : run.exitCode === 0
          ? "exited"
          : "failed";
    const activePid = run.childPids?.find((pid) => host.alive(pid)) ?? run.pid;
    return {
      ...cmd,
      status,
      pid: activePid,
      startedAt: run.startedAt,
      ...(run.endedAt ? { endedAt: run.endedAt, exitCode: run.exitCode ?? null } : {}),
    };
  };

  const serviceView = (service: ManagedServiceDefinition): ManagedServiceView => ({
    id: service.id,
    name: service.name,
    ...(service.description ? { description: service.description } : {}),
    ...(service.cwd ? { cwd: service.cwd } : {}),
    commands: service.commands.map(commandView),
  });

  const isRunning = (cmdId: string): boolean => {
    const run = settle(cmdId);
    return Boolean(run && !run.endedAt);
  };

  const stopRun = async (cmdId: string, watchPorts?: number[]) => {
    // Settled first, so a run that already ended (or ended with a reboot) never sends taskkill to a reused PID.
    const run = settle(cmdId);
    if (run && !run.endedAt) {
      runs.set(cmdId, { ...run, stopped: true });
      for (const pid of trackedPids(run)) {
        await host.killTree(pid);
      }
      const after = runs.get(cmdId);
      if (after && !after.endedAt) {
        runs.set(cmdId, { ...after, stopped: true, endedAt: new Date().toISOString(), exitCode: null });
      }
      saveRuns();
    }
    if (watchPorts?.length && host.describePorts) {
      const portMap = await host.describePorts(watchPorts);
      const pidsToKill = [...new Set([...portMap.values()].flatMap((info) => info.pids))];
      for (const pid of pidsToKill) {
        await host.killTree(pid);
      }
      if (pidsToKill.length && run) {
        runs.set(cmdId, { ...run, stopped: true, endedAt: new Date().toISOString(), exitCode: null });
        saveRuns();
      }
    }
  };

  const cleanupFiles = (cmdId: string) => {
    for (const file of [logFile(cmdId), exitFile(cmdId), ...scriptFiles(cmdId)]) {
      try {
        unlinkSync(file);
      } catch {
        /* none */
      }
    }
  };

  const startOne = (cmd: ServiceCommandDefinition): ServiceCommandView => {
    if (isRunning(cmd.id)) throw new ServiceManagerError(409, "service_cmd_running");
    if (!existsSync(cmd.cwd) || !isDirectory(cmd.cwd)) throw new ServiceManagerError(409, "service_cwd");
    mkdirSync(logDir, { recursive: true });
    const file = logFile(cmd.id);
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* first run */
    }
    try {
      unlinkSync(exitFile(cmd.id));
    } catch {
      /* none */
    }
    const launch = resolveLaunchSpec(cmd, scriptsDir);
    const fd = openSync(file, size > LOG_LIMIT ? "w" : "a");
    const startedAt = new Date().toISOString();
    let child: SpawnedService;
    try {
      const label = cmd.mode === "script" ? `[script] ${cmd.name}` : cmd.command;
      writeFileSync(fd, `\n── ${startedAt}  ${label}\n`);
      child = host.spawn(launch, fd, exitFile(cmd.id));
    } finally {
      closeSync(fd);
    }
    if (!child.pid) throw new ServiceManagerError(500, "service_cmd_spawn");
    const pid = child.pid;
    runs.set(cmd.id, { pid, startedAt });
    watched.add(cmd.id);
    saveRuns();
    child.onExit((code) => {
      watched.delete(cmd.id);
      const run = runs.get(cmd.id);
      if (!run || run.pid !== pid || run.endedAt) return;
      if (run.stopped) {
        runs.set(cmd.id, { ...run, endedAt: new Date().toISOString(), exitCode: code });
        saveRuns();
        return;
      }
      // If a launcher script spawned a detached background child and exited cleanly, adopt surviving descendants so
      // status, listening ports and Stop/Restart keep tracking the running service.
      if (code === 0) {
        void host
          .describe([pid])
          .then((trees) => {
            const current = runs.get(cmd.id);
            if (!current || current.pid !== pid || current.endedAt || current.stopped) return;
            const survivors = (trees.get(pid)?.pids ?? []).filter((p) => p !== pid && host.alive(p));
            if (survivors.length > 0) {
              runs.set(cmd.id, { ...current, childPids: survivors });
              saveRuns();
              return;
            }
            runs.set(cmd.id, { ...current, endedAt: new Date().toISOString(), exitCode: code });
            saveRuns();
          })
          .catch(() => {
            const current = runs.get(cmd.id);
            if (!current || current.pid !== pid || current.endedAt) return;
            runs.set(cmd.id, { ...current, endedAt: new Date().toISOString(), exitCode: code });
            saveRuns();
          });
        return;
      }
      runs.set(cmd.id, { ...run, endedAt: new Date().toISOString(), exitCode: code });
      saveRuns();
    });
    return commandView(cmd);
  };

  return {
    list: () => services.map(serviceView),
    async inspect(views) {
      const rootList: number[] = [];
      const watchPortList: number[] = [];
      for (const service of views) {
        for (const cmd of service.commands) {
          if (cmd.watchPorts?.length) {
            for (const port of cmd.watchPorts) watchPortList.push(port);
          }
          if (cmd.status !== "running") continue;
          const run = runs.get(cmd.id);
          if (!run) continue;
          for (const pid of trackedPids(run)) rootList.push(pid);
        }
      }
      const [trees, portMap] = await Promise.all([
        rootList.length ? host.describe([...new Set(rootList)]) : Promise.resolve(new Map<number, TreeInfo>()),
        watchPortList.length && host.describePorts
          ? host.describePorts([...new Set(watchPortList)])
          : Promise.resolve(new Map<number, { pids: number[]; self: boolean }>()),
      ]);
      if (!trees.size && !portMap.size) return views;
      return views.map((service) => ({
        ...service,
        commands: service.commands.map((cmd) => {
          const activePorts = new Set<number>();
          let self = false;
          let matchedTree = false;
          if (cmd.status === "running") {
            const run = runs.get(cmd.id);
            if (run) {
              for (const pid of trackedPids(run)) {
                const info = trees.get(pid);
                if (!info) continue;
                matchedTree = true;
                for (const port of info.ports) activePorts.add(port);
                if (info.self) self = true;
              }
            }
          }
          const watchedListeningPids: number[] = [];
          for (const port of cmd.watchPorts ?? []) {
            const info = portMap.get(port);
            if (!info || info.pids.length === 0) continue;
            activePorts.add(port);
            if (info.self) self = true;
            for (const pid of info.pids) {
              if (!watchedListeningPids.includes(pid)) watchedListeningPids.push(pid);
            }
          }
          if (cmd.status === "running") {
            if (!matchedTree && !watchedListeningPids.length) return cmd;
            return { ...cmd, ports: [...activePorts].sort((a, b) => a - b), self };
          }
          // Even if the launcher script exited (or the process was started outside the tree), an active watched port
          // means the service is up and listening right now.
          if (watchedListeningPids.length > 0) {
            return {
              ...cmd,
              status: "running" as const,
              pid: watchedListeningPids[0],
              ports: [...activePorts].sort((a, b) => a - b),
              self,
            };
          }
          return cmd;
        }),
      }));
    },
    createService(value) {
      if (services.length >= MAX_SERVICES) throw new ServiceManagerError(400, "service_limit");
      const service = validateService(value);
      services = [...services, service];
      saveServices();
      return serviceView(service);
    },
    updateService(serviceId, value) {
      const existing = findService(serviceId);
      const updated = validateService(value, existing);
      services = services.map((item) => (item.id === serviceId ? updated : item));
      saveServices();
      return serviceView(updated);
    },
    async removeService(serviceId) {
      const service = findService(serviceId);
      for (const cmd of service.commands) {
        await stopRun(cmd.id, cmd.watchPorts);
        runs.delete(cmd.id);
        watched.delete(cmd.id);
        cleanupFiles(cmd.id);
      }
      services = services.filter((item) => item.id !== serviceId);
      saveServices();
      saveRuns();
    },
    addCommand(serviceId, value) {
      const service = findService(serviceId);
      if (service.commands.length >= MAX_COMMANDS_PER_SERVICE) throw new ServiceManagerError(400, "service_cmd_limit");
      const cmd = validateCommand(value);
      const updated: ManagedServiceDefinition = { ...service, commands: [...service.commands, cmd] };
      services = services.map((item) => (item.id === serviceId ? updated : item));
      saveServices();
      return commandView(cmd);
    },
    updateCommand(serviceId, commandId, value) {
      const { service } = findCommand(serviceId, commandId);
      if (isRunning(commandId)) throw new ServiceManagerError(409, "service_cmd_running");
      const cmd = validateCommand(value, commandId);
      const updated: ManagedServiceDefinition = {
        ...service,
        commands: service.commands.map((item) => (item.id === commandId ? cmd : item)),
      };
      services = services.map((item) => (item.id === serviceId ? updated : item));
      saveServices();
      return commandView(cmd);
    },
    async removeCommand(serviceId, commandId) {
      const { service, command } = findCommand(serviceId, commandId);
      await stopRun(commandId, command.watchPorts);
      runs.delete(commandId);
      watched.delete(commandId);
      cleanupFiles(commandId);
      const updated: ManagedServiceDefinition = {
        ...service,
        commands: service.commands.filter((item) => item.id !== commandId),
      };
      services = services.map((item) => (item.id === serviceId ? updated : item));
      saveServices();
      saveRuns();
    },
    startCommand(serviceId, commandId) {
      const { command } = findCommand(serviceId, commandId);
      return startOne(command);
    },
    async stopCommand(serviceId, commandId) {
      const { command } = findCommand(serviceId, commandId);
      await stopRun(commandId, command.watchPorts);
      return commandView(command);
    },
    async restartCommand(serviceId, commandId) {
      const { command } = findCommand(serviceId, commandId);
      const run = settle(commandId);
      const runPids = run && !run.endedAt ? trackedPids(run) : [];
      const [trees, portMap] = await Promise.all([
        runPids.length ? host.describe(runPids) : Promise.resolve(new Map<number, TreeInfo>()),
        command.watchPorts?.length && host.describePorts
          ? host.describePorts(command.watchPorts)
          : Promise.resolve(new Map<number, { pids: number[]; self: boolean }>()),
      ]);
      const portPids = [...new Set([...portMap.values()].flatMap((info) => info.pids))];
      const allPids = [...new Set([...runPids, ...portPids])];
      if (!allPids.length) return startOne(command);
      const self = runPids.some((pid) => trees.get(pid)?.self) || [...portMap.values()].some((info) => info.self);
      if (self) {
        if (!existsSync(command.cwd) || !isDirectory(command.cwd)) throw new ServiceManagerError(409, "service_cwd");
        const launch = resolveLaunchSpec(command, scriptsDir);
        const label = command.mode === "script" ? `[script] ${command.name}` : command.command;
        host.handOffRestart({ dir, commandId, label, launch, oldPid: allPids[0], oldPids: allPids });
        const ports = [
          ...new Set([
            ...runPids.flatMap((pid) => trees.get(pid)?.ports ?? []),
            ...[...portMap.entries()].filter(([, info]) => info.pids.length > 0).map(([port]) => port),
          ]),
        ].sort((a, b) => a - b);
        return { ...commandView(command), status: "running", pid: allPids[0], ports, self: true };
      }
      await stopRun(commandId, command.watchPorts);
      return startOne(command);
    },
    startService(serviceId) {
      const service = findService(serviceId);
      for (const cmd of service.commands) {
        if (!isRunning(cmd.id)) startOne(cmd);
      }
      return serviceView(service);
    },
    async stopService(serviceId) {
      const service = findService(serviceId);
      for (const cmd of service.commands) {
        await stopRun(cmd.id, cmd.watchPorts);
      }
      return serviceView(service);
    },
    async restartService(serviceId) {
      const service = findService(serviceId);
      for (const cmd of service.commands) {
        await this.restartCommand(serviceId, cmd.id);
      }
      return serviceView(service);
    },
    commandLog(serviceId, commandId) {
      findCommand(serviceId, commandId);
      let fd: number;
      try {
        fd = openSync(logFile(commandId), "r");
      } catch {
        return { text: "", truncated: false };
      }
      try {
        const size = fstatSync(fd).size;
        const length = Math.min(size, LOG_TAIL);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        return { text: decodeConsoleLog(buffer, undefined, size > length), truncated: size > length };
      } finally {
        closeSync(fd);
      }
    },
  };
}
