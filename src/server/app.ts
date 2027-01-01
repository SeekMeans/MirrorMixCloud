import { randomBytes } from "node:crypto";
import { dataPath } from "../settings/dataDir";
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { ApiError, type SessionView, type Supervisor } from "../process/supervisor";
import { ACTIVE_WINDOW_MS, createLoginSessions, LOGIN_LIFETIME_MS } from "./loginSessions";
import { RemoteError, type RemoteUpdate, type Tunnel } from "../remote/tunnel";
import { ALL_TOOLS, type SettingsStore } from "../settings/toolSettings";
import type { PromptAnswer, ToolId, TranscriptMessage } from "../shared/types";
import { createTerminalHub, TerminalError } from "./terminals";
import { createServiceRunner, createServiceStore, detectServices, ServiceError, type ProcessOps } from "./projectServices";
import { slashCommands, toolSkills } from "../catalog/slashCommands";
import { resolveClaudeDataDir } from "../catalog/claudeData";
import { insideFolder, listFolder, sendFolderFile } from "./files";
import { serveStaticFile } from "./staticFiles";
import { handleSshRequest, handleSshUpgrade } from "../ssh/routes";
import type { SshManager } from "../ssh/manager";
import type { SshStore } from "../ssh/store";
import { CommandError, createCommandStore, type CommandStore } from "../settings/commandStore";
import { TaskError, type CommandTasks } from "../tasks/commandTasks";
import { ServiceManagerError, type ServiceManager } from "../services/serviceManager";
import { SkillError } from "../skills/skillError";
import type { SkillManager } from "../skills/skillManager";
import { buildConflictPrompt, buildGitAssistPrompt, GitManagerError, type GitManager } from "../git/gitManager";
import { workspaceTerminalKey, type TerminalProject } from "../shared/terminalScope";
import { createPreviewPickStore, PreviewPickError, type PreviewPickStore } from "../settings/previewPicks";
import { ATTACHMENTS_FOLDER, saveUpload, UploadError } from "./uploads";
import { WorkflowError, type WorkflowEngine } from "../workflow/engine";
import { ModelError, type ModelStore } from "../models/modelStore";
import { modelAllowed, ROLE_TOOLS } from "../shared/roles";
import { readScript, SCRIPT_KINDS, scriptPrompt, type ScriptKind } from "../models/scriptWriter";
import { UserError, type UserRecord, type UserStore } from "../users/userStore";
import type { UsageStore } from "../users/usageStore";
import type { Catalog } from "../catalog/readCatalog";
import { countToday } from "../catalog/todayStats";
import { cleanSessionName } from "../settings/sessionNames";
import { cleanFolderName } from "../shared/sessionFolder";
import { isTerminalKey } from "../shared/terminalKeys";
import { LocalWorkspaces, localOwner } from "../local/workspaces";
import { LocalError } from "../local/store";
import { agentDownload } from "../local/agent";

function asTool(value: unknown): ToolId | null {
  return value === "claude" || value === "codex" || value === "cursor" || value === "deepseek" || value === "antigravity" ? value : null;
}

export const LOCAL_HOST = "127.0.0.1";

const distDir = path.resolve("dist");

/** How many messages one page carries. The browser never holds a whole transcript unless it asks for it page by page. */
export const PAGE_SIZE = 60;
/** How often /api/live says it is still there; client/src/sessionFeed.ts reconnects after a few missed ones. */
const LIVE_PING_MS = 15_000;
const LIVE_PING = JSON.stringify({ type: "ping" });
const MAX_PAGE_SIZE = 200;

export interface SessionWindow extends SessionView {
  /** Number of messages in the whole transcript. */
  total: number;
  /** Index of messages[0] within the whole transcript. */
  offset: number;
}

/** The answer a page sent to a question, or null when it is none of the shapes one can take. */
export function readPromptAnswer(body: { optionId?: unknown; optionIds?: unknown; text?: unknown; action?: unknown }): PromptAnswer | null {
  if (body.action !== undefined) return body.action === "cancel" || body.action === "back" ? { action: body.action } : null;
  const text = typeof body.text === "string" && body.text.trim() && body.text.length <= 4_000 ? body.text : undefined;
  if (body.text !== undefined && text === undefined) return null;
  if (body.optionIds !== undefined) {
    if (!Array.isArray(body.optionIds) || !body.optionIds.every((id) => typeof id === "string") || (!body.optionIds.length && !text)) return null;
    return { optionIds: body.optionIds as string[], ...(text ? { text } : {}) };
  }
  if (typeof body.optionId === "string") return { optionId: body.optionId };
  return text ? { text } : null;
}

export function windowOf(view: SessionView, limit = PAGE_SIZE, before?: number): SessionWindow {
  const total = view.messages.length;
  const end = before === undefined ? total : Math.min(Math.max(before, 0), total);
  const start = Math.max(0, end - Math.min(Math.max(limit, 1), MAX_PAGE_SIZE));
  return { ...view, total, offset: start, messages: view.messages.slice(start, end) };
}

function wholeNumber(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

export function listenLocal(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, LOCAL_HOST, () => resolve());
  });
}

export interface LoginGate {
  /** True for the access password set under 外网访问. The password must not be stored or logged. */
  verify(password: string): Promise<boolean>;
  /** Whether an access password is set; without one nobody can sign in from outside. */
  ready?(): boolean;
  /**
   * Whether a request has to sign in. Defaults to everything not made on this PC itself: the tunnel's requests
   * arrive at the loopback too, but under the public host name.
   */
  needsLogin?(request: http.IncomingMessage): boolean;
  /** Where sign-ins are kept so a server restart does not sign everyone out. Memory only when absent. */
  sessionFile?: string;
}

const SESSION_COOKIE = "mirrormix";

