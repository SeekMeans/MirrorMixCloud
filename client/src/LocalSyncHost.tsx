import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AgentStatus } from "../../src/local/agent";
import { projectRules, type FileTransfer, type LocalProject, type LocalView } from "../../src/shared/local";
import { apiRequest } from "./api";
import { browserKey, browserSupported, computerName, forgetBinding, getBinding, projectLock, setBinding } from "./localBindings";
import {
  browserFiles, cloudFiles, handleFileRequest, localApi, reconcile, topFolders,
  type Conflict, type FileSide, type FolderHandle, type HashCache, type Resolution, type ScanInfo,
} from "./localSync";

export interface LocalProgress {
  transfer?: FileTransfer;
  linked?: boolean;
  phase: "unbound" | "permission" | "ready" | "syncing" | "connected" | "other" | "error";
  conflicts?: Conflict[];
  error?: string;
  last?: number;
  uploaded?: number;
  downloaded?: number;
  /** Bytes moved by the last finished pass. */
  bytes?: number;
  /** The folders directly inside the linked folder, read on every pass whether or not it syncs. */
  folders?: string[];
  /** What the last full scan found in sync, and per top-level folder. */
  scan?: ScanInfo;
  handle?: FolderHandle;
  run?: (choice?: Resolution, background?: boolean) => void;
  disconnect?: () => Promise<void>;
}

export interface LocalSnapshot {
  view?: LocalView;
  offline?: boolean;
  error?: string;
  progress: Record<string, LocalProgress>;
  agents: Record<string, AgentStatus>;
}

/** Keep existing per-project sync progress and agent status across unrelated view refreshes. */
export function mergeLocalSnapshot(current: LocalSnapshot, next: LocalView): LocalSnapshot {
  const sameOwner = current.view?.owner === next.owner;
  const keepProgress: Record<string, LocalProgress> = {};
  const keepAgents: Record<string, AgentStatus> = {};
  if (sameOwner && next.settings.enabled) {
    const projectIds = new Set(next.projects.map((p) => p.id));
    const agentIds = new Set(next.agentProjects ?? []);
    for (const [id, item] of Object.entries(current.progress)) {
      if (projectIds.has(id) && !agentIds.has(id)) keepProgress[id] = item;
    }
    for (const [id, item] of Object.entries(current.agents)) {
      if (projectIds.has(id) && agentIds.has(id)) keepAgents[id] = item;
    }
  }
  return { view: next, offline: false, error: undefined, progress: keepProgress, agents: keepAgents };
}

// One authenticated host lives outside Settings. Settings subscribes only while visible.
let snapshot: LocalSnapshot = { progress: {}, agents: {} };
const changes = new EventTarget();
const current = () => snapshot;
function subscribe(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}
function update(patch: Partial<LocalSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  changes.dispatchEvent(new Event("change"));
}
export function setLocalAgents(list: AgentStatus[]) {
  const next: Record<string, AgentStatus> = {};
  for (const item of list) next[item.id] = item;
  if (JSON.stringify(snapshot.agents) !== JSON.stringify(next)) update({ agents: next });
}
export function useLocalState() {
  return useSyncExternalStore(subscribe, current, current);
}

/** Kept across the passes of one page, per linked folder, so only files that changed are read and hashed again. */
const hashCaches = new Map<string, HashCache>();

