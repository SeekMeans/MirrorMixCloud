import path from "node:path";
import type { IncomingMessage } from "node:http";
import type { Catalog } from "../catalog/readCatalog";
import type { UserRecord, UserStore } from "../users/userStore";
import type { LargeFile, LocalMachine, LocalProject, LocalSettings } from "../shared/local";
import { projectRules, usesCopy } from "../shared/local";
import type { ToolId } from "../shared/types";
import { AgentBroker } from "./agent";
import { LocalBridge } from "./bridge";
import { LocalError, LocalStore } from "./store";
import { deviceId, SyncDevices } from "./syncDevices";

export interface Scope { owner: string; root: string }
export interface Binding extends Scope { project: LocalProject }

export function localOwner(account: UserRecord | null): string {
  return account ? `user-${account.slug}-${account.generation ?? account.createdAt}` : "host";
}

const projectRoute = /^\/api\/local\/projects\/([a-f0-9-]{36})(?:\/(manifest|digest|file|pair|revoke|command|stop|preview|screenshot|device|unlink|sync|begin|finish|mirror|exclude|rules|ignore|force|resync|term-close))?$/;
const supported: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];
const compatible = (tool: ToolId, project: LocalProject) =>
  usesCopy(project.mode) || tool === "claude" || tool === "codex";

/** The client can identify a workspace, but never supply its account or storage root. */
export class LocalWorkspaces {
  readonly store: LocalStore;
  private readonly devices: SyncDevices;
  readonly agents: AgentBroker;
  readonly bridge: LocalBridge;
  private readonly hostRoot: string;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(dataDir: string, private readonly users: UserStore, private readonly activeWorkspaces = (): string[] => []) {
    this.store = new LocalStore(dataDir);
    this.devices = new SyncDevices(this.store);
    this.agents = new AgentBroker(dataDir);
    this.bridge = new LocalBridge(this.agents, (binding) => {
      const scope = this.current(binding.owner);
      if (scope.root !== binding.root) throw new LocalError("forbidden", 403);
      const project = this.project(scope, binding.project.id);
      return projectRules(project.rules ?? [], project.exclude);
    }, this.store);
    this.hostRoot = path.join(dataDir, "local-workspaces");
    this.cleanupTimer = setInterval(() => this.cleanup(), 5 * 60_000);
    this.cleanupTimer.unref();
  }

  scope(user: UserRecord | null): Scope {
    if (user?.disabled) throw new LocalError("user_disabled", 403);
    const root = user ? this.users.folder(user.slug) : this.hostRoot;
    if (!root) throw new LocalError("no_root", 409);
    return { owner: localOwner(user), root };
  }

  private current(owner: string): Scope {
    if (owner === "host") return this.scope(null);
    for (const user of this.users.view().users) {
      const account = this.users.get(user.slug);
      if (account && localOwner(account) === owner) return this.scope(account);
    }
    throw new LocalError("forbidden", 403);
  }

  revokeOwner(owner: string) {
    this.devices.clear(owner);
    this.bridge.revoke(owner);
    this.agents.revokeOwner(owner);
  }

  private cleanup() {
    try {
      this.store.cleanup(this.activeWorkspaces());
      for (const user of [null, ...this.users.view().users]) {
        const account = user ? this.users.get(user.slug) : null;
        if (account?.disabled) continue;
        const { owner, root } = this.scope(account);
        const view = this.store.view(owner, root);
        for (const device of this.agents.list(owner)) {
          if (!view.projects.some((p) => p.id === device.id)) this.agents.revoke(owner, device.id);
        }
      }
    } catch (error) {
      console.warn("[local] cleanup failed", error);
    }
  }

  close() {
    clearInterval(this.cleanupTimer);
    this.bridge.close();
    this.agents.close();
  }

