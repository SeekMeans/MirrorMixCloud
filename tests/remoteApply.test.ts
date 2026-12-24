import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupervisor } from "../src/process/supervisor";
import { createTunnel, type ApiResponse, type FrpcProcess } from "../src/remote/tunnel";
import { createApp, listenLocal } from "../src/server/app";

/**
 * DNSMgr's /api/site/* endpoints, in memory. Apply with a subdomain and a key the PC makes up; once approved the token
 * goes to whoever shows that key. Binding takes the subdomain and token and never changes the token.
 */
function fakeDnsMgr(supportsWechatUnlink = true) {
  type App = { slug: string; key: string; status: string; message: string; token: string; wechat: boolean; nickname: string; avatarUrl?: string; boundAt?: number };
  const apps: App[] = [];
  const connected = new Set<string>();
  const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
  let down = false;
  let tokens = 0;
  const reply = (status: number, body: Record<string, unknown>): ApiResponse => ({ status, body });
  const pcView = (app: App) => ({
    slug: app.slug,
    status: app.status,
    url: `https://${app.slug}.mm.seekmeans.cn`,
    tunnel: { user: app.slug, token: app.token, server: { host: "hk.example.com", port: 7000 } },
    bound: app.wechat,
    nickname: app.nickname,
    avatar_url: app.avatarUrl ?? "",
    bound_at: app.boundAt ?? null,
  });
  const post = async (url: string, raw: unknown): Promise<ApiResponse> => {
    const route = url.replace("https://dns.test", "");
    const body = raw as Record<string, unknown>;
    calls.push({ route, body });
    if (down) throw new Error("ECONNREFUSED");
    const slug = String(body.slug ?? "");
    const app = apps.find((item) => item.slug === slug);
    if (route === "/api/site/apply") {
      if (app && app.status !== "rejected") return reply(409, { error: "taken", message: `这个标识已被占用（${app.status === "pending" ? "审核中" : "已开通"}）` });
      if (app) Object.assign(app, { status: "pending", message: "", key: String(body.key ?? ""), token: "" });
      else apps.push({ slug, key: String(body.key ?? ""), status: "pending", message: "", token: "", wechat: false, nickname: "" });
      return reply(200, { slug, status: "pending" });
    }
    if (route === "/api/site/apply-status") {
      if (!app) return reply(404, { error: "missing" });
      const withToken = app.status === "ready" && app.key && body.key === app.key ? { token: app.token } : {};
      return reply(200, { slug, status: app.status, message: app.message, ...withToken });
    }
    if (route === "/api/site/bind") {
      if (!app) return reply(404, { error: "missing", message: "没有这个标识的申请" });
      if (app.status === "pending") return reply(409, { error: "pending", message: "这个地址还在审核，通过后再绑定" });
      if (!body.token || body.token !== app.token) return reply(401, { error: "token", message: "域名标识和连接口令对不上。口令被重置过的话，找管理员要新的" });
      if (connected.has(slug)) return reply(409, { error: "connected", message: "这个域名已经有电脑连着。先在那台电脑上关掉外网访问，过一分钟再绑定" });
      return reply(200, pcView(app));
    }
    if (!app || app.status !== "ready" || !app.token || app.token !== body.token) {
      return reply(401, { error: "token", message: "连接口令已经失效（被管理员重置，或地址被收回）。拿到新口令后重新绑定" });
    }
    if (route === "/api/site/status") return reply(200, pcView(app));
    if (route === "/api/site/bind-code") return reply(200, { ticket: "Abcdefgh23456789", expires_in: 600, page: "pages/home/home", image: "iVBORw0KGgo=" });
    if (route === "/api/site/unbind-wechat") {
      if (!supportsWechatUnlink) return reply(401, { error: "login_required" });
      Object.assign(app, { wechat: false, nickname: "", avatarUrl: undefined, boundAt: undefined });
      return reply(200, { bound: false });
    }
    return reply(404, { error: "not_found" });
  };
  const approve = (slug: string) => {
    for (const app of apps) if (app.slug === slug) Object.assign(app, { status: "ready", token: `tok-${++tokens}` });
  };
  const reset = (slug: string) => {
    for (const app of apps) if (app.slug === slug) app.token = `tok-${++tokens}`;
  };
  const tokenOf = (slug: string) => apps.find((app) => app.slug === slug)?.token ?? "";
  return { apps, calls, connected, post, approve, reset, tokenOf, setDown: (value: boolean) => void (down = value) };
}

