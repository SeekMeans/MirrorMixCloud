import { createHash, randomBytes, randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { excluded, MAX_FILE_BYTES, validPath } from "../shared/local";
import type { Binding } from "./workspaces";
import type { AgentBroker } from "./agent";
import { LocalError, type LocalStore } from "./store";

const text = { type: "string" };
const nullable = { type: ["string", "null"] };
function tool(name: string, description: string, properties: Record<string, unknown> = {}) {
  return { name, description, inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } };
}
const browserTools = [
  tool("list_files", "List relative paths and SHA-256 hashes in the authorized project folder."),
  tool("read_file", "Read a UTF-8 file and its current SHA-256 hash.", { path: text }),
  tool("write_file", "Write UTF-8 text. Supply the last read hash as base, null for new files. A null text deletes the file.",
    { path: text, base: nullable, text: nullable }),
];
const deviceTools = [
  tool("local_status", "Check paired computer availability, sync errors, command output and exit code."),
  tool("local_command", "Request a CMD command on the paired PC, subject to approval there. Check local_status afterwards.", { command: text }),
  tool("local_stop", "Stop the command on the paired computer."),
  tool("local_preview", "Request opening localhost on the paired computer.", { port: { type: "integer" } }),
];

const remoteTools = [...browserTools, ...deviceTools,
  ...browserTools.map((item) => ({ ...item, name: "host_" + item.name,
    description: "Only for the optional MMC host copy when two-way sync is enabled. " + item.description })),
  tool("local_powershell", "Run one Windows PowerShell command on the paired PC after local approval. Poll local_status.", { command: text }),
  tool("local_screenshot", "Capture the paired PC's loopback development site in a fresh browser after local approval. Returns a PNG.",
    { port: { type: "integer" } })];

interface Rpc {
  jsonrpc: string;
  id?: string | number;
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
}

interface Pending { finish(value: unknown, error?: string): void }
const key = (binding: Binding) => binding.owner + "/" + binding.project.id;

/** Each CLI launch gets a capability for one account and project, revoked when the process exits. */
export class LocalBridge {
  private readonly grants = new Map<string, Binding>();
  private readonly browsers = new Map<string, { socket: WebSocket; pending: Map<string, Pending>; valid(): boolean }>();

  constructor(private readonly agents: AgentBroker, private readonly validate: (binding: Binding) => string[], private readonly store?: LocalStore) {}