/** Made in a browser on this PC: addressed to the loopback, with no proxy in between. */
export function fromThisPc(request: http.IncomingMessage): boolean {
  if (request.headers["x-forwarded-host"] || request.headers["x-forwarded-for"] || request.headers.forwarded) return false;
  const host = String(request.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  const address = request.socket.remoteAddress ?? "";
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  return loopback && (host === "127.0.0.1" || host === "localhost" || host === "[::1]");
}

/**
 * Page origins allowed besides the one the request was addressed to, comma separated.
 * Only needed behind a proxy that rewrites the Host header, e.g. MIRRORMIX_ALLOWED_ORIGINS=https://mm.example.com
 */
function extraOrigins(): Set<string> {
  return new Set(
    (process.env.MIRRORMIX_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase().replace(/\/+$/, ""))
      .filter(Boolean),
  );
}

function headerList(value: string | string[] | undefined): string[] {
  const joined = Array.isArray(value) ? value.join(",") : value ?? "";
  return joined
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether a browser page may act on this server: its Origin must be the address the request was sent to
 * (directly, or as a proxy in front reports it), or one listed in MIRRORMIX_ALLOWED_ORIGINS.
 * A page on another site can make the browser send the login cookie along with a WebSocket or a form post;
 * this is what stops it. A request with no Origin is not a page acting across sites and is let through.
 */
export function originAllowed(request: http.IncomingMessage, also?: string | null): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  let page: URL;
  try {
    page = new URL(origin);
  } catch {
    return false;
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") return false;
  const own = [...headerList(request.headers.host), ...headerList(request.headers["x-forwarded-host"])];
  if (own.includes(page.host.toLowerCase())) return true;
  if (also && page.origin.toLowerCase() === also.toLowerCase()) return true;
  return extraOrigins().has(page.origin.toLowerCase());
}

/** The browser reached this server over HTTPS, directly or through a proxy that says so. */
function overHttps(request: http.IncomingMessage): boolean {
  if (headerList(request.headers["x-forwarded-proto"])[0] === "https") return true;
  const origin = request.headers.origin;
  return typeof origin === "string" && origin.toLowerCase().startsWith("https://");
}

/** Over HTTPS the login cookie is marked Secure, so the browser never sends it over plain HTTP. */
function cookieFlags(request: http.IncomingMessage): string {
  return `HttpOnly; SameSite=Lax; Path=/${overHttps(request) ? "; Secure" : ""}`;
}
/**
 * What a user of 用户管理 (signed in at their own address) may not reach: everything about this PC as a whole.
 * 403 for what belongs to the owner, 404 for what the page treats as simply not there. 0: allowed, maybe scoped.
 */
export function memberRefused(method: string, pathname: string): 0 | 403 | 404 {
  // 今天 on 工作台 stays open: a member gets it counted over their own folder only (see the route).
  if (pathname === "/api/usage") return 404;
  const ownerOnly = [
    /^\/api\/users(\/|$)/,
    /^\/api\/commands(\/|$)/,
    /^\/api\/tasks(\/|$)/,
    /^\/api\/service-manager(\/|$)/,
    /^\/api\/git(\/|$)/,
    /^\/api\/skills(\/|$)/,
    /^\/api\/models(\/|$)/,
    /^\/api\/workflows(\/|$)/,
    /^\/api\/remote(\/|$)/,
    /^\/api\/ssh\//,
    /^\/api\/cmd(\/|$)/,
    /^\/api\/services(\/|$)/,
    /^\/api\/preview\/ports$/,
    /^\/api\/settings\/reset$/,
  ];
  if (ownerOnly.some((rule) => rule.test(pathname))) return 403;
  // PUT /api/settings stays open: the route saves only a member's own pins there (see settings.setMemberPins).
  if (pathname === "/api/settings" && method !== "GET" && method !== "PUT") return 403;
  if (pathname === "/api/plugins" && method !== "GET") return 403;
  return 0;
}

/**
 * The catalog as one user sees it: only the projects in their own folder. Their folder itself is always listed for
 * Claude Code and Codex, so a new user can start a session there before any tool knows it.
 */
export function memberCatalog(catalog: Catalog, folder: string, inside: (target: string) => boolean): Catalog {
  const scoped = { ...catalog };
  for (const tool of ["claude", "codex", "cursor", "deepseek", "antigravity"] as const) {
    const groups = (catalog[tool] ?? []).filter((group) => !group.label && !group.missing && inside(group.path));
    if ((tool === "claude" || tool === "codex") && !groups.some((group) => path.resolve(group.path).toLowerCase() === path.resolve(folder).toLowerCase())) {
      groups.unshift({ path: folder, missing: !existsSync(folder), sessions: [] });
    }
    const home = path.resolve(folder);
    scoped[tool] = groups.map((group) => ({ ...group, memberPath: path.relative(home, path.resolve(group.path)) }));
  }
  return scoped;
}

/**
 * The catalog the owner sees, with every workspace that sits in a user's folder tagged with that user, so 工作台
 * and 钉住 can group their sessions by user the way the projects list already separates them by folder.
 */
export function ownedCatalog(catalog: Catalog, owners: Array<{ slug: string; name: string; inside: (target: string) => boolean }>): Catalog {
  if (!owners.length) return catalog;
  const tagged = { ...catalog };
  for (const tool of ["claude", "codex", "cursor", "deepseek", "antigravity"] as const) {
    tagged[tool] = (catalog[tool] ?? []).map((group) => {
      // A group with a label of its own is not a folder on this PC, so it belongs to nobody.
      if (group.label) return group;
      const owner = owners.find((user) => user.inside(group.path));
      return owner ? { ...group, owner: { slug: owner.slug, name: owner.name } } : group;
    });
  }
  return tagged;
}

const MAX_LOGIN_BODY = 4_096;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_LIMIT = 8;

export interface CommandShell {
  elevated?: boolean | null;
  windowsPty?: TerminalProject["windowsPty"];
  /** Starts cmd.exe in this directory. It runs until it is closed from the page or exits on its own. */
  open(cwd: string, cols: number, rows: number): {
    pid?: number;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(): void;
    onData(callback: (data: string) => void): void;
    onExit(callback: () => void): void;
  };
}

/** Serves the page itself instead of the built files in dist: the Vite dev server, which reloads it on edits. */
export interface PageServer {
  handle(request: http.IncomingMessage, response: http.ServerResponse): void;
  /** True for a WebSocket the page server answers itself (its hot-reload channel). */
  ownsUpgrade(request: http.IncomingMessage): boolean;
}

/** Pages running on this PC, shown through the preview listener. */
export interface PreviewLink {
  allowed(port: number): boolean;
  /** The path on the preview address that lets one browser in, e.g. "/__mirrormix/enter?ticket=…". */
  issue(target: number | { root: string; entry: string }, origin?: string): string;
  ports(): Promise<Array<{ port: number; name: string }>>;
  /** The HTML files in a folder, newest first. */
  htmlFiles(root: string): Array<{ path: string; size: number; modifiedAt: string }>;
  /** One file of a folder, or null when it is not there (anymore). */
  htmlFile?(root: string, relative: string): { path: string; size: number; modifiedAt: string; title?: string } | null;
  /** Where the preview listener answers for a target: an address of its own on this PC, or the tunnel's preview subdomain. */
  origin(throughTunnel: boolean, target: number | { root: string; entry: string }, accountSlug?: string): string | null;
}

export function createApp(
  supervisor: Supervisor,
  settings?: SettingsStore,
  gate?: LoginGate,
  shells?: CommandShell,
  remote?: Tunnel,
  preview?: PreviewLink,
  pages?: PageServer,
  commands: CommandStore = createCommandStore(process.env.AIMISS_COMMANDS || dataPath("commands.json")),
  previewPicks?: PreviewPickStore,
  /** Commands kept in Settings: run once, or kept running like a dev server. */
  tasks?: CommandTasks,
  /** Where files and pictures added to messages are kept. */
  uploadsDir: string = process.env.AIMISS_UPLOADS || dataPath("uploads"),
  /** The SSH plugin: saved hosts, keychain, terminals, SFTP and port forwarding. */
  ssh?: { manager: SshManager; store: SshStore },
  /** 工作流: saved chains of AI and plugin steps, and their runs. */
  workflows?: WorkflowEngine,
  /** 模型管理: models reached by API, used by 工作流. */
  models?: ModelStore,
  serviceProcesses?: ProcessOps,
  /** 用户管理: people who sign in at an address of their own and only see the projects in their own folder. */
  users?: UserStore,
  /** Each user's daily use of the AI tools: this PC and admins only. */
  usage?: UsageStore,
  /** 服务管理 plugin: services with multiple async background startup commands (CLI or script). */
  serviceManager?: ServiceManager,
  local?: LocalWorkspaces,
  /** Git 管理 plugin: multi-repo dashboard, commit/push/pull, diff, branches and conflict handoff. */
  gitManager?: GitManager,
  /** Skill 管理 plugin: the AI tools' skills, a library of open-source ones, and more from GitHub. */
  skills?: SkillManager,
): http.Server {
  const picks =
    previewPicks ??
    (preview ? createPreviewPickStore(process.env.AIMISS_PREVIEW_PICKS || dataPath("preview-picks.json"), (port) => preview.allowed(port)) : null);
  // While the tunnel is on, this PC's public address is its own page too.
  const sameDesk = (request: http.IncomingMessage) => originAllowed(request, remote?.origin());
  const sessions = createLoginSessions(gate?.sessionFile);
  const failures: number[] = [];
  const terminals = shells ? createTerminalHub((cwd, cols, rows) => shells.open(cwd, cols, rows)) : null;
  const serviceStore = createServiceStore(process.env.AIMISS_SERVICES || dataPath("project-services.json"));
  const services = terminals ? createServiceRunner(terminals, serviceStore, serviceProcesses) : null;
  /** Who owns which folder, for tagging the catalog. Read each time, so a user added or removed shows at once. */
  const userOwners = () =>
    users
      ? users.view().users.map(({ slug, name }) => ({ slug, name, inside: (target: string) => users.inside(slug, target) }))
      : [];
  /** The folder a session's command lines start in, checked to still exist. */
  const sessionFolder = (tool: ToolId, id: string, browseMirror = false) => {
    let cwd = "";
    try {
      cwd = supervisor.getSession(tool, id).workspacePath;
    } catch {
      throw new ApiError(404, "unknown_session");
    }
    const folder = cwd ? path.resolve(cwd) : "";
    const project = folder ? local?.forLaunch(folder, tool)?.project : undefined;
    if (project?.mode === "remote" && !(browseMirror && project.mirror)) throw new ApiError(409, "local_remote");
    if (!folder || !existsSync(folder) || !statSync(folder).isDirectory()) throw new ApiError(409, "missing_workspace");
    return folder;
  };
  const requestHost = (request: http.IncomingMessage) => headerList(request.headers["x-forwarded-host"])[0] ?? headerList(request.headers.host)[0] ?? "";
  /** The 用户管理 user whose address the request came in under, admin or not. Never on this PC itself. */
  const accountOf = (request: http.IncomingMessage): UserRecord | null => (users && !fromThisPc(request) ? users.byHost(requestHost(request)) : null);
  const pinKey = (user: UserRecord) => user.generation ?? user.slug;
  const activeLinks = new Map<WebSocket, () => boolean>();
  const checkLinks = () => {
    for (const [client, valid] of activeLinks) {
      if (!valid()) client.terminate();
    }
  };
  const checkTimer = setInterval(checkLinks, LIVE_PING_MS);
  checkTimer.unref();
  /** Whom a sign-in at this address must belong to: a cookie from one user's address does not open another's. */
  const loginName = (request: http.IncomingMessage) => {
    const account = accountOf(request);
    return account ? `user:${account.slug}` : "access";
  };
  const needsLogin = (request: http.IncomingMessage) =>
    Boolean(accountOf(request)) || (Boolean(gate) && (gate?.needsLogin ? gate.needsLogin(request) : !fromThisPc(request)));
  const signedIn = (request: http.IncomingMessage) => {
    if (!needsLogin(request)) return true;
    const token = readCookie(request.headers.cookie, SESSION_COOKIE);
    return Boolean(token && sessions.user(token) === loginName(request));
  };
  /** What a user's role lets them use; null when nothing is held back (the owner, an admin, a user with no role). */
  const accessOf = (member: UserRecord | null) => (member && users ? users.access(member.slug) : null);
  /** A user works only with the AI tools their role names. */
  const refuseTool = (member: UserRecord | null, tool: ToolId) => {
    const access = accessOf(member);
    if (access && !access.tools[tool]) throw new ApiError(403, "tool_not_allowed");
  };
  /**
   * `/model <name>` is how the page switches a Claude session's model, and it travels as a message: one that asks
   * for a model outside the user's role is not passed on.
   */
  const refuseModel = (member: UserRecord | null, tool: ToolId, text: unknown) => {
    const asked = tool === "claude" && typeof text === "string" ? /^\s*\/model\s+(\S+)/.exec(text)?.[1] : undefined;
    if (asked && !modelAllowed(accessOf(member)?.tools.claude, asked)) throw new ApiError(403, "model_not_allowed");
  };
  /** A user may only reach sessions whose project is in their own folder; anything else is not there for them. */
  const scopeSession = (member: UserRecord | null, tool: ToolId, id: string) => {
    if (!member && !local) return;
    refuseTool(member, tool);
    let cwd = "";
    try {
      cwd = supervisor.getSession(tool, id).workspacePath;
    } catch {
      throw new ApiError(404, "unknown_session");
    }
    if (member && !users?.inside(member.slug, cwd)) throw new ApiError(404, "unknown_session");
    local?.binding(cwd, member, tool);
  };
  const terminalProject = (tool: ToolId, id: string, creating = false): TerminalProject => {
    const cwd = supervisor.getSession(tool, id).workspacePath;
    if (!cwd) throw new ApiError(409, "missing_workspace");
    if (local?.forLaunch(cwd, tool)?.project.mode === "remote") throw new ApiError(409, "local_remote");
    let root = path.resolve(cwd);
    try { root = realpathSync.native(root); }
    catch { if (creating) throw new ApiError(409, "missing_workspace"); }
    if (creating && !statSync(root).isDirectory()) throw new ApiError(409, "missing_workspace");
    return { key: workspaceTerminalKey(root), root, elevated: shells?.elevated ?? null, survivesRestart: false, windowsPty: shells?.windowsPty };
  };
  /** Refuses work for a tool that is switched off in settings or whose app is not open on this machine. */
  const requireUsable = (tool: ToolId) => {
    if (settings && !settings.usable(tool)) throw new ApiError(409, "tool_offline");
  };
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${LOCAL_HOST}`);
      // Anything that changes state must come from this desk's own page, not from another site in the same browser.
      const reading = request.method === "GET" || request.method === "HEAD";
      if (url.pathname.startsWith("/api/") && !reading && !sameDesk(request)) {
        return sendJson(response, 403, { error: "bad_origin" });
      }
      if (gate && request.method === "POST" && url.pathname === "/api/login") {
        const now = Date.now();
        while (failures.length && now - failures[0] > LOGIN_WINDOW_MS) failures.shift();
        if (failures.length >= LOGIN_LIMIT) return sendJson(response, 429, { error: "rate_limited" });
        const body = await readJson<{ password?: unknown }>(request, MAX_LOGIN_BODY);
        const password = typeof body.password === "string" ? body.password : "";
        // At a user's own address the user's password is asked for, not the access password.
        const account = accountOf(request);
        if (account?.disabled) return sendJson(response, 403, { error: "user_disabled" });
        if (!account && gate.ready && !gate.ready()) return sendJson(response, 409, { error: "no_access_password" });
        if (!password || password.length > 256) return sendJson(response, 401, { error: "bad_credentials" });
        const ok = account && users ? users.verify(account.slug, password) : await gate.verify(password);
        if (!ok) {
          failures.push(Date.now());
          return sendJson(response, 401, { error: "bad_credentials" });
        }
        const token = randomBytes(32).toString("base64url");
        sessions.add(token, loginName(request));
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `${SESSION_COOKIE}=${token}; ${cookieFlags(request)}; Max-Age=${Math.floor(LOGIN_LIFETIME_MS / 1000)}`,
        });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      if (gate && request.method === "POST" && url.pathname === "/api/logout") {
        const token = readCookie(request.headers.cookie, SESSION_COOKIE);
        if (token) sessions.delete(token);
        checkLinks();
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `${SESSION_COOKIE}=; ${cookieFlags(request)}; Max-Age=0`,
        });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session") {
        response.setHeader("Cache-Control", "no-store");
        const account = accountOf(request);
        const authenticated = signedIn(request);
        // Signing out only means something for a sign-in; on this PC there is none.
        // role: "local" on this PC itself (用户管理 is only offered there), "member" at a user's own address,
        // "admin" with the access password or at the address of a user made admin.
        // The 用户管理 user this computer is named after, when there is one: on this PC itself nobody is signed in,
        // and their display name is what the desk is called.
        const named = users?.view().users.find((user) => user.slug.toLowerCase() === os.hostname().toLowerCase()) ?? null;
        return sendJson(response, 200, {
          ok: true,
          authenticated,
          role: fromThisPc(request) ? "local" : account && !account.admin ? "member" : "admin",
          ...(named ? { owner: { slug: named.slug, name: named.name } } : {}),
          ...(account && authenticated ? { user: { slug: account.slug, name: account.name, ...(account.admin ? { admin: true } : {}) } } : {}),
          ...(needsLogin(request) ? { signedIn: authenticated } : {}),
          ...(!authenticated && !account && gate?.ready ? { passwordSet: gate.ready() } : {}),
        });
      }
      const localRoute = local && (url.pathname === "/api/local" || url.pathname.startsWith("/api/local/"));
      if (local && url.pathname === "/api/local/mcp") {
        if (!fromThisPc(request) || request.headers.origin) throw new ApiError(403, "forbidden");
        if (request.method !== "POST") return sendJson(response, 405, { error: "method_not_allowed" });
        const result = await local.bridge.rpc(request.headers.authorization, await readJson(request, 16 * 1024 * 1024));
        if (!result) return response.writeHead(202).end();
        return sendJson(response, 200, result);
      }
      const agentRequest = localRoute && request.headers.authorization && !request.headers.origin;
      if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health" && !signedIn(request) && !agentRequest) {
        return sendJson(response, 401, { error: "unauthenticated" });
      }
      if (accountOf(request)?.disabled && url.pathname.startsWith("/api/")) return sendJson(response, 403, { error: "user_disabled" });
      const member = accountOf(request);
      if (localRoute && local) {
        response.setHeader("Cache-Control", "no-store");
        if (!request.headers.authorization && request.method === "GET" && url.pathname === "/api/local/agent/download") {
          let binary: Buffer;
          try {
            binary = await agentDownload();
          } catch (error) {
            // Said in words the page can show, and never as a file: a browser saves whatever a download link returns.
            console.warn("[local] building the Windows client failed", error);
            return sendJson(response, 503, { error: error instanceof Error && error.message === "agent_no_compiler" ? "agent_no_compiler" : "agent_build_failed" });
          }
          response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=MirrorMixAgent.exe" });
          return response.end(binary);
        }
        const scope = local.scope(member);
        const result = await local.route(request, url, scope, async (limit) => {
          const body = await readJson(request, limit);
          const current = local.scope(accountOf(request));
          if (scope.owner !== current.owner || scope.root !== current.root ||
            (agentRequest ? !local.agents.authenticate(request) : !signedIn(request))) throw new ApiError(403, "forbidden");
          return body;
        });
        if (request.method === "DELETE" || (url.pathname === "/api/local" && request.method === "PUT")) checkLinks();
        return sendJson(response, 200, result);
      }
      const management = member?.admin && /^\/api\/(users|usage)(\/|$)/.test(url.pathname);
      if (member && !management && url.pathname.startsWith("/api/")) {
        const refused = memberRefused(request.method ?? "GET", url.pathname);
        if (refused) return sendJson(response, refused, { error: refused === 404 ? "not_found" : "admin_only" });
      }
      // 用户管理 is open on this PC and, through the tunnel, to an admin: the owner with the access password, or a
      // user made admin. Everyone else is a member and was turned away just above.
      if (url.pathname === "/api/users" || url.pathname.startsWith("/api/users/")) {
        if (!users) return sendJson(response, 404, { error: "not_found" });
        response.setHeader("Cache-Control", "no-store");
        // A new user's forwarding server is not known yet: the page shows the domain they will be applied for under.
        const usersView = () => ({ ...users.view(), domain: remote?.view().customDomain || remote?.view().domain || "", addresses: remote?.userAddresses?.() ?? {} });
        const active = () => users.view().users.filter((user) => !user.disabled).map((user) => user.slug);
        try {
          const match = url.pathname.match(/^\/api\/users(?:\/(root)|\/([a-z0-9-]{1,63})(\/apply)?)?$/);
          // 角色: POST /api/users/roles adds one; PUT and DELETE /api/users/roles/<id> change and remove it.
          const role = url.pathname.match(/^\/api\/users\/roles(?:\/([a-f0-9-]{36}))?$/);
          if (role && (role[1] ? request.method === "PUT" || request.method === "DELETE" : request.method === "POST")) {
            if (request.method === "DELETE") users.removeRole(role[1]);
            else users.saveRole(await readJson<{ name?: unknown; tools?: unknown }>(request, 64 * 1024), role[1]);
            // Sessions already open are looked at again, so a tool just taken away stops being shown at once.
            checkLinks();
            return sendJson(response, 200, usersView());
          }
          if (!match) return sendJson(response, 404, { error: "not_found" });
          const [, root, slug, apply] = match;
          if (!root && !slug && request.method === "GET") return sendJson(response, 200, usersView());
          // 刷新. It is no user's route: a user is only ever PUT, DELETEd or applied for.
          if (slug === "refresh" && !apply && request.method === "POST") {
            await remote?.refreshUsers?.();
            return sendJson(response, 200, usersView());
          }
          if (root && request.method === "PUT") {
            const body = await readJson<{ root?: unknown }>(request, 8_192);
            const previous = users.view().root;
            users.setRoot(typeof body.root === "string" ? body.root : "");
            if (local && previous !== users.view().root) {
              for (const user of users.view().users) local.revokeOwner(localOwner(users.get(user.slug)));
            }
            checkLinks();
            return sendJson(response, 200, usersView());
          }
          if (!root && !slug && request.method === "POST") {
            users.add(await readJson<{ slug?: unknown; name?: unknown; password?: unknown; role?: unknown }>(request, 8_192));
            remote?.setUsers?.(active());
            return sendJson(response, 200, usersView());
          }
          if (slug && !apply && request.method === "PUT") {
            const body = await readJson<{ name?: unknown; password?: unknown; disabled?: unknown; admin?: unknown; role?: unknown }>(request, 8_192);
            users.update(slug, body);
            // A new password, a stop or a change of admin signs the user out everywhere, so the new rights apply at once.
            if (body.password !== undefined || body.disabled === true || body.admin !== undefined) {
              sessions.dropUser(`user:${slug}`);
              local?.revokeOwner(localOwner(users.get(slug)));
            }
            checkLinks();
            remote?.setUsers?.(active());
            return sendJson(response, 200, usersView());
          }
          if (slug && !apply && request.method === "DELETE") {
            const removed = users.get(slug);
            users.remove(slug);
            if (removed) local?.revokeOwner(localOwner(removed));
            sessions.dropUser(`user:${slug}`);
            checkLinks();
            remote?.setUsers?.(active());
            return sendJson(response, 200, usersView());
          }
          if (slug && apply && request.method === "POST") {
            // The user's address goes through DNSMgr like this PC's own: applied for, approved, then connected.
            if (!remote) return sendJson(response, 404, { error: "not_found" });
            if (!users.get(slug)) return sendJson(response, 404, { error: "unknown_user" });
            await remote.apply(slug, { forUser: true });
            remote.setUsers?.(active());
            return sendJson(response, 200, usersView());
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof UserError) return sendJson(response, error.status, { error: error.code });
          if (error instanceof RemoteError) {
            return sendJson(response, error.code === "api_unreachable" ? 502 : 400, { error: error.code, message: error.message === error.code ? "" : error.message });
          }
          throw error;
        }
      }
      // In use: the page says how long ago the person last touched it. Only then does the sign-in move out to a
      // full 15 hours, so a tab left open (which still polls) signs out 15 hours after the last real use.
      if (gate && url.pathname.startsWith("/api/")) {
        const idle = Number(request.headers["x-mirrormix-idle"]);
        const token = readCookie(request.headers.cookie, SESSION_COOKIE);
        if (token && Number.isFinite(idle) && idle >= 0 && idle * 1000 < ACTIVE_WINDOW_MS && sessions.renew(token)) {
          response.setHeader("set-cookie", `${SESSION_COOKIE}=${token}; ${cookieFlags(request)}; Max-Age=${Math.floor(LOGIN_LIFETIME_MS / 1000)}`);
        }
      }
      // Each user's use of the AI tools, day by day: for this PC and admins only (members were turned away above).
      if (request.method === "GET" && url.pathname === "/api/usage") {
        if (!usage) return sendJson(response, 404, { error: "not_found" });
        response.setHeader("Cache-Control", "no-store");
        const days = Number(url.searchParams.get("days") ?? 30);
        return sendJson(response, 200, usage.report(Number.isFinite(days) ? days : 30));
      }
      if (request.method === "GET" && url.pathname === "/api/stats/today") {
        if (!supervisor.todayStats) return sendJson(response, 404, { error: "not_found" });
        response.setHeader("Cache-Control", "no-store");
        // A member's 工作台 shows their own day: only conversations in their folder are counted. Turning them away
        // instead left a new user's 工作台 with nothing on it at all.
        if (member && users) {
          const own = supervisor.dayStatsBy?.(Date.now(), (cwd) => (users.inside(member.slug, cwd) ? "own" : null)).own;
          return sendJson(response, 200, own ?? countToday({}));
        }
        return sendJson(response, 200, supervisor.todayStats());
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        return sendJson(response, 200, { ok: true });
      }
      if (url.pathname === "/api/commands" || url.pathname === "/api/commands/prepare") {
        response.setHeader("Cache-Control", "no-store");
        try {
          if (request.method === "GET" && url.pathname === "/api/commands") return sendJson(response, 200, commands.read());
          if (request.method === "PUT" && url.pathname === "/api/commands") {
            const body = await readJson<{ commands?: unknown; revision?: unknown }>(request, 2 * 1024 * 1024);
            return sendJson(response, 200, commands.write(body.commands, body.revision));
          }
          if (request.method === "POST" && url.pathname === "/api/commands/prepare") {
            const body = await readJson<{ group?: unknown; name?: unknown; message?: unknown; revision?: unknown }>(request, 8_192);
            return sendJson(response, 200, { command: commands.prepare(body.group, body.name, body.message, body.revision) });
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof CommandError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (tasks && (url.pathname === "/api/tasks" || url.pathname.startsWith("/api/tasks/"))) {
        response.setHeader("Cache-Control", "no-store");
        const match = url.pathname.match(/^\/api\/tasks(?:\/([0-9a-f]{1,32})(?:\/(start|stop|restart|log))?)?$/);
        try {
          if (!match) return sendJson(response, 404, { error: "not_found" });
          const [, id, action] = match;
          if (!id && request.method === "GET") return sendJson(response, 200, { tasks: await tasks.inspect(tasks.list()) });
          if (!id && request.method === "POST") return sendJson(response, 200, tasks.create(await readJson<unknown>(request, 16_384)));
          if (id && !action && request.method === "PUT") return sendJson(response, 200, tasks.update(id, await readJson<unknown>(request, 16_384)));
          if (id && !action && request.method === "DELETE") {
            await tasks.remove(id);
            return sendJson(response, 200, { ok: true });
          }
          if (id && action === "start" && request.method === "POST") return sendJson(response, 200, tasks.start(id));
          if (id && action === "stop" && request.method === "POST") return sendJson(response, 200, await tasks.stop(id));
          if (id && action === "restart" && request.method === "POST") return sendJson(response, 200, await tasks.restart(id));
          if (id && action === "log" && request.method === "GET") return sendJson(response, 200, tasks.log(id));
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof TaskError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (serviceManager && (url.pathname === "/api/service-manager" || url.pathname.startsWith("/api/service-manager/"))) {
        response.setHeader("Cache-Control", "no-store");
        const serviceMatch = url.pathname.match(/^\/api\/service-manager(?:\/([0-9a-f]{1,32})(?:\/(start|stop|restart|commands))?)?$/);
        const cmdMatch = url.pathname.match(/^\/api\/service-manager\/([0-9a-f]{1,32})\/commands\/([0-9a-f]{1,32})(?:\/(start|stop|restart|log))?$/);
        try {
          if (cmdMatch) {
            const [, serviceId, commandId, action] = cmdMatch;
            if (!action && request.method === "PUT") {
              return sendJson(response, 200, serviceManager.updateCommand(serviceId, commandId, await readJson<unknown>(request, 32_768)));
            }
            if (!action && request.method === "DELETE") {
              await serviceManager.removeCommand(serviceId, commandId);
              return sendJson(response, 200, { ok: true });
            }
            if (action === "start" && request.method === "POST") {
              return sendJson(response, 200, serviceManager.startCommand(serviceId, commandId));
            }
            if (action === "stop" && request.method === "POST") {
              return sendJson(response, 200, await serviceManager.stopCommand(serviceId, commandId));
            }
            if (action === "restart" && request.method === "POST") {
              return sendJson(response, 200, await serviceManager.restartCommand(serviceId, commandId));
            }
            if (action === "log" && request.method === "GET") {
              return sendJson(response, 200, serviceManager.commandLog(serviceId, commandId));
            }
            return sendJson(response, 405, { error: "bad_request" });
          }
          if (!serviceMatch) return sendJson(response, 404, { error: "not_found" });
          const [, serviceId, action] = serviceMatch;
          if (!serviceId && request.method === "GET") {
            return sendJson(response, 200, { services: await serviceManager.inspect(serviceManager.list()) });
          }
          if (!serviceId && request.method === "POST") {
            return sendJson(response, 200, serviceManager.createService(await readJson<unknown>(request, 16_384)));
          }
          if (serviceId && !action && request.method === "PUT") {
            return sendJson(response, 200, serviceManager.updateService(serviceId, await readJson<unknown>(request, 16_384)));
          }
          if (serviceId && !action && request.method === "DELETE") {
            await serviceManager.removeService(serviceId);
            return sendJson(response, 200, { ok: true });
          }
          if (serviceId && action === "commands" && request.method === "POST") {
            return sendJson(response, 200, serviceManager.addCommand(serviceId, await readJson<unknown>(request, 32_768)));
          }
          if (serviceId && action === "start" && request.method === "POST") {
            return sendJson(response, 200, serviceManager.startService(serviceId));
          }
          if (serviceId && action === "stop" && request.method === "POST") {
            return sendJson(response, 200, await serviceManager.stopService(serviceId));
          }
          if (serviceId && action === "restart" && request.method === "POST") {
            return sendJson(response, 200, await serviceManager.restartService(serviceId));
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof ServiceManagerError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (skills && (url.pathname === "/api/skills" || url.pathname.startsWith("/api/skills/"))) {
        response.setHeader("Cache-Control", "no-store");
        const route = `${request.method} ${url.pathname.slice("/api/skills".length)}`;
        try {
          if (route === "GET ") return sendJson(response, 200, skills.overview());
          if (route === "GET /content") {
            const library = url.searchParams.get("library");
            return sendJson(response, 200, skills.content(library ? { library } : { tool: url.searchParams.get("tool") ?? "", name: url.searchParams.get("name") ?? "" }));
          }
          if (route === "POST /find") {
            const { repo } = await readJson<{ repo?: unknown }>(request, 4_000);
            return sendJson(response, 200, await skills.find(typeof repo === "string" ? repo : ""));
          }
          if (route === "POST /install") return sendJson(response, 200, await skills.install(await readJson<unknown>(request, 32_768)));
          if (route === "POST /remove") {
            const { tool, folder } = await readJson<{ tool?: unknown; folder?: unknown }>(request, 4_000);
            await skills.remove(tool, folder);
            return sendJson(response, 200, { ok: true });
          }
          return sendJson(response, 404, { error: "not_found" });
        } catch (error) {
          if (error instanceof SkillError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (gitManager && (url.pathname === "/api/git" || url.pathname.startsWith("/api/git/"))) {
        response.setHeader("Cache-Control", "no-store");
        const localeOf = (value: unknown): "zh-CN" | "en" => (value === "en" ? "en" : "zh-CN");
        const queryLocale = localeOf(url.searchParams.get("locale"));
        try {
          if (url.pathname === "/api/git/repos" && request.method === "GET") {
            return sendJson(response, 200, { repos: await gitManager.listSummaries(queryLocale) });
          }
          if (url.pathname === "/api/git/repos" && request.method === "POST") {
            const body = await readJson<{ paths?: unknown; path?: unknown; name?: unknown; locale?: unknown }>(request, 32_768);
            const rawPaths = Array.isArray(body.paths)
              ? body.paths.filter((item): item is string => typeof item === "string")
              : typeof body.path === "string"
                ? [body.path]
                : [];
            await gitManager.addRepos(rawPaths, { name: typeof body.name === "string" ? body.name : undefined });
            return sendJson(response, 200, { repos: await gitManager.listSummaries(localeOf(body.locale ?? queryLocale)) });
          }
          if (url.pathname === "/api/git/discover" && request.method === "GET") {
            const cat = supervisor.catalog();
            const paths: string[] = [];
            for (const toolKey of ALL_TOOLS) {
              for (const group of cat[toolKey] ?? []) {
                if (group.path && !group.missing) paths.push(group.path);
              }
            }
            return sendJson(response, 200, { repos: await gitManager.discover(paths) });
          }
          if (url.pathname === "/api/git/fetch-all" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.fetchAll(localeOf(body.locale ?? queryLocale)));
          }

          const commitDiffMatch = url.pathname.match(/^\/api\/git\/repos\/([0-9a-f]{1,32})\/commits\/([0-9a-f]{4,64})\/diff$/i);
          if (commitDiffMatch && request.method === "GET") {
            const [, repoId, hash] = commitDiffMatch;
            const filePath = url.searchParams.get("path") ?? "";
            return sendJson(response, 200, await gitManager.commitFileDiff(repoId, hash, filePath));
          }

          const commitMatch = url.pathname.match(/^\/api\/git\/repos\/([0-9a-f]{1,32})\/commits\/([0-9a-f]{4,64})$/i);
          if (commitMatch && request.method === "GET") {
            const [, repoId, hash] = commitMatch;
            return sendJson(response, 200, await gitManager.commitDetail(repoId, hash));
          }

          const stashApplyMatch = url.pathname.match(/^\/api\/git\/repos\/([0-9a-f]{1,32})\/stashes\/apply$/);
          if (stashApplyMatch && request.method === "POST") {
            const [, repoId] = stashApplyMatch;
            const body = await readJson<{ ref?: unknown; pop?: unknown; locale?: unknown }>(request, 4_096);
            if (typeof body.ref !== "string") return sendJson(response, 400, { error: "git_bad_stash" });
            return sendJson(
              response,
              200,
              await gitManager.stashApply(repoId, body.ref, {
                pop: body.pop !== false,
                locale: localeOf(body.locale ?? queryLocale),
              }),
            );
          }

          const repoMatch = url.pathname.match(
            /^\/api\/git\/repos\/([0-9a-f]{1,32})(?:\/(detail|fetch|stage|unstage|discard|discard-all|diff|commit-push|commit-to-branch|pull|push|resolve|complete-merge|abort|undo-commit|revert|branches|checkout|merge|sync-merge|stashes|log|handoff-ai))?$/,
          );
          if (!repoMatch) return sendJson(response, 404, { error: "not_found" });
          const [, repoId, action] = repoMatch;

          if (!action && request.method === "PUT") {
            const body = await readJson<{ name?: unknown; pinned?: unknown }>(request, 8_192);
            return sendJson(response, 200, gitManager.updateRepo(repoId, body));
          }
          if (!action && request.method === "DELETE") {
            gitManager.removeRepo(repoId);
            return sendJson(response, 200, { ok: true });
          }
          if (action === "detail" && request.method === "GET") {
            return sendJson(response, 200, await gitManager.detail(repoId, queryLocale));
          }
          if (action === "fetch" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.fetch(repoId, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "stage" && request.method === "POST") {
            const body = await readJson<{ paths?: unknown; locale?: unknown }>(request, 32_768).catch(() => ({} as { paths?: unknown; locale?: unknown }));
            const paths = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === "string") : undefined;
            return sendJson(response, 200, await gitManager.stage(repoId, paths, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "unstage" && request.method === "POST") {
            const body = await readJson<{ paths?: unknown; locale?: unknown }>(request, 32_768).catch(() => ({} as { paths?: unknown; locale?: unknown }));
            const paths = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === "string") : undefined;
            return sendJson(response, 200, await gitManager.unstage(repoId, paths, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "discard" && request.method === "POST") {
            const body = await readJson<{ path?: unknown; locale?: unknown }>(request, 8_192);
            if (typeof body.path !== "string") return sendJson(response, 400, { error: "git_bad_path" });
            return sendJson(response, 200, await gitManager.discard(repoId, body.path, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "discard-all" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.discardAll(repoId, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "diff" && request.method === "GET") {
            const filePath = url.searchParams.get("path") ?? "";
            const staged = url.searchParams.get("staged") === "1" || url.searchParams.get("staged") === "true";
            return sendJson(response, 200, await gitManager.diff(repoId, filePath, staged));
          }
          if (action === "commit-push" && request.method === "POST") {
            const body = await readJson<{ message?: unknown; locale?: unknown; pullIfBehind?: unknown; commitOnly?: unknown }>(request, 16_384).catch(
              () => ({} as { message?: unknown; locale?: unknown; pullIfBehind?: unknown; commitOnly?: unknown }),
            );
            return sendJson(
              response,
              200,
              await gitManager.commitPush(repoId, {
                message: typeof body.message === "string" ? body.message : undefined,
                locale: localeOf(body.locale ?? queryLocale),
                pullIfBehind: body.pullIfBehind === true,
                commitOnly: body.commitOnly === true,
              }),
            );
          }
          if (action === "commit-to-branch" && request.method === "POST") {
            const body = await readJson<{
              branchName?: unknown;
              message?: unknown;
              syncBase?: unknown;
              mergeBase?: unknown;
              pushNewBranch?: unknown;
              locale?: unknown;
            }>(request, 16_384);
            if (typeof body.branchName !== "string") return sendJson(response, 400, { error: "git_bad_branch" });
            return sendJson(
              response,
              200,
              await gitManager.commitToBranch(repoId, {
                branchName: body.branchName,
                message: typeof body.message === "string" ? body.message : undefined,
                syncBase: body.syncBase !== false,
                mergeBase: body.mergeBase !== false,
                pushNewBranch: body.pushNewBranch === true,
                locale: localeOf(body.locale ?? queryLocale),
              }),
            );
          }
          if (action === "pull" && request.method === "POST") {
            const body = await readJson<{ mode?: unknown; message?: unknown; locale?: unknown; pushAfter?: unknown }>(request, 16_384).catch(
              () => ({} as { mode?: unknown; message?: unknown; locale?: unknown; pushAfter?: unknown }),
            );
            const mode = body.mode === "commit_then_pull" || body.mode === "autostash" ? body.mode : "normal";
            return sendJson(
              response,
              200,
              await gitManager.pull(repoId, {
                mode,
                message: typeof body.message === "string" ? body.message : undefined,
                locale: localeOf(body.locale ?? queryLocale),
                pushAfter: body.pushAfter === true,
              }),
            );
          }
          if (action === "push" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.push(repoId, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "resolve" && request.method === "POST") {
            const body = await readJson<{ path?: unknown; side?: unknown; locale?: unknown }>(request, 8_192);
            if (typeof body.path !== "string" || (body.side !== "ours" && body.side !== "theirs")) {
              return sendJson(response, 400, { error: "bad_request" });
            }
            return sendJson(response, 200, await gitManager.resolveConflict(repoId, body.path, body.side, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "complete-merge" && request.method === "POST") {
            const body = await readJson<{ pushAfter?: unknown; message?: unknown; locale?: unknown }>(request, 8_192).catch(
              () => ({} as { pushAfter?: unknown; message?: unknown; locale?: unknown }),
            );
            return sendJson(
              response,
              200,
              await gitManager.completeMerge(repoId, {
                pushAfter: body.pushAfter === true,
                message: typeof body.message === "string" ? body.message : undefined,
                locale: localeOf(body.locale ?? queryLocale),
              }),
            );
          }
          if (action === "abort" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.abortOperation(repoId, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "undo-commit" && request.method === "POST") {
            const body = await readJson<{ locale?: unknown }>(request, 4_096).catch(() => ({} as { locale?: unknown }));
            return sendJson(response, 200, await gitManager.undoLastCommit(repoId, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "revert" && request.method === "POST") {
            const body = await readJson<{ hash?: unknown; locale?: unknown }>(request, 4_096);
            if (typeof body.hash !== "string") return sendJson(response, 400, { error: "git_bad_hash" });
            return sendJson(response, 200, await gitManager.revertCommit(repoId, body.hash, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "branches" && request.method === "GET") {
            return sendJson(response, 200, { branches: await gitManager.branches(repoId) });
          }
          if (action === "checkout" && request.method === "POST") {
            const body = await readJson<{ name?: unknown; create?: unknown; startPoint?: unknown; locale?: unknown }>(request, 8_192);
            if (typeof body.name !== "string") return sendJson(response, 400, { error: "git_bad_branch" });
            return sendJson(
              response,
              200,
              await gitManager.checkoutBranch(repoId, body.name, {
                create: body.create === true,
                startPoint: typeof body.startPoint === "string" ? body.startPoint : undefined,
                locale: localeOf(body.locale ?? queryLocale),
              }),
            );
          }
          if (action === "merge" && request.method === "POST") {
            const body = await readJson<{ branch?: unknown; locale?: unknown }>(request, 4_096);
            if (typeof body.branch !== "string") return sendJson(response, 400, { error: "git_bad_branch" });
            return sendJson(response, 200, await gitManager.mergeBranch(repoId, body.branch, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "sync-merge" && request.method === "POST") {
            const body = await readJson<{ branch?: unknown; locale?: unknown }>(request, 4_096);
            if (typeof body.branch !== "string") return sendJson(response, 400, { error: "git_bad_branch" });
            return sendJson(response, 200, await gitManager.syncBranchAndMerge(repoId, body.branch, localeOf(body.locale ?? queryLocale)));
          }
          if (action === "stashes" && request.method === "GET") {
            return sendJson(response, 200, { stashes: await gitManager.stashes(repoId) });
          }
          if (action === "stashes" && request.method === "POST") {
            const body = await readJson<{ message?: unknown; locale?: unknown }>(request, 8_192).catch(
              () => ({} as { message?: unknown; locale?: unknown }),
            );
            return sendJson(
              response,
              200,
              await gitManager.stashSave(repoId, typeof body.message === "string" ? body.message : undefined, localeOf(body.locale ?? queryLocale)),
            );
          }
          if (action === "stashes" && request.method === "DELETE") {
            const ref = url.searchParams.get("ref") ?? "";
            return sendJson(response, 200, await gitManager.stashDrop(repoId, ref, queryLocale));
          }
          if (action === "log" && request.method === "GET") {
            const limit = Number(url.searchParams.get("limit")) || 30;
            return sendJson(response, 200, { commits: await gitManager.log(repoId, limit) });
          }
          if (action === "handoff-ai" && request.method === "POST") {
            const body = await readJson<{
              tool?: unknown;
              sessionId?: unknown;
              autoPush?: unknown;
              mode?: unknown;
              instruction?: unknown;
              locale?: unknown;
            }>(request, 16_384);
            const tool = asTool(String(body.tool ?? ""));
            if (!tool) return sendJson(response, 400, { error: "bad_request" });
            requireUsable(tool);
            const locale = localeOf(body.locale ?? queryLocale);
            const mode = body.mode === "assist" ? "assist" : "conflict";
            const detail = await gitManager.detail(repoId, locale);
            let prompt: string;
            let defaultTitle: string;
            if (mode === "assist") {
              const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
              if (!instruction) return sendJson(response, 400, { error: "git_instruction_required" });
              prompt = buildGitAssistPrompt(detail, instruction, { locale });
              defaultTitle = locale === "en" ? `Git assist: ${detail.repo.name}` : `Git 助手：${detail.repo.name}`;
            } else {
              if (detail.conflicts.length === 0 && detail.repo.state === "none") {
                return sendJson(response, 409, { error: "git_no_conflict" });
              }
              prompt = buildConflictPrompt(detail, { autoPush: body.autoPush === true, locale });
              defaultTitle = locale === "en" ? `Resolve Git conflict: ${detail.repo.name}` : `解决 Git 冲突：${detail.repo.name}`;
            }
            let sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : "";
            if (sessionId) {
              try {
                supervisor.open(tool, sessionId);
              } catch {
                /* a session that cannot be held open here may still accept a message */
              }
            } else {
              const created = await supervisor.create(tool, detail.repo.path, { allowNew: true, name: defaultTitle });
              sessionId = created.id;
            }
            await supervisor.send(tool, sessionId, prompt);
            return sendJson(response, 200, { tool, sessionId, prompt });
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof GitManagerError) return sendJson(response, error.status, { error: error.code, ...(error.detail ? { detail: error.detail } : {}) });
          if (error instanceof ApiError) throw error;
          throw error;
        }
      }
      if (models && (url.pathname === "/api/models" || url.pathname.startsWith("/api/models/"))) {
        response.setHeader("Cache-Control", "no-store");
        try {
          if (url.pathname === "/api/models/available" && request.method === "POST") {
            // The add and edit forms' list of models to choose from, before anything is saved.
            try {
              return sendJson(response, 200, { ok: true, models: await models.available(await readJson<unknown>(request, 16_384)) });
            } catch (error) {
              if (error instanceof ModelError) throw error;
              return sendJson(response, 200, { ok: false, message: (error as Error).message });
            }
          }
          const match = url.pathname.match(/^\/api\/models(?:\/([\w-]{1,64})(\/test|\/script)?)?$/);
          if (!match) return sendJson(response, 404, { error: "not_found" });
          const [, id, test] = match;
          if (!id && request.method === "GET") return sendJson(response, 200, { models: models.list() });
          if (!id && request.method === "POST") return sendJson(response, 200, models.save(await readJson<unknown>(request, 16_384)));
          if (id && !test && request.method === "PUT") return sendJson(response, 200, models.save(await readJson<unknown>(request, 16_384), id));
          if (id && !test && request.method === "DELETE") {
            models.remove(id);
            return sendJson(response, 200, { ok: true });
          }
          if (id && test === "/script" && request.method === "POST") {
            // 代码片段 → AI 写: a snippet for a Linux shell, PowerShell or Python, from what the person described.
            const input = await readJson<{ kind?: unknown; description?: unknown; current?: unknown }>(request, 64_000);
            const kind = SCRIPT_KINDS.includes(input.kind as ScriptKind) ? (input.kind as ScriptKind) : "linux";
            const description = typeof input.description === "string" ? input.description.slice(0, 8_000) : "";
            if (!description.trim()) return sendJson(response, 400, { error: "description_required" });
            const current = typeof input.current === "string" ? input.current.slice(0, 20_000) : "";
            try {
              const reply = await models.chat(id, scriptPrompt(kind, description, current), { timeoutMs: 120_000, json: true });
              const script = readScript(reply);
              if (!script.command) return sendJson(response, 200, { ok: false, message: "模型没有给出命令，换个说法再试一次。" });
              return sendJson(response, 200, { ok: true, ...script });
            } catch (error) {
              if (error instanceof ModelError) throw error;
              return sendJson(response, 200, { ok: false, message: (error as Error).message });
            }
          }
          if (id && test && request.method === "POST") {
            // A short question, so the page can tell whether the address, model name and key work.
            const started = Date.now();
            try {
              const reply = await models.chat(id, [{ role: "user", content: "用一句话回答：你是哪个模型？" }], { timeoutMs: 60_000 });
              return sendJson(response, 200, { ok: true, reply: reply.slice(0, 300), ms: Date.now() - started });
            } catch (error) {
              if (error instanceof ModelError) throw error;
              return sendJson(response, 200, { ok: false, message: (error as Error).message });
            }
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof ModelError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (workflows && (url.pathname === "/api/workflows" || url.pathname.startsWith("/api/workflows/"))) {
        response.setHeader("Cache-Control", "no-store");
        try {
          // 设置 → 工作流: the root folder. Matched before ids, which it would otherwise look like.
          if (url.pathname === "/api/workflows/settings") {
            if (request.method === "GET") return sendJson(response, 200, workflows.settings());
            if (request.method === "PUT") return sendJson(response, 200, workflows.setSettings(await readJson<unknown>(request, 8_000)));
            return sendJson(response, 405, { error: "bad_request" });
          }
          // What an AI step can be given: the tool's skills, and with `flow` those in that workflow's folder.
          if (url.pathname === "/api/workflows/skills" && request.method === "GET") {
            const tool = asTool(url.searchParams.get("tool"));
            if (!tool) return sendJson(response, 400, { error: "bad_request" });
            const flow = url.searchParams.get("flow");
            const skills = toolSkills(tool, (flow && workflows.get(flow).folder) || "", os.homedir());
            return sendJson(response, 200, { skills: skills.map(({ name, description, project }) => ({ name, description, project })) });
          }
          const runMatch = url.pathname.match(/^\/api\/workflows\/runs\/([\w-]{1,64})(\/stop)?$/);
          if (runMatch) {
            const [, runId, stop] = runMatch;
            if (stop && request.method === "POST") return sendJson(response, 200, workflows.stop(runId));
            if (!stop && request.method === "GET") return sendJson(response, 200, workflows.getRun(runId));
            return sendJson(response, 405, { error: "bad_request" });
          }
          const match = url.pathname.match(/^\/api\/workflows(?:\/([\w-]{1,64})(?:\/(run|runs))?)?$/);
          if (!match) return sendJson(response, 404, { error: "not_found" });
          const [, id, action] = match;
          if (!id && request.method === "GET") return sendJson(response, 200, { workflows: workflows.list() });
          if (!id && request.method === "POST") return sendJson(response, 200, workflows.save(await readJson<unknown>(request, 512_000)));
          if (id && !action && request.method === "GET") return sendJson(response, 200, workflows.get(id));
          if (id && !action && request.method === "PUT") return sendJson(response, 200, workflows.save(await readJson<unknown>(request, 512_000), id));
          if (id && !action && request.method === "DELETE") {
            workflows.remove(id);
            return sendJson(response, 200, { ok: true });
          }
          if (id && action === "run" && request.method === "POST") {
            const body = await readJson<{ input?: unknown; inputs?: unknown }>(request, 64_000);
            const given = body.inputs && typeof body.inputs === "object" ? (body.inputs as Record<string, unknown>) : typeof body.input === "string" ? body.input : "";
            return sendJson(response, 200, workflows.run(id, given));
          }
          if (id && action === "runs" && request.method === "GET") return sendJson(response, 200, { runs: workflows.runs(id) });
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof WorkflowError) return sendJson(response, error.status, { error: error.code, ...(error.detail ? { detail: error.detail } : {}) });
          throw error;
        }
      }
      if (remote && request.method === "GET" && url.pathname === "/api/remote/token") {
        // Only for the eye button in Settings. Signed-in users can already run anything on this PC.
        response.setHeader("Cache-Control", "no-store");
        // ?slug=: the token kept in that application record (申请记录).
        return sendJson(response, 200, { token: remote.token(url.searchParams.get("slug") || undefined) ?? "" });
      }
      if (remote && request.method === "POST" && url.pathname === "/api/remote/retry") {
        return sendJson(response, 200, remote.retryNow());
      }
      const applicationMatch = url.pathname.match(/^\/api\/remote\/applications\/([^/]+)$/);
      if (remote && request.method === "DELETE" && applicationMatch) {
        try {
          return sendJson(response, 200, await remote.deleteApplication(applicationMatch[1]));
        } catch (error) {
          if (error instanceof RemoteError) {
            return sendJson(response, error.code === "application_not_found" ? 404 : 400, { error: error.code });
          }
          throw error;
        }
      }
      // The address with DNSMgr: apply for a subdomain, bind this PC with it (or let it go), check now, and the
      // mini program code that binds a WeChat account. DNSMgr's own words come back as `message`.
      if (remote && request.method === "POST" && ["/api/remote/apply", "/api/remote/bind", "/api/remote/unbind", "/api/remote/refresh", "/api/remote/bind-code", "/api/remote/wechat/unbind"].includes(url.pathname)) {
        try {
          if (url.pathname === "/api/remote/apply" || url.pathname === "/api/remote/bind") {
            const body = await readJson<{ subdomain?: unknown; token?: unknown }>(request, 4_096);
            const subdomain = String(body?.subdomain ?? "");
            return sendJson(response, 200, await (url.pathname === "/api/remote/apply" ? remote.apply(subdomain) : remote.bind(subdomain, String(body?.token ?? ""))));
          }
          if (url.pathname === "/api/remote/refresh") return sendJson(response, 200, await remote.refresh());
          if (url.pathname === "/api/remote/unbind") return sendJson(response, 200, await remote.unbind());
          if (url.pathname === "/api/remote/wechat/unbind") {
            if (!remote.wechatUnbind) return sendJson(response, 404, { error: "not_found" });
            const { id } = (await readJson<{ id?: unknown }>(request, 4_096)) ?? {};
            return sendJson(response, 200, await remote.wechatUnbind(id === undefined ? undefined : String(id)));
          }
          response.setHeader("Cache-Control", "no-store");
          return sendJson(response, 200, await remote.bindCode());
        } catch (error) {
          if (error instanceof RemoteError) {
            const status = error.code === "api_unreachable" ? 502 : 400;
            return sendJson(response, status, { error: error.code, message: error.message === error.code ? "" : error.message });
          }
          throw error;
        }
      }
      if (remote && url.pathname === "/api/remote") {
        if (request.method === "GET") return sendJson(response, 200, remote.view());
        if (request.method === "PUT") {
          const change = await readJson<RemoteUpdate>(request, 8_192);
          try {
            return sendJson(response, 200, remote.update(change ?? {}));
          } catch (error) {
            if (error instanceof RemoteError) return sendJson(response, 400, { error: error.code });
            throw error;
          }
        }
      }
      if (ssh && url.pathname.startsWith("/api/ssh/") && (await handleSshRequest(ssh, request, response, url))) return;
      if (settings && url.pathname === "/api/plugins") {
        if (request.method === "PUT") {
          try {
            return sendJson(response, 200, { installed: settings.setPlugins(await readJson<unknown>(request)) });
          } catch (error) {
            if (error instanceof ApiError) throw error;
            return sendJson(response, 400, { error: "bad_request" });
          }
        }
        if (request.method === "GET") return sendJson(response, 200, { installed: member ? [] : settings.plugins() });
      }
      if (settings && request.method === "POST" && url.pathname === "/api/settings/reset") {
        settings.forgetLanguage();
        remote?.reset();
        return sendJson(response, 200, { ...settings.read(), status: settings.status(), host: os.hostname(), platform: process.platform, capabilities: supervisor.capabilities() });
      }
      if (settings && url.pathname === "/api/settings") {
        if (request.method === "PUT") {
          let change: unknown;
          try {
            change = await readJson<unknown>(request);
          } catch (error) {
            if (error instanceof ApiError) throw error;
            return sendJson(response, 400, { error: "bad_request" });
          }
          // A member saves only their own pins; changing the tools or the language would change this PC's settings.
          if (member && Object.keys((change ?? {}) as object).some((key) => key !== "pinned")) {
            return sendJson(response, 403, { error: "forbidden" });
          }
          try {
            if (member) settings.setMemberPins(pinKey(member), change);
            else settings.write(change);
          } catch {
            return sendJson(response, 400, { error: "bad_request" });
          }
        }
        if (request.method === "GET" || request.method === "PUT") {
          const own = settings.read();
          // A member sees their own pins, never the owner's.
          const access = accessOf(member);
          const shown = member
            ? {
              ...own, pinned: settings.memberPins(pinKey(member)),
              // Only the tools of the user's role, and what it allows of each, so the page offers nothing else.
              ...(access ? { tools: own.tools.filter((tool) => access.tools[tool]), access } : {}),
            }
            : own;
          return sendJson(response, 200, { ...shown, status: settings.status(), host: os.hostname(), platform: process.platform, capabilities: supervisor.capabilities() });
        }
      }
      if (request.method === "GET" && url.pathname === "/api/catalog") {
        if (member && users) {
          const folder = users.folder(member.slug);
          if (!folder) return sendJson(response, 409, { error: "no_root" });
          const catalog = memberCatalog(supervisor.catalog(), folder, (target) => users.inside(member.slug, target));
          const access = accessOf(member);
          if (access) for (const tool of ROLE_TOOLS) if (!access.tools[tool]) catalog[tool] = [];
          return sendJson(response, 200, local?.catalog(catalog, member) ?? catalog);
        }
        const catalog = users ? ownedCatalog(supervisor.catalog(), userOwners()) : supervisor.catalog();
        return sendJson(response, 200, local?.catalog(catalog, null) ?? catalog);
      }
      if (request.method === "GET" && url.pathname === "/api/schedules") {
        return sendJson(response, 200, member ? [] : supervisor.schedules());
      }
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/(claude|codex|cursor|deepseek|antigravity)\/([^/]+)$/);
      if (request.method === "GET" && sessionMatch) {
        scopeSession(member, sessionMatch[1] as ToolId, decodeURIComponent(sessionMatch[2]));
        const view = supervisor.getSession(sessionMatch[1] as ToolId, decodeURIComponent(sessionMatch[2]));
        return sendJson(
          response,
          200,
          windowOf(view, wholeNumber(url.searchParams.get("limit")), wholeNumber(url.searchParams.get("before"))),
        );
      }
      // A file or picture added to a message: the body is the file itself, its name in x-file-name (URI-encoded).
      if (request.method === "POST" && url.pathname === "/api/uploads") {
        let name = "";
        try {
          name = decodeURIComponent(String(request.headers["x-file-name"] ?? ""));
        } catch {
          return sendJson(response, 400, { error: "bad_request" });
        }
        try {
          // Added to a session's message: the file goes into that project's own attachments folder, so the AI reads
          // it beside the code and the person finds it again in the file browser (to look at or download).
          const tool = asTool(url.searchParams.get("tool"));
          const id = url.searchParams.get("id");
          if (tool && id) {
            scopeSession(member, tool, id);
            const target = path.join(sessionFolder(tool, id), ATTACHMENTS_FOLDER);
            if (member && !users?.inside(member.slug, target)) throw new ApiError(403, "outside_workspace");
            return sendJson(response, 200, await saveUpload(target, name || "file", request, new Date(), { dated: false }));
          }
          // A user's files go into their own folder, where their sessions may read them.
          const folder = member && users ? users.folder(member.slug) : null;
          if (member && !folder) return sendJson(response, 409, { error: "no_root" });
          return sendJson(response, 200, await saveUpload(folder ? path.join(folder, ".uploads") : uploadsDir, name || "file", request));
        } catch (error) {
          if (error instanceof UploadError) return sendJson(response, error.status, { error: error.code });
          throw error;
        }
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/open") {
        const body = await readJson<{ tool: string; id: string }>(request);
        const tool = asTool(body.tool);
        if (!tool) return sendJson(response, 400, { error: "bad_request" });
        requireUsable(tool);
        scopeSession(member, tool, body.id);
        return sendJson(response, 200, windowOf(supervisor.open(tool, body.id)));
      }
      // The picture of a WeChat account bound to an address here. Named by its hash, so it never changes under one name.
      const picture = request.method === "GET" && url.pathname.match(/^\/api\/wechat-avatar\/([0-9a-f]{8,64})$/);
      if (picture) {
        const avatar = remote?.wechatAvatar?.(picture[1]);
        if (!avatar) return sendJson(response, 404, { error: "not_found" });
        response.writeHead(200, {
          "Content-Type": avatar.type,
          "Content-Length": avatar.data.length,
          "Cache-Control": "private, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        });
        return response.end(avatar.data);
      }
      // 绑定微信 in a 用户管理 user's own settings: the WeChat accounts on their own address, and a code to bind one.
      if (url.pathname === "/api/me/wechat" || url.pathname === "/api/me/wechat/code") {
        if (!member || !remote?.userWechat || !remote.userBindCode) return sendJson(response, 404, { error: "not_found" });
        response.setHeader("Cache-Control", "no-store");
        try {
          if (request.method === "GET" && url.pathname === "/api/me/wechat") return sendJson(response, 200, await remote.userWechat(member.slug));
          if (request.method === "DELETE" && url.pathname === "/api/me/wechat" && remote.userWechatUnbind) {
            // `id` names which of the accounts; the address is always the signed-in user's own.
            await remote.userWechatUnbind(member.slug, url.searchParams.get("id") ?? undefined);
            return sendJson(response, 200, await remote.userWechat(member.slug));
          }
          if (request.method === "POST" && url.pathname === "/api/me/wechat/code") return sendJson(response, 200, await remote.userBindCode(member.slug));
        } catch (error) {
          if (error instanceof RemoteError) {
            const status = error.code === "wechat_unbind_unavailable" ? 501 : error.code === "api_unreachable" ? 502 : error.code === "no_address" ? 409 : 400;
            return sendJson(response, status, { error: error.code, message: error.message === error.code ? "" : error.message });
          }
          throw error;
        }
        return sendJson(response, 405, { error: "bad_request" });
      }
      if (request.method === "GET" && url.pathname === "/api/sessions/folders") {
        // The folders a 用户管理 user can start a new session in: those directly inside their own folder. Anyone else
        // picks a workspace from the list instead, so gets none.
        if (!member || !users) return sendJson(response, 200, { folders: [] });
        const home = users.folder(member.slug);
        if (!home) return sendJson(response, 409, { error: "no_root" });
        let folders: string[] = [];
        try {
          folders = readdirSync(home, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !/^local-[a-f0-9-]{36}$/i.test(entry.name) && cleanFolderName(entry.name) === entry.name)
            .map((entry) => entry.name)
            .sort((a, b) => a.localeCompare(b, "zh-CN"));
        } catch {
          folders = [];
        }
        return sendJson(response, 200, { folders });
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/create") {
        const body = await readJson<{ tool: string; workspacePath?: string; name?: string; folder?: string; openFolder?: boolean }>(request);
        const tool = asTool(body.tool);
        if (!tool) return sendJson(response, 400, { error: "bad_request" });
        refuseTool(member, tool);
        requireUsable(tool);
        const name = cleanSessionName(body.name);
        if (member && users) {
          // A folder name puts the session one level inside the user's own folder, made here when it is new.
          // Without one, the session goes where the page said, which must still be inside that folder.
          const sub = cleanFolderName(body.folder);
          if (sub === null) return sendJson(response, 400, { error: "bad_folder_name" });
          const home = users.folder(member.slug);
          if (sub && !home) return sendJson(response, 409, { error: "no_root" });
          const folder = sub && home ? path.join(home, sub) : typeof body.workspacePath === "string" ? path.resolve(body.workspacePath) : "";
          if (!folder || !users.inside(member.slug, folder)) return sendJson(response, 403, { error: "outside_workspace" });
          local?.binding(folder, member, tool);
          if (sub && !existsSync(folder)) mkdirSync(folder, { recursive: true });
          if (!existsSync(folder) || !statSync(folder).isDirectory()) return sendJson(response, 409, { error: "missing_workspace" });
          // The folder's deny rules are (re)written before any tool starts in it.
          users.guard(member.slug, folder);
          return sendJson(response, 200, windowOf(await supervisor.create(tool, folder, { allowNew: true, name })));
        }
        if (typeof body.workspacePath !== "string") return sendJson(response, 400, { error: "bad_request" });
        // 打开文件夹: this PC's owner typed the path of a folder no tool knows yet. Without it a tool with no sessions
        // has no workspace to pick, so nothing could ever be started from the page (a fresh install, a new project).
        // Only the host gets here (a 用户管理 user returned above), and the host can already open a shell anywhere.
        if (body.openFolder === true) {
          const typed = body.workspacePath.trim();
          const folder = typed === "~" || typed.startsWith("~/") ? path.join(os.homedir(), typed.slice(1)) : typed;
          if (!path.isAbsolute(folder)) return sendJson(response, 400, { error: "bad_folder_path" });
          let isFolder = false;
          try {
            isFolder = statSync(folder).isDirectory();
          } catch {
            /* not there */
          }
          if (!isFolder) return sendJson(response, 409, { error: "missing_folder" });
          local?.binding(path.resolve(folder), null, tool);
          return sendJson(response, 200, windowOf(await supervisor.create(tool, path.resolve(folder), { name, allowNew: true })));
        }
        const project = local?.binding(body.workspacePath, null, tool);
        return sendJson(response, 200, windowOf(await supervisor.create(tool, body.workspacePath, { name, ...(project ? { allowNew: true } : {}) })));
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/rename") {
        const body = await readJson<{ tool: string; id: string; name?: unknown }>(request);
        const tool = asTool(body.tool);
        if (!tool || typeof body.id !== "string" || !body.id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        if (!supervisor.rename) return sendJson(response, 501, { error: "rename_unavailable" });
        return sendJson(response, 200, supervisor.rename(tool, body.id, cleanSessionName(body.name)));
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/delete") {
        const body = await readJson<{ tool: string; id: string }>(request);
        const tool = asTool(body.tool);
        if (!tool || typeof body.id !== "string" || !body.id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        return sendJson(response, 200, await supervisor.remove(tool, body.id));
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/close") {
        const body = await readJson<{ tool: string; id: string }>(request);
        const tool = asTool(body.tool);
        if (!tool) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        return sendJson(response, 200, windowOf(supervisor.close(tool, body.id)));
      }
      if (preview && request.method === "GET" && url.pathname === "/api/preview/ports") {
        return sendJson(response, 200, { ports: await preview.ports() });
      }
      // The file browser: one folder of the session's workspace at a time, and its files for the preview.
      if (request.method === "GET" && (url.pathname === "/api/files" || url.pathname === "/api/files/raw")) {
        const tool = asTool(url.searchParams.get("tool"));
        const id = url.searchParams.get("id");
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, id);
        const root = sessionFolder(tool, id, true);
        if (url.pathname === "/api/files") {
          const listing = listFolder(root, url.searchParams.get("dir") ?? "");
          if (!listing) return sendJson(response, 404, { error: "not_found" });
          return sendJson(response, 200, { root, ...listing });
        }
        if (!sendFolderFile(root, url.searchParams.get("path") ?? "", url.searchParams.get("download") === "1", response)) {
          return sendJson(response, 404, { error: "not_found" });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/slash") {
        const tool = asTool(url.searchParams.get("tool"));
        const id = url.searchParams.get("id");
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, id);
        let cwd = "";
        let desktop = false;
        try {
          const view = supervisor.getSession(tool, id);
          cwd = view.workspacePath;
          desktop = view.attached !== "process";
        } catch {
          /* without the session's folder only the tool's own and the user's commands are listed */
        }
        return sendJson(response, 200, { commands: slashCommands(tool, cwd, os.homedir(), { desktop, claudeDataDir: resolveClaudeDataDir() }) });
      }
      if (preview && request.method === "GET" && url.pathname === "/api/preview/files") {
        const tool = asTool(url.searchParams.get("tool"));
        const id = url.searchParams.get("id");
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, id);
        const root = sessionFolder(tool, id);
        return sendJson(response, 200, { root, files: preview.htmlFiles(root) });
      }
      // What the preview menu shows, picked per project folder: all sessions in the folder share it.
      if (preview && picks && url.pathname === "/api/preview/picks") {
        response.setHeader("Cache-Control", "no-store");
        let tool: ToolId | null;
        let id: string;
        let body: { tool?: unknown; id?: unknown; files?: unknown; ports?: unknown } = {};
        if (request.method === "GET") {
          tool = asTool(url.searchParams.get("tool"));
          id = url.searchParams.get("id") ?? "";
        } else if (request.method === "PUT") {
          body = await readJson<typeof body>(request, 128 * 1024);
          tool = asTool(body.tool);
          id = typeof body.id === "string" ? body.id : "";
        } else {
          return sendJson(response, 405, { error: "bad_request" });
        }
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, id);
        const root = sessionFolder(tool, id);
        let real = root;
        try {
          real = realpathSync.native(root);
        } catch {
          /* the folder was just checked; keep the plain path */
        }
        const key = workspaceTerminalKey(real);
        let chosen;
        try {
          chosen = request.method === "PUT"
            ? picks.set(key, real, member ? { files: body.files, ports: picks.get(key)?.ports ?? [] } : body)
            : picks.get(key);
        } catch (error) {
          if (error instanceof PreviewPickError) return sendJson(response, 400, { error: error.code });
          throw error;
        }
        const files = (chosen?.files ?? []).map((file) => preview.htmlFile?.(root, file) ?? { path: file, missing: true as const });
        return sendJson(response, 200, { root, key, picks: member && chosen ? { ...chosen, ports: [] } : chosen, files });
      }
      if (preview && request.method === "POST" && url.pathname === "/api/preview/open") {
        const body = await readJson<{ port?: unknown; tool?: unknown; id?: unknown; file?: unknown; path?: unknown }>(request, 8_192);
        let target: number | { root: string; entry: string };
        if (typeof body.file === "string" || typeof body.path === "string") {
          // A file in the session folder, or any HTML file on this PC given by its full path. The folder it is in is
          // what the page may load from, so its pictures, styles and scripts next to it show too.
          let root: string;
          let entry: string;
          if (typeof body.path === "string") {
            // Any file on this PC: the owner's, never a user's.
            if (member) return sendJson(response, 403, { error: "admin_only" });
            const full = path.resolve(body.path);
            if (!/\.html?$/i.test(full) || !existsSync(full) || !statSync(full).isFile()) return sendJson(response, 404, { error: "no_file" });
            root = path.dirname(full);
            entry = path.basename(full);
          } else {
            const tool = asTool(body.tool);
            if (!tool || typeof body.id !== "string") return sendJson(response, 400, { error: "bad_request" });
            scopeSession(member, tool, body.id);
            root = sessionFolder(tool, body.id);
            entry = String(body.file).replace(/\\/g, "/").replace(/^\/+/, "");
            const full = path.resolve(root, entry);
            const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
            const file = full.startsWith(prefix) && insideFolder(root, entry);
            if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) return sendJson(response, 404, { error: "no_file" });
          }
          target = { root, entry };
        } else {
          // A port on this PC could be anyone's dev server.
          if (member) return sendJson(response, 403, { error: "admin_only" });
          const port = typeof body.port === "number" ? body.port : Number(body.port);
          if (!preview.allowed(port)) return sendJson(response, 400, { error: "bad_port" });
          target = port;
        }
        // Reached through the tunnel: the page must open on the tunnel's preview subdomain, not on this PC's localhost.
        const account = accountOf(request);
        const publicOrigin = remote?.origin();
        const throughTunnel = Boolean(account || (publicOrigin && new URL(publicOrigin).host.toLowerCase() === requestHost(request)));
        const origin = preview.origin(throughTunnel, target, account?.slug);
        if (!origin) return sendJson(response, 409, { error: "preview_unavailable" });
        return sendJson(response, 200, { url: `${origin}${preview.issue(target, origin)}` });
      }
      if (url.pathname === "/api/cmd/list" || url.pathname === "/api/cmd/new" || url.pathname === "/api/cmd/close") {
        if (!terminals) return sendJson(response, 404, { error: "not_found" });
        if (request.method === "GET" && url.pathname === "/api/cmd/list") {
          const tool = asTool(url.searchParams.get("tool"));
          const id = url.searchParams.get("id");
          if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
          const project = terminalProject(tool, id);
          return sendJson(response, 200, { project, terminals: terminals.list(project.key) });
        }
        if (request.method !== "POST") return sendJson(response, 405, { error: "bad_request" });
        const body = await readJson<{ tool?: string; id?: string; tid?: string; ensure?: boolean }>(request, 4_096);
        const tool = asTool(body.tool);
        const id = typeof body.id === "string" ? body.id : "";
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        const project = terminalProject(tool, id, url.pathname === "/api/cmd/new");
        const key = project.key;
        try {
          if (url.pathname === "/api/cmd/new") {
            const terminal = body.ensure === true ? terminals.ensure(key, project.root) : terminals.create(key, project.root);
            return sendJson(response, 200, { project, terminal, terminals: terminals.list(key) });
          }
          if (typeof body.tid !== "string") return sendJson(response, 400, { error: "bad_request" });
          terminals.close(key, body.tid);
          return sendJson(response, 200, { project, terminals: terminals.list(key) });
        } catch (error) {
          if (error instanceof TerminalError) {
            return sendJson(response, error.code === "too_many" ? 409 : error.code === "unknown_terminal" ? 404 : 500, { error: error.code });
          }
          throw error;
        }
      }
      if (url.pathname === "/api/services" || url.pathname === "/api/services/detect" || url.pathname === "/api/services/run") {
        if (!terminals || !services) return sendJson(response, 404, { error: "not_found" });
        const isGet = request.method === "GET";
        type ServiceBody = { tool?: unknown; id?: unknown; services?: unknown; action?: unknown; names?: unknown };
        const body: ServiceBody = isGet ? {} : await readJson<ServiceBody>(request, 64 * 1024);
        const tool = asTool(isGet ? url.searchParams.get("tool") : body.tool);
        const id = isGet ? url.searchParams.get("id") : typeof body.id === "string" ? body.id : null;
        if (!tool || !id) return sendJson(response, 400, { error: "bad_request" });
        const project = terminalProject(tool, id, !isGet);
        try {
          if (isGet && url.pathname === "/api/services") return sendJson(response, 200, { root: project.root, services: await services.list(project.key) });
          if (isGet && url.pathname === "/api/services/detect") return sendJson(response, 200, { root: project.root, services: detectServices(project.root) });
          if (request.method === "PUT" && url.pathname === "/api/services") {
            serviceStore.set(project.key, project.root, body.services);
            return sendJson(response, 200, { root: project.root, services: await services.list(project.key) });
          }
          if (request.method === "POST" && url.pathname === "/api/services/run") {
            const action = body.action === "start" || body.action === "stop" || body.action === "restart" ? body.action : null;
            const names: unknown = body.names === undefined ? [] : body.names;
            if (!action || !Array.isArray(names) || !names.every((name): name is string => typeof name === "string" && Boolean(name.trim()))) {
              return sendJson(response, 400, { error: "bad_request" });
            }
            const result = await services.run(project.key, project.root, action, names);
            return sendJson(response, 200, { root: project.root, ...result, project, terminals: terminals.list(project.key) });
          }
          return sendJson(response, 405, { error: "bad_request" });
        } catch (error) {
          if (error instanceof ServiceError) return sendJson(response, error.status, { error: error.code });
          if (error instanceof TerminalError) return sendJson(response, error.code === "too_many" ? 409 : 500, { error: error.code });
          throw error;
        }
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/answer") {
        const body = await readJson<{ tool: string; id: string; choice?: string }>(request);
        const tool = asTool(body.tool);
        if (!tool || (body.choice !== "trust" && body.choice !== "cancel")) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        return sendJson(response, 200, windowOf(supervisor.answer(tool, body.id, body.choice)));
      }
      // Answers what the tool stopped to ask (a permission, a plan, a question) with one of the options it offered.
      if (request.method === "POST" && url.pathname === "/api/sessions/prompt") {
        const body = await readJson<{ tool: string; id: string; promptId?: string; optionId?: unknown; optionIds?: unknown; text?: unknown; action?: unknown }>(request);
        const tool = asTool(body.tool);
        const answer = readPromptAnswer(body);
        if (!tool || typeof body.id !== "string" || typeof body.promptId !== "string" || !answer) {
          return sendJson(response, 400, { error: "bad_request" });
        }
        scopeSession(member, tool, body.id);
        return sendJson(response, 200, windowOf(await supervisor.answerPrompt(tool, body.id, body.promptId, answer)));
      }
      // One menu key into the session's terminal, for a question the page cannot show as a menu.
      if (request.method === "POST" && url.pathname === "/api/sessions/key") {
        const body = await readJson<{ tool: string; id: string; key?: unknown }>(request);
        const tool = asTool(body.tool);
        if (!tool || typeof body.id !== "string" || !isTerminalKey(body.key)) return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        supervisor.pressKey(tool, body.id, body.key);
        return sendJson(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/send") {
        const body = await readJson<{ tool: string; id: string; text: string; replaceDraft?: unknown }>(request);
        const tool = asTool(body.tool);
        if (!tool) return sendJson(response, 400, { error: "bad_request" });
        requireUsable(tool);
        scopeSession(member, tool, body.id);
        refuseModel(member, tool, body.text);
        await supervisor.send(tool, body.id, body.text, body.replaceDraft === true ? { replaceDraft: true } : undefined);
        return sendJson(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/send-now") {
        const body = await readJson<{ tool: string; id: string; text: string }>(request);
        const tool = asTool(body.tool);
        if (!tool) return sendJson(response, 400, { error: "bad_request" });
        requireUsable(tool);
        scopeSession(member, tool, body.id);
        refuseModel(member, tool, body.text);
        await supervisor.sendNow(tool, body.id, body.text);
        return sendJson(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/sessions/interrupt") {
        const body = await readJson<{ tool: string; id: string }>(request);
        const tool = asTool(body.tool);
        if (!tool || typeof body.id !== "string") return sendJson(response, 400, { error: "bad_request" });
        scopeSession(member, tool, body.id);
        const stopped = await supervisor.interrupt(tool, body.id);
        return sendJson(response, 200, { ok: true, returned: stopped?.returned ?? [] });
      }
      if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
        if (pages) return pages.handle(request, response);
        return serveStatic(url.pathname, String(request.headers["accept-encoding"] ?? ""), response);
      }
      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof ApiError || error instanceof LocalError) sendJson(response, error.status, { error: error.code });
      else if (error instanceof Error && /^agent_(offline|busy|invalid|timeout|declined|capture)$/.test(error.message)) sendJson(response, 409, { error: error.message });
      else sendJson(response, 500, { error: "failed" });
    }
  });

  const sockets = new WebSocketServer({ noServer: true });
  const browserSockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const openCommand = (url: URL, request: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const tool = asTool(url.searchParams.get("tool"));
    const id = url.searchParams.get("id");
    const tid = url.searchParams.get("tid");
    if (!terminals || !tool || !id || !tid) {
      socket.destroy();
      return;
    }
    let project: TerminalProject;
    try { project = terminalProject(tool, id); }
    catch { socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, (client) => {
      const link = terminals.attach(project.key, tid, {
        send(data) {
          if (client.readyState === client.OPEN) client.send(data);
        },
        close() {
          client.close(4000, "exited");
        },
      });
      // The terminal was closed or its cmd.exe exited: the page asks for the list again.
      if (!link) {
        client.close(4404, "unknown_terminal");
        return;
      }
      client.on("message", (data) => {
        const text = String(data);
        const resize = readShellResize(text);
        if (resize) {
          link.resize(resize.cols, resize.rows);
          return;
        }
        link.write(text);
      });
      // Leaving only detaches this screen. The command line keeps running for the next one.
      client.on("close", () => link.detach());
    });
  };
  server.on("upgrade", (request, socket, head) => {
    // The page server listens on this server too and checks its own channel.
    if (pages?.ownsUpgrade(request)) return;
    const url = new URL(request.url ?? "/", `http://${LOCAL_HOST}`);
    if (local && url.pathname === "/api/local/agent/ws") {
      local.agents.upgrade(request, socket, head, (owner, id) => {
        const scope = local.scope(accountOf(request));
        return scope.owner === owner && local.project(scope, id).mode !== "ondemand";
      });
      return;
    }
    const browser = local && url.pathname === "/api/local/browser";
    const localTerm = local && url.pathname === "/api/local/term";
    if (!browser && !localTerm && url.pathname !== "/api/terminal" && url.pathname !== "/api/live" && url.pathname !== "/api/cmd" && url.pathname !== "/api/ssh/term") {
      socket.destroy();
      return;
    }
    // A WebSocket is not covered by the browser's same-origin rules, so the page that opens it is checked here.
    if (!sameDesk(request)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!signedIn(request)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (accountOf(request)?.disabled) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // A user reaches only their own sessions' transcript and terminal; command lines and SSH are the owner's.
    const member = accountOf(request);
    // The terminal of a project's own paired computer. A user of 用户管理 may have it too: it runs on their PC, not
    // on this one, and only in a project of their own account.
    if (localTerm && local) {
      try {
        const scope = local.scope(member);
        const id = url.searchParams.get("id") ?? "";
        if (scope.owner !== url.searchParams.get("owner") || local.project(scope, id).mode === "ondemand") return socket.destroy();
        const valid = () => {
          try {
            const current = local.scope(accountOf(request));
            return signedIn(request) && current.owner === scope.owner && current.root === scope.root &&
              local.project(current, id).mode !== "ondemand";
          } catch { return false; }
        };
        browserSockets.handleUpgrade(request, socket, head, (client) => {
          activeLinks.set(client, valid);
          client.once("close", () => activeLinks.delete(client));
          local.agents.terminal(scope.owner, id, client, {
            cols: Number(url.searchParams.get("cols")), rows: Number(url.searchParams.get("rows")),
            shell: url.searchParams.get("shell") ?? undefined,
          });
        });
      } catch { socket.destroy(); }
      return;
    }
    if (browser && local) {
      try {
        const scope = local.scope(member);
        const id = url.searchParams.get("id") ?? "";
        const project = local.project(scope, id);
        if (scope.owner !== url.searchParams.get("owner") || project.mode !== "ondemand") return socket.destroy();
        const valid = () => {
          try {
            const current = local.scope(accountOf(request));
            return signedIn(request) && current.owner === scope.owner && current.root === scope.root &&
              local.project(current, id).mode === "ondemand";
          } catch { return false; }
        };
        browserSockets.handleUpgrade(request, socket, head, (client) => {
          activeLinks.set(client, valid);
          client.once("close", () => activeLinks.delete(client));
          local.bridge.connect({ ...scope, project }, client, valid);
        });
      } catch { socket.destroy(); }
      return;
    }
    if (member) {
      let allowed = !member.disabled && (url.pathname === "/api/live" || url.pathname === "/api/terminal");
      if (allowed) {
        try {
          const tool = asTool(url.searchParams.get("tool"));
          const id = url.searchParams.get("id");
          if (!tool || !id) throw new ApiError(400, "bad_request");
          scopeSession(member, tool, id);
        } catch {
          allowed = false;
        }
      }
      if (!allowed) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    if (url.pathname === "/api/ssh/term") {
      if (!ssh) return void socket.destroy();
      handleSshUpgrade(ssh.manager, url, request, socket, head);
      return;
    }
    if (url.pathname === "/api/cmd") {
      openCommand(url, request, socket, head);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      const tool = asTool(url.searchParams.get("tool"));
      const id = url.searchParams.get("id");
      if (!tool || !id) {
        client.close();
        return;
      }
      const valid = () => {
        if (!signedIn(request) || accountOf(request)?.disabled) return false;
        try {
          scopeSession(member, tool, id);
          return true;
        } catch {
          return false;
        }
      };
      if (!valid()) return client.close(4003, "forbidden");
      activeLinks.set(client, valid);
      client.once("close", () => activeLinks.delete(client));
      if (url.pathname === "/api/live") {
        // First frame is a snapshot of the newest page. After that only the part of the
        // transcript that changed goes over the wire, so a long session costs the same as a short one.
        let sent: TranscriptMessage[] | null = null;
        let sentMeta = "";
        const stop = supervisor.subscribe(tool, id, (view) => {
          if (client.readyState !== client.OPEN) return;
          const { messages, ...meta } = view;
          const nextMeta = JSON.stringify(meta);
          if (!sent) {
            client.send(JSON.stringify({ type: "snapshot", ...windowOf(view) }));
          } else {
            const shared = Math.min(sent.length, messages.length);
            let from = 0;
            while (from < shared && sameMessage(sent[from], messages[from])) from += 1;
            if (from === messages.length && from === sent.length && nextMeta === sentMeta) return;
            if (from < messages.length - PAGE_SIZE) {
              client.send(JSON.stringify({ type: "snapshot", ...windowOf(view) }));
            } else {
              client.send(
                JSON.stringify({ type: "patch", ...meta, total: messages.length, offset: from, messages: messages.slice(from) }),
              );
            }
          }
          sent = messages;
          sentMeta = nextMeta;
        });
        // A phone that sleeps, changes network or loses the tunnel can leave this socket half-open: the page still
        // thinks it is live and stops polling, but nothing arrives, so a message just sent never shows until the
        // session is opened again. A small frame every so often lets the page notice the silence and reconnect.
        const heartbeat = setInterval(() => {
          if (client.readyState === client.OPEN) client.send(LIVE_PING);
        }, LIVE_PING_MS);
        client.on("close", () => {
          clearInterval(heartbeat);
          stop();
        });
        return;
      }
      supervisor.connectTerminal(tool, id, {
        send(data: string) {
          if (client.readyState === client.OPEN) client.send(data);
        },
        onMessage(callback) {
          client.on("message", (data) => callback(String(data)));
        },
        onClose(callback) {
          client.on("close", () => callback());
        },
      });
      void client;
    });
  });

  server.on("close", () => {
    local?.close();
    browserSockets.close();
    clearInterval(checkTimer);
    terminals?.dispose();
    ssh?.manager.dispose();
  });
  return server;
}

function readShellResize(data: string): { cols: number; rows: number } | null {
  if (!data.startsWith("{")) return null;
  try {
    const value = JSON.parse(data) as { type?: string; cols?: unknown; rows?: unknown };
    if (
      value.type === "resize" &&
      typeof value.cols === "number" &&
      typeof value.rows === "number" &&
      value.cols >= 2 &&
      value.cols <= 500 &&
      value.rows >= 2 &&
      value.rows <= 200
    ) {
      return { cols: value.cols, rows: value.rows };
    }
  } catch {
    return null;
  }
  return null;
}

function sameMessage(a: TranscriptMessage, b: TranscriptMessage): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.role !== b.role || a.text !== b.text) return false;
  // Steps change in place when their result lands, and rounds when their clock or tokens move.
  if (a.role !== "step" && a.role !== "turn") return true;
  return (
    a.tool === b.tool &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.tokens === b.tokens &&
    JSON.stringify(a.result) === JSON.stringify(b.result)
  );
}

function sendJson(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function readJson<T>(request: http.IncomingMessage, maxBytes = 1_000_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooBig = true;
        request.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    request.on("end", () => {
      if (tooBig) {
        reject(new ApiError(400, "bad_request"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      } catch {
        reject(new ApiError(400, "bad_request"));
      }
    });
    request.on("error", () => reject(new ApiError(400, "bad_request")));
  });
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

function serveStatic(pathname: string, acceptEncoding: string | undefined, response: http.ServerResponse) {
  if (!serveStaticFile(distDir, pathname, acceptEncoding, response)) sendJson(response, 404, { error: "not_found" });
}

export type { WebSocket };
