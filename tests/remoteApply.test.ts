import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WechatAccounts, bindLabel, newlyBound } from "../client/src/WechatAccounts";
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
function fakeDnsMgr(supportsWechatUnlink = true, site: { suffix: string; frps: string; frpsPort: number; wechat?: boolean } = { suffix: "mm.example.com", frps: "hk.example.com", frpsPort: 7000 }) {
  // OneMgr's 微信申请 1.4: `wechats` is every account bound. Before it, an address had one, told in the answer itself.
  type Wechat = { id: string; nickname: string; bound_at: number; avatar_hash: string; avatar: string };
  type App = { slug: string; key: string; status: string; message: string; token: string; wechat: boolean; nickname: string; avatarUrl?: string; boundAt?: number; wechats?: Wechat[] };
  const apps: App[] = [];
  const connected = new Set<string>();
  const calls: Array<{ route: string; body: Record<string, unknown>; host: string }> = [];
  let down = false;
  let tokens = 0;
  const reply = (status: number, body: Record<string, unknown>): ApiResponse => ({ status, body });
  // Moved to another forwarding server at review (OneMgr 2.1.0): slug → that server's api.
  const moved = new Map<string, string>();
  const pcView = (app: App, avatars: unknown = []) => ({
    slug: app.slug,
    status: app.status,
    url: `https://${app.slug}.${site.suffix}`,
    tunnel: { user: app.slug, token: app.token, server: { host: site.frps, port: site.frpsPort } },
    bound: app.wechat,
    nickname: app.nickname,
    avatar_url: app.avatarUrl ?? "",
    bound_at: app.boundAt ?? null,
    // OneMgr says whether the forwarding server has its WeChat plugin; the shared service says nothing.
    ...(site.wechat === undefined ? {} : { wechat: site.wechat }),
    ...(app.wechats && {
      bound: app.wechats.length > 0,
      nickname: app.wechats.at(-1)?.nickname ?? "",
      bound_at: app.wechats.at(-1)?.bound_at ?? null,
      wechats: app.wechats.map(({ avatar, ...item }) => ({ ...item, ...((avatars as string[]).includes(item.id) ? { avatar } : {}) })),
    }),
  });
  const post = async (url: string, raw: unknown): Promise<ApiResponse> => {
    const { host, pathname: route } = new URL(url);
    const body = raw as Record<string, unknown>;
    calls.push({ route, body, host });
    if (down) throw new Error("ECONNREFUSED");
    const slug = String(body.slug ?? "");
    const app = apps.find((item) => item.slug === slug);
    const movedTo = moved.get(slug);
    if (movedTo && route === "/api/site/apply-status") return reply(200, { slug, status: "moved", message: "这个地址已转到另一台服务器", api: movedTo });
    if (movedTo && route !== "/api/site/apply") return reply(409, { error: "moved", message: "这个地址已转到另一台服务器", api: movedTo });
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
    if (route === "/api/site/status") return reply(200, pcView(app, body.avatars));
    if (route === "/api/site/bind-code") return reply(200, { ticket: "Abcdefgh23456789", expires_in: 600, page: "pages/home/home", image: "iVBORw0KGgo=" });
    if (route === "/api/site/unbind-wechat") {
      if (!supportsWechatUnlink) return reply(401, { error: "login_required" });
      if (app.wechats) {
        app.wechats = app.wechats.filter((item) => body.id !== undefined && item.id !== body.id);
        return reply(200, pcView(app));
      }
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
  return { apps, calls, connected, moved, post, approve, reset, tokenOf, setDown: (value: boolean) => void (down = value) };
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

/**
 * OneMgr after 外网申请装到每台执行机: the shared DNSMgr at dns.test, two forwarding servers each with its own at
 * api.<suffix>[:port], and a 负载 at lb.example.com whose assign picks one of them and whose locate finds a slug. `port` is the
 * forwarding servers' 网页端口: the entry never carries one, what they hand back may.
 */
function fakeOneMgr(port = 5443) {
  const central = fakeDnsMgr();
  const at = port === 443 ? "" : `:${port}`;
  const servers = {
    xjp: fakeDnsMgr(true, { suffix: `xjp.example.com${at}`, frps: "47.84.0.1", frpsPort: 5000, wechat: true }),
    wm: fakeDnsMgr(true, { suffix: `wm.example.com${at}`, frps: "47.93.0.1", frpsPort: 5000, wechat: false }),
  };
  type Name = keyof typeof servers;
  const apiOf = (name: Name) => `https://api.${name}.example.com${at}`;
  const nodeOf = (name: Name) => ({
    id: `srv-${name}`, api: apiOf(name), domain: `${name}.example.com`, public_port: port,
    server: { host: name === "xjp" ? "47.84.0.1" : "47.93.0.1", port: 5000 },
  });
  const calls: Array<{ host: string; route: string; body: Record<string, unknown> }> = [];
  let pick: Name = "xjp";
  let balancer = true;
  const post = async (url: string, raw: unknown): Promise<ApiResponse> => {
    const { host, pathname } = new URL(url);
    const body = raw as Record<string, unknown>;
    calls.push({ host, route: pathname, body });
    if (host === "dns.test") return central.post(url, raw);
    for (const name of Object.keys(servers) as Name[]) {
      if (host === `api.${name}.example.com${at}`) return servers[name].post(url, raw);
    }
    if (host === "lb.example.com" && balancer) {
      const holders = (Object.keys(servers) as Name[]).filter((name) =>
        servers[name].apps.some((app) => app.slug === body.slug && app.status !== "rejected"));
      if (pathname === "/api/site/assign") {
        if (holders.length) return { status: 409, body: { error: "taken", message: "这个标识已被占用" } };
        return { status: 200, body: { slug: body.slug, node: nodeOf(pick) } };
      }
      if (pathname === "/api/site/locate") {
        return holders.length ? { status: 200, body: { nodes: holders.map(nodeOf) } } : { status: 404, body: { error: "missing", message: "没有这个标识" } };
      }
    }
    // nginx's own page: no JSON.
    if (host.includes(".example.com")) return { status: 404, body: {} };
    throw new Error("ECONNREFUSED");
  };
  return {
    central, servers, calls, post, apiOf,
    pickNext: (name: Name) => void (pick = name),
    withoutBalancer: () => void (balancer = false),
    // A review that moves a pending application to another forwarding server, approved there.
    move: (slug: string, from: Name, to: Name) => {
      const app = servers[from].apps.find((item) => item.slug === slug)!;
      servers[to].apps.push({ ...app });
      servers[from].apps.splice(servers[from].apps.indexOf(app), 1);
      servers[from].moved.set(slug, apiOf(to));
      servers[to].approve(slug);
    },
  };
}

function setup(
  dir = mkdtempSync(path.join(tmpdir(), "aimiss-apply-")),
  dns = fakeDnsMgr(),
  previewPort?: number,
  post: (url: string, raw: unknown) => Promise<ApiResponse> = dns.post,
  lbDomain?: string,
  pollMs: (status: string) => number = () => 0,
) {
  const frpc = path.join(dir, "frpc.exe");
  writeFileSync(frpc, "");
  const fake = fakeFrpc();
  // frpc's config is removed as soon as frpc speaks; keep a copy of what it was started with.
  const configs: string[] = [];
  const tunnel = createTunnel({
    dir,
    localPort: 4789,
    previewPort,
    server: { server: "seekmeans.cn", serverPort: 5000, domain: "mm.example.com", api: "https://dns.test", ...(lbDomain ? { lbDomain } : {}) },
    spawn: (_file, args) => {
      configs.push(readFileSync(args[1], "utf8"));
      return fake.spawn();
    },
    bundledFrpc: frpc,
    seal: (secret) => `sealed:${secret}`,
    unseal: (sealed) => sealed.replace(/^sealed:/, ""),
    retryMs: () => 60_000,
    post,
    pollMs,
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

  it("unbinds: stops frpc, forgets the token, keeps the record's, and does not bind again by itself", async () => {
    const { tunnel, dns, runs } = setup();
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("office");
    dns.approve("office");
    await tunnel.refresh();
    expect(runs).toHaveLength(1);

    const off = await tunnel.unbind();
    expect(runs[0].killed).toBe(true);
    expect(runs).toHaveLength(1);
    expect(off).toMatchObject({ hasToken: false, subdomain: "office", binding: { bound: false, slug: "office" }, status: { state: "unbound" } });
    expect(off.binding.rebind).toBeUndefined();
    expect(off.applications[0]).toMatchObject({ slug: "office", status: "ready", current: false, hasToken: true });
    expect(tunnel.token()).toBeNull();
    expect(tunnel.token("office")).toBe("tok-1");

    // Checking with DNSMgr leaves it unbound: letting go was the point.
    const calls = dns.calls.length;
    expect((await tunnel.refresh()).binding.bound).toBe(false);
    expect(dns.calls.slice(calls).some((call) => call.route === "/api/site/bind")).toBe(false);
    expect(runs).toHaveLength(1);

    // Binding again is the same as the first time.
    expect((await tunnel.bind("office", "tok-1")).binding).toMatchObject({ bound: true, slug: "office" });
    expect(runs).toHaveLength(2);
    tunnel.dispose();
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
    expect(dns.calls.at(-1)).toEqual({ host: "dns.test", route: "/api/site/bind-code", body: { slug: "office", token: "tok-1" } });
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
    // It answers again: the notice goes with the first thing that succeeds, not at the next poll.
    dns.setDown(false);
    await tunnel.bindCode();
    expect(tunnel.view().binding.error).toBeUndefined();
    tunnel.dispose();
  });

  it("sends a request again when it got no answer, without reporting it, but never 申请", async () => {
    const dns = fakeDnsMgr();
    let lose = 0;
    const sent: string[] = [];
    const { tunnel } = setup(undefined, dns, undefined, async (url, raw) => {
      sent.push(new URL(url).pathname);
      if (lose-- > 0) throw new Error("timeout");
      return dns.post(url, raw);
    });
    lose = 1;
    await expect(tunnel.apply("office")).rejects.toMatchObject({ code: "api_unreachable" });
    expect(sent).toEqual(["/api/site/apply"]);
    lose = 0;
    await tunnel.apply("office");
    dns.approve("office");
    await tunnel.refresh();
    sent.length = 0;
    lose = 1;
    await tunnel.refresh();
    expect(sent).toEqual(["/api/site/status", "/api/site/status"]);
    expect(tunnel.view().binding).toMatchObject({ bound: true });
    expect(tunnel.view().binding.error).toBeUndefined();
    tunnel.dispose();
  });

  it("asks again soon after 连不上, not at the next quiet poll", async () => {
    const dns = fakeDnsMgr();
    const { tunnel } = setup(undefined, dns, undefined, dns.post, undefined, (status) => (status === "pending" ? 20 : 60_000));
    await tunnel.apply("office");
    dns.approve("office");
    await tunnel.refresh();
    dns.setDown(true);
    await expect(tunnel.refresh()).rejects.toMatchObject({ code: "api_unreachable" });
    dns.setDown(false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tunnel.view().binding).toMatchObject({ bound: true });
    expect(tunnel.view().binding.error).toBeUndefined();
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
      server: { server: "seekmeans.cn", serverPort: 5000, domain: "mm.example.com", api: "https://dns.test" },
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

    // 解绑 needs no DNSMgr: it works with the address service down too.
    expect((await post("/api/remote/unbind", undefined, "https://evil.example")).status).toBe(403);
    expect(tunnel.view().binding.bound).toBe(true);
    const unbound = await post("/api/remote/unbind");
    expect(unbound.status).toBe(200);
    expect(await unbound.json()).toMatchObject({ hasToken: false, binding: { bound: false, slug: "office" } });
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
      expect(tunnel.previewOrigin("alice")).toBe("https://alice-preview.mm.example.com");
      expect(tunnel.previewOrigin("bob")).toBeNull();
    } finally {
      tunnel.dispose();
      vi.useRealTimers();
    }
  });
  it("tries an address that is not connected again as soon as 刷新 is pressed", async () => {
    const { tunnel, dns, runs } = setup();
    try {
      tunnel.setUsers?.(["alice"]);
      tunnel.update({ enabled: true, accessPassword: "secret1" });
      await tunnel.apply("alice", { forUser: true });
      dns.approve("alice");
      await tunnel.refresh();
      expect(runs).toHaveLength(1);
      // A connected one is left alone.
      runs[0].say("[mirrormix-alice] start proxy success");
      await tunnel.refreshUsers?.();
      expect(runs).toHaveLength(1);
      runs[0].say("[mirrormix-alice] start proxy error");
      expect(tunnel.userAddresses?.().alice.state).toBe("error");
      await tunnel.refreshUsers?.();
      expect(runs).toHaveLength(2);
      expect(tunnel.userAddresses?.().alice.state).toBe("starting");
    } finally {
      tunnel.dispose();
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
      expect(tunnel.previewOrigin("alice")).toBe("https://alice-preview.mm.example.com");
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
    expect(dns.calls.at(-1)).toEqual({ host: "dns.test", route: "/api/site/bind-code", body: { slug: "alice", token: dns.tokenOf("alice") } });
    expect(await tunnel.userWechat!("alice")).toMatchObject({ bound: false });
    const avatarUrl = "https://avatar.example.com/alice.jpg";
    for (const app of dns.apps) if (app.slug === "alice") Object.assign(app, { wechat: true, nickname: "小艾", avatarUrl, boundAt: 1700000001 });
    const account = { nickname: "小艾", avatarUrl, boundAt: 1700000001 };
    expect(await tunnel.userWechat!("alice")).toEqual({ bound: true, ...account, accounts: [account] });
    // Another user's address is not hers to bind.
    await expect(tunnel.userBindCode!("bob")).rejects.toMatchObject({ code: "no_address" });
    await tunnel.userWechatUnbind!("alice");
    expect(dns.calls.slice(-2)).toEqual([
      { host: "dns.test", route: "/api/site/unbind-wechat", body: { slug: "alice", token: dns.tokenOf("alice") } },
      { host: "dns.test", route: "/api/site/status", body: { slug: "alice", token: dns.tokenOf("alice") } },
    ]);
    expect(await tunnel.userWechat!("alice")).toEqual({ bound: false, nickname: "", accounts: [] });
    tunnel.dispose();
  });

  describe("several WeChat accounts on one address", () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const wechat = (n: number, nickname: string, avatar = `data:image/png;base64,${png.toString("base64")}`) =>
      ({ id: `u_${n}`, nickname, bound_at: 1700000000 + n, avatar_hash: `aaaaaaaaaaa${n}`, avatar });

    it("lists this PC's, fetches each picture once, and unlinks only the one named", async () => {
      const { dir, tunnel, dns } = setup();
      await tunnel.apply("office");
      dns.approve("office");
      await tunnel.refresh();
      expect(tunnel.view().binding.wechats).toEqual([]);
      const [office] = dns.apps;
      // The second one's picture is not one.
      office.wechats = [wechat(1, "小明"), wechat(2, "小红", "data:text/html;base64,PGI+"), wechat(3, "小刚")];
      const before = dns.calls.length;
      expect((await tunnel.refresh()).binding).toMatchObject({ wechat: true, nickname: "小刚", boundAt: 1700000003 });
      await tick();
      const url = (n: number) => ({ avatarUrl: `/api/wechat-avatar/aaaaaaaaaaa${n}` });
      expect(tunnel.view().binding.wechats).toEqual([
        { id: "u_1", nickname: "小明", boundAt: 1700000001, ...url(1) },
        { id: "u_2", nickname: "小红", boundAt: 1700000002 },
        { id: "u_3", nickname: "小刚", boundAt: 1700000003, ...url(3) },
      ]);
      expect(tunnel.wechatAvatar!("aaaaaaaaaaa1")).toEqual({ type: "image/png", data: png });
      expect(tunnel.wechatAvatar!("aaaaaaaaaaa2")).toBeNull();
      await tunnel.refresh();
      await tick();
      expect(dns.calls.slice(before).map((call) => call.body.avatars)).toEqual([undefined, ["u_1", "u_2", "u_3"], undefined]);

      expect((await tunnel.wechatUnbind!("u_3")).binding).toMatchObject({ wechat: true, nickname: "小红", wechats: [{ id: "u_1" }, { id: "u_2" }] });
      expect(dns.calls.at(-2)).toMatchObject({ route: "/api/site/unbind-wechat", body: { slug: "office", id: "u_3" } });
      // Without an id the server would unlink everybody: refused once there can be several.
      await expect(tunnel.wechatUnbind!()).rejects.toMatchObject({ code: "wechat_unbind_failed" });
      await expect(tunnel.wechatUnbind!("everyone")).rejects.toMatchObject({ code: "bad_request" });
      expect(office.wechats).toHaveLength(2);
      tunnel.dispose();

      // Kept for the next start, without the pictures.
      const saved = JSON.parse(readFileSync(path.join(dir, "remote.json"), "utf8"));
      expect(saved.wechat.accounts[0]).toEqual({ id: "u_1", nickname: "小明", boundAt: 1700000001, avatarHash: "aaaaaaaaaaa1" });
      const again = setup(dir, dns);
      expect(again.tunnel.view().binding.wechats.map((item) => item.nickname)).toEqual(["小明", "小红"]);
      again.tunnel.dispose();
      // Saved before there could be several.
      delete saved.wechat.accounts;
      writeFileSync(path.join(dir, "remote.json"), JSON.stringify(saved));
      const older = setup(dir, dns);
      expect(older.tunnel.view().binding.wechats).toEqual([{ nickname: "小红", boundAt: 1700000002 }]);
      older.tunnel.dispose();
    });

    it("lists a user's own with the pictures already there, and unlinks one", async () => {
      const { tunnel, dns } = setup();
      await tunnel.apply("alice", { forUser: true });
      dns.approve("alice");
      await tunnel.refresh();
      dns.apps[0].wechats = [wechat(1, "小艾"), wechat(2, "小艾的另一个")];
      expect(await tunnel.userWechat!("alice")).toEqual({
        bound: true,
        nickname: "小艾的另一个",
        boundAt: 1700000002,
        avatarUrl: "/api/wechat-avatar/aaaaaaaaaaa2",
        accounts: [
          { id: "u_1", nickname: "小艾", boundAt: 1700000001, avatarUrl: "/api/wechat-avatar/aaaaaaaaaaa1" },
          { id: "u_2", nickname: "小艾的另一个", boundAt: 1700000002, avatarUrl: "/api/wechat-avatar/aaaaaaaaaaa2" },
        ],
      });
      await tunnel.userWechatUnbind!("alice", "u_1");
      expect((await tunnel.userWechat!("alice")).accounts.map((item) => item.id)).toEqual(["u_2"]);
      tunnel.dispose();
    });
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
      expect(await tunnel.userWechat!("alice")).toEqual({ bound: true, nickname: "小艾", accounts: [{ nickname: "小艾" }] });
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

describe("a 用户管理 user's address on a forwarding server of its own", () => {
  const REFUSED = "2026-12-25 14:51:22.120 [E] [client/service.go:295] login to the server failed: invalid user or token. With loginFailExit enabled, no additional retries will be attempted";
  const statusCalls = (one: ReturnType<typeof fakeOneMgr>, slug: string) =>
    one.calls.filter((call) => call.route === "/api/site/status" && call.body.slug === slug);

  it("connects to the frps of the server a review moved it to, not the one assign named", async () => {
    const one = fakeOneMgr();
    const { tunnel, configs } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    tunnel.setUsers?.(["alice"]);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    one.pickNext("wm");
    await tunnel.apply("alice", { forUser: true });
    one.move("alice", "wm", "xjp");
    await tunnel.refresh();
    expect(configs).toHaveLength(1);
    expect(configs[0]).toContain('serverAddr = "47.84.0.1"');
    expect(configs[0]).toContain(`metadatas.token = "${one.servers.xjp.tokenOf("alice")}"`);
    expect(tunnel.userAddresses?.().alice.url).toBe("https://alice.xjp.example.com:5443");
    tunnel.dispose();
  });

  it("puts right a record saved with the old server once that server refuses it, asking at most once in 30 s", async () => {
    const one = fakeOneMgr();
    const dir = mkdtempSync(path.join(tmpdir(), "aimiss-apply-"));
    // As left by the version that followed the move for the api and the address but not for the frps.
    one.servers.xjp.apps.push({ slug: "alice", key: "k1", status: "ready", message: "", token: "tok-a", wechat: false, nickname: "" });
    writeFileSync(path.join(dir, "remote.json"), JSON.stringify({ enabled: true, subdomain: "", sealedToken: "", accessHash: "x", applications: [] }));
    writeFileSync(path.join(dir, "user-addresses.json"), JSON.stringify({ version: 1, applications: [{
      slug: "alice", status: "ready", message: "", submittedAt: 1, sealedKey: "sealed:k1", sealedToken: "sealed:tok-a", domain: "lb.example.com",
      api: one.apiOf("xjp"), site: "xjp.example.com:5443", server: { server: "47.93.0.1", serverPort: 5000 },
    }] }));
    const { tunnel, runs, configs } = setup(dir, one.central, undefined, one.post, "lb.example.com");
    tunnel.setUsers?.(["alice"]);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toContain('serverAddr = "47.93.0.1"');
    runs[0].say(REFUSED);
    runs[0].say(REFUSED);
    await tick();
    expect(statusCalls(one, "alice")).toHaveLength(1);
    expect(runs[0].killed).toBe(true);
    expect(configs).toHaveLength(2);
    expect(configs[1]).toContain('serverAddr = "47.84.0.1"');
    runs[1].say("[alice.mirrormix-alice] start proxy success");
    expect(tunnel.userAddresses?.().alice.state).toBe("connected");
    // Saved: the next start goes there at once.
    expect(JSON.parse(readFileSync(path.join(dir, "user-addresses.json"), "utf8")).applications[0].server).toEqual({ server: "47.84.0.1", serverPort: 5000 });
    // Refused again right after: nothing new to ask yet, and the same frpc is left to retry.
    runs[1].say(REFUSED);
    await tick();
    expect(statusCalls(one, "alice")).toHaveLength(1);
    expect(configs).toHaveLength(2);
    tunnel.dispose();
  });

  it("fetches the new token after the administrator resets a user's", async () => {
    const { tunnel, dns, runs, configs } = setup();
    tunnel.setUsers?.(["alice"]);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("alice", { forUser: true });
    dns.approve("alice");
    await tunnel.refresh();
    dns.reset("alice");
    runs[0].say(REFUSED);
    await tick();
    expect(runs[0].killed).toBe(true);
    expect(configs.at(-1)).toContain(`metadatas.token = "${dns.tokenOf("alice")}"`);
    tunnel.dispose();
  });

  it("asks the user's own forwarding server about WeChat, and offers it only where that server can bind", async () => {
    const one = fakeOneMgr();
    const { tunnel } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    tunnel.setUsers?.(["alice", "bob"]);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    one.pickNext("xjp");
    await tunnel.apply("alice", { forUser: true });
    one.servers.xjp.approve("alice");
    one.pickNext("wm");
    await tunnel.apply("bob", { forUser: true });
    one.servers.wm.approve("bob");
    await tunnel.refresh();
    expect((await tunnel.userBindCode!("alice")).ticket).toBe("Abcdefgh23456789");
    expect(one.calls.at(-1)).toMatchObject({ host: "api.xjp.example.com:5443", route: "/api/site/bind-code" });
    expect(await tunnel.userWechat!("alice")).toEqual({ bound: false, nickname: "", accounts: [] });
    expect(await tunnel.userWechat!("bob")).toEqual({ bound: false, nickname: "", accounts: [], available: false });
    expect(one.calls.at(-1)).toMatchObject({ host: "api.wm.example.com:5443", route: "/api/site/status" });
    tunnel.dispose();
  });

  it("offers this PC's own 绑定微信 under an entry only when its forwarding server can bind", async () => {
    for (const [server, offered] of [["xjp", true], ["wm", false]] as const) {
      const one = fakeOneMgr();
      const { tunnel } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
      tunnel.update({ enabled: true, accessPassword: "secret1" });
      one.pickNext(server);
      await tunnel.apply("office");
      one.servers[server].approve("office");
      await tunnel.refresh();
      expect(tunnel.view().binding).toMatchObject({ bound: true, wechatAvailable: offered });
      tunnel.dispose();
    }
  });

  it("直连: connects to the frps that forwarding server names, though nothing was assigned", async () => {
    const one = fakeOneMgr(443);
    const { tunnel, configs } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    tunnel.setUsers?.(["alice"]);
    tunnel.update({ enabled: true, accessPassword: "secret1", entryMode: "direct", customDomain: "xjp.example.com" });
    await tunnel.apply("alice", { forUser: true });
    one.servers.xjp.approve("alice");
    await tunnel.refresh();
    expect(configs).toHaveLength(1);
    expect(configs[0]).toContain('serverAddr = "47.84.0.1"');
    tunnel.dispose();
  });
});

describe("负载 / 直连", () => {
  it("shows a 负载 application under the 负载域名 until approved, then under its forwarding server's own", async () => {
    const one = fakeOneMgr();
    const { dir, tunnel, configs } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("dev1");
    expect(tunnel.view().applications).toMatchObject([{ slug: "dev1", status: "pending", site: "lb.example.com" }]);
    one.servers.xjp.approve("dev1");
    await tunnel.refresh();
    await tick();
    expect(tunnel.view().applications).toMatchObject([{ slug: "dev1", status: "ready", site: "xjp.example.com:5443" }]);
    expect(tunnel.view()).toMatchObject({ domain: "xjp.example.com:5443", server: "47.84.0.1", status: { url: "https://dev1.xjp.example.com:5443" } });
    // frpc still registers its name on the forwarding server's own frps.
    expect(configs.at(-1)).toContain('serverAddr = "47.84.0.1"');
    // /api/site/status answers with the forwarding server's own url.
    await tunnel.refresh();
    expect(tunnel.view().status.url).toBe("https://dev1.xjp.example.com:5443");
    expect(tunnel.origin()).toBe("https://dev1.xjp.example.com:5443");
    tunnel.dispose();

    // A token that stopped working is no approved binding any more: back to the 负载域名.
    const file = path.join(dir, "remote.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), tokenDead: "连接口令已经失效", sealedToken: "" }));
    const again = setup(dir, one.central, undefined, one.post, "lb.example.com");
    expect(again.tunnel.view()).toMatchObject({ domain: "lb.example.com", status: { url: "https://dev1.lb.example.com" } });
    again.tunnel.dispose();
  });

  it("starts on the configured 负载域名 and applies through the balancer", async () => {
    const one = fakeOneMgr();
    const { tunnel } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    expect(tunnel.view()).toMatchObject({ customDomain: "lb.example.com", lbDomain: "lb.example.com", defaultLbDomain: "lb.example.com" });
    expect(tunnel.view().entryMode).toBeUndefined();
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("dev1");
    expect(one.calls.map((call) => `${call.host}${call.route}`)).toEqual(["lb.example.com/api/site/assign", "api.xjp.example.com:5443/api/site/apply"]);
    tunnel.dispose();
  });

  it("直连 goes straight to api.<domain> without asking the balancer, and switching back keeps the 直连 domain", async () => {
    const one = fakeOneMgr(443);
    const { tunnel } = setup(undefined, one.central, undefined, one.post, "lb.example.com");
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    expect(() => tunnel.update({ entryMode: "direct" })).toThrow(expect.objectContaining({ code: "bad_domain" }));
    expect(() => tunnel.update({ entryMode: "direct", customDomain: "xjp.example.com:5443" })).toThrow(expect.objectContaining({ code: "bad_domain" }));
    expect(tunnel.update({ entryMode: "direct", customDomain: "https://XJP.example.com/" })).toMatchObject({ entryMode: "direct", customDomain: "xjp.example.com", directDomain: "xjp.example.com" });
    await tunnel.apply("dev1");
    expect(one.calls.map((call) => `${call.host}${call.route}`)).toEqual(["api.xjp.example.com/api/site/apply"]);
    one.calls.length = 0;
    await tunnel.bind("dev1", "tok-x").catch(() => undefined);
    expect(one.calls.some((call) => call.host === "lb.example.com")).toBe(false);

    const back = tunnel.update({ entryMode: "lb" });
    expect(back).toMatchObject({ customDomain: "lb.example.com", directDomain: "xjp.example.com" });
    expect(back.entryMode).toBeUndefined();
    expect(tunnel.update({ entryMode: "direct" })).toMatchObject({ entryMode: "direct", customDomain: "xjp.example.com" });
    // A 负载域名 of the page's own, and empty again for the config's
    expect(tunnel.update({ entryMode: "lb", customDomain: "other.example.com" })).toMatchObject({ customDomain: "other.example.com", lbDomain: "other.example.com" });
    expect(tunnel.update({ entryMode: "lb", customDomain: "" })).toMatchObject({ customDomain: "lb.example.com", lbDomain: "lb.example.com" });
    tunnel.dispose();
  });

  it("reads a save from before: the shared service gives way to the 负载域名, a 指定域名 stays as the 负载 entry", () => {
    const one = fakeOneMgr();
    const plain = mkdtempSync(path.join(tmpdir(), "aimiss-apply-"));
    writeFileSync(path.join(plain, "remote.json"), JSON.stringify({ enabled: false, subdomain: "dev1", sealedToken: "sealed:t", boundDomain: "mm.example.com" }));
    const first = setup(plain, one.central, undefined, one.post, "lb.example.com");
    expect(first.tunnel.view()).toMatchObject({ customDomain: "lb.example.com", binding: { bound: false, rebind: true } });
    first.tunnel.dispose();

    const entry = mkdtempSync(path.join(tmpdir(), "aimiss-apply-"));
    writeFileSync(path.join(entry, "remote.json"), JSON.stringify({ enabled: false, subdomain: "", sealedToken: "", customDomain: "xjp.example.com" }));
    const second = setup(entry, one.central, undefined, one.post, "lb.example.com");
    expect(second.tunnel.view()).toMatchObject({ customDomain: "xjp.example.com", lbDomain: "xjp.example.com", defaultLbDomain: "lb.example.com" });
    second.tunnel.dispose();
  });
});

describe("a 指定域名 (OneMgr)", () => {
  it("takes the entry as a forwarding server when it cannot assign: applies at api.<entry>, binds, and shows the url it gave", async () => {
    const one = fakeOneMgr(443);
    const { tunnel, runs, configs } = setup(undefined, one.central, undefined, one.post);
    tunnel.update({ enabled: true, accessPassword: "secret1", customDomain: "https://XJP.example.com/" });
    expect(tunnel.view().customDomain).toBe("xjp.example.com");
    const applied = await tunnel.apply("dev1");
    expect(applied.applications).toEqual([expect.objectContaining({ slug: "dev1", status: "pending", domain: "xjp.example.com" })]);
    expect(applied.status).toMatchObject({ state: "unbound", message: "申请还在审核，通过后会自动绑定并连上。" });
    expect(one.calls.map((call) => `${call.host}${call.route}`)).toEqual([
      "xjp.example.com/api/site/assign",
      "api.xjp.example.com/api/site/apply",
    ]);
    expect(runs).toHaveLength(0);

    one.servers.xjp.approve("dev1");
    const ready = await tunnel.refresh();
    expect(ready.binding).toMatchObject({ bound: true, slug: "dev1" });
    expect(runs).toHaveLength(1);
    // Always a subdomain: OneMgr's frps 鉴权 refuses customDomains. Its frps, over TCP.
    expect(configs[0]).toContain('subdomain = "dev1"');
    expect(configs[0]).not.toContain("customDomains");
    expect(configs[0]).toContain('serverAddr = "47.84.0.1"');
    expect(configs[0]).not.toContain("transport.protocol");
    expect(ready.status.url).toBe("https://dev1.xjp.example.com");
    expect(ready.domain).toBe("xjp.example.com");
    expect(one.central.calls).toHaveLength(0);

    // Binding by hand: the entry has no locate either, so it is asked itself.
    await tunnel.unbind();
    await expect(tunnel.bind("dev1", "wrong")).rejects.toMatchObject({ code: "bind_refused" });
    expect(one.calls.at(-1)).toMatchObject({ host: "api.xjp.example.com", route: "/api/site/bind" });
    tunnel.dispose();
  });

  it("asks the balancer where to apply, follows a move at review, and another PC finds the address with locate", async () => {
    const one = fakeOneMgr();
    const { tunnel, configs } = setup(undefined, one.central, undefined, one.post);
    tunnel.update({ enabled: true, accessPassword: "secret1", customDomain: "lb.example.com" });
    one.pickNext("wm");
    await tunnel.apply("dev1");
    expect(one.calls.map((call) => `${call.host}${call.route}`)).toEqual([
      "lb.example.com/api/site/assign",
      "api.wm.example.com:5443/api/site/apply",
    ]);
    // Nothing of the forwarding server leaks into the page's record.
    expect(JSON.stringify(tunnel.view().applications)).not.toContain("api.wm");

    // The review moves it to xjp and approves it there: refresh follows, keeps asking xjp, and binds there.
    one.move("dev1", "wm", "xjp");
    const ready = await tunnel.refresh();
    expect(ready.binding).toMatchObject({ bound: true, slug: "dev1" });
    expect(ready.status.url).toBe("https://dev1.xjp.example.com:5443");
    expect(configs.at(-1)).toContain('serverAddr = "47.84.0.1"');
    expect(one.calls.slice(2).map((call) => `${call.host}${call.route}`)).toEqual([
      "api.wm.example.com:5443/api/site/apply-status",
      "api.xjp.example.com:5443/api/site/apply-status",
      "api.xjp.example.com:5443/api/site/bind",
      // The binding is checked where it lives.
      "api.xjp.example.com:5443/api/site/status",
    ]);
    await tunnel.refresh();
    expect(one.calls.at(-1)).toMatchObject({ host: "api.xjp.example.com:5443", route: "/api/site/status" });
    tunnel.dispose();

    // Another PC, with the subdomain and token only: locate on the balancer says xjp.
    const other = setup(undefined, one.central, undefined, one.post);
    other.tunnel.update({ enabled: true, accessPassword: "secret1", customDomain: "lb.example.com" });
    const before = one.calls.length;
    const bound = await other.tunnel.bind("dev1", one.servers.xjp.tokenOf("dev1"));
    expect(bound).toMatchObject({ binding: { bound: true, slug: "dev1" }, status: { url: "https://dev1.xjp.example.com:5443" } });
    expect(one.calls.slice(before).map((call) => `${call.host}${call.route}`)).toEqual([
      "lb.example.com/api/site/locate",
      "api.xjp.example.com:5443/api/site/bind",
    ]);
    // A subdomain nobody holds is refused without asking any forwarding server.
    await other.tunnel.unbind();
    await expect(other.tunnel.bind("nobody", "x")).rejects.toMatchObject({ code: "bind_refused", message: "没有这个标识的申请。" });
    other.tunnel.dispose();
  });

  it("names the entry when neither it nor api.<entry> can be reached", async () => {
    const { tunnel } = setup(undefined, undefined, undefined, async () => {
      throw new Error("ECONNRESET");
    });
    tunnel.update({ enabled: true, accessPassword: "secret1", customDomain: "one.example.com" });
    await expect(tunnel.apply("dev1")).rejects.toMatchObject({
      code: "api_unreachable",
      message: "连不上 https://one.example.com，也连不上 https://api.one.example.com。",
    });
    tunnel.dispose();
  });

  it("refuses an entry that is not a host", () => {
    const { tunnel } = setup();
    expect(() => tunnel.update({ customDomain: "not a domain" })).toThrow(expect.objectContaining({ code: "bad_domain" }));
    // No port: the entry is a name the server's Nginx routes on 443.
    for (const bad of ["one.example.com:5445", "one.example.com:443", "https://one.example.com:5445/"]) {
      expect(() => tunnel.update({ customDomain: bad })).toThrow(expect.objectContaining({ code: "bad_domain" }));
    }
    expect(tunnel.update({ customDomain: " https://One.Example.com/ " }).customDomain).toBe("one.example.com");
    tunnel.dispose();
  });

  it("keeps each domain's applications and binding apart, and binds again when changed back", async () => {
    const one = fakeOneMgr();
    const dns = one.central;
    const { dir, tunnel, runs, configs } = setup(undefined, dns, undefined, one.post);
    tunnel.update({ enabled: true, accessPassword: "secret1" });
    await tunnel.apply("office");
    dns.approve("office");
    expect((await tunnel.refresh()).binding).toMatchObject({ bound: true, slug: "office" });
    expect(runs).toHaveLength(1);

    // Another domain: the default binding does not hold there, and its applications are not listed.
    const own = tunnel.update({ customDomain: "lb.example.com" });
    expect(own).toMatchObject({ applications: [], status: { state: "unbound" }, binding: { bound: false, slug: "office", rebind: true } });
    expect(runs).toHaveLength(1);
    await tunnel.apply("dev1");
    one.servers.xjp.approve("dev1");
    expect((await tunnel.refresh()).applications).toEqual([expect.objectContaining({ slug: "dev1", current: true })]);
    expect(runs).toHaveLength(2);
    expect(configs.at(-1)).toContain('subdomain = "dev1"');

    // Back to the default: the binding made under it returns and connects, checked with the shared DNSMgr.
    const back = tunnel.update({ customDomain: "" });
    expect(back.binding).toMatchObject({ bound: true, slug: "office" });
    expect(back.status.url).toBe("https://office.mm.example.com");
    expect(back.applications).toEqual([expect.objectContaining({ slug: "office", current: true })]);
    expect(runs).toHaveLength(3);
    expect(configs.at(-1)).toContain('subdomain = "office"');
    await tick();
    expect(one.calls.at(-1)).toMatchObject({ host: "dns.test", route: "/api/site/status", body: { slug: "office" } });

    // And to the entry again: the dev1 binding made there comes back, with its forwarding server and address.
    const again = tunnel.update({ customDomain: "lb.example.com" });
    expect(again).toMatchObject({ binding: { bound: true, slug: "dev1" }, status: { url: "https://dev1.xjp.example.com:5443" } });
    await tick();
    expect(one.calls.at(-1)).toMatchObject({ host: "api.xjp.example.com:5443", route: "/api/site/status" });
    tunnel.dispose();

    // A save from before bindings were put aside per domain has only the dev1 one. Back on the default, the approved
    // application in 申请记录 still holds the token and binds again by itself.
    const saved = JSON.parse(readFileSync(path.join(dir, "remote.json"), "utf8"));
    delete saved.domainBindings;
    delete saved.boundDomain;
    writeFileSync(path.join(dir, "remote.json"), JSON.stringify(saved));
    const older = setup(dir, dns, undefined, one.post);
    expect(older.tunnel.view().binding).toMatchObject({ bound: true, slug: "dev1" });
    const restored = older.tunnel.update({ customDomain: "" });
    expect(restored).toMatchObject({ status: { state: "unbound" }, binding: { bound: false, rebind: true } });
    await tick();
    await older.tunnel.refresh();
    expect(older.tunnel.view()).toMatchObject({ binding: { bound: true, slug: "office" }, status: { state: "starting" } });
    expect(older.configs.at(-1)).toContain('metadatas.token = "tok-1"');
    older.tunnel.dispose();
  });
});

describe("the 绑定微信 dialog", () => {
  it("keeps asking whether the code was scanned while the page underneath renders again every 2 s", () => {
    // Every render hands the dialog a new `check` and `onClose`. An effect that depended on one started its 3 s wait
    // over each time, so the wait never ran out and the code stayed up after the binding.
    const source = readFileSync("client/src/Remote.tsx", "utf8");
    const dialog = source.slice(source.indexOf("export function BindDialog("));
    const dependencies = [...dialog.matchAll(/\n  \}, \[([^\]]*)\]\);/g)].map((match) => match[1].split(",").map((name) => name.trim()));
    expect(dependencies.length).toBeGreaterThan(4);
    for (const names of dependencies) {
      expect(names).not.toContain("check");
      expect(names).not.toContain("onClose");
    }
    expect(dialog).toContain("latest.current.check()");
  });

  it("takes only an account bound since it opened as the one that scanned", () => {
    const at = (id: string, boundAt: number) => ({ id, nickname: id, boundAt });
    const [a, b, c] = [at("a", 1), at("b", 2), at("c", 3)];
    expect(newlyBound([], [])).toBeNull();
    expect(newlyBound([], [a])).toBe(a);
    expect(newlyBound([a, b], [a, b, c])).toBe(c);
    // The last one was unlinked elsewhere meanwhile: nobody scanned.
    expect(newlyBound([a, b], [a])).toBeNull();
    // The same account scanned again.
    expect(newlyBound([a, b], [b, at("a", 4)])).toEqual(at("a", 4));
  });
});

describe("the bound WeChat accounts", () => {
  it("shows each with its own 解绑, and says when another would replace the one there is", () => {
    const html = renderToStaticMarkup(createElement(WechatAccounts, {
      accounts: [{ id: "u_1", nickname: "小明", avatarUrl: "/api/wechat-avatar/aa" }, { id: "u_2", nickname: "" }],
      unbind: async () => undefined,
    }));
    expect(html).toContain('aria-label="解绑 小明"');
    expect(html).toContain('src="/api/wechat-avatar/aa"');
    expect(html).toContain("没有昵称的微信");
    expect(html.match(/>解绑<\/button>/g)).toHaveLength(2);
    expect(bindLabel([])).toBe("绑定微信");
    expect(bindLabel([{ id: "u_1", nickname: "小明" }])).toBe("再绑一个微信");
    // A server from before several accounts names none.
    expect(bindLabel([{ nickname: "小明" }])).toBe("换一个微信");
  });
});