function fakeFrpc() {
  const runs: Array<{ say: (line: string) => void; killed: boolean }> = [];
  const spawn = (): FrpcProcess => {
    const lines: Array<(line: string) => void> = [];
    const run = { killed: false, say: (line: string) => lines.forEach((listener) => listener(line)) };
    runs.push(run);
    return {
      onLine: (callback) => void lines.push(callback),
      onExit: () => undefined,
      kill: () => {
        run.killed = true;
      },
    };
  };
  return { runs, spawn };
}

function setup(dir = mkdtempSync(path.join(tmpdir(), "aimiss-apply-")), dns = fakeDnsMgr(), previewPort?: number) {
  const frpc = path.join(dir, "frpc.exe");
  writeFileSync(frpc, "");
  const fake = fakeFrpc();
  // frpc's config is removed as soon as frpc speaks; keep a copy of what it was started with.
  const configs: string[] = [];
  const tunnel = createTunnel({
    dir,
    localPort: 4789,
    previewPort,
    server: { server: "seekmeans.cn", serverPort: 5000, domain: "mm.seekmeans.cn", api: "https://dns.test" },
    spawn: (_file, args) => {
      configs.push(readFileSync(args[1], "utf8"));
      return fake.spawn();
    },
    bundledFrpc: frpc,
    seal: (secret) => `sealed:${secret}`,
    unseal: (sealed) => sealed.replace(/^sealed:/, ""),
    retryMs: () => 60_000,
    post: dns.post,
    pollMs: () => 0,
  });
  return { dir, tunnel, dns, runs: fake.runs, configs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("applying for an address", () => {
  it("applies with its own key, gets the token once approved, keeps it in the record and binds by itself", async () => {
    const { dir, tunnel, dns, runs, configs } = setup();
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    expect(tunnel.view().status.message).toBe("还没有绑定地址。用域名标识和连接口令绑定。");

    await expect(tunnel.apply("No Spaces")).rejects.toMatchObject({ code: "bad_subdomain" });
    const applied = await tunnel.apply(" Office ");
    expect(applied.applications).toEqual([expect.objectContaining({ slug: "office", status: "pending", current: false, hasToken: false })]);
    expect(applied.status.message).toBe("申请还在审核，通过后会自动绑定并连上。");
    const sent = dns.calls[0].body;
    expect(sent.slug).toBe("office");
    expect(String(sent.key)).toMatch(/^[A-Za-z0-9_-]{24,}$/);
    // The key is kept sealed on disk and never shown to the page.
    expect(JSON.stringify(applied)).not.toContain(String(sent.key));
    expect(readFileSync(path.join(dir, "remote.json"), "utf8")).toContain(`sealed:${sent.key}`);

    await expect(tunnel.apply("office")).rejects.toMatchObject({ code: "taken", message: "这个标识已被占用（审核中）" });

    // Still under review: nothing to bind.
    expect((await tunnel.refresh()).binding.bound).toBe(false);
    expect(runs).toHaveLength(0);

    // Approved: the key fetches the token, which binds this PC and connects to the assigned server.
    dns.approve("office");
    const ready = await tunnel.refresh();
    expect(ready.binding).toMatchObject({ bound: true, slug: "office", wechat: false });
    expect(ready.applications[0]).toMatchObject({ status: "ready", current: true, hasToken: true });
    expect(ready).toMatchObject({ server: "hk.example.com", serverPort: 7000, subdomain: "office", hasToken: true });
    expect(runs).toHaveLength(1);
    expect(configs[0]).toContain('metadatas.token = "tok-1"');
    expect(dns.calls.find((call) => call.route === "/api/site/bind")?.body).toEqual({ slug: "office", token: "tok-1" });
    // The record's token comes through the eye button, never in the view.
    expect(tunnel.token("office")).toBe("tok-1");
    expect(JSON.stringify(ready)).not.toContain("tok-1");
    const callsBeforeDelete = dns.calls.length;
    const removed = await tunnel.deleteApplication("office");
    expect(removed.applications).toEqual([]);
    expect(removed.binding).toMatchObject({ bound: true, slug: "office" });
    expect(tunnel.token()).toBe("tok-1");
    expect(tunnel.token("office")).toBeNull();
    expect(dns.calls).toHaveLength(callsBeforeDelete);
    expect(runs).toHaveLength(1);
    expect(runs[0].killed).toBe(false);
    tunnel.dispose();
    const reopened = setup(dir, dns).tunnel;
    expect(reopened.view()).toMatchObject({ applications: [], binding: { bound: true, slug: "office" } });
    reopened.dispose();
  });

  it("stops tracking a deleted pending application and preserves user address records", async () => {
    const { tunnel, dns, dir } = setup();
    try {
      tunnel.update({ enabled: true, accessPassword: "secret1" });
      await tunnel.apply("office");
      await tunnel.apply("alice", { forUser: true });
      const userFile = path.join(dir, "user-addresses.json");
      const usersBefore = readFileSync(userFile, "utf8");
      await expect(tunnel.deleteApplication("alice")).rejects.toMatchObject({ code: "application_not_found" });
      const removed = await tunnel.deleteApplication("office");
      expect(removed.applications.map((record) => record.slug)).toEqual(["alice"]);
      expect(removed.status.message).toContain("还没有绑定地址");
      expect(readFileSync(userFile, "utf8")).toBe(usersBefore);
      dns.approve("office");
      const start = dns.calls.length;
      await tunnel.refresh();
      expect(dns.calls.slice(start).map((call) => call.body.slug)).toEqual(["alice"]);
      expect(tunnel.view().binding.bound).toBe(false);
    } finally {
      tunnel.dispose();
    }
  });

  it("keeps the token in the record even when another computer is connected, so it can bind later", async () => {
    const { tunnel, dns } = setup();
    await tunnel.apply("office");
    dns.approve("office");
    dns.connected.add("office");
    const view = await tunnel.refresh();
    expect(view.binding.bound).toBe(false);
    expect(view.applications[0]).toMatchObject({ status: "ready", current: false, hasToken: true, bindError: expect.stringMatching(/已经有电脑连着/) });
    expect(tunnel.token("office")).toBe("tok-1");
    dns.connected.clear();
    expect((await tunnel.bind("office", tunnel.token("office")!)).binding.bound).toBe(true);
    tunnel.dispose();
  });

  it("shows a turned-down application with its reason, and applies again", async () => {
    const { tunnel, dns } = setup();
    await tunnel.apply("home");
    for (const app of dns.apps) Object.assign(app, { status: "rejected", message: "标识不合适" });
    const view = await tunnel.refresh();
    expect(view.applications[0]).toMatchObject({ status: "rejected", message: "标识不合适", hasToken: false });
    expect((await tunnel.apply("home")).applications[0]).toMatchObject({ slug: "home", status: "pending", message: "" });
    tunnel.dispose();
  });
});

describe("binding this computer", () => {
  it("binds with the subdomain and the token, and says why when DNSMgr refuses", async () => {
    const dns = fakeDnsMgr();
    const other = setup(undefined, dns);
    await other.tunnel.apply("office");
    other.tunnel.dispose();

    const { tunnel, runs } = setup(undefined, dns);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await expect(tunnel.bind("office", "")).rejects.toMatchObject({ code: "bad_token", message: "请填写连接口令。" });
    await expect(tunnel.bind("office", "x")).rejects.toMatchObject({ code: "bind_refused", message: "这个地址还在审核，通过后再绑定" });
    dns.approve("office");
    await expect(tunnel.bind("office", "wrong")).rejects.toMatchObject({ message: expect.stringMatching(/对不上/) });
    await expect(tunnel.bind("nobody", "tok-1")).rejects.toMatchObject({ message: "没有这个标识的申请" });
    dns.connected.add("office");
    await expect(tunnel.bind("office", "tok-1")).rejects.toMatchObject({ message: expect.stringMatching(/已经有电脑连着/) });
    dns.connected.clear();

    const bound = await tunnel.bind("Office", " tok-1 ");
    expect(bound.binding).toMatchObject({ bound: true, slug: "office" });
    expect(runs).toHaveLength(1);
    // The token stays the same: the one the person keeps keeps working.
    expect(dns.tokenOf("office")).toBe("tok-1");
    expect(tunnel.token()).toBe("tok-1");
    // Applied from another computer: no record here.
    expect(bound.applications).toEqual([]);
    tunnel.dispose();
  });

  it("asks for the new token after the administrator resets it", async () => {
    const dns = fakeDnsMgr();
    const { tunnel, runs, configs } = setup(undefined, dns);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("office");
    dns.approve("office");
    await tunnel.refresh();
    expect(runs).toHaveLength(1);

    dns.reset("office");
    runs[0].say("[E] login to the server failed: invalid user or token");
    await tick();
    await tick();
    const view = tunnel.view();
    expect(view.binding).toMatchObject({ bound: false, slug: "office", error: expect.stringMatching(/拿到新口令后重新绑定/) });
    expect(view.status.message).toMatch(/拿到新口令后重新绑定/);

    const again = await tunnel.bind("office", dns.tokenOf("office"));
    expect(again.binding.bound).toBe(true);
    expect(configs.at(-1)).toContain('metadatas.token = "tok-2"');
    tunnel.dispose();
  });

  it("makes a bind code with the token, and notices when a WeChat account binds", async () => {
    const { tunnel, dns } = setup();
    await expect(tunnel.bindCode()).rejects.toMatchObject({ code: "not_bound" });
    await tunnel.apply("office");
    dns.approve("office");
    await tunnel.refresh();
    expect(await tunnel.bindCode()).toEqual({ image: "iVBORw0KGgo=", ticket: "Abcdefgh23456789", expiresIn: 600 });
    expect(dns.calls.at(-1)).toEqual({ route: "/api/site/bind-code", body: { slug: "office", token: "tok-1" } });
    for (const app of dns.apps) Object.assign(app, { wechat: true, nickname: "阿松", boundAt: 1700000000 });
    expect((await tunnel.refresh()).binding).toMatchObject({ wechat: true, nickname: "阿松", boundAt: 1700000000 });
    tunnel.dispose();
  });

  it("works for a computer whose token was typed in by hand, and says when DNSMgr cannot be reached", async () => {
    const dns = fakeDnsMgr();
    const first = setup(undefined, dns);
    await first.tunnel.apply("office");
    dns.approve("office");
    first.tunnel.dispose();

    const dir = mkdtempSync(path.join(tmpdir(), "aimiss-hand-"));
    writeFileSync(path.join(dir, "remote.json"), JSON.stringify({ enabled: false, subdomain: "office", sealedToken: "sealed:tok-1" }));
    const { tunnel } = setup(dir, dns);
    expect(tunnel.view().binding).toMatchObject({ bound: true, slug: "office" });
    expect((await tunnel.bindCode()).ticket).toBe("Abcdefgh23456789");
    dns.setDown(true);
    await expect(tunnel.refresh()).rejects.toMatchObject({ code: "api_unreachable" });
    expect(tunnel.view().binding.error).toBe("连不上 https://dns.test，稍后会再试。");
    tunnel.dispose();
  });
});

describe("a server whose nginx predates these endpoints", () => {
  it("says the server's nginx needs updating instead of asking to sign in", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aimiss-old-nginx-"));
    writeFileSync(path.join(dir, "frpc.exe"), "");
    const tunnel = createTunnel({
      dir,
      localPort: 4789,
      server: { server: "seekmeans.cn", serverPort: 5000, domain: "mm.seekmeans.cn", api: "https://dns.test" },
      bundledFrpc: path.join(dir, "frpc.exe"),
      seal: (secret) => `sealed:${secret}`,
      unseal: (sealed) => sealed.replace(/^sealed:/, ""),
      post: async () => ({ status: 401, body: { error: "login_required", message: "请先登录" } }),
      pollMs: () => 0,
    });
    await expect(tunnel.apply("office")).rejects.toMatchObject({ code: "api_outdated", message: expect.stringMatching(/nginx 配置是旧的/) });
    await expect(tunnel.bind("office", "tok")).rejects.toMatchObject({ code: "api_outdated" });
    tunnel.dispose();
  });
});

describe("remote access endpoints", () => {
  const servers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((close) => close()));
  });

  it("applies, binds, shows a record's token, and makes bind codes for the page, only from this desk", async () => {
    const { tunnel, dns } = setup();
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-apply-app-"));
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: path.join(root, "sessions") },
      listProcesses: () => [],
      spawn: () => {
        throw new Error("not used");
      },
    });
    const server = createApp(supervisor, undefined, undefined, undefined, tunnel);
    await listenLocal(server, 0);
    servers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (route: string, body?: unknown, origin = base) =>
      fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: body === undefined ? undefined : JSON.stringify(body) });

    expect((await post("/api/remote/apply", { subdomain: "office" }, "https://evil.example")).status).toBe(403);
    const bad = await post("/api/remote/apply", { subdomain: "No Spaces" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "bad_subdomain" });

    const applied = (await (await post("/api/remote/apply", { subdomain: "office" })).json()) as { applications: unknown[] };
    expect(applied.applications).toHaveLength(1);
    const early = await post("/api/remote/bind", { subdomain: "office", token: "x" });
    expect(early.status).toBe(400);
    expect(await early.json()).toEqual({ error: "bind_refused", message: "这个地址还在审核，通过后再绑定" });

    dns.approve("office");
    const refreshed = (await (await post("/api/remote/refresh")).json()) as { binding: { bound: boolean }; applications: Array<{ hasToken: boolean }> };
    expect(refreshed.binding.bound).toBe(true);
    expect(refreshed.applications[0].hasToken).toBe(true);
    expect(JSON.stringify(refreshed)).not.toContain("tok-1");
    const shown = await fetch(`${base}/api/remote/token?slug=office`);
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(await shown.json()).toEqual({ token: "tok-1" });

    const code = await post("/api/remote/bind-code");
    expect(code.headers.get("cache-control")).toBe("no-store");
    expect(await code.json()).toMatchObject({ ticket: "Abcdefgh23456789" });

    const remove = (slug: string, origin = base) =>
      fetch(`${base}/api/remote/applications/${slug}`, { method: "DELETE", headers: { origin } });
    expect((await remove("office", "https://evil.example")).status).toBe(403);
    const deleted = await remove("office");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ applications: [], binding: { bound: true, slug: "office" } });
    expect((await remove("office")).status).toBe(404);

    dns.setDown(true);
    expect((await post("/api/remote/refresh")).status).toBe(502);
    tunnel.dispose();
    supervisor.dispose();
  });
});

