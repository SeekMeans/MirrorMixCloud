import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { RoleRow, RoleToolsEditor, roleSummary } from "../client/src/Users";
import { DEFAULT_CLAUDE_MODEL, launchSpec } from "../src/process/launch";
import type { Supervisor } from "../src/process/supervisor";
import { createApp, listenLocal } from "../src/server/app";
import { createSettingsStore } from "../src/settings/toolSettings";
import { modelAllowed } from "../src/shared/roles";
import type { ToolBins } from "../src/shared/types";
import { createUserStore } from "../src/users/userStore";

const temp = () => realpathSync.native(mkdtempSync(path.join(tmpdir(), "mm-roles-")));

describe("roles in the user store", () => {
  it("keeps roles with their tools and models, and binds users to them", () => {
    const dir = temp();
    const file = path.join(dir, "users.json");
    const users = createUserStore(file);
    users.setRoot(path.join(dir, "ws"));
    expect(() => users.saveRole({ name: " " })).toThrow("bad_role");
    const made = users.saveRole({
      name: "开发",
      tools: { claude: ["sonnet", "sonnet", "claude-opus-5-6", "--bad", "two words", 5], cursor: ["ignored"], nonsense: [], deepseek: "yes" },
    });
    const [role] = made.roles;
    // Model ids only where MirrorMixCloud can hold a tool to them; a tool it does not know, or one not listed, is out.
    expect(role).toMatchObject({ name: "开发", tools: { claude: ["sonnet", "claude-opus-5-6"], cursor: [] } });
    expect(() => users.saveRole({ name: "开发" })).toThrow("role_exists");
    expect(() => users.saveRole({ name: "x" }, "00000000-0000-0000-0000-000000000000")).toThrow("unknown_role");

    expect(() => users.add({ slug: "carol", password: "carol-pw", role: "nope" })).toThrow("unknown_role");
    users.add({ slug: "alice", password: "alice-pw", role: role.id });
    users.add({ slug: "bob", password: "bob-pw!" });
    expect(users.view().users.map((user) => user.role)).toEqual([role.id, ""]);
    expect(users.access("alice")).toEqual({ tools: { claude: ["sonnet", "claude-opus-5-6"], cursor: [] } });
    // No role holds nothing back, and neither does being an admin.
    expect(users.access("bob")).toBeNull();
    users.update("alice", { admin: true });
    expect(users.access("alice")).toBeNull();
    users.update("alice", { admin: false });

    // Kept across a restart, renamed in place, and not removed from under a user.
    const again = createUserStore(file);
    expect(again.access("alice")?.tools.claude).toEqual(["sonnet", "claude-opus-5-6"]);
    again.saveRole({ name: "研发", tools: { codex: ["gpt-6.1-sol", "gpt-6.1"] } }, role.id);
    expect(again.view().roles).toEqual([{ id: role.id, name: "研发", tools: { codex: ["gpt-6.1-sol", "gpt-6.1"] } }]);
    expect(() => again.removeRole(role.id)).toThrow("role_in_use");
    expect(() => again.update("alice", { role: "nope" })).toThrow("unknown_role");
    again.update("alice", { role: null });
    expect(again.access("alice")).toBeNull();
    expect(again.removeRole(role.id).roles).toEqual([]);
  });

  it("holds the command lines started in a user's folder to the role's models", () => {
    const dir = temp();
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(path.join(dir, "ws"));
    const role = users.saveRole({ name: "r", tools: { claude: ["sonnet", "haiku"], codex: ["gpt-6.1-sol", "gpt-6.1"] } }).roles[0];
    users.add({ slug: "alice", password: "alice-pw", role: role.id });
    users.add({ slug: "bob", password: "bob-pw!" });
    const inAlice = path.join(dir, "ws", "alice", "web");
    mkdirSync(inAlice, { recursive: true });
    expect(users.claudeModels(inAlice)).toEqual(["sonnet", "haiku"]);
    expect(users.claudeModels(path.join(dir, "ws", "bob"))).toEqual([]);
    expect(users.claudeModels(dir)).toEqual([]);
    expect(users.codexArgs(inAlice, true).slice(-2)).toEqual(["-c", 'model="gpt-6.1-sol"']);
    expect(users.codexArgs(path.join(dir, "ws", "bob"), true).join(" ")).not.toContain("model=");

    const bins = { claudeExe: "claude" } as ToolBins;
    const fence = ["--settings", '{"availableModels":["sonnet","haiku"]}'];
    // A new session starts on the first model the role has when the usual one is not among them.
    expect(launchSpec("claude", inAlice, bins, undefined, [], "new-id", undefined, ["sonnet", "haiku"]).args).toEqual([...fence, "--session-id", "new-id", "--model", "sonnet"]);
    expect(launchSpec("claude", inAlice, bins, "old-id", [], undefined, undefined, ["sonnet", "haiku"]).args).toEqual([...fence, "--resume", "old-id"]);
    expect(launchSpec("claude", inAlice, bins, undefined, [], "new-id", undefined, ["opus", "haiku"]).args.slice(-1)).toEqual([DEFAULT_CLAUDE_MODEL]);
    expect(launchSpec("claude", inAlice, bins, undefined, [], "new-id").args).toEqual(["--session-id", "new-id", "--model", DEFAULT_CLAUDE_MODEL]);
  });

  it("matches a model against a role's list by id, or by family for a bare name", () => {
    expect(modelAllowed([], "anything")).toBe(true);
    expect(modelAllowed(undefined, "anything")).toBe(true);
    expect(modelAllowed(["sonnet"], "claude-sonnet-5-6")).toBe(true);
    expect(modelAllowed(["sonnet"], "Sonnet")).toBe(true);
    expect(modelAllowed(["claude-opus-5-6"], "claude-opus-5-6[1m]")).toBe(true);
    expect(modelAllowed(["claude-opus-5-6"], "opus")).toBe(false);
    expect(modelAllowed(["claude-opus-5-6"], "claude-opus-5-5")).toBe(false);
    expect(modelAllowed(["sonnet"], "default")).toBe(false);
  });
});