function serve(owner: string, id: string, files: FileSide, signal: AbortSignal, ready: () => void) {
  const url = new URL("/api/local/browser", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({ owner, id }).toString();
  return new Promise<void>((resolve) => {
    const ws = new WebSocket(url);
    const close = () => ws.close();
    signal.addEventListener("abort", close, { once: true });
    ws.onopen = ready;
    // Serialize compare-and-swap requests even when the tool issues several writes in parallel.
    let queue = Promise.resolve();
    ws.onmessage = ({ data }) => {
      queue = queue.then(async () => {
        if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
        const message = JSON.parse(data);
        const { requestId } = message;
        try {
          const result = await handleFileRequest(files, message);
          ws.send(JSON.stringify({ requestId, result }));
        } catch (error) {
          const code = error instanceof Error ? error.message : "";
          const reason = code === "local_too_large" ? "local_limit" :
            ["local_conflict", "local_missing"].includes(code) ? code : "local_denied";
          ws.send(JSON.stringify({ requestId, error: reason }));
        }
      }).catch(close);
    };
    ws.onclose = () => {
      signal.removeEventListener("abort", close);
      void queue.finally(resolve);
    };
  });
}

function FolderSync({ view, project }: { view: LocalView; project: LocalProject }) {
  const { owner, settings } = view;
  const { id, mode } = project;
  const selected = !!view.thisDevice && project.syncDevice === view.thisDevice;
  const pending = selected && project.devices?.some((d) => d.id === view.thisDevice && d.phase === "pending");
  const excludeKey = JSON.stringify(projectRules(settings.exclude, project.exclude));
  const exclude = useMemo(() => JSON.parse(excludeKey) as string[], [excludeKey]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let running = false;
    let linked = false;
    // What is known of the folder itself, carried into every report so the list can always show it.
    const known = (): Pick<LocalProgress, "folders" | "scan"> => {
      const before = snapshot.progress[id];
      return { ...(before?.folders ? { folders: before.folders } : {}), ...(before?.scan ? { scan: before.scan } : {}) };
    };
    const cacheKey = owner + "/" + id;
    const cache = hashCaches.get(cacheKey) ?? new Map();
    hashCaches.set(cacheKey, cache);
    const disconnect = async () => {
      // Close this tab's on-demand socket before waiting for its directory lock.
      controller.abort();
      try {
        await navigator.locks.request(projectLock(owner, id), { signal: AbortSignal.timeout(5000) }, async () => {
          if (mode !== "ondemand") {
            await localApi(owner, "/projects/" + id + "/unlink", "POST", {});
          }
          await forgetBinding(owner, id);
          hashCaches.delete(cacheKey);
          const progress = { ...snapshot.progress };
          delete progress[id];
          update({ progress });
        });
      } finally {
        setRevision((n) => n + 1);
      }
    };
    const report = (progress: LocalProgress) => {
      if (signal.aborted) return;
      const changed = !!snapshot.progress[id]?.linked !== linked;
      update({ progress: { ...snapshot.progress, [id]: { run, disconnect, linked, ...known(), ...progress } } });
      if (changed && mode !== "ondemand") window.dispatchEvent(new Event("local-device-changed"));
    };
    const run = async (choice?: Resolution, background = false) => {
      if (running || signal.aborted || snapshot.offline) return;
      running = true;
      try {
        await navigator.locks.request(projectLock(owner, id), { ifAvailable: true }, async (lock) => {
          if (!lock) return report({ phase: "other" });
          const binding = await getBinding(owner, id);
          linked = !!binding;
          if (!binding) return report({ phase: "unbound" });
          if (await binding.handle.queryPermission({ mode: "readwrite" }) !== "granted") {
            return report({ phase: "permission", handle: binding.handle });
          }
          signal.throwIfAborted();
          const files = browserFiles(binding.handle, exclude, signal, cache);
          // Cheap (one directory read), and wanted even when this pass will not sync: the page lists the folders.
          const folders = await topFolders(binding.handle).catch(() => undefined);
          if (mode === "ondemand") {
            await serve(owner, id, files, signal, () => report({ phase: "connected" }));
            return report({ phase: "error", error: "offline" });
          }
          const requested = snapshot.view?.projects.find((p) => p.id === id)?.devices?.some(
            (d) => d.id === snapshot.view?.thisDevice && d.phase === "pending");
          // Nothing syncs on a timer (the owner's decision, 2026-12-22): only a pass somebody asked for runs, which
          // is the one after a message is sent, the one after its reply ends, the 同步 button, and another device
          // asking this one. The regular tick stays for what it also does: permission, the folder list, requests.
          if (!selected || (background && !requested)) {
            const status = snapshot.progress[id];
            if (status?.run !== run || ["permission", "unbound", "other"].includes(status.phase)) {
              report({
                phase: "ready", folders,
                ...(status?.last ? { last: status.last, uploaded: status.uploaded, downloaded: status.downloaded, bytes: status.bytes } : {}),
                ...(status?.conflicts ? { conflicts: status.conflicts } : {}),
              });
            } else if (folders && JSON.stringify(status.folders) !== JSON.stringify(folders)) {
              update({ progress: { ...snapshot.progress, [id]: { ...status, folders } } });
            }
            return;
          }
          const prior = snapshot.progress[id];
          report({
            phase: "syncing", folders,
            ...(prior?.last ? { last: prior.last, uploaded: prior.uploaded, downloaded: prior.downloaded, bytes: prior.bytes } : {}),
          });
          const prefix = "/projects/" + id;
          await localApi(owner, prefix + "/begin", "POST", { requested }, signal);
          try {
            const cloud = cloudFiles(owner, id, signal);
            let lastReport = 0;
            const result = await reconcile(files, cloud, binding.base, exclude, choice, (transfer) => {
              if (Date.now() - lastReport < 180) return;
              lastReport = Date.now();
              report({ phase: "syncing", transfer, scan: files.scan, last: prior?.last, uploaded: prior?.uploaded, downloaded: prior?.downloaded, bytes: prior?.bytes });
            });
            report({ phase: "ready", last: Date.now(), scan: files.scan, ...result });
          } finally {
            // Preserve progress across reconnects, including transfers before a later file failed.
            try {
              if (!signal.aborted) await setBinding(owner, id, binding);
            } finally {
              await localApi(owner, prefix + "/finish", "POST", {}).catch(() => {});
              window.dispatchEvent(new Event("local-device-changed"));
            }
          }
        });
      } catch (error) {
        const prior = snapshot.progress[id];
        report({
          phase: "error",
          error: error instanceof Error ? error.message : "",
          ...(prior?.last ? { last: prior.last, uploaded: prior.uploaded, downloaded: prior.downloaded, bytes: prior.bytes } : {}),
        });
      } finally {
        running = false;
      }
    };
    const tick = () => void run(undefined, true);
    tick();
    const timer = window.setInterval(tick, 15_000);
    window.addEventListener("online", tick);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("online", tick);
    };
  }, [owner, id, mode, exclude, revision, selected]);
  useEffect(() => {
    if (pending) snapshot.progress[id]?.run?.(undefined, true);
  }, [pending, id]);
  return null;
}