describe("switching on", () => {
  it("needs an access password, set before or in the same step", () => {
    const { tunnel, runs } = setup();
    expect(() => tunnel.update({ enabled: true })).toThrow(expect.objectContaining({ code: "access_password_required" }));
    expect(tunnel.view().enabled).toBe(false);
    expect(() => tunnel.update({ enabled: true, accessPassword: "short" })).toThrow(expect.objectContaining({ code: "bad_access_password" }));
    expect(tunnel.update({ enabled: true, accessPassword: "secret1" })).toMatchObject({ enabled: true, hasAccessPassword: true });
    // Off and on again: the password set before is enough.
    tunnel.update({ enabled: false });
    expect(tunnel.update({ enabled: true }).enabled).toBe(true);
    expect(runs).toHaveLength(0);
    tunnel.dispose();
  });
});

describe("a 用户管理 user's address", () => {
  it("publishes a preview proxy for the user without tying the main address to its status", async () => {
    const { tunnel, dns, runs, configs } = setup(undefined, undefined, 4790);
    try {
      tunnel.setUsers?.(["alice"]);
      tunnel.update({ enabled: true, accessPassword: "secret1" });
      await tunnel.apply("alice", { forUser: true });
      dns.approve("alice");
      await tunnel.refresh();
      expect(configs).toHaveLength(1);
      expect(configs[0]).toContain('subdomain = "alice-preview"');
      expect(configs[0]).toContain("localPort = 4790");
      vi.useFakeTimers();
      runs[0].say("[mirrormix-alice] start proxy error");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runs).toHaveLength(1);
      runs[0].say("[mirrormix-alice] start proxy success");
      runs[0].say("[mirrormix-alice-preview] start proxy error");
      expect(tunnel.userAddresses?.().alice.state).toBe("connected");
      expect(tunnel.previewOrigin("alice")).toBeNull();
      runs[0].say("[mirrormix-alice-preview] start proxy success");
      runs[0].say("[mirrormix-alice] connect to local service [127.0.0.1:4789] error: dial tcp: connection refused");
      runs[0].say("[mirrormix-alice-preview] connect to local service [127.0.0.1:4790] error: dial tcp: connection refused");
      expect(tunnel.userAddresses?.().alice.state).toBe("connected");
      expect(tunnel.previewOrigin("alice")).toBe("https://alice-preview.mm.seekmeans.cn");
      expect(tunnel.previewOrigin("bob")).toBeNull();
    } finally {
      tunnel.dispose();
      vi.useRealTimers();
    }
  });
  it("sees the preview proxy start when frpc names it with the frp user in front, as frpc 0.61 does", async () => {
    const { tunnel, dns, runs } = setup(undefined, undefined, 4790);
    try {
      tunnel.setUsers?.(["alice"]);
      tunnel.update({ enabled: true, accessPassword: "secret1" });
      await tunnel.apply("alice", { forUser: true });
      dns.approve("alice");
      await tunnel.refresh();
      runs[0].say("2026-12-04 10:42:32.120 [I] [client/control.go:168] [0a1b2c3d4e5f6a7b] [alice.mirrormix-alice] start proxy success");
      expect(tunnel.previewOrigin("alice")).toBeNull();
      runs[0].say("2026-12-04 10:42:32.121 [I] [client/control.go:168] [0a1b2c3d4e5f6a7b] [alice.mirrormix-alice-preview] start proxy success");
      expect(tunnel.previewOrigin("alice")).toBe("https://alice-preview.mm.seekmeans.cn");
      runs[0].say("[W] [alice.mirrormix-alice-preview] start error: proxy [alice.mirrormix-alice-preview] already exists");
      expect(tunnel.previewOrigin("alice")).toBeNull();
    } finally {
      tunnel.dispose();
    }
  });
  it("binds WeChat to the user's own address with that address's token, not this PC's", async () => {
    const { tunnel, dns } = setup();
    tunnel.setUsers?.(["alice"]);
    await expect(tunnel.userBindCode!("alice")).rejects.toMatchObject({ code: "no_address" });
    await tunnel.apply("alice", { forUser: true });
    dns.approve("alice");
    await tunnel.refresh();
    expect((await tunnel.userBindCode!("alice")).ticket).toBe("Abcdefgh23456789");
    expect(dns.calls.at(-1)).toEqual({ route: "/api/site/bind-code", body: { slug: "alice", token: dns.tokenOf("alice") } });
    expect(await tunnel.userWechat!("alice")).toMatchObject({ bound: false });
    const avatarUrl = "https://avatar.example.com/alice.jpg";
    for (const app of dns.apps) if (app.slug === "alice") Object.assign(app, { wechat: true, nickname: "小艾", avatarUrl, boundAt: 1700000001 });
    expect(await tunnel.userWechat!("alice")).toEqual({ bound: true, nickname: "小艾", avatarUrl, boundAt: 1700000001 });
    // Another user's address is not hers to bind.
    await expect(tunnel.userBindCode!("bob")).rejects.toMatchObject({ code: "no_address" });
    await tunnel.userWechatUnbind!("alice");
    expect(dns.calls.slice(-2)).toEqual([
      { route: "/api/site/unbind-wechat", body: { slug: "alice", token: dns.tokenOf("alice") } },
      { route: "/api/site/status", body: { slug: "alice", token: dns.tokenOf("alice") } },
    ]);
    expect(await tunnel.userWechat!("alice")).toEqual({ bound: false, nickname: "" });
    tunnel.dispose();
  });

  it("keeps the binding when DNSMgr does not expose WeChat unlinking", async () => {
    const { tunnel, dns } = setup(undefined, fakeDnsMgr(false));
    try {
      await tunnel.apply("alice", { forUser: true });
      dns.approve("alice");
      await tunnel.refresh();
      const [alice] = dns.apps;
      Object.assign(alice, { wechat: true, nickname: "小艾" });
      await expect(tunnel.userWechatUnbind!("alice")).rejects.toMatchObject({ code: "wechat_unbind_unavailable" });
      expect(await tunnel.userWechat!("alice")).toEqual({ bound: true, nickname: "小艾" });
    } finally {
      tunnel.dispose();
    }
  });

  it("is kept apart from remote.json, so an older copy rewriting that file does not lose it", async () => {
    const { dir, tunnel } = setup();
    tunnel.setUsers?.(["alice"]);
    await tunnel.apply("alice", { forUser: true });
    tunnel.dispose();
    expect(readFileSync(path.join(dir, "remote.json"), "utf8")).not.toContain("alice");
    expect(readFileSync(path.join(dir, "user-addresses.json"), "utf8")).toContain("alice");

    // An older MirrorMix shares ~/.mirrormix and saves remote.json knowing nothing of users.
    writeFileSync(path.join(dir, "remote.json"), JSON.stringify({ enabled: false, subdomain: "", sealedToken: "", applications: [] }));
    const again = setup(dir).tunnel;
    again.setUsers?.(["alice"]);
    expect(again.userAddresses?.().alice).toMatchObject({ application: "pending" });
    again.dispose();
  });

  it("moves a record saved in remote.json before the file existed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aimiss-apply-"));
    writeFileSync(
      path.join(dir, "remote.json"),
      JSON.stringify({ enabled: false, subdomain: "", sealedToken: "", applications: [{ slug: "bob", status: "ready", message: "", submittedAt: 1, sealedToken: "sealed:t", forUser: true }] }),
    );
    const { tunnel } = setup(dir);
    expect(tunnel.userAddresses?.().bob).toMatchObject({ application: "ready" });
    tunnel.setUsers?.(["bob"]);
    tunnel.update({ accessPassword: "secret1" });
    expect(readFileSync(path.join(dir, "user-addresses.json"), "utf8")).toContain("bob");
    expect(readFileSync(path.join(dir, "remote.json"), "utf8")).not.toContain("bob");
    tunnel.dispose();
  });
});

describe("a domain of the owner's own goes straight to the forwarding server", () => {
  it("binds with the subdomain and token as given, never asks the address service, and names the full host to frpc", async () => {
    const { tunnel, dns, runs, configs } = setup();
    tunnel.update({ accessPassword: "secret1", customDomain: "one.example.com" });
    const before = dns.calls.length;
    const view = await tunnel.bind("dev1", "my-frps-token");
    expect(view.binding).toMatchObject({ bound: true, slug: "dev1" });
    tunnel.update({ enabled: true });
    expect(runs).toHaveLength(1);
    expect(configs[0]).toContain('customDomains = ["dev1.one.example.com"]');
    expect(configs[0]).not.toContain('subdomain = "dev1"');
    expect(configs[0]).toContain('metadatas.token = "my-frps-token"');
    // The server from mirrormix.config.json, not one the address service assigned.
    expect(configs[0]).toContain('serverAddr = "seekmeans.cn"');
    expect(tunnel.view().status.url).toBe("https://dev1.one.example.com");
    await tunnel.refresh();
    await expect(tunnel.apply("other")).rejects.toMatchObject({ code: "custom_domain" });
    expect(dns.calls.length).toBe(before);
    tunnel.dispose();
  });
});
