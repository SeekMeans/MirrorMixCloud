import { createHash } from "node:crypto";
import type { LocalProject, LocalView, SyncDevice } from "../shared/local";
import { usesCopy } from "../shared/local";
import { LocalError, type LocalStore } from "./store";
import type { Scope } from "./workspaces";

// Persist only an account-specific ID. Other signed-in browsers never receive the source browser key.
export function deviceId(owner: string, key: string | string[] | undefined) {
  if (typeof key === "string" && /^[a-f0-9-]{36}$/.test(key)) {
    return createHash("sha256").update(owner + "/" + key).digest("hex");
  }
}

interface Presence {
  transfer?: SyncDevice["transfer"];
  seen: number;
  phase: SyncDevice["phase"];
  last?: number;
  pending?: number;
  running?: number;
  /** A sync was asked for while a pass was running: asked again when that pass finishes. */
  again?: boolean;
  files?: number;
  size?: number;
  differs?: number;
}

const timeout = 75_000; // Background tabs can wake only once a minute.

export class SyncDevices {
  private live = new Map<string, Presence>();
  /** When each of an account's browsers last reported at all, whatever projects it holds: 执行机's 在线. */
  private seen = new Map<string, number>();
  constructor(private store: LocalStore) {}

  touch(owner: string, device: string) {
    this.seen.set(owner + "/" + device, Date.now());
  }

  online(owner: string, device: string) {
    return Date.now() - (this.seen.get(owner + "/" + device) ?? 0) <= timeout;
  }

  forget(owner: string, device: string) {
    this.seen.delete(owner + "/" + device);
    for (const key of this.live.keys()) if (key.startsWith(owner + "/") && key.endsWith("/" + device)) this.live.delete(key);
  }

  clear(owner: string, project = "") {
    for (const [key, status] of this.live) {
      if (key.startsWith(owner + "/" + project) || Date.now() - status.seen > timeout) this.live.delete(key);
    }
  }

  private lookup(owner: string, project: string, device: string) {
    const key = [owner, project, device].join("/");
    const status = this.live.get(key);
    if (status && Date.now() - status.seen <= timeout) return status;
    this.live.delete(key);
  }

  describe(view: LocalView) {
    for (const project of view.projects) {
      for (const device of project.devices ?? []) {
        const status = this.lookup(view.owner, project.id, device.id);
        device.phase = !status ? "offline" : status.running ? "syncing" :
          (status.pending ?? 0) > Date.now() ? "pending" : status.phase;
        device.last = status?.last;
        if (status?.files !== undefined) Object.assign(device, { files: status.files, size: status.size });
        if (status?.differs !== undefined) device.differs = status.differs;
        if (status?.running) device.transfer = status.transfer;
      }
    }
    return view;
  }

