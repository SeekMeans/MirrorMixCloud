import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
    );
    await listenLocal(server, 0);
    servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, root, created, users, settings };
  }

  const at = (host: string, cookie = "") => ({ "x-forwarded-host": host, ...(cookie ? { cookie } : {}), "content-type": "application/json" });

  async function signIn(base: string, host: string, password: string) {
    const response = await fetch(`${base}/api/login`, { method: "POST", headers: at(host), body: JSON.stringify({ password }) });
    const match = /mirrormix=([^;]+)/.exec(response.headers.get("set-cookie") ?? "");
    return { status: response.status, cookie: match ? `mirrormix=${match[1]}` : "" };
  }

  it("scopes WeChat status, scan codes and unlinking to the signed-in member", async () => {
    const unbound: string[] = [];
    const remote = {
      origin: () => null,
      userWechat: async (slug: string) => ({ bound: true, nickname: slug }),
      userBindCode: async (slug: string) => ({ image: "", ticket: slug, expiresIn: 600 }),
      userWechatUnbind: async (slug: string) => { unbound.push(slug); },
    } satisfies Pick<Tunnel, "origin" | "userWechat" | "userBindCode" | "userWechatUnbind">;
    const { base } = await setup(remote as Tunnel);
    const host = "alice.mm.example.com";
    const settings = `${base}/api/me/wechat`;
    expect((await fetch(settings, { headers: at(host) })).status).toBe(401);

    const login = await signIn(base, host, "alice-pw");
    expect(login.status).toBe(200);
    const { cookie } = login;
    const headers = at(host, cookie);
    const status = await fetch(settings, { headers });
    expect(await status.json()).toEqual({ bound: true, nickname: "alice" });
    expect(status.headers.get("cache-control")).toBe("no-store");

    const code = await fetch(`${settings}/code`, { method: "POST", headers, body: JSON.stringify({ slug: "bob" }) });
    expect(code.status).toBe(200);
    expect(code.headers.get("cache-control")).toBe("no-store");
    expect(await code.json()).toMatchObject({ ticket: "alice", expiresIn: 600 });

    expect((await fetch(settings, { method: "DELETE", headers: at(host) })).status).toBe(401);
    expect((await fetch(settings, { method: "DELETE", headers: at("bob.mm.example.com", cookie) })).status).toBe(401);
    const unlink = await fetch(`${settings}?slug=bob`, { method: "DELETE", headers });
    expect(unlink.status).toBe(200);
    expect(await unlink.json()).toEqual({ bound: false, nickname: "" });
    expect(unbound).toEqual(["alice"]);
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
    const changed = await fetch(`${base}/api/users/alice`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "new-alice-pw" }) });
    expect(changed.status).toBe(200);
    expect((await fetch(`${base}/api/catalog`, { headers: at(host, cookie) })).status).toBe(401);
    expect((await signIn(base, host, "new-alice-pw")).status).toBe(200);

    await fetch(`${base}/api/users/alice`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled: true }) });
    expect((await signIn(base, host, "new-alice-pw")).status).toBe(403);
  });

  it("lets a user made admin reach everything from their own address, and shows the usage only to admins", async () => {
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
    expect(catalog.claude).toHaveLength(3);
    expect((await fetch(`${base}/api/sessions/claude/b1`, { headers: at(host, cookie) })).status).toBe(200);
    expect(await (await fetch(`${base}/api/schedules`, { headers: at(host, cookie) })).json()).toEqual([{ id: "job" }]);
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
