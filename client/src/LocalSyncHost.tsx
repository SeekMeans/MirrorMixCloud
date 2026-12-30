import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentStatus } from "../../src/local/agent";
import { projectRules, type FileTransfer, type LargeFile, type LocalProject, type LocalView } from "../../src/shared/local";
import { apiRequest } from "./api";
import { browserKey, browserSupported, computerName, forgetBinding, getBinding, projectLock, setBinding } from "./localBindings";
import {
  browserFiles, cloudFiles, differences, gitRules, handleFileRequest, localApi, manifestDigest, reconcile, topFolders,
  type Conflict, type Difference, type FileSide, type FolderHandle, type HashCache, type Resolution, type ScanInfo,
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
  /** The files over the size limit in MMC's copy, as the last check found them; the folder's own are in `scan`. */
  hostLarge?: LargeFile[];
  /**
   * What the last check found different between this folder and MMC's copy. All zero when the two versions agree;
   * absent until this page has checked. The list shows 同步 and the sync bar only when something differs.
   */
  diff?: Difference;
  handle?: FolderHandle;
  run?: (choice?: Resolution, background?: boolean) => void;
  disconnect?: () => Promise<void>;
  /** The folders directly inside the folder at `path` of the linked folder, read when the list opens it. */
  browse?: (path: string) => Promise<string[]>;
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

/** How often an open page compares a linked folder with MMC's copy by itself, to show whether they differ. */
const CHECK_MS = 5 * 60_000;

/** How many files a check found out of step, in all. */
export function differing(diff?: Difference) {
  return diff ? diff.upload + diff.download + diff.conflicts : undefined;
}

/**
 * The file 强制同步 was just pressed for, per linked folder. A tick only looks and does not sync, so the pass that
 * should follow is asked for here, and taken up by the first run that knows the file as forced: the project's new
 * list arrives with the next view, and a run from before it would leave the file alone and count the job as done.
 */
const forcedNow = new Map<string, string>();

export function syncForced(owner: string, id: string, path?: string) {
  if (path === undefined) forcedNow.delete(owner + "/" + id);
  else forcedNow.set(owner + "/" + id, path);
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
  const excludeKey = JSON.stringify(projectRules(project.rules ?? [], project.exclude));
  const plain = useMemo(() => JSON.parse(excludeKey) as string[], [excludeKey]);
  // The `.gitignore` rules MMC holds for this project. Not a dependency of the pass below: the pass itself reads
  // the folder's `.gitignore` files and tells MMC when they changed, and restarting it for that would cut it short.
  const ignore = useRef<string[]>([]);
  ignore.current = project.ignore ?? [];
  const agentBound = !!view.agentProjects?.includes(id);
  const forcedKey = JSON.stringify(project.forced ?? []);
  const forced = useMemo(() => JSON.parse(forcedKey) as string[], [forcedKey]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let running = false;
    let linked = false;
    let hostLarge: LargeFile[] | undefined;
    // What is known of the folder itself, carried into every report so the list can always show it.
    const known = (): Pick<LocalProgress, "folders" | "scan" | "diff" | "hostLarge"> => {
      const before = snapshot.progress[id];
      return {
        ...(before?.folders ? { folders: before.folders } : {}), ...(before?.scan ? { scan: before.scan } : {}),
        ...(before?.diff ? { diff: before.diff } : {}),
        ...(hostLarge ?? before?.hostLarge ? { hostLarge: hostLarge ?? before?.hostLarge } : {}),
      };
    };
    // When the folder may next be compared with MMC's copy between passes: five minutes after the last time (the
    // owner's choice, 2026-12-22), since a comparison walks the whole folder; longer for a folder so large that its
    // walk takes more than half a minute. The passes around a turn compare whenever they run, whatever this says.
    let nextCheck = 0;
    // A pass once started is a job to finish (the owner's decision, 2026-12-23): when the link drops in the middle,
    // or files are left over, it is tried again on every tick until the two sides agree, with nobody pressing 同步.
    // Only then does the project go back to waiting for a turn to check the versions. Kept with the folder too
    // (`unfinished`), so a reloaded page takes the job up again.
    let wanted = false;
    // A pass that ended without an error but left files over (a program on one side keeps rewriting them) is tried
    // again after a pause that doubles, up to five minutes, so such a project does not sync every fifteen seconds
    // for ever. A pass that failed is tried again on the next tick.
    let leftovers = 0;
    let retryAt = 0;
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
    const browse = async (folder: string) => {
      const binding = await getBinding(owner, id);
      return binding ? topFolders(binding.handle, folder) : [];
    };
    const report = (progress: LocalProgress) => {
      if (signal.aborted) return;
      const changed = !!snapshot.progress[id]?.linked !== linked;
      update({ progress: { ...snapshot.progress, [id]: { run, disconnect, browse, linked, ...known(), ...progress } } });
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
          if (!cache.size && binding.seen) for (const [file, entry] of binding.seen) cache.set(file, entry);
          if (binding.unfinished) wanted = true;
          const asked = forcedNow.get(cacheKey);
          if (selected && asked !== undefined && forced.includes(asked)) {
            forcedNow.delete(cacheKey);
            wanted = true;
            retryAt = 0;
          }
          // An unfinished pass makes the regular tick a pass of its own, not a look.
          if (wanted && selected && Date.now() >= retryAt) background = false;
          const requested = snapshot.view?.projects.find((p) => p.id === id)?.devices?.some(
            (d) => d.id === snapshot.view?.thisDevice && d.phase === "pending");
          const finished = async () => {
            wanted = false;
            leftovers = 0;
            retryAt = 0;
            if (!binding.unfinished) return;
            binding.unfinished = false;
            if (!signal.aborted) await setBinding(owner, id, binding);
          };
          // Before anything is listed, both sides must leave out the same files: a file only one side skipped would
          // read as deleted there. So the folder's `.gitignore` rules are read first and, when they are not the ones
          // MMC has, sent to it; MMC's listing and this one then use the same rules. Only on a pass that will list.
          if (mode !== "ondemand" && selected && !agentBound && (!background || requested || Date.now() >= nextCheck)) {
            const found = await gitRules(binding.handle, plain, signal);
            if (JSON.stringify(found) !== JSON.stringify(ignore.current)) {
              await localApi(owner, "/projects/" + id + "/ignore", "POST", { ignore: found }, signal);
              ignore.current = found;
            }
          }
          const exclude = ignore.current.length ? [...plain, ...ignore.current] : plain;
          const files = browserFiles(binding.handle, exclude, signal, cache, forced);
          // Cheap (one directory read), and wanted even when this pass will not sync: the page lists the folders.
          const folders = await topFolders(binding.handle).catch(() => undefined);
          if (mode === "ondemand") {
            await serve(owner, id, files, signal, () => report({ phase: "connected" }));
            return report({ phase: "error", error: "offline" });
          }
          // Nothing syncs on a timer (the owner's decision, 2026-12-22): only a pass somebody asked for runs, which
          // is the one after a message is sent, the one after its reply ends, the 同步 button, and another device
          // asking this one. The regular tick stays for what it also does: permission, the folder list, requests.
          const prefix = "/projects/" + id;
          const cloud = cloudFiles(owner, id, signal);
          // The two sides are in step while MMC's copy still has the version this folder last synced to and the
          // folder's own listing still hashes as it did then. Only when one of them moved are the listings held
          // against each other, to count what a pass would move; a difference that turns out to be none (the same
          // edit on both sides, or a first check after an older sync) is recorded as in step.
          const compare = async (): Promise<Difference> => {
            const here = await files.list();
            const mine = await manifestDigest(here);
            const remote = await localApi<{ version: number; digest: string; large?: LargeFile[] }>(owner, prefix + "/digest", "GET", undefined, signal);
            hostLarge = remote.large;
            let store = (files.hashed ?? 0) > 0;
            let diff: Difference = { upload: 0, download: 0, conflicts: 0 };
            if (remote.version !== binding.version || mine !== binding.digest) {
              if (mine !== remote.digest) diff = differences(here, await cloud.list(), binding.base, exclude);
              if (!differing(diff)) {
                binding.version = remote.version;
                binding.digest = mine;
                store = true;
              }
            }
            if (store && !signal.aborted) {
              binding.seen = cache;
              await setBinding(owner, id, binding);
            }
            return diff;
          };
          // What an earlier pass found is carried forward, except conflicts a fresh comparison no longer finds:
          // settled by hand on one side, they would otherwise stay on the card until the page was reloaded.
          const keep = (status?: LocalProgress, diff?: Difference) => ({
            ...(status?.last ? { last: status.last, uploaded: status.uploaded, downloaded: status.downloaded, bytes: status.bytes } : {}),
            ...(status?.conflicts && (!diff || diff.conflicts > 0) ? { conflicts: status.conflicts } : {}),
          });
          if (selected && background && !requested && Date.now() >= nextCheck) {
            const started = Date.now();
            // A check that fails (the link dropped, another computer took the project over) says nothing new: the
            // card keeps what it showed, and the next pass somebody asks for reports the trouble.
            const diff = await compare().catch(() => undefined);
            nextCheck = Date.now() + Math.max(CHECK_MS, (Date.now() - started) * 10);
            if (signal.aborted) return;
            const status = snapshot.progress[id];
            if (diff && status?.phase !== "error") {
              const next = { phase: "ready" as const, folders, scan: files.scan, diff };
              if (status?.run !== run || JSON.stringify([status.phase, status.folders, status.scan, status.diff, status.hostLarge]) !==
                  JSON.stringify([next.phase, next.folders, next.scan, next.diff, hostLarge])) {
                report({ ...next, ...keep(status, diff) });
              }
              return;
            }
          }
          if (!selected || (background && !requested)) {
            const status = snapshot.progress[id];
            if (status?.run !== run || ["permission", "unbound", "other"].includes(status.phase)) {
              report({
                phase: "ready", folders,
                ...(status?.last ? { last: status.last, uploaded: status.uploaded, downloaded: status.downloaded, bytes: status.bytes } : {}),
                // With sync off (paused, or another computer's to do) this folder has nothing pending: the
                // conflicts and differences of the last pass are not reported any longer.
                ...(selected ? (status?.conflicts ? { conflicts: status.conflicts } : {}) : { diff: undefined }),
              });
            } else if (folders && JSON.stringify(status.folders) !== JSON.stringify(folders)) {
              update({ progress: { ...snapshot.progress, [id]: { ...status, folders } } });
            }
            return;
          }
          const prior = snapshot.progress[id];
          // A pass asked for by a turn (a message sent, a reply ended) or by the button does nothing while the two
          // versions agree. One another computer asked for, or one that carries a choice, always runs.
          if (!requested && !choice) {
            const diff = await compare();
            if (!differing(diff)) {
              await finished();
              return report({ phase: "ready", folders, scan: files.scan, diff, ...keep(prior, diff) });
            }
          }
          wanted = true;
          if (!binding.unfinished) {
            binding.unfinished = true;
            await setBinding(owner, id, binding);
          }
          report({
            phase: "syncing", folders,
            ...(prior?.last ? { last: prior.last, uploaded: prior.uploaded, downloaded: prior.downloaded, bytes: prior.bytes } : {}),
          });
          await localApi(owner, prefix + "/begin", "POST", { requested }, signal);
          try {
            let lastReport = 0;
            const result = await reconcile(files, cloud, binding.base, exclude, choice, (transfer) => {
              if (Date.now() - lastReport < 180) return;
              lastReport = Date.now();
              report({ phase: "syncing", transfer, scan: files.scan, last: prior?.last, uploaded: prior?.uploaded, downloaded: prior?.downloaded, bytes: prior?.bytes });
            });
            // The pass changed both sides: the version MMC's copy has now is the one this folder is in step with.
            const diff = await compare().catch(() => undefined);
            // Done when nothing is left to move. Files only a person can decide (conflicts) do not keep it going.
            if (diff && !diff.upload && !diff.download) {
              wanted = false;
              leftovers = 0;
              retryAt = 0;
              binding.unfinished = false;
            } else if (diff) {
              retryAt = Date.now() + Math.min(CHECK_MS, 30_000 * 2 ** leftovers++);
            }
            report({ phase: "ready", last: Date.now(), scan: files.scan, ...result, ...(diff ? { diff } : {}) });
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
        // A dropped link is not something to show for a synced copy (the owner's decision, 2026-12-29): the pass is
        // taken up again on the next tick by itself. So the card keeps saying what it said, 同步中 when a pass was
        // under way, and only what the server or the folder refused is reported as a failure.
        const message = error instanceof Error ? error.message : "";
        const dropped = !(error as { code?: string })?.code && (error instanceof TypeError || message === "failed");
        if (dropped && mode !== "ondemand") {
          report({
            phase: wanted ? "syncing" : "ready",
            ...(wanted && prior?.transfer ? { transfer: prior.transfer } : {}),
            ...(prior?.last ? { last: prior.last, uploaded: prior.uploaded, downloaded: prior.downloaded, bytes: prior.bytes } : {}),
            ...(prior?.conflicts ? { conflicts: prior.conflicts } : {}),
          });
          return;
        }
        report({
          phase: "error",
          error: message,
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
  }, [owner, id, mode, plain, forced, revision, selected, agentBound]);
  useEffect(() => {
    if (pending) snapshot.progress[id]?.run?.(undefined, true);
  }, [pending, id]);
  return null;
}

export function LocalSyncHost() {
  const { view, offline } = useLocalState();
  useEffect(() => {
    let request: AbortController | undefined;
    let misses = 0;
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
                ...(item.diff ? { differs: differing(item.diff) } : {}),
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
        // One missed poll is a blip, not a lost connection: the page says so only after three in a row (about
        // twelve seconds), and asks again meanwhile as it always does.
        else if (++misses >= 3) update({ offline: true, error: undefined });
        return;
      }
      misses = 0;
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