  // Only a browser with a locally stored directory handle advertises the project.
  report(scope: Scope, view: LocalView, device: string | undefined, body: unknown) {
    const data = body as { name: string; projects: { id: string; phase: string; last?: number; transfer?: SyncDevice["transfer"]; files?: number; size?: number; differs?: number }[] };
    if (!device || typeof data?.name !== "string" || !data.name.trim() || data.name.length > 48 ||
        !Array.isArray(data.projects)) throw new LocalError("local_invalid");
    const { owner, root } = scope;
    for (const project of view.projects) {
      const { id } = project;
      if (!usesCopy(project.mode) || view.agentProjects?.includes(id)) continue;
      const item = data.projects.find((entry) => entry?.id === id);
      if (!item || !["permission", "ready", "error", "conflict", "syncing"].includes(item.phase)) continue;
      const name = data.name.trim();
      if (project.devices?.find((entry) => entry.id === device)?.name !== name) {
        this.store.updateDevices(owner, root, id, (copy) => {
          copy.devices ??= [];
          const known = copy.devices.find((entry) => entry.id === device);
          if (known) known.name = name;
          else copy.devices.push({ id: device, name });
          // First link also migrates existing folder bindings. Never override a user's pause or choice.
          if (copy.syncDevice === undefined) copy.syncDevice = device;
        });
      }
      const status = this.lookup(owner, id, device) ?? { seen: 0, phase: "ready" };
      status.seen = Date.now();
      if (item.phase === "syncing") {
        if (status.running) status.running = status.seen;
        if (status.running && item.transfer) {
          const { phase, total, uploaded, downloaded, bytes = 0 } = item.transfer;
          if ((phase === "upload" || phase === "download") && uploaded + downloaded <= total &&
              [total, uploaded, downloaded, bytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
            status.transfer = { phase, total, uploaded, downloaded, bytes };
          }
        }
      } else {
        status.phase = item.phase as SyncDevice["phase"];
        if (status.running && status.seen - status.running > timeout) status.running = undefined;
        if (item.phase === "permission") status.pending = undefined;
      }
      if (typeof item.last === "number" && Number.isSafeInteger(item.last) && item.last > (status.last ?? 0)) status.last = item.last;
      // What its last scan found in sync, for the sync bar on the other devices of the account.
      if ([item.files, item.size].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) {
        status.files = item.files;
        status.size = item.size;
      }
      // How many files its last check found different from MMC's copy: what brings up 同步 on the other devices.
      if (typeof item.differs === "number" && Number.isSafeInteger(item.differs) && item.differs >= 0) status.differs = item.differs;
      this.live.set([owner, id, device].join("/"), status);
    }
  }

  /**
   * Asks the computer that syncs a project to sync now, as the 同步 button on another device does, but from the
   * server itself (a round of the AI ended). Says what came of it, for the log.
   */
  request(owner: string, project: LocalProject): "asked" | "paused" | "offline" | "queued" | "permission" {
    if (!project.syncDevice) return "paused";
    const status = this.lookup(owner, project.id, project.syncDevice);
    if (!status) return "offline";
    if (status.phase === "permission") return "permission";
    if (status.running) {
      // The pass under way listed the files before this round finished writing them: another follows it.
      status.again = true;
      return "queued";
    }
    status.pending = Date.now() + timeout;
    return "asked";
  }

  action({ owner, root }: Scope, project: LocalProject, device: string | undefined, action: string, target?: unknown, requested = false) {
    const { id, syncDevice } = project;
    const status = syncDevice ? this.lookup(owner, id, syncDevice) : undefined;
    if (action === "device" || action === "unlink") {
      if (action === "unlink" && !device) throw new LocalError("forbidden", 403);
      if ((action === "device" || device === syncDevice) && (status?.running || (status?.pending ?? 0) > Date.now())) {
        throw new LocalError("sync_busy", 409);
      }
      this.store.updateDevices(owner, root, id, (copy) => {
        if (action === "unlink") {
          copy.devices = copy.devices?.filter((entry) => entry.id !== device);
          if (device === syncDevice) copy.syncDevice = copy.devices?.length ? null : undefined;
          this.live.delete([owner, id, device].join("/"));
        } else {
          if (target !== null && (typeof target !== "string" || !copy.devices?.some((entry) => entry.id === target))) {
            throw new LocalError("local_invalid");
          }
          copy.syncDevice = target;
        }
      });
      return;
    }
    if (!syncDevice || (action === "sync" ? target : device) !== syncDevice) throw new LocalError("sync_device", 409);
    if (!status) throw new LocalError("sync_offline", 409);
    if (action === "finish") {
      status.running = undefined;
      if (status.again) {
        status.again = undefined;
        status.pending = Date.now() + timeout;
      }
      return;
    }
    if (status.running) throw new LocalError("sync_busy", 409);
    if (action === "sync") {
      if (status.phase === "permission") throw new LocalError("sync_permission", 409);
      status.pending = Date.now() + timeout;
    } else {
      if (requested && (status.pending ?? 0) <= Date.now()) throw new LocalError("sync_busy", 409);
      status.pending = undefined;
      status.running = Date.now();
      status.transfer = undefined;
    }
  }
}