  /**
   * `browser` is the computer asking. The list of computers is the ones added by hand plus any that has linked a
   * folder; and the mode this browser sees as the account's is its own computer's, which is what a project it
   * creates gets.
   */
  view({ owner, root }: Scope, browser?: string) {
    const view = this.store.view(owner, root);
    const agentProjects = this.agents.list(owner).map((device) => device.id);
    const { machines: kept, removed } = this.store.machines(owner);
    const known = new Map(kept.map((machine) => [machine.id, machine]));
    for (const project of view.projects) {
      for (const device of project.devices ?? []) {
        if (!known.has(device.id) && !removed.includes(device.id)) known.set(device.id, { id: device.id, name: device.name, mode: view.settings.mode });
      }
    }
    const machines: LocalMachine[] = [...known.values()].map((machine) => {
      const mine = view.projects.filter((p) => p.machine === machine.id || p.devices?.some((d) => d.id === machine.id));
      const shared = (p: LocalProject) => p.devices?.some((d) => d.id !== machine.id) ?? false;
      return {
        ...machine, online: this.devices.online(owner, machine.id),
        removes: mine.filter((p) => !shared(p)).map((p) => p.id), unlinks: mine.filter(shared).map((p) => p.id),
      };
    });
    const own = browser ? known.get(browser) : undefined;
    return { ...view, settings: own ? { ...view.settings, mode: own.mode } : view.settings, agentProjects, machines };
  }

  project(scope: Scope, id: string): LocalProject {
    const { owner, root } = scope;
    this.store.touch(owner, root, id);
    const found = this.store.view(owner, root).projects.find((p) => p.id === id);
    if (!found) throw new LocalError("local_missing", 404);
    return found;
  }

  /** Recognize only a registered, enabled copy, including when an older conversation is resumed. */
  binding(cwd: string, user: UserRecord | null, tool: ToolId): Binding | undefined {
    if (!cwd || !/^local-[a-f0-9-]{36}$/i.test(path.basename(cwd))) return;
    const scope = this.scope(user);
    const project = this.project(scope, path.basename(cwd).slice(6).toLowerCase());
    if (path.relative(project.path, cwd) || !compatible(tool, project)) throw new LocalError("local_missing", 404);
    return { ...scope, project };
  }

  forLaunch(cwd: string, tool: ToolId) {
    if (!/^local-[a-f0-9-]{36}$/i.test(path.basename(cwd))) return;
    const account = this.users.view().users.find((item) => this.users.inside(item.slug, cwd));
    return this.binding(cwd, account ? this.users.get(account.slug) : null, tool);
  }

  /**
   * A round ended in a session working in `cwd`, a project's copy or a folder inside it: what the AI wrote goes
   * back to the person's computer now. The paired client is told, or the browser that holds the folder is asked,
   * as its 同步 button would; nothing is moved from here. Each call is logged, so "it did not sync" can be traced.
   */
  turnEnded(cwd: string) {
    try {
      const parts = cwd.split(/[\\/]/);
      const at = parts.findIndex((part) => /^local-[a-f0-9-]{36}$/i.test(part));
      if (at < 0) return;
      const binding = this.forLaunch(parts.slice(0, at + 1).join(path.sep), "claude");
      if (!binding) return;
      const { owner, project } = binding;
      let outcome: string;
      if (this.agents.list(owner).some((device) => device.id === project.id)) {
        if (usesCopy(project.mode) || project.mirror) this.agents.refreshSync(owner, project.id);
        outcome = "client told";
      } else if (!usesCopy(project.mode)) {
        return;
      } else {
        outcome = this.devices.request(owner, project);
      }
      console.log(`[local] reply ended in ${project.name}: sync ${outcome}`);
    } catch {
      // A copy that is gone or switched off has nothing to sync.
    }
  }

  launch(cwd: string, tool: "codex" | "claude", port: number) {
    const binding = this.forLaunch(cwd, tool);
    if (binding) return this.bridge.launch(binding, tool, port);
  }

