import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalWorkspaces } from "../src/local/workspaces";
import type { LocalView } from "../src/shared/local";
import { createUserStore } from "../src/users/userStore";

const office = randomUUID();
const home = randomUUID();
let dir: string;
let local: LocalWorkspaces;
let a: string;
let b: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mmc-devices-"));
  local = new LocalWorkspaces(dir, createUserStore(path.join(dir, "users.json")));
  const { owner, root } = local.scope(null);
  local.store.settings(owner, root, { enabled: true });
  a = local.store.create(owner, root, "A").id;
  b = local.store.create(owner, root, "B").id;
});

afterEach(() => {
  vi.useRealTimers();
  local.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(key?: string, route = "", data?: unknown, scope = local.scope(null), method = data ? "POST" : "GET") {
  const req: Partial<IncomingMessage> = { method, headers: { "x-local-owner": scope.owner, "x-local-device": key } };
  return local.route(req as IncomingMessage, new URL("http://localhost/api/local" + route), scope, async () => data) as Promise<LocalView>;
}

function report(key: string, ids: string[], phase = "ready") {
  return api(key, "/devices", { name: key === home ? "Home" : "Office", projects: ids.map((id) => ({ id, phase })) });
}

it("keeps remote copies inside the account and requires an active mirror generation", async () => {
  const scope = local.scope(null);
  const { owner, root } = scope;
  local.store.settings(owner, root, { mode: "remote" });
  const p = local.store.create(owner, root, "remote");
  const prefix = "/projects/" + p.id;
  const other = { owner: "other", root: path.join(dir, "other") };
  await expect(api(undefined, prefix + "/mirror", { enabled: true }, other)).rejects.toThrow("local_project_missing");
  await expect(api(undefined, "/projects/" + a + "/mirror", { enabled: true })).rejects.toThrow("local_invalid");
  await api(undefined, prefix + "/mirror", { enabled: true });
  const read = () => local.view(scope).projects.find((item) => item.id === p.id)!;
  const first = read().mirror;
  expect(first).toBeTruthy();
  expect(path.dirname(read().path)).toBe(root);
  await expect(api(office, prefix + "/manifest")).rejects.toThrow("local_remote");
  await local.store.write(owner, root, p.id, "a.txt", null, Buffer.from("test").toString("base64"));
  await api(undefined, prefix + "/mirror", { enabled: false });
  await expect(local.store.manifest(owner, root, p.id)).rejects.toThrow("local_remote");
  await api(undefined, prefix + "/mirror", { enabled: true });
  expect(read().mirror).not.toBe(first);
  expect(Object.keys(await local.store.manifest(owner, root, p.id))).toEqual(["a.txt"]);
});

it("routes independent projects, locks the active transfer and persists the selected browser", async () => {
  const first = await report(office, [a]);
  const second = await report(home, [a, b]);
  expect(second.projects.map((p) => p.syncDevice)).toEqual([first.thisDevice, second.thisDevice]);
  expect(JSON.stringify(await api())).not.toContain(office);
  const prefix = "/projects/" + a;
  await api(undefined, prefix + "/sync", { device: first.thisDevice });
  expect((await report(home, [a, b])).projects[0].devices?.map((d) => d.phase)).toEqual(["pending", "ready"]);
  await expect(api(home, prefix + "/begin", {})).rejects.toThrow("sync_device");
  await api(office, prefix + "/begin", { requested: true });
  await expect(api(undefined, prefix + "/device", { device: second.thisDevice })).rejects.toThrow("sync_busy");
  await api(office, prefix + "/finish", {});
  await expect(api(office, prefix + "/begin", { requested: true })).rejects.toThrow("sync_busy");
  await api(undefined, prefix + "/device", { device: second.thisDevice });
  await expect(api(office, prefix + "/manifest")).rejects.toThrow("sync_device");
  await expect(api(office, prefix + "/file", {}, local.scope(null), "PUT")).rejects.toThrow("sync_device");
  await expect(api(home, prefix + "/manifest")).resolves.toEqual({});
  local.close();
  local = new LocalWorkspaces(dir, createUserStore(path.join(dir, "users.json")));
  const restored = (await api()).projects[0];
  expect(restored.syncDevice).toBe(second.thisDevice);
  expect(restored.devices?.map((d) => d.phase)).toEqual(["offline", "offline"]);
});

it("keeps account and project links separate, including pause and unlink", async () => {
  const { thisDevice } = await report(office, [a]);
  const other = { owner: "another", root: path.join(dir, "other") };
  local.store.settings(other.owner, other.root, { enabled: true });
  const unrelated = await api(office, "/devices", { name: "Other", projects: [{ id: a, phase: "ready" }] }, other);
  expect(unrelated.thisDevice).not.toBe(thisDevice);
  expect(unrelated.projects).toEqual([]);
  await expect(api(undefined, "/projects/" + a + "/sync", { device: thisDevice }, other)).rejects.toThrow("local_project_missing");
  await expect(api(undefined, "/projects/" + b + "/device", { device: thisDevice })).rejects.toThrow("local_invalid");
  await api(undefined, "/projects/" + a + "/device", { device: null });
  expect((await report(office, [a])).projects[0].syncDevice).toBeNull();
  await expect(api(office, "/projects/" + a + "/manifest")).rejects.toThrow("sync_device");
  await api(office, "/projects/" + a + "/unlink", {});
  expect((await api()).projects[0].devices).toEqual([]);
});

it("rejects remote requests after permission loss, expiry or disabling workspaces", async () => {
  vi.useFakeTimers();
  const { thisDevice } = await report(office, [a], "permission");
  const sync = () => api(undefined, "/projects/" + a + "/sync", { device: thisDevice });
  await expect(sync()).rejects.toThrow("sync_permission");
  await report(office, [a]);
  await sync();
  vi.advanceTimersByTime(76_000);
  await expect(sync()).rejects.toThrow("sync_offline");
  expect((await report(office, [a])).projects[0].devices?.[0].phase).toBe("ready");
  await api(undefined, "", { enabled: false }, local.scope(null), "PUT");
  await expect(sync()).rejects.toThrow("local_disabled");
});

it("lets the page leave a project's folders out, and carries what a device reports of its last scan", async () => {
  const prefix = "/projects/" + a;
  const scope = local.scope(null);
  const set = await api(undefined, prefix + "/exclude", { exclude: ["media"] }) as unknown as { exclude?: string[] };
  expect(set.exclude).toEqual(["media"]);
  await expect(api(undefined, prefix + "/exclude", { exclude: ["../up"] })).rejects.toThrow("local_invalid");
  const ruled = await api(undefined, prefix + "/rules", { rules: ["*.log"] }) as unknown as { rules?: string[] };
  expect(ruled.rules).toEqual(["*.log"]);
  await expect(api(undefined, prefix + "/rules", { rules: "*.log" })).rejects.toThrow("local_invalid");
  await expect(api(undefined, prefix + "/exclude", { exclude: [] }, { owner: "other", root: path.join(dir, "other") })).rejects.toThrow("local_project_missing");
  await local.store.write(scope.owner, scope.root, a, "media/v.bin", null, Buffer.from("v").toString("base64")).catch((error) => expect(error.message).toBe("local_bad_path"));
  await report(office, [a]);
  await api(office, prefix + "/begin", {});
  const view = await api(office, "/devices", {
    name: "Office",
    projects: [{ id: a, phase: "syncing", files: 12, size: 3456, transfer: { phase: "upload", total: 4, uploaded: 1, downloaded: 0, bytes: 2048 } }],
  });
  const device = view.projects.find((p) => p.id === a)!.devices![0];
  expect(device).toMatchObject({ files: 12, size: 3456, transfer: { phase: "upload", total: 4, uploaded: 1, downloaded: 0, bytes: 2048 } });
});

it("syncs around a turn only: the page asks the paired client, and nothing runs on a timer", async () => {
  const { readFileSync } = await import("node:fs");
  await expect(api(undefined, "/projects/" + a + "/resync", {})).resolves.toEqual({ ok: true });
  await expect(api(undefined, "/projects/" + a + "/resync", {}, { owner: "other", root: path.join(dir, "other") })).rejects.toThrow("local_project_missing");
  const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
  expect(host).toContain("if (!selected || (background && !requested)) {");
  expect(host).not.toContain("settings.auto");
  const agent = readFileSync("src/local/Agent.cs", "utf8");
  expect(agent).not.toContain("WaitHandle.WaitAny(wait, 5000)");
  const app = readFileSync("client/src/App.tsx", "utf8");
  // The page asks when a message is sent (both ways of sending); the end of a reply is the server's to notice.
  // Two after a message is sent, one when a session of the project is opened.
  expect(app.match(/syncCopyRef\.current\(\)/g)?.length).toBe(3);
  expect(readFileSync("src/server/main.ts", "utf8")).toContain("onTurnEnd: (cwd) => localWorkspaces.turnEnded(cwd)");
});

it("asks the syncing computer for a pass when a round ends in the copy, from the server itself", async () => {
  const scope = local.scope(null);
  const folder = local.view(scope).projects.find((p) => p.id === a)!.path;
  const phases = async () => (await report(office, [a])).projects.find((p) => p.id === a)!.devices?.map((d) => d.phase);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  // Nobody holds the folder yet: nothing to ask, and said so.
  local.turnEnded(folder);
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("paused"));
  expect(await phases()).toEqual(["ready"]);
  // The CLI had changed into a folder of the copy: still that project.
  local.turnEnded(path.join(folder, "Website", "src"));
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("asked"));
  expect(await phases()).toEqual(["pending"]);
  // A pass already running listed the files before the reply finished: another is asked for when it ends.
  await api(office, "/projects/" + a + "/begin", { requested: true });
  local.turnEnded(folder);
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("queued"));
  await api(office, "/projects/" + a + "/finish", {});
  expect(await phases()).toEqual(["pending"]);
  // Any other folder is nobody's copy.
  log.mockClear();
  local.turnEnded(path.join(dir, "elsewhere"));
  expect(log).not.toHaveBeenCalled();
});
