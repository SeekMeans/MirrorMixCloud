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

let dir: string, origin: string, root: string;
let broker: AgentBroker, server: Server, store: LocalStore;
let permitted: boolean;
const owner = "alice:1";
const auth = (token: string) => ({ headers: { authorization: "Bearer " + token } }) as IncomingMessage;
const message = async (ws: WebSocket) => JSON.parse((await once(ws, "message"))[0].toString());

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mirror-agent-"));
  root = path.join(dir, "cloud");
  broker = new AgentBroker(dir);
  store = new LocalStore(dir);
  store.settings(owner, root, { enabled: true, exclude: ["*.log"] });
  server = createServer(async (request, response) => {
    const scope = broker.authenticate(request);
    if (!scope || scope.owner !== owner) return response.writeHead(401).end();
    const args = [owner, root, scope.id] as const;
    const url = new URL(request.url!, origin);
    const base = "/api/local/projects/" + scope.id;
    const send = (data: unknown) => response.writeHead(200).end(JSON.stringify(data));
    try {
      if (url.pathname === base) return send({ exclude: ["*.log"] });
      if (url.pathname === base + "/manifest") return send(await store.manifest(...args));
      if (url.pathname !== base + "/file") throw new Error("unknown");
      if (request.method === "GET") return send(await store.read(...args, url.searchParams.get("path")!));
      let body = "";
      for await (const chunk of request) body += chunk;
      const { path, base: previous, data } = JSON.parse(body);
      send(await store.write(...args, path, previous, data));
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
  broker.close();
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

  it.runIf(process.platform === "win32")("compiles the download and syncs a native client over loopback", async () => {
    expect((await agentDownload()).subarray(0, 2).toString()).toBe("MZ");
    const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
    const exe = path.join(dir, "fixture.exe");
    execFileSync(compiler, [
      "/nologo", "/codepage:65001", "/out:" + exe, "/main:AgentFixture",
      "/reference:System.Web.Extensions.dll,System.Net.Http.dll,System.Security.dll",
      path.resolve("src/local/Agent.cs"), path.resolve("src/local/Sync.cs"), path.resolve("tests/fixtures/AgentFixture.cs"),
    ], { windowsHide: true });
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