export function LocalSyncHost() {
  const { view, offline } = useLocalState();
  useEffect(() => {
    let request: AbortController | undefined;
    const refresh = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const { signal } = controller;
      try {
        const owner = snapshot.view?.owner;
        const advertise = owner && snapshot.view?.settings.enabled && browserKey(owner);
        const next = !owner ? await apiRequest<LocalView>("/api/local", { signal, cache: "no-store" }) :
          !advertise ? await localApi<LocalView>(owner, "", "GET", undefined, signal) :
          await localApi<LocalView>(owner, "/devices", "POST", {
            name: computerName(owner),
            projects: Object.entries(snapshot.progress)
              .filter(([, item]) => item.linked && item.phase !== "other")
              .map(([id, item]) => ({
                id, phase: item.conflicts?.length ? "conflict" : item.phase, last: item.last, transfer: item.transfer,
                ...(item.scan ? { files: item.scan.files, size: item.scan.bytes } : {}),
              })),
          }, signal);
        if (signal.aborted) return;
        if (JSON.stringify(snapshot.view) !== JSON.stringify(next)) {
          update(mergeLocalSnapshot(snapshot, next));
        } else if (snapshot.offline || snapshot.error) {
          update({ offline: false, error: undefined });
        }
      } catch (error) {
        if (signal.aborted) return;
        const code = (error as { code?: string })?.code;
        if (code) update({ offline: false, error: code });
        else update({ offline: true, error: undefined });
      }
    };
    const timer = window.setInterval(refresh, view?.settings.enabled ? 4000 : 15_000);
    void refresh();
    window.addEventListener("local-device-changed", refresh);
    window.addEventListener("local-workspaces-changed", refresh);
    window.addEventListener("online", refresh);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      window.removeEventListener("local-device-changed", refresh);
      window.removeEventListener("local-workspaces-changed", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [view?.settings.enabled]);
  useEffect(() => () => update({ view: undefined, offline: false, error: undefined, progress: {}, agents: {} }), []);

  const agentOwner = view?.settings.enabled && (view.agentProjects?.length ?? 0) > 0 && !offline ? view.owner : "";
  const agentKey = JSON.stringify(view?.agentProjects ?? []);
  const mirroring = view?.projects.some((p) => !!p.mirror && view.agentProjects?.includes(p.id));
  useEffect(() => {
    if (!agentOwner) return;
    let request: AbortController | undefined;
    const refreshAgents = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const list = await localApi<AgentStatus[]>(agentOwner, "/agents", "GET", undefined, controller.signal);
        if (!controller.signal.aborted) setLocalAgents(list);
      } catch {
        /* keep last known status until the next poll */
      }
    };
    void refreshAgents();
    const timer = window.setInterval(refreshAgents, mirroring ? 1500 : 5000);
    window.addEventListener("local-workspaces-changed", refreshAgents);
    window.addEventListener("online", refreshAgents);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      window.removeEventListener("local-workspaces-changed", refreshAgents);
      window.removeEventListener("online", refreshAgents);
    };
  }, [agentOwner, agentKey, mirroring]);

  if (offline || !view?.settings.enabled || !browserSupported()) return null;
  return <>{view.projects.map((project) => project.mode === "remote" || view.agentProjects?.includes(project.id) ? null :
    <FolderSync key={project.id} project={project} view={view} />)}</>;
}
