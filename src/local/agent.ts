import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer } from "ws";

interface Scope { owner: string; id: string }
interface Device extends Scope { name: string; hash: string; folder: string; remote?: boolean; computer?: string }
interface Pairing extends Scope { name: string; expiresAt: number; consumed?: boolean; remote: boolean }

export interface SyncProgress {
  phase: "approval" | "declined" | "scanning" | "upload" | "download" | "done" | "conflict" | "error";
  total: number;
  uploaded: number;
  downloaded: number;
  conflicts: number;
  updated: number;
  mirror?: string;
  error?: string;
}

export interface AgentStatus {
  id: string;
  computer?: string;
  canSync?: boolean;
  sync?: SyncProgress;
  online: boolean;
  folder: string;
  running: boolean;
  exitCode: number | null;
  output: string;
  error: string;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const key = ({ owner, id }: Scope) => JSON.stringify([owner, id]);
const blockedCommand = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;

/** One outbound connection per project. A code can only propose a pairing, never read files. */
export class AgentBroker {
  private readonly file: string;
  private readonly devices = new Map<string, Device>();
  private readonly pending = new Map<string, Pairing>();
  private readonly connections = new Map<string, WebSocket>();
  private readonly statuses = new Map<string, AgentStatus>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 });
  private readonly requests = new Map<string, { socket: WebSocket; finish(result: unknown, error?: string): void }>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "agents.json");
    if (existsSync(this.file)) {
      for (const device of JSON.parse(readFileSync(this.file, "utf8")) as Device[]) {
        this.devices.set(key(device), device);
      }
    }
  }

  private save() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + ".tmp";
    writeFileSync(temp, JSON.stringify([...this.devices.values()]), { mode: 0o600 });
    renameSync(temp, this.file);
  }

  pair(owner: string, id: string, name = id, remote = false) {
    const code = randomBytes(10).toString("hex").toUpperCase();
    const expiresAt = Date.now() + 5 * 60_000;
    for (const [hash, entry] of this.pending) {
      if (entry.expiresAt <= Date.now() || key(entry) === key({ owner, id })) this.pending.delete(hash);
    }
    this.pending.set(digest(code), { owner, id, name, expiresAt, remote });
    return { code, expiresAt };
  }

  list(owner: string): AgentStatus[] {
    return [...this.devices.values()].filter((d) => d.owner === owner).map((d) => ({
      id: d.id, folder: d.folder, online: false, running: false, exitCode: null, output: "", error: "",
      computer: d.computer, ...this.statuses.get(key(d)),
    }));
  }

  revoke(owner: string, id: string) {
    const scope = key({ owner, id });
    for (const [hash, entry] of this.pending) {
      if (key(entry) === scope) this.pending.delete(hash);
    }
    this.statuses.delete(scope);
    this.connections.get(scope)?.close(4001, "revoked");
    this.connections.delete(scope);
    if (this.devices.delete(scope)) this.save();
  }

  revokeOwner(owner: string) {
    for (const entry of [...this.pending.values(), ...this.devices.values()]) {
      if (entry.owner === owner) this.revoke(owner, entry.id);
    }
  }

  private send(scope: string, message: object) {
    const socket = this.connections.get(scope);
    if (socket?.readyState !== WebSocket.OPEN) throw new Error("agent_offline");
    socket.send(JSON.stringify(message));
  }

  async request(owner: string, id: string, message: object) {
    const scope = key({ owner, id });
    const socket = this.connections.get(scope);
    if (!this.devices.get(scope)?.remote || !socket || socket.readyState !== WebSocket.OPEN) throw new Error("agent_offline");
    if ([...this.requests.values()].filter((item) => item.socket === socket).length >= 8) throw new Error("agent_busy");
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const finish = (result: unknown, error?: string) => {
        clearTimeout(timer);
        if (!this.requests.delete(requestId)) return;
        if (error) reject(new Error(error));
        else resolve(result);
      };
      const timer = setTimeout(() => {
        finish(null, "agent_timeout");
        // Cancel queued edits on this connection instead of applying them after the caller has timed out.
        socket.terminate();
      }, 55_000);
      this.requests.set(requestId, { socket, finish });
      socket.send(JSON.stringify({ ...message, type: "remote", requestId }), (err) => {
        if (err) finish(null, "agent_offline");
      });
    });
  }

  async screenshot(owner: string, id: string, port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("agent_invalid");
    const data = await this.request(owner, id, { op: "screenshot", port });
    if (typeof data !== "string" || !data.startsWith("iVBORw0KGgo")) throw new Error("agent_capture");
    return data;
  }

  command(owner: string, id: string, command: string, shell: unknown = "cmd") {
    if (typeof command !== "string" || !command.trim() || command.length > 2000 || blockedCommand.test(command)) {
      throw new Error("agent_invalid");
    }
    const scope = key({ owner, id });
    if (shell !== "cmd" && (shell !== "powershell" || !this.devices.get(scope)?.remote)) throw new Error("agent_invalid");
    const status = this.statuses.get(scope);
    if (!status?.online) throw new Error("agent_offline");
    if (status.running) throw new Error("agent_busy");
    this.send(scope, { type: "command", command, ...(shell === "powershell" && { shell }) });
    Object.assign(status, { running: true, output: "", error: "", exitCode: null });
  }

  stop(owner: string, id: string) {
    this.send(key({ owner, id }), { type: "stop" });
  }

  refreshSync(owner: string, id: string) {
    const scope = key({ owner, id });
    const status = this.statuses.get(scope);
    if (status?.online && status.canSync) this.send(scope, { type: "refreshSync" });
  }

  preview(owner: string, id: string, port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("agent_invalid");
    this.send(key({ owner, id }), { type: "preview", port });
  }

  private lookup(request: IncomingMessage) {
    const token = /^Bearer ([\w-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token) return;
    const hash = digest(token);
    return [...this.devices.values()].find((device) => device.hash === hash);
  }

  authenticate(request: IncomingMessage): Scope | undefined {
    const device = this.lookup(request);
    if (device && this.connections.get(key(device))?.readyState === WebSocket.OPEN) {
      return { owner: device.owner, id: device.id };
    }
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, valid?: (owner: string, id: string) => boolean) {
    const code = /^Pair ([0-9A-F]{20})$/.exec(request.headers.authorization ?? "")?.[1];
    const hash = digest(code ?? "");
    const proposal = this.pending.get(hash);
    const existing = this.lookup(request);
    const entry = proposal ?? existing;
    const authorized = ({ owner, id }: Scope) => {
      try { return !valid || valid(owner, id); }
      catch { return false; }
    };
    if (request.headers.origin || !entry || proposal?.consumed || (proposal && proposal.expiresAt <= Date.now()) || !authorized(entry)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    this.server.handleUpgrade(request, socket, head, (ws) => {
      if (proposal) proposal.consumed = true;
      const token = proposal ? randomBytes(32).toString("base64url") : undefined;
      const { id, owner, name } = entry;
      const scope = key(entry);
      let status: AgentStatus | undefined;
      let alive = true;
      const deadline = proposal?.expiresAt ?? Date.now() + 5 * 60_000;
      const heartbeat = setInterval(() => {
        // The native client pauses reads while the user reviews the initial folder consent.
        if (!status) {
          if (deadline <= Date.now()) ws.terminate();
          return;
        }
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 20_000);
      ws.on("pong", () => { alive = true; });
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        clearInterval(heartbeat);
        for (const request of this.requests.values()) {
          if (request.socket === ws) request.finish(null, "agent_offline");
        }
        if (this.connections.get(scope) !== ws) return;
        this.connections.delete(scope);
        if (status) {
          if (status.running) status.error = "agent_offline";
          status.online = status.running = false;
        }
      });
      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (!status) {
            const folder = msg.folder;
            const computer = entry.remote && typeof msg.computer === "string" ? msg.computer.slice(0, 64) : undefined;
            if (entry.remote && msg.mode !== "remote") return ws.terminate();
            if (deadline <= Date.now() || msg.type !== "ready" || typeof folder !== "string" || !folder || folder.length > 1024 || !authorized(entry)) {
              return ws.terminate();
            }
            if (proposal && token) {
              if (this.pending.get(hash) !== proposal) return ws.terminate();
              this.pending.delete(hash);
              this.devices.set(scope, { id, owner, name, folder, hash: digest(token), remote: entry.remote, computer });
              try {
                this.save();
              } catch {
                this.devices.delete(scope);
                this.connections.get(scope)?.terminate();
                return ws.terminate();
              }
            } else if (!existing || this.devices.get(scope) !== existing || existing.folder !== folder) {
              return ws.terminate();
            }
            this.connections.get(scope)?.close(4001, "replaced");
            this.connections.set(scope, ws);
            status = { id, folder, computer, canSync: msg.canSync === true, online: true, running: false, output: "", error: "", exitCode: null };
            this.statuses.set(scope, status);
            this.send(scope, { type: "connected" });
          } else if (this.connections.get(scope) === ws) {
            if (msg.type === "syncProgress" && status.canSync) {
              const { phase, total, uploaded, downloaded, conflicts } = msg;
              if (!["approval", "declined", "scanning", "upload", "download", "done", "conflict", "error"].includes(phase) ||
                  ![total, uploaded, downloaded, conflicts].every((n) => Number.isSafeInteger(n) && n >= 0) ||
                  uploaded + downloaded + conflicts > total) return;
              status.sync = { phase, total, uploaded, downloaded, conflicts, updated: Date.now(),
                mirror: typeof msg.mirror === "string" ? msg.mirror.slice(0, 36) : undefined,
                error: typeof msg.error === "string" ? msg.error.slice(0, 512) : undefined };
              return;
            }
            if (msg.type === "result") {
              const request = this.requests.get(msg.requestId);
              if (request?.socket === ws) {
                const error = typeof msg.error === "string" && /^(agent|local)_\w{1,32}$/.test(msg.error) ? msg.error : undefined;
                request.finish(msg.result, authorized(entry) ? error : "agent_offline");
              }
              return;
            }
            if (msg.type === "output" && status.running && typeof msg.text === "string") {
              status.output = (status.output + msg.text).slice(-32_768);
            }
            if (msg.type === "error" && typeof msg.text === "string") status.error = msg.text.slice(0, 1024);
            if (msg.type === "exit" && status.running) {
              status.running = false;
              status.exitCode = Number.isInteger(msg.code) ? msg.code : null;
              status.error = typeof msg.error === "string" ? msg.error.slice(0, 1024) : "";
            }
          }
        } catch {
          ws.terminate();
        }
      });
      ws.send(JSON.stringify({ type: "welcome", owner, id, name, token, mode: entry.remote ? "remote" : "sync" }));
    });
  }

  close() {
    this.pending.clear();
    for (const ws of this.server.clients) ws.terminate();
    this.server.close();
  }
}

// Build on the Windows host on first download. No SDK, Node, or installer needed on the user's PC.
let binary: Promise<Buffer> | undefined;
export function agentDownload(): Promise<Buffer> {
  return binary ??= compile().catch((error) => { binary = undefined; throw error; });
}

async function compile(): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "mirrormix-agent-"));
  try {
    const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
    const exe = path.join(dir, "MirrorMixAgent.exe");
    await promisify(execFile)(compiler, [
      "/nologo", "/target:winexe", "/codepage:65001", "/optimize+", "/out:" + exe,
      "/reference:System.Web.Extensions.dll,System.Net.Http.dll,System.Security.dll",
      fileURLToPath(new URL("./Agent.cs", import.meta.url)),
      fileURLToPath(new URL("./Sync.cs", import.meta.url)),
    ], { cwd: dir, windowsHide: true, timeout: 30_000 });
    return await readFile(exe);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
