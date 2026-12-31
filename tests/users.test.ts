import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Supervisor } from "../src/process/supervisor";
import { createApp, listenLocal, memberRefused } from "../src/server/app";
import { createSettingsStore } from "../src/settings/toolSettings";
import { claudePath, createUserStore, guardRules } from "../src/users/userStore";
import { usesLegacySandbox } from "../src/users/codexGuard";
import { createUsageStore, dayKey, OTHERS, type UsageStore } from "../src/users/usageStore";
import type { TodayStats } from "../src/catalog/todayStats";
import type { WorkspaceGroup } from "../src/shared/types";
import { createPreviewPickStore } from "../src/settings/previewPicks";
import { htmlFileAt, htmlFilesIn } from "../src/server/preview";
import type { Tunnel } from "../src/remote/tunnel";
import { LocalWorkspaces } from "../src/local/workspaces";
import { WebSocket } from "ws";
import { once } from "node:events";

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function temp() {
  return mkdtempSync(path.join(tmpdir(), "mm-users-"));
}

function readGuard(folder: string) {
  return JSON.parse(readFileSync(path.join(folder, ".claude", "settings.json"), "utf8")) as {
    permissions: { deny: string[]; disableBypassPermissionsMode?: string; allow?: string[] };
    model?: string;
  };
}

describe("user store", () => {
  it("refuses redirected account roots and guard directories", () => {
    const dir = temp();
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(path.join(dir, "workspaces"));
    users.add({ slug: "alice", password: "secret1" });
    users.add({ slug: "bob", password: "secret2" });
    const alice = users.folder("alice")!;
    const bob = users.folder("bob")!;
    const project = path.join(alice, "app");
    mkdirSync(project);
    symlinkSync(bob, path.join(project, ".claude"), "junction");
    expect(() => users.guard("alice", project)).toThrow("outside_workspace");
    expect(existsSync(path.join(bob, "settings.json"))).toBe(false);
    renameSync(alice, alice + ".old");
    symlinkSync(bob, alice, "junction");
    expect(users.inside("alice", bob)).toBe(false);
    expect(users.folder("alice")).toBeNull();
  });

  it("assigns a fresh folder to a reused account name, including after restart", () => {
    const dir = temp();
    const file = path.join(dir, "users.json");
    const users = createUserStore(file);
    users.setRoot(path.join(dir, "workspaces"));
    users.add({ slug: "alice", password: "secret1" });
    const original = users.folder("alice")!;
    users.remove("alice");
    const restored = createUserStore(file);
    restored.add({ slug: "alice", password: "secret2" });
    expect(restored.inside("alice", original)).toBe(false);
    expect(createUserStore(file).folder("alice")).toBe(restored.folder("alice"));
  });

  it("writes POSIX paths the way Claude Code matches them on Windows", () => {
    if (process.platform === "win32") expect(claudePath("D:\\ws\\Bob")).toBe("/d/ws/Bob");
    expect(guardRules(path.resolve("/ws/alice"), [path.resolve("/ws/bob")])[0]).toMatch(/^Read\(\/\/.*ws\/bob\/\*\*\)$/);
  });

  it("makes each user's folder with deny rules for the others, and keeps the rest of settings.json", () => {
    const dir = temp();
    const root = path.join(dir, "workspaces");
    const users = createUserStore(path.join(dir, "users.json"));
    expect(() => users.add({ slug: "alice", password: "secret1" })).toThrow("no_root");
    users.setRoot(root);
    // Someone's own settings in the folder stay.
    mkdirSync(path.join(root, "alice", ".claude"), { recursive: true });
    writeFileSync(path.join(root, "alice", ".claude", "settings.json"), JSON.stringify({ model: "opus", permissions: { allow: ["Bash(npm test)"], deny: ["Bash(rm:*)"] } }));
    users.add({ slug: "alice", name: "Alice", password: "secret1" });
    users.add({ slug: "bob", password: "secret2" });

    const alice = readGuard(path.join(root, "alice"));
    expect(alice.model).toBe("opus");
    expect(alice.permissions.allow).toEqual(["Bash(npm test)"]);
    expect(alice.permissions.disableBypassPermissionsMode).toBe("disable");
    const bobRule = `//${claudePath(path.join(root, "bob")).slice(1)}/**`;
    expect(alice.permissions.deny).toEqual(
      expect.arrayContaining(["Bash(rm:*)", `Read(/${bobRule.slice(1)})`, `Edit(/${bobRule.slice(1)})`, `Write(/${bobRule.slice(1)})`, "Read(~/.mirrormix/**)"]),
    );
    expect(alice.permissions.deny.some((rule) => rule.includes("/alice/.claude/**") && rule.startsWith("Edit("))).toBe(true);
    expect(alice.permissions.deny.some((rule) => rule.startsWith("Read(") && rule.includes("/alice/") && !rule.includes(".mirrormix"))).toBe(false);
    expect(readGuard(path.join(root, "bob")).permissions.deny.some((rule) => rule.includes("/alice/**"))).toBe(true);

    // Removing bob takes him off alice's rules; his folder stays.
    users.remove("bob");
    expect(readGuard(path.join(root, "alice")).permissions.deny.some((rule) => rule.includes("/bob/"))).toBe(false);
    expect(readGuard(path.join(root, "alice")).permissions.deny).toContain("Bash(rm:*)");
    expect(existsSync(path.join(root, "bob"))).toBe(true);
  });

  it("checks passwords, finds users by host and refuses taken or reserved slugs", () => {
    const dir = temp();
    const users = createUserStore(path.join(dir, "users.json"), { reserved: () => ["my-pc"] });
    users.setRoot(path.join(dir, "ws"));
    users.add({ slug: "alice", password: "secret1" });
    expect(() => users.add({ slug: "alice", password: "secret1" })).toThrow("user_exists");
    expect(() => users.add({ slug: "my-pc", password: "secret1" })).toThrow("slug_reserved");
    expect(() => users.add({ slug: "x-preview", password: "secret1" })).toThrow("bad_slug");
    expect(() => users.add({ slug: "carol", password: "123" })).toThrow("bad_password");
    expect(users.verify("alice", "secret1")).toBe(true);
    expect(users.verify("alice", "wrong!!")).toBe(false);
    expect(users.byHost("alice.mm.example.com:443")?.slug).toBe("alice");
    expect(users.byHost("localhost")).toBeNull();
    users.update("alice", { disabled: true });
    expect(users.verify("alice", "secret1")).toBe(false);
    // Read back from disk.
    const again = createUserStore(path.join(dir, "users.json"));
    expect(again.get("alice")?.disabled).toBe(true);
    expect(again.inside("alice", path.join(dir, "ws", "alice", "proj"))).toBe(true);
    expect(again.inside("alice", path.join(dir, "ws", "alice-2"))).toBe(false);
  });
});