  catalog(catalog: Catalog, account: UserRecord | null): Catalog {
    const view = this.view(this.scope(account));
    const result = { ...catalog };
    for (const tool of supported) {
      // A session is listed under the folder its tool last worked in, and a CLI that has `cd`'d into a folder of
      // the copy (Website/src, say) records that folder. Such a session is still the project's: it is gathered
      // into the project's group, so no second "local-…" project shows up beside it after a message.
      const inCopy = (folder: string) => folder.split(/[\\/]/).some((part) => /^local-[a-f0-9-]{36}$/i.test(part));
      const groups = (catalog[tool] ?? []).filter((g) => !inCopy(g.path));
      if (view.settings.enabled) {
        const localGroups = [];
        for (const project of view.projects) {
          if (!compatible(tool, project)) continue;
          const old = catalog[tool]?.find((g) => !g.label && !path.relative(g.path, project.path));
          const below = (catalog[tool] ?? []).filter((g) => {
            const relative = path.relative(project.path, g.path);
            return !g.label && !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
          });
          const sessions = below.length
            ? [...(old?.sessions ?? []), ...below.flatMap((g) => g.sessions)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            : old?.sessions ?? [];
          localGroups.push({
            ...old, sessions, missing: false, path: project.path,
            projectName: project.name, localId: project.id, localMode: project.mode,
          });
        }
        // Place local workspaces near the top (after a member's headerless home folder) so newly added projects are immediately visible.
        const insertAt = groups[0]?.memberPath === "" ? 1 : 0;
        groups.splice(insertAt, 0, ...localGroups);
      }
      result[tool] = groups;
    }
    return result;
  }

  async route(request: IncomingMessage, url: URL, scope: Scope, read: (limit: number) => Promise<unknown>) {
    const { owner, root } = scope;
    const method = request.method;
    const browserId = deviceId(owner, request.headers["x-local-device"]);
    const route = projectRoute.exec(url.pathname);
    const agent = request.headers.authorization ? this.agents.authenticate(request) : undefined;
    if (request.headers.authorization) {
      if (!agent || agent.owner !== owner || agent.id !== route?.[1] ||
          ![undefined, "manifest", "file"].includes(route?.[2]) ||
          !(method === "GET" || (method === "PUT" && route?.[2] === "file"))) throw new LocalError("forbidden", 403);
    } else if (request.headers["x-local-owner"] !== owner &&
      !(url.pathname === "/api/local" && method === "GET" && request.headers["x-local-owner"] === undefined)) {
      throw new LocalError("forbidden", 403);
    }
    if (url.pathname === "/api/local") {
      if (method === "PUT") {
        const next = this.store.settings(owner, root, await read(32_768) as Partial<LocalSettings>);
        if (!next.settings.enabled) this.revokeOwner(owner);
      }
      if (method === "GET" || method === "PUT") return this.devices.describe(this.view(scope, browserId));
    }
    // 执行机: this browser adds itself or changes its own name and mode; any signed-in page may remove one.
    if (url.pathname === "/api/local/machines" && method === "POST") {
      if (!browserId) throw new LocalError("forbidden", 403);
      const body = await read(2048) as { name?: unknown; mode?: unknown };
      this.store.setMachine(owner, browserId, body?.name, body?.mode);
      this.devices.touch(owner, browserId);
      return { ...this.devices.describe(this.view(scope, browserId)), thisDevice: browserId };
    }
    const machine = /^\/api\/local\/machines\/([a-f0-9]{64})$/.exec(url.pathname);
    if (machine && method === "DELETE") {
      // Its own projects go with it, as 移除项目 would remove each: the copy on MMC, pairings and bridges.
      for (const id of this.store.dropMachine(owner, root, machine[1])) {
        this.store.remove(owner, root, id);
        this.devices.clear(owner, id);
        this.bridge.revoke(owner, id);
        this.agents.revoke(owner, id);
      }
      this.devices.forget(owner, machine[1]);
      return { ...this.devices.describe(this.view(scope, browserId)), thisDevice: browserId };
    }
    if (url.pathname === "/api/local/devices" && method === "POST") {
      const body = await read(128 * 1024);
      const view = this.view(scope);
      // A removed computer whose page is still open keeps reporting the folders it holds: not taken back in by that.
      const removed = !!browserId && this.store.machines(owner).removed.includes(browserId);
      if (browserId && !removed) this.devices.touch(owner, browserId);
      if (view.settings.enabled && !removed) this.devices.report(scope, view, browserId, body);
      return { ...this.devices.describe(this.view(scope, browserId)), thisDevice: browserId };
    }
    if (url.pathname === "/api/local/projects" && method === "POST") {
      const body = await read(64 * 1024) as { name: string; mode?: string; rules?: unknown };
      // A different open device can change the default mode while this form is still visible.
      const mode = this.view(scope, browserId).settings.mode;
      if (body?.mode !== undefined && body.mode !== mode) throw new LocalError("local_mode_changed", 409);
      return this.store.create(owner, root, body?.name, mode, browserId, body?.rules);
    }
    if (url.pathname === "/api/local/agents" && method === "GET") return this.agents.list(owner);
    if (!route) throw new LocalError("not_found", 404);
    const [, id, action] = route;
    if (!action && method === "DELETE") {
      this.store.remove(owner, root, id);
      this.devices.clear(owner, id);
      this.bridge.revoke(owner, id);
      this.agents.revoke(owner, id);
      return { ok: true };
    }
    const checkWriter = () => {
      if (!agent && this.agents.list(owner).some((d) => d.id === id)) throw new LocalError("agent_bound", 409);
      const project = this.store.view(owner, root).projects.find((p) => p.id === id);
      if (project?.mode === "remote" && (!agent || !project.mirror || request.headers["x-local-mirror"] !== project.mirror)) {
        throw new LocalError("local_remote", 403);
      }
      if (!agent && project?.syncDevice !== undefined && project.syncDevice !== browserId) throw new LocalError("sync_device", 409);
    };
    if (method === "POST" && ["device", "unlink", "sync", "begin", "finish"].includes(action)) {
      const body = await read(1024) as { device?: string | null; requested?: boolean };
      const view = this.view(scope);
      const project = view.projects.find((p) => p.id === id);
      if (!project) throw new LocalError("local_project_missing", 404);
      if (!view.settings.enabled || !usesCopy(project.mode)) throw new LocalError("local_disabled", 403);
      if (view.agentProjects.includes(id)) throw new LocalError("agent_bound", 409);
      this.devices.action(scope, project, browserId, action, body?.device, body?.requested);
      return { ok: true };
    }
    // A paired Windows client does not read `.gitignore` rules, and a listing made with rules it does not have
    // would differ from its own. So once a client is the one syncing, the rules a browser left here are dropped.
    if (agent && this.store.view(owner, root).projects.find((p) => p.id === id)?.ignore?.length) this.store.setIgnore(owner, root, id, []);
    if (action === "ignore" && method === "POST" && !agent) {
      if (this.view(scope).agentProjects.includes(id)) throw new LocalError("agent_bound", 409);
      checkWriter();
      const body = await read(4 * 1024 * 1024) as { ignore?: unknown };
      return this.store.setIgnore(owner, root, id, body?.ignore);
    }
    if (action === "manifest" || action === "digest" || action === "file") checkWriter();
    // What the syncing computer asks between passes: one hash of MMC's listing, to hold against its own.
    if (action === "digest" && method === "GET" && !agent) return this.store.digest(owner, root, id);
    if (action === "manifest" && method === "GET") {
      const large: LargeFile[] = [];
      const legacy = request.headers["x-local-chunks"] === undefined;
      const manifest = await this.store.manifest(owner, root, id, { large, legacy });
      // A paired client says what is large on its own side; what is large here is only known here.
      if (agent && !legacy) this.agents.hostLarge(owner, id, large);
      return manifest;
    }
    if (action === "file") {
      const offset = url.searchParams.get("offset");
      if (method === "GET" && offset !== null) return this.store.readPart(owner, root, id, url.searchParams.get("path") ?? "", Number(offset));
      if (method === "GET") return this.store.read(owner, root, id, url.searchParams.get("path") ?? "");
      if (method === "PUT") {
        const file = await read(12 * 1024 * 1024) as {
          path: string; base: string | null; data: string | null;
          /** Set when the file comes in pieces: each with its `offset`, then a last request with the `hash` of all. */
          upload?: string; offset?: number; hash?: string;
        };
        checkWriter();
        if (file?.upload !== undefined) {
          return typeof file.data === "string"
            ? this.store.writePart(owner, root, id, file.path, file.upload, file.offset, file.data)
            : this.store.finishUpload(owner, root, id, file.path, file.base, file.upload, file.hash);
        }
        return this.store.write(owner, root, id, file?.path, file?.base, file?.data);
      }
    }
    const project = this.project(scope, id);
    if (!action && method === "GET" && agent) return {
      exclude: projectRules(project.rules ?? [], project.exclude),
      forced: project.forced ?? [],
      ...(request.headers["x-local-client"] === "mirror" && { mirror: project.mirror }),
    };
    // Which folders to leave out is the account's own choice, made from the page: a paired client only reads it.
    if (action === "exclude" && method === "POST" && !agent) {
      const body = await read(64 * 1024) as { exclude?: unknown };
      const result = this.store.setExclude(owner, root, id, body?.exclude);
      this.agents.refreshSync(owner, id);
      return result;
    }
    // The project's typed rules, from the edit button on its card (and from the dialog that adds a project).
    if (action === "rules" && method === "POST" && !agent) {
      const body = await read(64 * 1024) as { rules?: unknown };
      const result = this.store.setRules(owner, root, id, body?.rules);
      this.agents.refreshSync(owner, id);
      return result;
    }
    if (action === "force" && method === "POST" && !agent) {
      const body = await read(16 * 1024) as { path?: unknown; forced?: unknown };
      const result = this.store.setForced(owner, root, id, body?.path, body?.forced);
      this.agents.refreshSync(owner, id);
      return result;
    }
    if (method !== "POST" || project.mode === "ondemand") throw new LocalError("local_invalid", 400);
    if (action === "mirror") {
      const body = await read(1024) as { enabled: boolean };
      const result = this.store.setMirror(owner, root, id, body?.enabled);
      this.agents.refreshSync(owner, id);
      return result;
    }
    // The page's word that a turn began or ended: the paired client, which no longer syncs on a timer, syncs now.
    if (action === "resync" && !agent) {
      this.agents.refreshSync(owner, id);
      return { ok: true };
    }
    if (action === "pair") {
      if (this.agents.list(owner).some((device) => device.id === id)) throw new LocalError("agent_bound", 409);
      return this.agents.pair(owner, id, project.name, project.mode === "remote");
    }
    if (action === "revoke") this.agents.revoke(owner, id);
    else if (action === "command") {
      const body = await read(16_384) as { command: string; shell?: string };
      this.agents.command(owner, id, body?.command, body?.shell);
    }
    else if (action === "stop") this.agents.stop(owner, id);
    else if (action === "term-close") this.agents.closeTerminal(owner, id);
    else if (action === "preview") this.agents.preview(owner, id, (await read(1024) as { port: number })?.port);
    else if (action === "screenshot" && project.mode === "remote") {
      const data = await this.agents.screenshot(owner, id, (await read(1024) as { port: number })?.port);
      return { data };
    }
    else throw new LocalError("not_found", 404);
    return { ok: true };
  }
}
