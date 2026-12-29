import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserFiles, cloudFiles, reconcile, type FolderHandle, type Manifest } from "../client/src/localSync";
import { LargeFiles } from "../client/src/LocalWorkspaces";
import { LocalWorkspaces } from "../src/local/workspaces";
import { CHUNK_BYTES, LARGE, MAX_FILE_BYTES, MAX_FORCED_BYTES, type LocalProject } from "../src/shared/local";
import { createUserStore } from "../src/users/userStore";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const owner = "host";
let base: string;
let root: string;
let local: LocalWorkspaces;
let project: LocalProject;
let requests: { method: string; path: string; size: number }[];

beforeEach(() => {
  base = mkdtempSync(path.join(realpathSync.native(tmpdir()), "mirror-large-"));
  root = path.join(base, "alice");
  local = new LocalWorkspaces(path.join(base, "data"), createUserStore(path.join(base, "users.json")));
  local.store.settings(owner, root, { enabled: true, mode: "persistent" });
  project = local.store.create(owner, root, "项目");
  requests = [];
  // The page's own requests, answered by the server's own route.
  vi.stubGlobal("fetch", async (address: string, options: RequestInit) => {
    const method = options.method ?? "GET";
    requests.push({ method, path: address, size: String(options.body ?? "").length });
    const headers = Object.fromEntries(new Headers(options.headers));
    try {
      const result = await local.route({ method, headers } as unknown as IncomingMessage, new URL(address, "http://x"),
        { owner, root }, async (limit) => {
          if (String(options.body).length > limit) throw new Error("too big for one request");
          return JSON.parse(String(options.body));
        });
      return new Response(JSON.stringify(result));
    } catch (error) {
      const { status = 500, code = "failed" } = error as { status?: number; code?: string };
      return new Response(JSON.stringify({ error: code }), { status });
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  local.close();
  rmSync(base, { recursive: true, force: true });
});

/** A browser's folder handle over files held in memory. */
function folder(files: Map<string, Buffer>) {
  const missing = () => new DOMException("", "NotFoundError");
  const entry = (name: string) => ({
    name, kind: "file",
    getFile: async () => new File([new Uint8Array(files.get(name)!)], name, { lastModified: 1000 }),
    createWritable: async () => {
      let staged: Buffer;
      return {
        write: async (bytes: ArrayBuffer) => { staged = Buffer.from(bytes); },
        close: async () => { files.set(name, staged); },
        abort: async () => {},
      };
    },
  });
  return {
    async *values() { for (const name of [...files.keys()]) yield entry(name); },
    getFileHandle: async (name: string, options?: { create?: boolean }) => {
      if (!files.has(name)) {
        if (!options?.create) throw missing();
        files.set(name, Buffer.alloc(0));
      }
      return entry(name);
    },
    removeEntry: async (name: string) => { files.delete(name); },
  } as unknown as FolderHandle;
}

const force = (file: string, forced: boolean) => local.route(
  { method: "POST", headers: { "x-local-owner": owner } } as unknown as IncomingMessage,
  new URL("http://x/api/local/projects/" + project.id + "/force"), { owner, root }, async () => ({ path: file, forced })) as Promise<LocalProject>;

it("syncs a file over the limit only once it is forced, in pieces, both ways, and its deletion", async () => {
  const up = Buffer.alloc(MAX_FILE_BYTES + 123, "up");
  const down = Buffer.alloc(MAX_FILE_BYTES + 77, "down");
  const mine = new Map([["up.bin", up]]);
  writeFileSync(path.join(project.path, "down.bin"), down);
  const ancestor: Manifest = {};
  const signal = new AbortController().signal;
  const progress = vi.fn();
  const pass = async () => {
    const forced = local.store.view(owner, root).projects[0].forced;
    const side = browserFiles(folder(mine), [], signal, undefined, forced);
    const result = await reconcile(side, cloudFiles(owner, project.id, signal), ancestor, [], undefined, progress);
    return { ...result, scan: side.scan };
  };

  const first = await pass();
  expect(first).toMatchObject({ uploaded: 0, downloaded: 0, skipped: 2 });
  // Named with its size on both sides, to be shown.
  expect(first.scan).toMatchObject({ skipped: 1, large: [{ path: "up.bin", size: up.length }] });
  expect((await local.store.digest(owner, root, project.id)).large).toEqual([{ path: "down.bin", size: down.length }]);

  await force("up.bin", true);
  expect((await force("down.bin", true)).forced).toEqual(["up.bin", "down.bin"]);
  expect(await pass()).toMatchObject({ uploaded: 1, downloaded: 1, skipped: 0, conflicts: [], bytes: up.length + down.length });
  expect(readFileSync(path.join(project.path, "up.bin")).equals(up)).toBe(true);
  expect(mine.get("down.bin")!.equals(down)).toBe(true);
  expect(readdirSync(project.path).sort()).toEqual(["down.bin", "up.bin"]);
  // No request is larger than the 12 MiB a reverse proxy is told to allow, and the bar moves within one file.
  expect(Math.max(...requests.map((item) => item.size))).toBeLessThan(12 * 1024 * 1024);
  expect(progress.mock.calls.map(([event]) => event.bytes)).toContain(CHUNK_BYTES);
  expect(await pass()).toMatchObject({ uploaded: 0, downloaded: 0, skipped: 0 });

  // An edit replaces it, a deletion removes it.
  const edited = Buffer.concat([up, Buffer.from("more")]);
  mine.set("up.bin", edited);
  mine.delete("down.bin");
  expect(await pass()).toMatchObject({ uploaded: 2, conflicts: [], changed: 0 });
  expect(readFileSync(path.join(project.path, "up.bin")).equals(edited)).toBe(true);
  expect(existsSync(path.join(project.path, "down.bin"))).toBe(false);

  // Let go again: left alone on both sides, and not read as deleted.
  await force("up.bin", false);
  mine.set("up.bin", up);
  expect(await pass()).toMatchObject({ uploaded: 0, downloaded: 0, skipped: 1 });
  expect(readFileSync(path.join(project.path, "up.bin")).equals(edited)).toBe(true);
}, 30_000);

it("syncs a file between the old limit and the new one without being asked", async () => {
  const body = Buffer.alloc(9 * 1024 * 1024, "nine");
  const signal = new AbortController().signal;
  expect(await reconcile(browserFiles(folder(new Map([["nine.bin", body]])), [], signal), cloudFiles(owner, project.id, signal), {}, []))
    .toMatchObject({ uploaded: 1, skipped: 0 });
  // A client from before the pieces would end its pass on it, so to such a one it is named as too large.
  expect(await local.store.manifest(owner, root, project.id)).toEqual({ "nine.bin": hash(body) });
  expect(await local.store.manifest(owner, root, project.id, { legacy: true })).toEqual({ "nine.bin": LARGE });
});

it("puts a file sent in pieces in place only when it is whole and nothing changed meanwhile", async () => {
  const { store } = local;
  const at = [owner, root, project.id, "a.bin"] as const;
  const piece = Buffer.from("piece").toString("base64");
  const whole = hash(Buffer.from("piecepiece"));
  const send = async () => {
    const upload = randomUUID();
    await store.writePart(...at, upload, 0, piece);
    await store.writePart(...at, upload, 5, piece);
    return upload;
  };
  await expect(store.writePart(...at, "../../x", 0, piece)).rejects.toThrow("local_invalid");
  await expect(store.writePart(...at, randomUUID(), 5, piece)).rejects.toThrow("local_conflict");
  await expect(store.writePart(...at, randomUUID(), MAX_FILE_BYTES, piece)).rejects.toThrow("local_too_large");
  await expect(store.finishUpload(...at, null, await send(), hash(Buffer.from("other")))).rejects.toThrow("local_conflict");
  expect(readdirSync(project.path)).toEqual([]);
  // A broken-off upload is in no listing, and goes when the next one begins.
  await send();
  expect(await store.manifest(owner, root, project.id)).toEqual({});
  const upload = await send();
  expect(readdirSync(project.path)).toHaveLength(1);
  writeFileSync(path.join(project.path, "a.bin"), "made meanwhile");
  await expect(store.finishUpload(...at, null, upload, whole)).rejects.toThrow("local_conflict");
  expect(readFileSync(path.join(project.path, "a.bin"), "utf8")).toBe("made meanwhile");
  expect(await store.finishUpload(...at, hash(Buffer.from("made meanwhile")), await send(), whole)).toEqual({ hash: whole });
  expect(readFileSync(path.join(project.path, "a.bin"), "utf8")).toBe("piecepiece");
});

it("does not force a bad path, nor anything in a project without a copy", async () => {
  mkdirSync(path.join(project.path, "sub"));
  for (const bad of ["../x", "/abs", 5, null]) expect(() => local.store.setForced(owner, root, project.id, bad, true)).toThrow("local_invalid");
  expect(local.store.setForced(owner, root, project.id, "sub/a", false).forced).toBeUndefined();
  local.store.settings(owner, root, { mode: "ondemand" });
  const direct = local.store.create(owner, root, "direct");
  expect(() => local.store.setForced(owner, root, direct.id, "a", true)).toThrow("local_invalid");
});

it("lists the files over the limit with their sizes and a button to sync each anyway", () => {
  const mb = 1024 * 1024;
  const html = renderToStaticMarkup(createElement(LargeFiles, {
    project: { ...project, name: "站点", forced: ["b.zip"] }, disabled: false, onForce: () => {},
    local: [{ path: "media/a.mp4", size: 57 * mb }, { path: "b.zip", size: 12 * mb }, { path: "disk.img", size: MAX_FORCED_BYTES + mb }],
    host: [{ path: "b.zip", size: 12 * mb }, { path: "out.bin", size: 20 * mb }],
  }));
  expect(html).toContain("3 个文件超过 10 MB，未同步");
  expect(html).toContain("已强制同步 1 个");
  expect(html).toContain("57 MB");
  expect(html).toContain("20 MB · 仅在 MMC");
  expect(html).toContain("513 MB · 超过上限 512 MB");
  expect(html).toContain('aria-label="站点 · media/a.mp4 · 强制同步"');
  expect(html).toContain('aria-label="站点 · b.zip · 取消强制同步"');
  expect(html).not.toContain("disk.img · 强制同步");
  expect(renderToStaticMarkup(createElement(LargeFiles, { project, disabled: false, onForce: () => {} }))).toBe("");
});