  launch(binding: Binding, tool: "claude" | "codex", port: number) {
    const token = randomBytes(32).toString("base64url");
    this.grants.set(token, binding);
    const url = "http://127.0.0.1:" + port + "/api/local/mcp";
    const direct = binding.project.mode === "ondemand";
    const remote = binding.project.mode === "remote";
    const instruction = remote
      ? "Remote compute workspace. Use only mirrormix MCP tools: list_files/read_file/write_file for paired PC files, local_command for builds, shells and tests, local_status for output and sync progress, local_stop to stop, local_screenshot for localhost. Use relative paths. Only use host_* file tools for the optional synchronized MMC copy when requested. Never run project commands on the host. If offline, ask to reconnect the Windows Agent."
      : direct
      ? "The working folder is in the user's browser. The server directory is a placeholder. Use only mirrormix list_files, read_file and write_file for project files. If disconnected, ask the user to reconnect."
      : "The working folder is a synchronized server copy. For execution on the user's PC, use mirrormix local_status and local_command. Never substitute the server shell for a local request.";
    const args = tool === "codex" ? [
      "--no-daemon",
      ...(remote ? ["-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "mcp_servers.mirrormix.required=true"] : []),
      "-c", "mcp_servers.mirrormix.url=" + JSON.stringify(url),
      "-c", 'mcp_servers.mirrormix.bearer_token_env_var="MIRRORMIX_LOCAL_TOKEN"',
      "-c", "developer_instructions=" + JSON.stringify(instruction),
    ] : [
      ...(remote ? ["--strict-mcp-config", "--tools", ""] : []),
      "--mcp-config", JSON.stringify({ mcpServers: { mirrormix: {
        type: "http", url, headers: { Authorization: "Bearer $" + "{MIRRORMIX_LOCAL_TOKEN}" },
      } } }),
      "--append-system-prompt", instruction,
    ];
    return { args, env: { MIRRORMIX_LOCAL_TOKEN: token }, release: () => this.grants.delete(token) };
  }

  revoke(owner: string, id?: string) {
    for (const [token, binding] of this.grants) {
      if (binding.owner === owner && (!id || binding.project.id === id)) this.grants.delete(token);
    }
    for (const [name, browser] of this.browsers) {
      if (id ? name === owner + "/" + id : name.startsWith(owner + "/")) browser.socket.terminate();
    }
  }

  close() {
    this.grants.clear();
    for (const browser of this.browsers.values()) browser.socket.terminate();
  }

  connect(binding: Binding, socket: WebSocket, valid: () => boolean) {
    const name = key(binding);
    const pending = new Map<string, Pending>();
    socket.on("error", () => socket.terminate());
    if (this.browsers.get(name)?.socket.readyState === WebSocket.OPEN) return socket.close(4009, "already_connected");
    this.browsers.set(name, { socket, valid, pending });
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 20_000);
    socket.on("pong", () => { alive = true; });
    socket.on("close", () => {
      clearInterval(heartbeat);
      if (this.browsers.get(name)?.socket === socket) this.browsers.delete(name);
      for (const request of pending.values()) request.finish(null, "browser_offline");
    });
    socket.on("message", (data) => {
      try {
        const { requestId, result, error } = JSON.parse(data.toString());
        pending.get(requestId)?.finish(result, valid() ? error : "browser_offline");
      } catch { socket.terminate(); }
    });
  }

  private async request(binding: Binding, message: object) {
    const browser = this.browsers.get(key(binding));
    if (!browser || browser.socket.readyState !== WebSocket.OPEN || !browser.valid()) throw new Error("browser_offline");
    if (browser.pending.size >= 16) throw new Error("browser_busy");
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => finish(null, "browser_timeout"), 30_000);
      function finish(value: unknown, error?: string) {
        clearTimeout(timer);
        browser?.pending.delete(requestId);
        if (error) reject(new Error(error));
        else resolve(value);
      }
      browser.pending.set(requestId, { finish });
      browser.socket.send(JSON.stringify({ ...message, requestId }), (err) => {
        if (err) finish(null, "browser_offline");
      });
    });
  }

  private async call(binding: Binding, name: string, args: Record<string, unknown>, rules: string[]) {
    const { owner, project: { id, mode } } = binding;
    if (mode === "remote" && name === "local_screenshot") {
      return this.agents.screenshot(owner, id, args.port as number);
    }
    if (mode !== "ondemand" && (mode !== "remote" || name.startsWith("local_"))) {
      const status = () => this.agents.list(owner).find((device) => device.id === id) ?? { online: false, paired: false };
      if (name === "local_command") this.agents.command(owner, id, args.command as string);
      else if (mode === "remote" && name === "local_powershell") this.agents.command(owner, id, args.command as string, "powershell");
      else if (name === "local_stop") this.agents.stop(owner, id);
      else if (name === "local_preview") this.agents.preview(owner, id, args.port as number);
      else if (name !== "local_status") throw new Error("local_invalid");
      return status();
    }
    const host = mode === "remote" && name.startsWith("host_");
    if (host) name = name.slice(5);
    const request = (message: { op: string; path: string; base?: string | null; data?: string | null }) => {
      if (!host) return mode === "remote" ? this.agents.request(owner, id, message) : this.request(binding, message);
      if (!this.store) throw new Error("local_remote");
      const scope = [owner, binding.root, id] as const;
      if (message.op === "list") return this.store.manifest(...scope);
      if (message.op === "read") return this.store.read(...scope, message.path);
      return this.store.write(...scope, message.path, message.base ?? null, message.data ?? null);
    };
    if (name === "list_files") {
      const files = await request({ op: "list", path: "" }) as Record<string, string>;
      return Object.fromEntries(Object.entries(files).filter(([file]) => validPath(file) && !excluded(file, rules)));
    }
    const { path, base, text } = args;
    if (typeof path !== "string" || !validPath(path) || excluded(path, rules)) throw new Error("local_bad_path");
    if (name === "read_file") {
      const { data, hash } = await request({ op: "read", path }) as { data: string; hash: string };
      const bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_FILE_BYTES || createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("local_invalid");
      return { hash, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    }
    if (name !== "write_file" || !(base === null || typeof base === "string" && /^[a-f0-9]{64}$/.test(base)) ||
      !(text === null || typeof text === "string")) throw new Error("local_invalid");
    if (text && Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("local_too_large");
    return request({ op: "write", path, base, data: text === null ? null : Buffer.from(text).toString("base64") });
  }

  async rpc(authorization: string | undefined, input: unknown) {
    const token = /^Bearer ([\w-]{43})$/.exec(authorization ?? "")?.[1];
    const binding = token && this.grants.get(token);
    if (!binding) throw new LocalError("unauthorized", 401);
    const rules = this.validate(binding);
    const rpc = input as Rpc;
    if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string") throw new LocalError("local_invalid", 400);
    const { id, method, params } = rpc;
    if (id === undefined) return;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "mirrormix", version: "1.0.0" },
    });
    if (method === "ping") return reply({});
    if (method === "resources/list") return reply({ resources: [] });
    if (method === "resources/templates/list") return reply({ resourceTemplates: [] });
    if (method === "tools/list") return reply({ tools: binding.project.mode === "remote" ? remoteTools :
      binding.project.mode === "ondemand" ? browserTools : deviceTools });
    if (method === "tools/call") {
      try {
        const result = await this.call(binding, params?.name ?? "", params?.arguments ?? {}, rules);
        if (this.grants.get(token) !== binding) throw new Error("local_disabled");
        this.validate(binding);
        if (params?.name === "local_screenshot") return reply({ content: [{ type: "image", mimeType: "image/png", data: result }] });
        return reply({ content: [{ type: "text", text: JSON.stringify(result) }] });
      } catch (err) {
        const message = err instanceof Error && /^(browser|agent|local)_\w+$/.test(err.message) ? err.message : "local_invalid";
        return reply({ isError: true, content: [{ type: "text", text: message }] });
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  }
}