describe("Codex in a user's folder", () => {
  it("writes the project profile next to Claude's rules, and leaves someone's own config alone", () => {
    const dir = temp();
    const root = path.join(dir, "ws");
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(root);
    // carol keeps a Codex config of her own: not touched.
    mkdirSync(path.join(root, "carol", ".codex"), { recursive: true });
    writeFileSync(path.join(root, "carol", ".codex", "config.toml"), 'model = "gpt-5"\n');
    users.add({ slug: "alice", password: "secret1" });
    users.add({ slug: "bob", password: "secret2" });
    users.add({ slug: "carol", password: "secret3" });

    const alice = readFileSync(path.join(root, "alice", ".codex", "config.toml"), "utf8");
    expect(alice.startsWith("# Managed by MirrorMixCloud")).toBe(true);
    expect(alice).toContain('default_permissions = "mirrormix-user"');
    expect(alice).toContain(`${JSON.stringify(path.join(root, "bob"))} = "deny"`);
    expect(alice).toContain(`${JSON.stringify(path.join(root, "carol"))} = "deny"`);
    expect(alice).toContain(`${JSON.stringify(path.join(root, "alice"))} = true`);
    expect(readFileSync(path.join(root, "carol", ".codex", "config.toml"), "utf8")).toBe('model = "gpt-5"\n');
    // Claude Code may not edit Codex's file either.
    expect(readGuard(path.join(root, "alice")).permissions.deny.some((rule) => rule.startsWith("Edit(") && rule.includes("/alice/.codex/**"))).toBe(true);

    users.remove("bob");
    expect(readFileSync(path.join(root, "alice", ".codex", "config.toml"), "utf8")).not.toContain(JSON.stringify(path.join(root, "bob")));
  });

  it("fences a Codex launch in by the folder it starts in, in the form the machine's config allows", () => {
    const dir = temp();
    const root = path.join(dir, "ws");
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(root);
    users.add({ slug: "alice", password: "secret1" });
    users.add({ slug: "bob", password: "secret2" });
    const project = path.join(root, "alice", "web");

    expect(users.codexArgs(path.join(dir, "elsewhere"), true)).toEqual([]);
    const legacy = users.codexArgs(project, true);
    expect(legacy).toContain('sandbox_mode="workspace-write"');
    expect(legacy).toContain('approval_policy="never"');
    expect(legacy).toContain(`sandbox_workspace_write.writable_roots=[${JSON.stringify(path.join(root, "alice"))}]`);

    const profile = users.codexArgs(project, false).join(" ");
    expect(profile).not.toContain("sandbox_mode");
    expect(profile).toContain('default_permissions="mirrormix-user"');
    expect(profile).toContain(`${JSON.stringify(path.join(root, "bob"))} = "deny"`);
  });

  it("tells the older sandbox setting from permission profiles", () => {
    expect(usesLegacySandbox('model = "x"\nsandbox_mode = "workspace-write"\n')).toBe(true);
    expect(usesLegacySandbox('model = "x"\n# sandbox_mode = "workspace-write"\n')).toBe(false);
    expect(usesLegacySandbox("")).toBe(false);
  });
});

