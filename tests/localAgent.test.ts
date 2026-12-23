import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { AgentBroker, agentDownload } from "../src/local/agent";
import { LocalStore } from "../src/local/store";
import { LocalBridge } from "../src/local/bridge";
import { LocalWorkspaces } from "../src/local/workspaces";
import { createUserStore } from "../src/users/userStore";

let dir: string, origin: string, root: string;
let broker: AgentBroker, server: Server, store: LocalStore;
let permitted: boolean;
let local: LocalWorkspaces;
const owner = "alice:1";
const auth = (token: string) => ({ headers: { authorization: "Bearer " + token } }) as IncomingMessage;
const message = async (ws: WebSocket) => JSON.parse((await once(ws, "message"))[0].toString());

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mirror-agent-"));
  root = path.join(dir, "cloud");
  local = new LocalWorkspaces(dir, createUserStore(path.join(dir, "users.json")));
  broker = local.agents;
  store = local.store;
  store.settings(owner, root, { enabled: true, exclude: ["*.log"] });
  server = createServer(async (request, response) => {
    if (request.url === "/") return response.writeHead(200, { "content-type": "text/html" }).end("<h1>MMC test page</h1>");
    const scope = broker.authenticate(request);
    if (!scope || scope.owner !== owner) return response.writeHead(401).end();
    const url = new URL(request.url!, origin);
    try {
      const result = await local.route(request, url, { owner, root }, async () => {
        let body = "";
        for await (const chunk of request) body += chunk;
        return JSON.parse(body);
      });
      response.writeHead(200).end(JSON.stringify(result));
    } catch (e) {
      response.writeHead((e as any).status ?? 500).end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  permitted = true;
  server.on("upgrade", (req, socket, head) => broker.upgrade(req, socket, head, (user) => permitted && user === owner));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterEach(async () => {
  if (broker !== local.agents) broker.close();
  local.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function connect(authorization: string, browser = false) {
  return new WebSocket(origin.replace("http", "ws") + "/api/local/agent/ws", {
    headers: { authorization, ...(browser ? { origin } : {}) },
  });
}

async function denied(authorization: string, browser = false) {
  const ws = connect(authorization, browser);
  expect((await once(ws, "error"))[0].message).toContain("401");
}

async function ready(ws: WebSocket) {
  ws.send(JSON.stringify({ type: "ready", folder: "C:\\demo" }));
  expect(await message(ws)).toEqual({ type: "connected" });
}

describe("Windows agent", () => {
  it("checks account validity both before upgrading and after local approval", async () => {
    const { code } = broker.pair(owner, "demo");
    permitted = false;
    await denied("Pair " + code);
    permitted = true;
    const ws = connect("Pair " + code);
    const { token } = await message(ws);
    permitted = false;
    ws.send(JSON.stringify({ type: "ready", folder: "C:\\demo" }));
    await once(ws, "close");
    expect(broker.list(owner)).toEqual([]);
    expect(broker.authenticate(auth(token))).toBeUndefined();
  });

  it("consumes codes once, rejects expired and revoked proposals, and requires local acceptance", async () => {
    const stale = broker.pair(owner, "a");
    const clock = vi.spyOn(Date, "now").mockReturnValue(stale.expiresAt);
    try { await denied("Pair " + stale.code); } finally { clock.mockRestore(); }
    const { code } = broker.pair(owner, "a");
    await denied("Pair " + code, true);
    const ws = connect("Pair " + code);
    const { token } = await message(ws);
    await denied("Pair " + code);
    expect(broker.list(owner)).toEqual([]);
    expect(broker.authenticate(auth(token))).toBeUndefined();
    broker.revokeOwner(owner);
    ws.send(JSON.stringify({ type: "ready", folder: "C:\\demo" }));
    await once(ws, "close");
    await denied("Bearer " + token);
  });

  it("scopes commands and credentials to a project across restart, disconnect and revocation", async () => {
    const { code } = broker.pair(owner, "a", "demo");
    const ws = connect("Pair " + code);
    const { token } = await message(ws);
    await ready(ws);
    expect(broker.authenticate(auth(token))).toEqual({ owner, id: "a" });
    expect(readFileSync(path.join(dir, "agents.json"), "utf8")).not.toContain(token);
    expect(broker.list("bob")).toEqual([]);
    expect(() => broker.command("bob", "a", "echo test")).toThrow("agent_offline");
    expect(() => broker.command(owner, "b", "echo test")).toThrow("agent_offline");
    expect(() => broker.command(owner, "a", "test\nsecond")).toThrow("agent_invalid");
    expect(() => broker.preview(owner, "a", 65536)).toThrow("agent_invalid");
    broker.preview(owner, "a", 8080);
    expect(await message(ws)).toEqual({ type: "preview", port: 8080 });
    broker.command(owner, "a", "echo first");
    expect(await message(ws)).toEqual({ type: "command", command: "echo first" });
    expect(() => broker.command(owner, "a", "echo next")).toThrow("agent_busy");
    broker.stop(owner, "a");
    expect(await message(ws)).toEqual({ type: "stop" });
    ws.close();
    await once(ws, "close");
    await vi.waitFor(() => expect(broker.list(owner)[0]).toMatchObject({ online: false, running: false }));
    expect(broker.authenticate(auth(token))).toBeUndefined();
    broker.close();
    broker = new AgentBroker(dir);
    const resumed = connect("Bearer " + token);
    expect(await message(resumed)).toMatchObject({ id: "a", name: "demo" });
    await ready(resumed);
    broker.revoke(owner, "a");
    await once(resumed, "close");
    expect(broker.list(owner)).toEqual([]);
    await denied("Bearer " + token);
  });

  function compileFixture() {
    const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
    const exe = path.join(dir, "fixture.exe");
    execFileSync(compiler, [
      "/nologo", "/codepage:65001", "/out:" + exe, "/main:AgentFixture",
      "/reference:System.Web.Extensions.dll,System.Net.Http.dll,System.Security.dll",
      path.resolve("src/local/Agent.cs"), path.resolve("src/local/Sync.cs"), path.resolve("src/local/Term.cs"), path.resolve("tests/fixtures/AgentFixture.cs"),
    ], { windowsHide: true });
    return exe;
  }

  it("requires a remote-capable Agent and drops pending requests on disconnect", async () => {
    const first = connect("Pair " + broker.pair(owner, "x", "Remote", true).code);
    expect(await message(first)).toMatchObject({ mode: "remote" });
    first.send(JSON.stringify({ type: "ready", folder: "C:\\demo" }));
    await once(first, "close");
    expect(broker.list(owner)).toEqual([]);
    const ws = connect("Pair " + broker.pair(owner, "x", "Remote", true).code);
    await message(ws);
    ws.send(JSON.stringify({ type: "ready", mode: "remote", folder: "C:\\demo" }));
    await message(ws);
    await expect(broker.request("bob", "x", { op: "list" })).rejects.toThrow("agent_offline");
    const result = expect(broker.request(owner, "x", { op: "list" })).rejects.toThrow("agent_offline");
    expect(await message(ws)).toMatchObject({ op: "list", type: "remote" });
    broker.revoke(owner, "x");
    await result;
  });

  it("relays an interactive terminal between a page and the paired computer", async () => {
    const { EventEmitter } = await import("node:events");
    const page = () => {
      const got: Buffer[] = [];
      const fake = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN, got, closed: 0,
        send: (chunk: Buffer) => { got.push(chunk); },
        close(code: number) { fake.closed = code; fake.emit("close"); },
        terminate() { fake.emit("close"); },
      });
      return fake;
    };
    const text = (item: { got: Buffer[] }) => Buffer.concat(item.got).toString();

    // Nothing connected, or a client too old to do it: the page is told at once.
    const early = page();
    broker.terminal(owner, "t", early as unknown as WebSocket);
    expect(early.closed).toBe(4404);
    const old = connect("Pair " + broker.pair(owner, "old").code);
    await message(old);
    await ready(old);
    const refused = page();
    broker.terminal(owner, "old", refused as unknown as WebSocket);
    expect(refused.closed).toBe(4404);

    const ws = connect("Pair " + broker.pair(owner, "t").code);
    await message(ws);
    ws.send(JSON.stringify({ type: "ready", folder: "C:\\demo", term: true }));
    expect(await message(ws)).toEqual({ type: "connected" });
    expect(broker.list(owner).find((d) => d.id === "t")).toMatchObject({ term: true, online: true });

    const first = page();
    broker.terminal(owner, "t", first as unknown as WebSocket, { cols: 100, rows: 40, shell: "powershell" });
    expect(await message(ws)).toEqual({ type: "term", op: "open", cols: 100, rows: 40, shell: "powershell" });
    first.emit("message", Buffer.from("dir 目录\r"), false);
    expect(await message(ws)).toEqual({ type: "term", op: "input", data: Buffer.from("dir 目录\r").toString("base64") });
    first.emit("message", Buffer.from('{"type":"resize","cols":80,"rows":24}'), false);
    expect(await message(ws)).toEqual({ type: "term", op: "resize", cols: 80, rows: 24 });
    ws.send(JSON.stringify({ type: "term", kind: "data", data: Buffer.from("C:\\demo> 好").toString("base64") }));
    await vi.waitFor(() => expect(text(first)).toBe("C:\\demo> 好"));

    // A second page, or the first one back after a dropped link, is given what was printed so far.
    const second = page();
    broker.terminal(owner, "t", second as unknown as WebSocket);
    expect(text(second)).toBe("C:\\demo> 好");

    // The shell exits; the next key from a page starts a new one.
    ws.send(JSON.stringify({ type: "term", kind: "exit", code: 0 }));
    await vi.waitFor(() => expect(text(first)).toContain("[exit 0]"));
    first.emit("message", Buffer.from("x"), false);
    expect(await message(ws)).toMatchObject({ type: "term", op: "open", shell: "powershell" });
    broker.closeTerminal(owner, "t");
    expect(await message(ws)).toEqual({ type: "term", op: "close" });

    // The computer goes away: its pages are told, to attach again when it is back.
    ws.close();
    await vi.waitFor(() => expect(first.closed).toBe(4404));
    expect(second.closed).toBe(4404);
  });

  it.runIf(process.platform === "win32")("runs native remote tools and syncs both ways only after mirror approval", async () => {
    const exe = compileFixture();
    store.settings(owner, root, { mode: "remote" });
    const project = store.create(owner, root, "Remote");
    const client = path.join(dir, "client");
    mkdirSync(client);
    writeFileSync(path.join(client, "example.txt"), "from-PC");
    writeFileSync(path.join(client, ".env"), "hidden");
    writeFileSync(path.join(client, "private.log"), "excluded");
    const bridge = new LocalBridge(broker, () => ["*.log"], store);
    const launch = bridge.launch({ owner, root, project }, "codex", 1234);
    expect(launch.args).toContain("features.shell_tool=false");
    const bearer = "Bearer " + launch.env.MIRRORMIX_LOCAL_TOKEN;
    const tool = async (name: string, args = {}) => {
      const reply = await bridge.rpc(bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
      const [item] = reply.result.content;
      if (reply.result.isError) throw new Error(item.text);
      return item.type === "image" ? item.data : JSON.parse(item.text);
    };
    const { code } = broker.pair(owner, project.id, project.name, true);
    const child = spawn(exe, [origin, client, dir, code], { windowsHide: true });
    const done = once(child, "close");
    let log = "";
    child.stdout.on("data", (data) => { log += data; });
    child.stderr.on("data", (data) => { log += data; });
    try {
      await vi.waitFor(() => expect(broker.list(owner)[0]?.online).toBe(true), { timeout: 5000 });
      await expect(store.manifest(owner, root, project.id)).rejects.toThrow("local_remote");
      const files = await tool("list_files");
      expect(Object.keys(files)).toEqual(["example.txt"]);
      await expect(tool("read_file", { path: ".env" })).rejects.toThrow("local_bad_path");
      await expect(tool("read_file", { path: "../other" })).rejects.toThrow("local_bad_path");
      expect(await tool("read_file", { path: "example.txt" })).toEqual({ text: "from-PC", hash: files["example.txt"] });
      const args = { path: "example.txt", base: files["example.txt"], text: "remote-output" };
      await tool("write_file", args);
      await expect(tool("write_file", args)).rejects.toThrow("local_conflict");
      await tool("local_command", { command: "type example.txt" });
      await vi.waitFor(() => expect(broker.list(owner)[0]).toMatchObject({ exitCode: 0, output: "remote-output" }), { timeout: 4000 });
      expect(broker.list(owner)[0].computer).toBeTruthy();
      await tool("local_powershell", { command: 'Get-Content "example.txt"' });
      await vi.waitFor(() => expect(broker.list(owner)[0]).toMatchObject({ exitCode: 0, output: expect.stringContaining("remote-output") }), { timeout: 5000 });
      const big = { path: "sub/big.txt", base: null, text: "中".repeat(60000) };
      const next = await tool("write_file", big);
      expect((await tool("read_file", { path: big.path })).text).toBe(big.text);
      await tool("write_file", { path: big.path, base: next.hash, text: null });
      expect(existsSync(path.join(client, big.path))).toBe(false);
      const browser = ["ProgramFiles", "ProgramFiles(x86)"].some((key) => ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]
        .some((file) => existsSync(path.join(process.env[key] ?? "", file))));
      if (browser) {
        const png = await tool("local_screenshot", { port: (server.address() as AddressInfo).port });
        expect(Buffer.from(png, "base64").readUInt32BE(16)).toBe(1440);
      }
      expect(existsSync(path.join(project.path, "example.txt"))).toBe(false);
      await expect(tool("host_list_files")).rejects.toThrow("local_remote");
      const toggle = async (enabled: boolean) => {
        const request = { method: "POST", headers: { "x-local-owner": owner } } as unknown as IncomingMessage;
        await local.route(request, new URL("/api/local/projects/" + project.id + "/mirror", origin), { owner, root }, async () => ({ enabled }));
      };
      const progress = () => broker.list(owner)[0]?.sync;
      writeFileSync(path.join(project.path, "host.txt"), "from-MMC");
      await toggle(true);
      await vi.waitFor(() => expect(progress()?.phase).toBe("declined"), { timeout: 6000 });
      expect(existsSync(path.join(project.path, "example.txt"))).toBe(false);
      expect(existsSync(path.join(client, "host.txt"))).toBe(false);
      await toggle(false);
      await toggle(true);
      await vi.waitFor(() => expect(progress()).toMatchObject({ phase: "done", uploaded: 1, downloaded: 1, total: 2 }), { timeout: 6000 });
      expect(log).toContain("Sync files both ways");
      expect(readFileSync(path.join(client, "host.txt"), "utf8")).toBe("from-MMC");
      expect((await tool("host_read_file", { path: "example.txt" })).text).toBe("remote-output");
      expect(existsSync(path.join(project.path, ".env"))).toBe(false);
      expect(existsSync(path.join(project.path, "private.log"))).toBe(false);
      await tool("host_write_file", { path: "ai.txt", base: null, text: "AI edit" });
      rmSync(path.join(client, "example.txt"));
      broker.refreshSync(owner, project.id);
      await vi.waitFor(() => expect(existsSync(path.join(client, "ai.txt"))).toBe(true), { timeout: 6000 });
      expect(readFileSync(path.join(client, "ai.txt"), "utf8")).toBe("AI edit");
      await vi.waitFor(() => expect(existsSync(path.join(project.path, "example.txt"))).toBe(false));
      writeFileSync(path.join(client, "host.txt"), "new local");
      writeFileSync(path.join(project.path, "host.txt"), "new host");
      broker.refreshSync(owner, project.id);
      await vi.waitFor(() => expect(progress()).toMatchObject({ phase: "conflict", conflicts: 1 }), { timeout: 6000 });
      expect(readFileSync(path.join(client, "host.txt"), "utf8")).toBe("new local");
      expect(readFileSync(path.join(project.path, "host.txt"), "utf8")).toBe("new host");
      await toggle(false);
      await expect(tool("host_list_files")).rejects.toThrow("local_remote");
      expect((await tool("read_file", { path: "ai.txt" })).text).toBe("AI edit");
      broker.revokeOwner(owner);
      await expect(tool("list_files")).rejects.toThrow("agent_offline");
      expect((await done)[0]).toBe(0);
    } catch (error) {
      throw new Error(String(error) + "\n" + log);
    } finally {
      bridge.close();
      if (child.exitCode === null) child.kill();
      await done;
    }
  }, 30000);

  it.runIf(process.platform === "win32")("compiles the download and syncs a native client over loopback", async () => {
    expect((await agentDownload()).subarray(0, 2).toString()).toBe("MZ");
    const exe = compileFixture();
    const project = store.create(owner, root, "项目");
    const client = path.join(dir, "client");
    mkdirSync(client);
    writeFileSync(path.join(project.path, "远端.txt"), "remote");
    writeFileSync(path.join(client, "local.txt"), "local");
    writeFileSync(path.join(client, ".env"), "secret");
    writeFileSync(path.join(client, "run.log"), "excluded");
    for (const file of ["keep-local.txt", "keep-cloud.txt"]) {
      writeFileSync(path.join(client, file), "local");
      writeFileSync(path.join(project.path, file), "cloud");
    }
    const { code } = broker.pair(owner, project.id, project.name);
    const child = spawn(exe, [origin, client, dir, code], { windowsHide: true });
    const done = once(child, "close");
    let log = "";
    child.stdout.on("data", (data) => { log += data; });
    child.stderr.on("data", (data) => { log += data; });
    const status = () => broker.list(owner)[0];
    const run = (command: string) => broker.command(owner, project.id, command);
    try {
      await vi.waitFor(() => expect(log).toContain("Synced"), { timeout: 6000 });
      expect(readFileSync(path.join(client, "远端.txt"), "utf8")).toBe("remote");
      expect(readFileSync(path.join(project.path, "local.txt"), "utf8")).toBe("local");
      expect(existsSync(path.join(project.path, ".env"))).toBe(false);
      expect(existsSync(path.join(project.path, "run.log"))).toBe(false);
      expect(readFileSync(path.join(project.path, "keep-local.txt"), "utf8")).toBe("local");
      expect(readFileSync(path.join(client, "keep-cloud.txt"), "utf8")).toBe("cloud");
      rmSync(path.join(client, "keep-local.txt"));
      rmSync(path.join(project.path, "keep-cloud.txt"));
      run("echo reject");
      await vi.waitFor(() => expect(status().error).toContain("Declined"), { timeout: 4000 });
      expect(existsSync(path.join(project.path, "keep-local.txt"))).toBe(false);
      expect(existsSync(path.join(client, "keep-cloud.txt"))).toBe(false);
      run("echo 测试");
      await vi.waitFor(() => expect(status()).toMatchObject({ running: false, exitCode: 0 }), { timeout: 4000 });
      expect(status().output.trim()).toBe("测试");
      broker.preview(owner, project.id, 5173);
      await vi.waitFor(() => expect(log).toContain("http://127.0.0.1:5173/"), { timeout: 4000 });
      run("ping -n 20 127.0.0.1");
      await vi.waitFor(() => expect(status().output).toContain("127.0.0.1"), { timeout: 4000 });
      broker.stop(owner, project.id);
      await vi.waitFor(() => expect(status().error).toContain("Stopped"), { timeout: 4000 });
      writeFileSync(path.join(client, "local.txt"), "local changed");
      writeFileSync(path.join(project.path, "local.txt"), "cloud changed");
      run("echo 测试");
      await vi.waitFor(() => expect(status().error).toContain("Conflict"));
      expect(status().output).toBe("");
      expect(readFileSync(path.join(client, "local.txt"), "utf8")).toBe("local changed");
      expect(readFileSync(path.join(project.path, "local.txt"), "utf8")).toBe("cloud changed");
      broker.revokeOwner(owner);
      expect((await done)[0]).toBe(0);
    } catch (error) {
      throw new Error(String(error) + "\n" + log);
    } finally {
      if (child.exitCode === null) child.kill();
      await done;
    }
  }, 30000);
});
