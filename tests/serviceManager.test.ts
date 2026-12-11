import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSupervisor } from "../src/process/supervisor";
import { createApp, listenLocal, memberRefused } from "../src/server/app";
import {
  createServiceManager,
  resolveLaunchSpec,
  type ServiceHost,
  type ServiceLaunchSpec,
  type ServiceRestartJob,
} from "../src/services/serviceManager";
import { createSettingsStore } from "../src/settings/toolSettings";
import { describePorts, describeTrees } from "../src/tasks/processTree";

interface FakeProcess {
  pid: number;
  launch: ServiceLaunchSpec;
  alive: boolean;
  exitCallbacks: Array<(code: number | null) => void>;
  ports: number[];
  self: boolean;
  descendants?: number[];
}

function createFakeHost() {
  let nextPid = 5000;
  const procs = new Map<number, FakeProcess>();
  const handOffs: ServiceRestartJob[] = [];
  const host: ServiceHost = {
    spawn(launch, logFd) {
      const pid = nextPid++;
      const proc: FakeProcess = { pid, launch, alive: true, exitCallbacks: [], ports: [], self: false };
      procs.set(pid, proc);
      writeFileSync(logFd, `started ${launch.kind}:${launch.command ?? launch.file}\n`);
      return {
        pid,
        onExit(callback) {
          proc.exitCallbacks.push(callback);
        },
      };
    },
    alive(pid) {
      return procs.get(pid)?.alive ?? false;
    },
    async killTree(pid) {
      const proc = procs.get(pid);
      if (!proc || !proc.alive) return;
      proc.alive = false;
      for (const cb of proc.exitCallbacks) cb(null);
    },
    async describe(roots) {
      const result = new Map<number, { ports: number[]; self: boolean; pids?: number[] }>();
      for (const root of roots) {
        const proc = procs.get(root);
        if (!proc) continue;
        const pids = [...(proc.alive ? [root] : []), ...(proc.descendants ?? []).filter((p) => procs.get(p)?.alive)];
        result.set(root, { ports: proc.ports, self: proc.self, pids });
      }
      return result;
    },
    async describePorts(ports) {
      const result = new Map<number, { pids: number[]; self: boolean }>();
      for (const port of ports) {
        const pids: number[] = [];
        let self = false;
        for (const proc of procs.values()) {
          if (!proc.alive || !proc.ports.includes(port)) continue;
          pids.push(proc.pid);
          if (proc.self) self = true;
        }
        result.set(port, { pids, self });
      }
      return result;
    },
    handOffRestart(job) {
      handOffs.push(job);
    },
  };
  return { host, procs, handOffs };
}

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("service manager store and runner", () => {
  it("creates services with multiple CLI and script startup commands, tracks ports, status, stop and restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-svc-"));
    const cwd = path.join(dir, "app");
    mkdirSync(cwd, { recursive: true });
    const scriptPath = path.join(cwd, "start.ps1");
    writeFileSync(scriptPath, "Write-Host 'booting'\n", "utf8");

    const { host, procs } = createFakeHost();
    const manager = createServiceManager(dir, host);

    const svc = manager.createService({ name: "核心服务", description: "API 与 Worker", cwd });
    expect(svc.name).toBe("核心服务");
    expect(svc.commands).toEqual([]);

    const apiCmd = manager.addCommand(svc.id, {
      name: "API 服务",
      mode: "command",
      command: "npm run dev",
      cwd,
    });
    const scriptFileCmd = manager.addCommand(svc.id, {
      name: "脚本文件启动",
      mode: "script",
      command: "start.ps1 --port 8080",
      cwd,
    });
    const inlineScriptCmd = manager.addCommand(svc.id, {
      name: "内联脚本启动",
      mode: "script",
      command: "$env:PORT=9000\nnode worker.js",
      scriptShell: "powershell",
      cwd,
    });

    // Resolve checks for script file vs inline script
    const scriptsDir = path.join(dir, "service-manager-scripts");
    expect(resolveLaunchSpec(scriptFileCmd, scriptsDir)).toEqual({
      kind: "file",
      cwd,
      file: scriptPath,
      args: ["--port", "8080"],
    });
    const inlineSpec = resolveLaunchSpec(inlineScriptCmd, scriptsDir);
    expect(inlineSpec.kind).toBe("file");
    expect(inlineSpec.file?.endsWith(".ps1")).toBe(true);
    expect(readFileSync(inlineSpec.file!, "utf8").startsWith("\uFEFF")).toBe(true);

    // Start command asynchronously and inspect listening ports
    const started = manager.startCommand(svc.id, apiCmd.id);
    expect(started.status).toBe("running");
    expect(started.pid).toBeDefined();
    procs.get(started.pid!)!.ports = [3000, 3001];

    const inspected = await manager.inspect(manager.list());
    const liveApi = inspected[0]!.commands.find((c) => c.id === apiCmd.id)!;
    expect(liveApi.status).toBe("running");
    expect(liveApi.ports).toEqual([3000, 3001]);

    // Cannot edit while running
    expect(() => manager.updateCommand(svc.id, apiCmd.id, { name: "API 2", mode: "command", command: "npm start", cwd })).toThrow("service_cmd_running");

    // Restart replaces the PID cleanly
    const restarted = await manager.restartCommand(svc.id, apiCmd.id);
    expect(restarted.status).toBe("running");
    expect(restarted.pid).not.toBe(started.pid);
    expect(procs.get(started.pid!)?.alive).toBe(false);

    // Stop marks status stopped
    const stopped = await manager.stopCommand(svc.id, apiCmd.id);
    expect(stopped.status).toBe("stopped");

    // Service-level start all / stop all
    const allStarted = manager.startService(svc.id);
    expect(allStarted.commands.every((c) => c.status === "running")).toBe(true);
    const allStopped = await manager.stopService(svc.id);
    expect(allStopped.commands.every((c) => c.status === "stopped")).toBe(true);

    // Log output is readable
    expect(manager.commandLog(svc.id, apiCmd.id).text).toContain("npm run dev");
  });

  it("treats a run from before the last reboot as ended and never kills whatever reuses its PID", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-svc-boot-"));
    const cwd = path.join(dir, "work");
    mkdirSync(cwd, { recursive: true });
    const { host, procs } = createFakeHost();
    const first = createServiceManager(dir, host);
    const svc = first.createService({ name: "开机前的服务" });
    const cmd = first.addCommand(svc.id, { name: "dev", mode: "command", command: "npm run dev", cwd });
    const started = first.startCommand(svc.id, cmd.id);
    expect(started.status).toBe("running");

    // The PC restarted after that run began; the PID it had now belongs to some other program.
    const rebooted: typeof host = { ...host, bootedAt: () => Date.now() + 120_000 };
    const after = createServiceManager(dir, rebooted);
    expect(after.list()[0]!.commands[0]!.status).not.toBe("running");
    await after.stopCommand(svc.id, cmd.id);
    expect(procs.get(started.pid!)?.alive).toBe(true);
  });

  it("adopts surviving descendant processes when a launcher script exits cleanly", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-svc-desc-"));
    const cwd = path.join(dir, "work");
    mkdirSync(cwd, { recursive: true });
    const { host, procs } = createFakeHost();
    const manager = createServiceManager(dir, host);

    const svc = manager.createService({ name: "脚本守护服务" });
    const cmd = manager.addCommand(svc.id, {
      name: "后台脚本",
      mode: "script",
      command: "Start-Process node server.js",
      cwd,
    });

    const started = manager.startCommand(svc.id, cmd.id);
    const launcher = procs.get(started.pid!)!;
    // Simulate a detached child spawned by the script that stays alive and listens on port 8088.
    const daemonPid = 9999;
    procs.set(daemonPid, {
      pid: daemonPid,
      launch: launcher.launch,
      alive: true,
      exitCallbacks: [],
      ports: [8088],
      self: false,
    });
    launcher.descendants = [daemonPid];
    launcher.alive = false;
    for (const cb of launcher.exitCallbacks) cb(0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const [inspected] = await manager.inspect(manager.list());
    const live = inspected!.commands[0]!;
    expect(live.status).toBe("running");
    expect(live.pid).toBe(daemonPid);
    expect(live.ports).toEqual([8088]);

    // Stopping kills the adopted daemon too
    const stopped = await manager.stopCommand(svc.id, cmd.id);
    expect(stopped.status).toBe("stopped");
    expect(procs.get(daemonPid)?.alive).toBe(false);
  });

  it("validates directories, registers services plugin, and exposes owner-only HTTP endpoints", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-svc-http-"));
    const cwd = path.join(dir, "proj");
    mkdirSync(cwd, { recursive: true });

    // Plugin registration in settings store
    const settings = createSettingsStore(path.join(dir, "settings.json"), () => []);
    expect(settings.setPlugins({ installed: ["services", "commands"] })).toEqual(["services", "commands"]);
    expect(memberRefused("GET", "/api/service-manager")).toBe(403);

    // describeTrees includes live PIDs
    const trees = describeTrees(
      { processes: [{ pid: 10, parentPid: 1 }, { pid: 11, parentPid: 10 }], listeners: [{ port: 4000, pid: 11 }] },
      [10],
      999,
    );
    expect(trees.get(10)).toEqual({ ports: [4000], self: false, pids: [10, 11] });

    const { host, procs } = createFakeHost();
    const serviceManager = createServiceManager(dir, host);
    const supervisor = createSupervisor({
      bins: { claudeExe: "", nodeExe: "", codexJs: "" },
      roots: { claudeProjectsDir: path.join(dir, "c"), codexSessionsDir: path.join(dir, "x") },
      listProcesses: () => [],
      spawn: () => {
        throw new Error("not used");
      },
    });
    const server = createApp(
      supervisor,
      settings,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      serviceManager,
    );
    await listenLocal(server, 0);
    servers.push({
      close: () =>
        new Promise((resolve) => {
          supervisor.dispose();
          server.close(() => resolve());
        }),
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Reject missing folder
    const badRes = await fetch(`${base}/api/service-manager`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "坏目录", cwd: "Z:\\not-a-real-folder" }),
    });
    expect(badRes.status).toBe(400);
    expect((await badRes.json()).error).toBe("service_cwd");

    // Create service + command via HTTP
    const svc = await (
      await fetch(`${base}/api/service-manager`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Web 服务", cwd }),
      })
    ).json();
    const cmd = await (
      await fetch(`${base}/api/service-manager/${svc.id}/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Vite", mode: "command", command: "npm run dev", cwd }),
      })
    ).json();

    const started = await (await fetch(`${base}/api/service-manager/${svc.id}/commands/${cmd.id}/start`, { method: "POST" })).json();
    expect(started.status).toBe("running");
    procs.get(started.pid)!.ports = [5173];

    const list = await (await fetch(`${base}/api/service-manager`)).json();
    expect(list.services[0].commands[0].ports).toEqual([5173]);

    const log = await (await fetch(`${base}/api/service-manager/${svc.id}/commands/${cmd.id}/log`)).json();
    expect(log.text).toContain("npm run dev");

    const stopped = await (await fetch(`${base}/api/service-manager/${svc.id}/commands/${cmd.id}/stop`, { method: "POST" })).json();
    expect(stopped.status).toBe("stopped");

    const delRes = await fetch(`${base}/api/service-manager/${svc.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
  });

  it("monitors configured watchPorts even for detached processes and stops/restarts them by port", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-svc-ports-"));
    const cwd = path.join(dir, "work");
    mkdirSync(cwd, { recursive: true });
    const { host, procs } = createFakeHost();
    const manager = createServiceManager(dir, host);

    const svc = manager.createService({ name: "外部端口监控" });
    // Reject invalid port input
    expect(() =>
      manager.addCommand(svc.id, { name: "坏端口", mode: "command", command: "node app.js", watchPorts: [70000], cwd }),
    ).toThrow("service_cmd_ports");

    const cmd = manager.addCommand(svc.id, {
      name: "后端端口服务",
      mode: "script",
      command: "start.bat",
      watchPorts: [8080, 3000, 8080],
      cwd,
    });
    expect(cmd.watchPorts).toEqual([3000, 8080]);

    // Simulate an independent daemon already listening on port 8080 (not tracked via run.pid).
    const externalPid = 7777;
    procs.set(externalPid, {
      pid: externalPid,
      launch: { kind: "command", cwd, command: "external" },
      alive: true,
      exitCallbacks: [],
      ports: [8080],
      self: false,
    });

    const [inspected] = await manager.inspect(manager.list());
    const live = inspected!.commands[0]!;
    expect(live.status).toBe("running");
    expect(live.pid).toBe(externalPid);
    expect(live.ports).toEqual([8080]);

    // Stopping kills the watched-port listener even though no tracked run existed
    await manager.stopCommand(svc.id, cmd.id);
    expect(procs.get(externalPid)?.alive).toBe(false);

    // describePorts helper directly on snapshot
    const portInfo = describePorts(
      { processes: [{ pid: 20, parentPid: 1 }, { pid: 21, parentPid: 20 }], listeners: [{ port: 3000, pid: 21 }] },
      [3000, 9000],
      21,
    );
    expect(portInfo.get(3000)).toEqual({ pids: [21], self: true });
    expect(portInfo.get(9000)).toEqual({ pids: [], self: false });
  });
});