describe("a user with a role, at their own address", () => {
  const servers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((close) => close()));
  });

  async function setup() {
    const dir = temp();
    const root = path.join(dir, "ws");
    const users = createUserStore(path.join(dir, "users.json"));
    users.setRoot(root);
    users.add({ slug: "alice", password: "alice-pw" });
    const home = path.join(root, "alice");
    const sent: string[] = [];
    const created: string[] = [];
    const supervisor = {
      catalog: () => ({ claude: [], codex: [], cursor: [], deepseek: [], antigravity: [], quotas: {} }),
      getSession: (_tool: string, id: string) => ({ id, workspacePath: home, messages: [] }),
      create: async (tool: string, workspacePath: string) => {
        created.push(tool);
        return { id: "new", workspacePath, messages: [] };
      },
      send: async (_tool: string, _id: string, text: string) => { sent.push(text); },
      capabilities: () => ({ create: { claude: true, codex: true, cursor: true, deepseek: true, antigravity: true } }),
    } as unknown as Supervisor;
    const settings = createSettingsStore(path.join(dir, "settings.json"), () => [], () => ({ claude: true, codex: true, cursor: true, deepseek: true, antigravity: true }));
    const server = createApp(
      supervisor, settings, { verify: async (password) => password === "owner-pw", ready: () => true },
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, path.join(dir, "uploads"),
      undefined, undefined, undefined, undefined, users,
    );
    await listenLocal(server, 0);
    servers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const host = "alice.mm.example.com";
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "x-forwarded-host": host, "content-type": "application/json" }, body: JSON.stringify({ password: "alice-pw" }) });
    const cookie = `mirrormix=${/mirrormix=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]}`;
    const asAlice = (pathname: string, body?: unknown) => fetch(base + pathname, {
      method: body === undefined ? "GET" : "POST", headers: { "x-forwarded-host": host, cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const asOwner = (method: string, pathname: string, body?: unknown) => fetch(base + pathname, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { asAlice, asOwner, home, sent, created };
  }

  it("is managed over the users API, and decides the tools and models she can use", async () => {
    const { asAlice, asOwner, home, sent, created } = await setup();
    // Without a role nothing is held back.
    expect((await (await asAlice("/api/settings")).json()).access).toBeUndefined();
    expect((await asAlice("/api/sessions/codex/c1")).status).toBe(200);
    // Roles are the admin's: she cannot make one.
    expect((await asAlice("/api/users/roles", { name: "mine", tools: {} })).status).toBe(403);

    const made = await (await asOwner("POST", "/api/users/roles", { name: "只用 Claude", tools: { claude: ["sonnet", "haiku"] } })).json();
    const role = made.roles[0];
    expect((await asOwner("PUT", "/api/users/alice", { role: "nope" })).status).toBe(400);
    const bound = await (await asOwner("PUT", "/api/users/alice", { role: role.id })).json();
    expect(bound.users[0].role).toBe(role.id);

    const prefs = await (await asAlice("/api/settings")).json();
    expect(prefs.tools).toEqual(["claude"]);
    expect(prefs.access).toEqual({ tools: { claude: ["sonnet", "haiku"] } });
    const catalog = await (await asAlice("/api/catalog")).json();
    expect(catalog.claude.map((group: { path: string }) => group.path)).toEqual([home]);
    expect(catalog.codex).toEqual([]);

    // A tool outside the role: no session of it opens, and none is made.
    const refused = await asAlice("/api/sessions/codex/c1");
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe("tool_not_allowed");
    expect((await asAlice("/api/sessions/create", { tool: "codex", workspacePath: home })).status).toBe(403);
    expect((await asAlice("/api/sessions/create", { tool: "claude", workspacePath: home })).status).toBe(200);
    expect(created).toEqual(["claude"]);

    // Switching model is a message; one for a model outside the role is not passed on.
    const model = await asAlice("/api/sessions/send", { tool: "claude", id: "a1", text: "/model claude-opus-5-6" });
    expect(model.status).toBe(403);
    expect((await model.json()).error).toBe("model_not_allowed");
    expect((await asAlice("/api/sessions/send", { tool: "claude", id: "a1", text: "/model claude-sonnet-5-6" })).status).toBe(200);
    expect((await asAlice("/api/sessions/send", { tool: "claude", id: "a1", text: "讲讲 /model opus 是什么" })).status).toBe(200);
    expect(sent).toEqual(["/model claude-sonnet-5-6", "讲讲 /model opus 是什么"]);

    // Editing the role applies at once; it cannot be removed while she has it.
    await asOwner("PUT", `/api/users/roles/${role.id}`, { name: "都能用", tools: { claude: [], codex: [] } });
    expect((await asAlice("/api/sessions/codex/c1")).status).toBe(200);
    expect((await asAlice("/api/sessions/send", { tool: "claude", id: "a1", text: "/model claude-opus-5-6" })).status).toBe(200);
    expect((await asOwner("DELETE", `/api/users/roles/${role.id}`)).status).toBe(409);
    await asOwner("PUT", "/api/users/alice", { role: null });
    expect((await (await asOwner("DELETE", `/api/users/roles/${role.id}`)).json()).roles).toEqual([]);
  });
});

describe("角色 on the page", () => {
  it("says what a role allows, and offers each tool with the models to keep to", () => {
    expect(roleSummary({ claude: ["claude-opus-5-6", "sonnet"], codex: [], cursor: [] })).toBe("Claude（Opus 5.6、Sonnet）；Codex；Cursor");
    expect(roleSummary({})).toBe("没有可用的 AI 工具");
    const row = renderToStaticMarkup(createElement(RoleRow, { role: { id: "r", name: "开发", tools: { claude: ["haiku"] } }, users: 2, onEdit() {}, onRemove() {} }));
    expect(row).toContain("2 个用户");
    // The button carries its icon before the word now.
    expect(row).toMatch(/is-warning" disabled[^>]*>(?:<svg.*?<\/svg>)?删除/);
    // Every tool is on the card: the one the role allows with its models, the rest marked as left out.
    expect(row).toMatch(/<li class="is-on">.*?Claude.*?title="haiku">Haiku/);
    expect(row).toMatch(/<li class="is-off">.*?Codex.*?不可用/);
    const named = renderToStaticMarkup(createElement(RoleRow, { role: { id: "r", name: "开发", tools: { codex: [] } }, users: 1, members: ["王波"], onEdit() {}, onRemove() {} }));
    expect(named).toContain("全部模型");
    expect(named).toMatch(/role-member.*?王波/);

    const editor = renderToStaticMarkup(createElement(RoleToolsEditor, {
      tools: { claude: ["sonnet", "my-model"], codex: [], cursor: [] }, codexModels: ["gpt-6.1-sol"], onChange() {},
    }));
    expect(editor).toMatch(/aria-checked="true" aria-label="Claude"/);
    expect(editor).toMatch(/aria-checked="false" aria-label="DSH"/);
    expect(editor).toMatch(/class="role-chip is-on" aria-pressed="true" title="sonnet"/);
    expect(editor).toMatch(/class="role-chip" aria-pressed="false" title="claude-opus-5-6"/);
    // An id typed in earlier stays in the list, to untick.
    expect(editor).toMatch(/aria-pressed="true" title="my-model"/);
    expect(editor).toMatch(/aria-pressed="false" title="gpt-6.1-sol"/);
    expect(editor).toContain("全部模型都可以用");
    expect(editor).toContain("模型在这个工具自己的设置里选");
  });
});

describe("角色管理 in 管理员's menu", () => {
  it("is a page of its own beside 用户管理, which no longer lists the roles", async () => {
    Object.assign(globalThis, { self: globalThis });
    const { adminSections } = await import("../client/src/Admin");
    expect(adminSections().map((section) => [section.id, section.name])).toEqual([["dashboard", "Dashboard"], ["users", "用户管理"], ["roles", "角色管理"]]);
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("client/src/Users.tsx", "utf8");
    const users = source.slice(source.indexOf("export function UsersPanel"), source.indexOf("export function RolesPanel"));
    expect(users).not.toContain("添加角色");
    expect(users).not.toContain("<RoleRow");
    // Choosing a user's role stays with the user.
    expect(users).toContain('className="users-role"');
    expect(source.slice(source.indexOf("export function RolesPanel"))).toContain('tr("添加角色", "Add role")');
  });
});