describe("memberRefused", () => {
  it("keeps the PC-wide tools to the owner", () => {
    expect(memberRefused("GET", "/api/users")).toBe(403);
    expect(memberRefused("GET", "/api/cmd/list")).toBe(403);
    expect(memberRefused("GET", "/api/remote")).toBe(403);
    expect(memberRefused("PUT", "/api/settings")).toBe(0);
    expect(memberRefused("POST", "/api/settings")).toBe(403);
    expect(memberRefused("PUT", "/api/plugins")).toBe(403);
    expect(memberRefused("GET", "/api/settings")).toBe(0);
    expect(memberRefused("GET", "/api/catalog")).toBe(0);
    expect(memberRefused("GET", "/api/stats/today")).toBe(0);
    expect(memberRefused("GET", "/api/usage")).toBe(404);
  });
});

function group(folder: string, ids: string[]): WorkspaceGroup {
  return {
    path: folder,
    missing: false,
    sessions: ids.map((id) => ({ tool: "claude" as const, id, title: id, updatedAt: "", status: "idle" as const, pinned: false, working: false, unseen: false })),
  };
}

describe("a user at their own address", () => {
  async function setup(remote?: Tunnel, withSettings = false) {
    const dir = realpathSync.native(temp());
    const root = path.join(dir, "ws");
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(root);
    users.add({ slug: "alice", password: "alice-pw" });
    users.add({ slug: "bob", password: "bob-pw!" });
    const aliceProject = path.join(root, "alice", "web");
    mkdirSync(aliceProject, { recursive: true });
    const cwd: Record<string, string> = { a1: aliceProject, b1: path.join(root, "bob"), o1: dir };
    const created: string[] = [];
    const supervisor = {
      catalog: () => ({ claude: [group(aliceProject, ["a1"]), group(path.join(root, "bob"), ["b1"]), group(dir, ["o1"])], codex: [], cursor: [], deepseek: [], antigravity: [], quotas: {} }),
      schedules: () => [{ id: "job" }],
      getSession: (_tool: string, id: string) => {
        if (!cwd[id]) throw new Error("unknown");
        return { id, workspacePath: cwd[id], messages: [] };
      },
      close: (_tool: string, id: string) => ({ id, workspacePath: cwd[id], messages: [] }),
      create: async (_tool: string, workspacePath: string, options?: { allowNew?: boolean; name?: string }) => {
        created.push(`${workspacePath}|${options?.allowNew === true}${options?.name ? `|${options.name}` : ""}`);
        return { id: "new", workspacePath, messages: [] };
      },
      capabilities: () => ({ create: { claude: true, codex: true, cursor: true, deepseek: true, antigravity: true } }),
      // Stands in for the real count: how many sessions each owner has today, so a test sees whose were counted.
      todayStats: () => ({ total: Object.keys(cwd).length }) as unknown as TodayStats,
      dayStatsBy: (_at: number, ownerOf: (cwd: string) => string | null) => {
        const counts: Record<string, TodayStats> = {};
        for (const folder of Object.values(cwd)) {
          const owner = ownerOf(folder);
          if (owner === null) continue;
          const day = (counts[owner] ??= { total: 0 } as unknown as TodayStats);
          day.total += 1;
        }
        return counts;
      },
    } as unknown as Supervisor;
    const settings = withSettings ? createSettingsStore(path.join(dir, "settings.json"), () => []) : undefined;
    const local = new LocalWorkspaces(path.join(dir, "data"), users);
    const server = createApp(
      supervisor,
      settings,
      { verify: async (password) => password === "owner-pw", ready: () => true },
      undefined, remote,
      {
        allowed: (port) => port === 5173, ports: async () => [],
        htmlFiles: htmlFilesIn, htmlFile: htmlFileAt,
        issue: () => "/__mirrormix/enter?ticket=test",
        origin: (throughTunnel, _target, slug) => throughTunnel ? `https://${slug}-preview.mm.example.com` : "http://localhost:3790",
      },
      undefined, undefined, createPreviewPickStore(path.join(dir, "picks.json"), (port) => port === 5173),
      undefined, path.join(dir, "uploads"),
      undefined, undefined, undefined, undefined,
      users,
      { report: () => ({ users: [], days: [] }) } as unknown as UsageStore,
      undefined, local,
    );
    await listenLocal(server, 0);
    servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, root, created, users, settings, local };
  }

  const at = (host: string, cookie = "") => ({ "x-forwarded-host": host, ...(cookie ? { cookie } : {}), "content-type": "application/json" });

  async function signIn(base: string, host: string, password: string) {
    const response = await fetch(`${base}/api/login`, { method: "POST", headers: at(host), body: JSON.stringify({ password }) });
    const match = /mirrormix=([^;]+)/.exec(response.headers.get("set-cookie") ?? "");
    return { status: response.status, cookie: match ? `mirrormix=${match[1]}` : "" };
  }

  it("binds local projects, content, devices and new sessions to the signed-in account", async () => {
    const { base, created } = await setup();
    const account = async (slug: string, password: string) => {
      const host = slug + ".mm.example.com";
      const headers = at(host, (await signIn(base, host, password)).cookie);
      const view = await (await fetch(base + "/api/local", { headers })).json();
      expect(view.settings.enabled).toBe(false);
      return { ...headers, "x-local-owner": view.owner };
    };
    const alice = await account("alice", "alice-pw");
    const bob = await account("bob", "bob-pw!");
    const save = (headers: typeof alice, route: string, body: object, method = "POST") =>
      fetch(base + "/api/" + route, { method, headers, body: JSON.stringify(body) });
    expect((await save(alice, "local/projects", { name: "ERP" })).status).toBe(403);
    for (const user of [alice, bob]) {
      expect((await save(user, "local", { enabled: true, mode: "persistent" }, "PUT")).status).toBe(200);
    }
    const project = await (await save(alice, "local/projects", { name: "ERP" })).json();
    const route = "local/projects/" + project.id;
    const payload = { path: "index.html", data: "YWJj", base: null };
    expect((await save(alice, route + "/file", payload, "PUT")).status).toBe(200);
    expect((await save(alice, route + "/file", payload, "PUT")).status).toBe(409);
    expect((await save(bob, route + "/file", payload, "PUT")).status).toBe(404);
    expect((await save(bob, route + "/pair", {})).status).toBe(404);
    expect((await save(alice, route + "/pair", {})).status).toBe(200);
    expect((await save({ ...bob, "x-local-owner": alice["x-local-owner"] }, "local/projects", { name: "Bad" })).status).toBe(403);
    const create = { tool: "codex", workspacePath: project.path };
    expect((await save(bob, "sessions/create", create)).status).toBe(403);
    expect((await save(alice, "sessions/create", create)).status).toBe(200);
    expect(created).toContain(project.path + "|true");
    const catalog = await (await fetch(base + "/api/catalog", { headers: alice })).json();
    expect(catalog.codex).toContainEqual(expect.objectContaining({ localId: project.id, projectName: "ERP" }));
    expect((await fetch(base + "/api/catalog", { headers: bob }).then(r => r.text()))).not.toContain(project.id);
  });

  it("keeps agent access and CLI commands scoped to one device and invalidates both on disable", async () => {
    const { base, users, local } = await setup();
    const host = "alice.mm.example.com";
    const { owner, root } = local.scope(users.get("alice"));
    const headers = { ...at(host, (await signIn(base, host, "alice-pw")).cookie), "x-local-owner": owner };
    local.store.settings(owner, root, { enabled: true });
    const project = local.store.create(owner, root, "app");
    const route = base + "/api/local/projects/" + project.id;
    const { code } = await (await fetch(route + "/pair", { method: "POST", headers })).json();
    const endpoint = base.replace("http", "ws") + "/api/local/agent/ws";
    const auth = { authorization: "Pair " + code };
    const foreign = new WebSocket(endpoint, { headers: { ...at("bob.mm.example.com"), ...auth } });
    expect((await once(foreign, "error"))[0].message).toContain("401");
    const socket = new WebSocket(endpoint, { headers: { ...at(host), ...auth } });
    try {
      const { token } = JSON.parse((await once(socket, "message"))[0].toString());
      socket.send(JSON.stringify({ type: "ready", folder: "C:/site" }));
      await once(socket, "message");
      const agentHeaders = { ...at(host), authorization: "Bearer " + token };
      expect((await fetch(route, { headers: agentHeaders })).status).toBe(200);
      expect((await fetch(route + "/manifest", { headers })).status).toBe(409);
      expect((await fetch(route + "/manifest", { headers: agentHeaders })).status).toBe(200);
      const launch = local.launch(project.path, "claude", 3789)!;
      const run = () => local.bridge.rpc("Bearer " + launch.env.MIRRORMIX_LOCAL_TOKEN, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "local_command", arguments: { command: "git status" } },
      });
      const received = once(socket, "message");
      await run();
      expect(JSON.parse((await received)[0].toString())).toMatchObject({ command: "git status" });
      const closed = once(socket, "close");
      await fetch(base + "/api/local", { method: "PUT", headers, body: '{"enabled":false}' });
      await closed;
      await expect(run()).rejects.toThrow("unauthorized");
      expect((await fetch(route, { headers: agentHeaders })).status).toBe(403);
    } finally {
      socket.terminate();
    }
  });

  it("routes authenticated MCP calls only to the bound browser until logout or process exit", async () => {
    const { base, users, local } = await setup();
    const host = "alice.mm.example.com";
    const headers = at(host, (await signIn(base, host, "alice-pw")).cookie);
    const { owner, root } = local.scope(users.get("alice"));
    local.store.settings(owner, root, { enabled: true, mode: "ondemand" });
    const project = local.store.create(owner, root, "site");
    const endpoint = base.replace("http", "ws") + "/api/local/browser?owner=" + owner + "&id=" + project.id;
    const socket = new WebSocket(endpoint, { headers });
    try {
      await once(socket, "open");
      const launch = local.launch(project.path, "codex", 3789)!;
      const token = launch.env.MIRRORMIX_LOCAL_TOKEN;
      expect(launch.args.join(" ")).not.toContain(token);
      expect(launch.args.join(" ")).toContain("mcp_servers.mirrormix");
      const rpc = (method: string, params: object, auth = token) => fetch(base + "/api/local/mcp", {
        method: "POST", headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect((await rpc("initialize", {}, "bad")).status).toBe(401);
      expect((await (await rpc("initialize", {})).json()).result.capabilities.tools).toBeDefined();
      const call = async (name: string, args: object) =>
        (await (await rpc("tools/call", { name, arguments: args })).json()).result;
      expect((await call("read_file", { path: ".env" })).isError).toBe(true);
      expect((await call("local_command", { command: "git status" })).isError).toBe(true);
      const message = once(socket, "message");
      const read = call("read_file", { path: "notes.txt" });
      const request = JSON.parse((await message)[0].toString());
      expect(request).toMatchObject({ op: "read", path: "notes.txt" });
      socket.send(JSON.stringify({ requestId: request.requestId, result: {
        hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", data: "YWJj",
      } }));
      expect((await read).content[0].text).toContain("abc");
      expect(existsSync(path.join(project.path, "notes.txt"))).toBe(false);
      const closed = once(socket, "close");
      await fetch(base + "/api/logout", { method: "POST", headers });
      await closed;
      expect((await call("read_file", { path: "notes.txt" })).isError).toBe(true);
      launch.release();
      expect((await rpc("tools/list", {})).status).toBe(401);
    } finally {
      socket.terminate();
    }
  });

  it("scopes WeChat status, scan codes and unlinking to the signed-in member", async () => {
    const unbound: Array<[string, string | undefined]> = [];
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const remote = {
      origin: () => null,
      userWechat: async (slug: string) => ({ bound: true, nickname: slug, accounts: [{ id: "u_1", nickname: slug }] }),
      userBindCode: async (slug: string) => ({ image: "", ticket: slug, expiresIn: 600 }),
      userWechatUnbind: async (slug: string, id?: string) => { unbound.push([slug, id]); },
      wechatAvatar: (hash: string) => (hash === "aaaaaaaaaaaa" ? { type: "image/png", data: png } : null),
      wechatUnbind: async () => { throw new Error("the owner's own address is not a member's to change"); },
    } satisfies Pick<Tunnel, "origin" | "userWechat" | "userBindCode" | "userWechatUnbind" | "wechatAvatar" | "wechatUnbind">;
    const { base } = await setup(remote as unknown as Tunnel);
    const host = "alice.mm.example.com";
    const settings = `${base}/api/me/wechat`;
    expect((await fetch(settings, { headers: at(host) })).status).toBe(401);

    const login = await signIn(base, host, "alice-pw");
    expect(login.status).toBe(200);
    const { cookie } = login;
    const headers = at(host, cookie);
    const status = await fetch(settings, { headers });
    const mine = { bound: true, nickname: "alice", accounts: [{ id: "u_1", nickname: "alice" }] };
    expect(await status.json()).toEqual(mine);
    expect(status.headers.get("cache-control")).toBe("no-store");

    const code = await fetch(`${settings}/code`, { method: "POST", headers, body: JSON.stringify({ slug: "bob" }) });
    expect(code.status).toBe(200);
    expect(code.headers.get("cache-control")).toBe("no-store");
    expect(await code.json()).toMatchObject({ ticket: "alice", expiresIn: 600 });

    expect((await fetch(settings, { method: "DELETE", headers: at(host) })).status).toBe(401);
    expect((await fetch(settings, { method: "DELETE", headers: at("bob.mm.example.com", cookie) })).status).toBe(401);
    const unlink = await fetch(`${settings}?slug=bob&id=u_2`, { method: "DELETE", headers });
    expect(unlink.status).toBe(200);
    // Answers with the accounts left.
    expect(await unlink.json()).toEqual(mine);
    expect((await fetch(settings, { method: "DELETE", headers })).status).toBe(200);
    expect(unbound).toEqual([["alice", "u_2"], ["alice", undefined]]);

    const picture = await fetch(`${base}/api/wechat-avatar/aaaaaaaaaaaa`, { headers });
    expect([picture.status, picture.headers.get("content-type"), Buffer.from(await picture.arrayBuffer())]).toEqual([200, "image/png", png]);
    expect((await fetch(`${base}/api/wechat-avatar/bbbbbbbbbbbb`, { headers })).status).toBe(404);
    expect((await fetch(`${base}/api/wechat-avatar/aaaaaaaaaaaa`, { headers: at(host) })).status).toBe(401);
    expect((await fetch(`${base}/api/remote/wechat/unbind`, { method: "POST", headers, body: "{}" })).status).toBe(403);
  });

  it("keeps a member's pins their own, and lets them change nothing else in settings", async () => {
    const { base, settings } = await setup(undefined, true);
    settings!.write({ pinned: ["claude:o1"] });
    const host = "alice.mm.example.com";
    const { cookie } = await signIn(base, host, "alice-pw");
    const headers = at(host, cookie);
    const save = (body: unknown) => fetch(`${base}/api/settings`, { method: "PUT", headers, body: JSON.stringify(body) });

    expect(await (await fetch(`${base}/api/settings`, { headers })).json()).toMatchObject({ pinned: [] });
    const pinned = await save({ pinned: ["claude:a1"] });
    expect(pinned.status).toBe(200);
    expect(await pinned.json()).toMatchObject({ pinned: ["claude:a1"] });
    expect(await (await fetch(`${base}/api/settings`, { headers })).json()).toMatchObject({ pinned: ["claude:a1"] });
    // The owner's pins are untouched, and the owner does not see the member's.
    expect(settings!.read().pinned).toEqual(["claude:o1"]);
    expect(settings!.memberPins("alice")).toEqual(["claude:a1"]);
    expect(settings!.memberPins("bob")).toEqual([]);

    expect((await save({ tools: ["claude"] })).status).toBe(403);
    expect((await save({ pinned: ["claude:a1"], language: "en" })).status).toBe(403);
    expect((await save({ pinned: "no" })).status).toBe(400);
    expect(settings!.read().tools).toEqual(["claude", "codex", "cursor", "deepseek", "antigravity"]);
  });

  it("opens a member's project page on their own preview host and limits them to files", async () => {
    const { base, root } = await setup();
    writeFileSync(path.join(root, "alice", "web", "index.html"), "<title>Alice</title>");
    const host = "alice.mm.example.com";
    const { cookie } = await signIn(base, host, "alice-pw");
    const headers = at(host, cookie);
    const open = (target: Record<string, unknown>) =>
      fetch(`${base}/api/preview/open`, { method: "POST", headers, body: JSON.stringify(target) });
    const own = await open({ tool: "claude", id: "a1", file: "index.html" });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ url: "https://alice-preview.mm.example.com/__mirrormix/enter?ticket=test" });
    expect((await open({ tool: "claude", id: "b1", file: "index.html" })).status).toBe(404);
    expect((await open({ path: path.join(root, "alice", "web", "index.html") })).status).toBe(403);
    expect((await open({ port: 5173 })).status).toBe(403);

    const put = (headers: Record<string, string>, files: string[], ports: Array<{ port: number; name: string }>) =>
      fetch(`${base}/api/preview/picks`, { method: "PUT", headers, body: JSON.stringify({ tool: "claude", id: "a1", files, ports }) });
    const ownerHeaders = { "content-type": "application/json" };
    const services = [{ port: 5173, name: "Owner service" }];
    expect((await put(ownerHeaders, [], services)).status).toBe(200);
    const edited = await put(headers, ["index.html"], [{ port: 5173, name: "Different name" }]);
    expect(await edited.json()).toMatchObject({ picks: { files: ["index.html"], ports: [] } });
    const owner = await fetch(`${base}/api/preview/picks?tool=claude&id=a1`);
    expect(await owner.json()).toMatchObject({ picks: { files: ["index.html"], ports: services } });
  });

  it("signs in with the user's own password and sees only their own folder", async () => {
    const { base, root } = await setup();
    const host = "alice.mm.example.com";
    const session = await (await fetch(`${base}/api/session`, { headers: at(host) })).json();
    expect(session).toMatchObject({ authenticated: false, role: "member" });
    // The owner's access password is no key to a user's address.
    expect((await signIn(base, host, "owner-pw")).status).toBe(401);
    const { status, cookie } = await signIn(base, host, "alice-pw");
    expect(status).toBe(200);
    expect(await (await fetch(`${base}/api/session`, { headers: at(host, cookie) })).json()).toMatchObject({
      authenticated: true,
      role: "member",
      user: { slug: "alice" },
    });

    const catalog = await (await fetch(`${base}/api/catalog`, { headers: at(host, cookie) })).json();
    const paths = catalog.claude.map((item: WorkspaceGroup) => item.path);
    expect(paths).toContain(path.join(root, "alice", "web"));
    expect(paths).toContain(path.join(root, "alice"));
    expect(paths).not.toContain(path.join(root, "bob"));
    expect(catalog.codex.map((item: WorkspaceGroup) => item.path)).toEqual([path.join(root, "alice")]);
    // Folders are named from inside her own folder, so the page never shows the folder named after her.
    const places = Object.fromEntries(catalog.claude.map((item: WorkspaceGroup) => [item.path, item.memberPath]));
    expect(places[path.join(root, "alice", "web")]).toBe("web");
    expect(places[path.join(root, "alice")]).toBe("");

    expect((await fetch(`${base}/api/sessions/claude/a1`, { headers: at(host, cookie) })).status).toBe(200);
    expect((await fetch(`${base}/api/sessions/claude/b1`, { headers: at(host, cookie) })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/close`, { method: "POST", headers: at(host, cookie), body: JSON.stringify({ tool: "claude", id: "o1" }) })).status).toBe(404);
    expect(await (await fetch(`${base}/api/schedules`, { headers: at(host, cookie) })).json()).toEqual([]);
    expect((await fetch(`${base}/api/users`, { headers: at(host, cookie) })).status).toBe(403);

    // 工作台's 今天 counts only her own conversations; a user with none yet still gets an (empty) day, not nothing.
    expect((await (await fetch(`${base}/api/stats/today`, { headers: at(host, cookie) })).json()).total).toBe(1);
    expect((await (await fetch(`${base}/api/stats/today`)).json()).total).toBe(3);
    const bob = await signIn(base, "bob.mm.example.com", "bob-pw!");
    expect((await fetch(`${base}/api/stats/today`, { headers: at("bob.mm.example.com", bob.cookie) })).status).toBe(200);

    // The cookie from alice's address does not open bob's.
    expect((await fetch(`${base}/api/catalog`, { headers: at("bob.mm.example.com", cookie) })).status).toBe(401);
  });

  it("starts sessions only inside the user's folder, guarding it first", async () => {
    const { base, root, created } = await setup();
    const host = "alice.mm.example.com";
    const { cookie } = await signIn(base, host, "alice-pw");
    const inside = path.join(root, "alice", "web");
    const made = await fetch(`${base}/api/sessions/create`, { method: "POST", headers: at(host, cookie), body: JSON.stringify({ tool: "claude", workspacePath: inside }) });
    expect(made.status).toBe(200);
    expect(created).toEqual([`${inside}|true`]);
    expect(readGuard(inside).permissions.deny.some((rule) => rule.includes("/bob/**"))).toBe(true);
    const outside = await fetch(`${base}/api/sessions/create`, { method: "POST", headers: at(host, cookie), body: JSON.stringify({ tool: "claude", workspacePath: path.join(root, "bob") }) });
    expect(outside.status).toBe(403);
  });

  it("starts a named session in a folder inside the user's folder, making the folder when it is new", async () => {
    const { base, root, created } = await setup();
    const host = "alice.mm.example.com";
    const { cookie } = await signIn(base, host, "alice-pw");
    const create = (body: Record<string, unknown>) =>
      fetch(`${base}/api/sessions/create`, { method: "POST", headers: at(host, cookie), body: JSON.stringify({ tool: "claude", ...body }) });
    const made = await create({ workspacePath: "", folder: "notes", name: "  整理  会议纪要 " });
    expect(made.status).toBe(200);
    const folder = path.join(root, "alice", "notes");
    expect(existsSync(folder)).toBe(true);
    expect(created).toEqual([`${folder}|true|整理 会议纪要`]);
    expect(readGuard(folder).permissions.deny.some((rule) => rule.includes("/bob/**"))).toBe(true);
    // A folder name is one folder: no way out of her folder, nor names Windows would refuse.
    for (const bad of ["../bob", "a\b", "..", "con", "x:y", "trail."]) {
      expect((await create({ folder: bad })).status, bad).toBe(400);
    }
    expect(existsSync(path.join(root, "bob", "notes"))).toBe(false);
    expect(created).toHaveLength(1);
    // The new-session dialog lists her folders to pick from, and only hers.
    const listed = await fetch(`${base}/api/sessions/folders`, { headers: at(host, cookie) });
    expect(listed.status).toBe(200);
    const { folders } = (await listed.json()) as { folders: string[] };
    expect(folders).toContain("notes");
    expect(folders.every((item) => !item.startsWith("."))).toBe(true);
  });

  it("signs a user out when their password changes, and keeps 用户管理 off an unsigned address", async () => {
    const { base } = await setup();
    const host = "alice.mm.example.com";
    const { cookie } = await signIn(base, host, "alice-pw");
    // Through the tunnel it still takes the access password; a member is refused even with one.
    expect((await fetch(`${base}/api/users`, { headers: at("my-pc.mm.example.com") })).status).toBe(401);
    expect((await fetch(`${base}/api/users`, { headers: at(host, cookie) })).status).toBe(403);
    // The owner reaches it from the public address once signed in.
    const owner = await signIn(base, "my-pc.mm.example.com", "owner-pw");
    expect((await fetch(`${base}/api/users`, { headers: at("my-pc.mm.example.com", owner.cookie) })).status).toBe(200);

    const local = await fetch(`${base}/api/users`);
    expect(local.status).toBe(200);
    expect((await local.json()).users.map((user: { slug: string }) => user.slug)).toEqual(["alice", "bob"]);
    // 刷新 answers with the list as it stands, and is no more a member's than the list is.
    const refreshed = await fetch(`${base}/api/users/refresh`, { method: "POST" });
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).users.map((user: { slug: string }) => user.slug)).toEqual(["alice", "bob"]);
    expect((await fetch(`${base}/api/users/refresh`, { method: "POST", headers: at(host, cookie) })).status).toBe(403);
    const changed = await fetch(`${base}/api/users/alice`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "new-alice-pw" }) });
    expect(changed.status).toBe(200);
    expect((await fetch(`${base}/api/catalog`, { headers: at(host, cookie) })).status).toBe(401);
    expect((await signIn(base, host, "new-alice-pw")).status).toBe(200);

    await fetch(`${base}/api/users/alice`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled: true }) });
    expect((await signIn(base, host, "new-alice-pw")).status).toBe(403);
  });

  it("lets a named admin manage users and usage without opening another user's projects", async () => {
    const { base } = await setup();
    const host = "alice.mm.example.com";
    const before = await signIn(base, host, "alice-pw");
    expect((await fetch(`${base}/api/usage`, { headers: at(host, before.cookie) })).status).toBe(404);
    expect((await fetch(`${base}/api/usage`)).status).toBe(200);

    const made = await fetch(`${base}/api/users/alice`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ admin: true }) });
    expect((await made.json()).users.find((user: { slug: string }) => user.slug === "alice").admin).toBe(true);
    // The new rights start with a fresh sign-in.
    expect((await fetch(`${base}/api/catalog`, { headers: at(host, before.cookie) })).status).toBe(401);
    const { cookie } = await signIn(base, host, "alice-pw");
    expect(await (await fetch(`${base}/api/session`, { headers: at(host, cookie) })).json()).toMatchObject({ role: "admin", user: { slug: "alice", admin: true } });
    const catalog = await (await fetch(`${base}/api/catalog`, { headers: at(host, cookie) })).json();
    expect(catalog.claude).toHaveLength(2);
    expect((await fetch(`${base}/api/sessions/claude/b1`, { headers: at(host, cookie) })).status).toBe(404);
    expect(await (await fetch(`${base}/api/schedules`, { headers: at(host, cookie) })).json()).toEqual([]);
    expect((await fetch(`${base}/api/usage`, { headers: at(host, cookie) })).status).toBe(200);
    // 用户管理 included, from their own address.
    const seen = await fetch(`${base}/api/users`, { headers: at(host, cookie) });
    expect(seen.status).toBe(200);
    expect((await seen.json()).users.map((user: { slug: string }) => user.slug)).toEqual(["alice", "bob"]);
    // bob is still held to his folder.
    const bob = await signIn(base, "bob.mm.example.com", "bob-pw!");
    expect((await fetch(`${base}/api/sessions/claude/a1`, { headers: at("bob.mm.example.com", bob.cookie) })).status).toBe(404);
  });
});

describe("usage store", () => {
  const DAY = 24 * 3_600_000;
  const stats = (total: number): TodayStats => ({
    total,
    conversations: total ? 1 : 0,
    started: 0,
    busyMs: total * 1000,
    tokens: 0,
    byTool: {
      claude: { messages: total, conversations: total ? 1 : 0, started: 0, busyMs: total * 1000, tokens: 0 },
      codex: { messages: 0, conversations: 0, started: 0, busyMs: 0, tokens: 0 },
      cursor: { messages: 0, conversations: 0, started: 0, busyMs: 0, tokens: 0 },
      deepseek: { messages: 0, conversations: 0, started: 0, busyMs: 0, tokens: 0 },
      antigravity: { messages: 0, conversations: 0, started: 0, busyMs: 0, tokens: 0 },
    },
    top: [],
    since: 0,
  });

  it("counts each user's day by folder, saves it, and keeps a finished day as counted", () => {
    const dir = temp();
    const file = path.join(dir, "usage.json");
    const root = path.join(dir, "ws");
    const people = [
      { slug: "alice", name: "Alice", folder: path.join(root, "alice") },
      { slug: "bob", name: "", folder: path.join(root, "bob") },
    ];
    const sessions = [path.join(root, "alice", "web"), path.join(root, "alice"), path.join(root, "bob", "x"), path.join(dir, "mine")];
    let messages = 2;
    const counts: number[] = [];
    const source = {
      users: () => people,
      inside: (folder: string, cwd: string) => cwd === folder || cwd.startsWith(`${folder}${path.sep}`),
      count: (at: number, ownerOf: (cwd: string) => string | null) => {
        counts.push(at);
        const out: Record<string, TodayStats> = {};
        for (const cwd of sessions) {
          const owner = ownerOf(cwd);
          if (owner) out[owner] = stats((out[owner]?.total ?? 0) + messages);
        }
        return out;
      },
    };
    const now = new Date(2026, 10, 26, 15, 0).getTime();
    const store = createUsageStore(file, source);
    store.refresh(now);
    // Today and the seven days before it.
    expect(counts).toHaveLength(8);
    const today = JSON.parse(readFileSync(file, "utf8")).days[dayKey(now)];
    expect(today.final).toBeUndefined();
    expect(today.users.alice.total).toBe(4);
    expect(today.users.bob.total).toBe(2);
    expect(today.users[OTHERS].total).toBe(2);
    expect(JSON.parse(readFileSync(file, "utf8")).days[dayKey(now - DAY)].final).toBe(true);

    // Transcripts gone: past days stay as they were, only today is counted again.
    messages = 0;
    counts.length = 0;
    const again = createUsageStore(file, source);
    again.refresh(now + 60_000);
    expect(counts).toHaveLength(1);
    const report = again.report(30, now + 60_000);
    expect(report.days.map((day) => day.date)[0]).toBe(dayKey(now));
    expect(report.days[0].users).toEqual({});
    expect(report.days[1].users.alice.total).toBe(4);
    expect(report.users.map((user) => user.slug)).toEqual(["alice", "bob", OTHERS]);
  });
});
