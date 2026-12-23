import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { browserFiles, cloudFiles, differences, handleFileRequest, manifestDigest, reconcile, type FileSide, type FolderHandle } from "../client/src/localSync";
import { LARGE, MAX_FILE_BYTES } from "../src/shared/local";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const data = (text: string) => Buffer.from(text).toString("base64");
function memory(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const side: FileSide = {
    async list() {
      return Object.fromEntries(Array.from(files, ([path, body]) => [path, hash(body)]));
    },
    async read(path) {
      if (!files.has(path)) throw new Error("local_missing");
      return { data: data(files.get(path)!), hash: hash(files.get(path)!) };
    },
    async write(path, base, value) {
      if ((files.has(path) ? hash(files.get(path)!) : null) !== base) throw new Error("local_conflict");
      if (value === null) files.delete(path);
      else files.set(path, Buffer.from(value, "base64").toString());
      return { hash: files.has(path) ? hash(files.get(path)!) : null };
    },
  };
  return { files, side };
}

describe("browser workspace sync", () => {
  it("counts only changed files and reports the direction of each transfer", async () => {
    const local = memory({ a: "upload", same: "unchanged", ".env": "skip" });
    const cloud = memory({ b: "download", same: "unchanged" });
    const progress = vi.fn();
    await reconcile(local.side, cloud.side, {}, [], undefined, progress);
    expect(progress.mock.calls.map(([event]) => event)).toEqual([
      { phase: "upload", total: 2, uploaded: 0, downloaded: 0, bytes: 0 },
      { phase: "download", total: 2, uploaded: 1, downloaded: 0, bytes: 6 },
    ]);
  });
  it("leaves a file too large for either side alone, and never as a deletion", async () => {
    const local = memory({ small: "s" });
    const cloud = memory({ "big.bin": "old copy" });
    const list = local.side.list;
    local.side.list = async () => ({ ...await list(), "big.bin": LARGE, "new.bin": LARGE });
    const base = { "big.bin": hash("old copy") };
    const result = await reconcile(local.side, cloud.side, base, []);
    expect(result).toMatchObject({ uploaded: 1, downloaded: 0, skipped: 2, bytes: 1, conflicts: [] });
    expect([...cloud.files.keys()].sort()).toEqual(["big.bin", "small"]);
    expect(cloud.files.get("big.bin")).toBe("old copy");
    expect(base["big.bin"]).toBe(hash("old copy"));
  });
  it("merges additions both ways, skips unchanged files and propagates deletions", async () => {
    const local = memory({ a: "A", b: "", ["__proto__"]: "safe" });
    const cloud = memory({ c: "C", constructor: "name" });
    const base = {};
    expect(await reconcile(local.side, cloud.side, base, [])).toEqual({ uploaded: 3, downloaded: 2, conflicts: [], skipped: 0, bytes: 10, changed: 0 });
    expect(local.files).toEqual(cloud.files);
    expect(base).toEqual(await cloud.side.list());
    expect(await reconcile(local.side, cloud.side, base, [])).toEqual({ uploaded: 0, downloaded: 0, conflicts: [], skipped: 0, bytes: 0, changed: 0 });
    local.files.delete("a");
    cloud.files.delete("c");
    local.files.set("b", "new value");
    expect(await reconcile(local.side, cloud.side, base, [])).toMatchObject({ uploaded: 2, downloaded: 1, conflicts: [] });
    expect(local.files).toEqual(cloud.files);
    expect(base).toEqual(await local.side.list());
  });

  it("keeps conflicts untouched until the chosen hashes match, including delete vs edit", async () => {
    const local = memory({ a: "local", b: "new" });
    const cloud = memory({ a: "cloud" });
    const base = { b: hash("old") };
    const sync = () => reconcile(local.side, cloud.side, base, []);
    const { conflicts } = await sync();
    expect(conflicts).toHaveLength(2);
    const a = conflicts.find((item) => item.path === "a")!;
    const b = conflicts.find((item) => item.path === "b")!;
    cloud.files.set("a", "another edit");
    const next = await reconcile(local.side, cloud.side, base, [], { ...a, keep: "local" });
    expect(next.conflicts).toHaveLength(2);
    expect(cloud.files.get("a")).toBe("another edit");
    await reconcile(local.side, cloud.side, base, [], { ...b, keep: "cloud" });
    expect(local.files.has("b")).toBe(false);
    await reconcile(local.side, cloud.side, base, [], { ...next.conflicts.find((item) => item.path === "a")!, keep: "local" });
    expect(cloud.files.get("a")).toBe("local");
    expect((await sync()).conflicts).toEqual([]);
  });

  it("retains the ancestor for excluded files and rejects unsafe paths before changing any file", async () => {
    const local = memory({ a: "A", "tmp/a.log": "sample", ".env.local": "private" });
    const cloud = memory({ "cache/log": "old" });
    const base = { "cache/log": hash("old") };
    await reconcile(local.side, cloud.side, base, ["cache", "*.log"]);
    expect(base).toEqual({ "cache/log": hash("old"), a: hash("A") });
    expect(cloud.files.has("tmp/a.log")).toBe(false);
    expect(cloud.files.has(".env.local")).toBe(false);
    cloud.files.set("b", "B");
    cloud.files.set("../bad", "invalid");
    await expect(reconcile(local.side, cloud.side, base, [])).rejects.toThrow("local_bad_path");
    expect(local.files.has("b")).toBe(false);
    cloud.files.delete("../bad");
    cloud.files.set("A", "alias");
    await expect(reconcile(local.side, cloud.side, base, [])).rejects.toThrow("local_case_conflict");
  });

  it("re-checks both sides before overwriting or propagating a transient deletion", async () => {
    const local = memory({ a: "new" });
    const cloud = memory({ a: "old" });
    const base = { a: hash("old") };
    const read = local.side.read;
    local.side.read = async (path) => {
      cloud.files.set("a", "intervening edit");
      return read(path);
    };
    // Left for the next pass, not written over, and no longer the end of the pass for every other file.
    expect(await reconcile(local.side, cloud.side, base, [])).toMatchObject({ uploaded: 0, changed: 1 });
    expect(cloud.files.get("a")).toEqual("intervening edit");
    expect(base.a).toEqual(hash("old"));
    local.side.read = read;
    local.side.list = async () => ({});
    cloud.files.set("a", "old");
    expect(await reconcile(local.side, cloud.side, base, [])).toMatchObject({ changed: 1 });
    expect(cloud.files.get("a")).toBe("old");
    expect(base.a).toEqual(hash("old"));
  });

  it("retries only files that did not finish when a transfer was interrupted", async () => {
    const local = memory({ a: "A", b: "B" });
    const cloud = memory();
    const base = {};
    const write = cloud.side.write;
    cloud.side.write = async (path, expected, bytes) => {
      if (path === "b") throw new Error("offline");
      return write(path, expected, bytes);
    };
    await expect(reconcile(local.side, cloud.side, base, [])).rejects.toThrow("offline");
    expect(base).toEqual({ a: hash("A") });
    cloud.side.write = write;
    expect((await reconcile(local.side, cloud.side, base, [])).uploaded).toBe(1);
  });

  it("sends the account guard on all HTTP requests", async () => {
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    try {
      const cloud = cloudFiles("owner-a", "id", new AbortController().signal);
      await cloud.list();
      await cloud.read("src/a #file");
      await cloud.write("src/a", "previous", null);
      for (const [, options] of fetch.mock.calls) {
        expect(new Headers(options.headers).get("x-local-owner")).toBe("owner-a");
      }
      expect(fetch.mock.calls[1][0]).toContain("path=src%2Fa%20%23file");
      expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toEqual({ path: "src/a", base: "previous", data: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("on-demand browser file requests", () => {
  function folder() {
    let body = "initial";
    let staged = "";
    const writer = {
      write: vi.fn(async (bytes: ArrayBuffer) => { staged = Buffer.from(bytes).toString(); }),
      close: vi.fn(async () => { body = staged; }),
      abort: vi.fn(async () => {}),
    };
    const file = {
      name: "hello.txt", kind: "file",
      getFile: async () => new File([body], "hello.txt"),
      createWritable: async () => writer,
    };
    const handle = {
      async *values() { yield { kind: "directory", name: ".git" }; yield file; },
      getFileHandle: vi.fn(async () => file),
      removeEntry: vi.fn(async () => {}),
    };
    const files = browserFiles(handle as unknown as FolderHandle, ["private"], new AbortController().signal);
    return { files, handle, writer, edit: (value: string) => { body = value; } };
  }

  it("does not scan until asked and checks all paths before touching disk", async () => {
    const { files, handle } = folder();
    for (const path of ["../escape", "a\\b", ".env", "private/note", "CON.txt", "/tmp/a", ".git/config"]) {
      await expect(handleFileRequest(files, { op: "read", path })).rejects.toThrow("local_bad_path");
      await expect(handleFileRequest(files, { op: "write", path, base: null, data: "YQ==" })).rejects.toThrow("local_bad_path");
    }
    expect(handle.getFileHandle).not.toHaveBeenCalled();
    await expect(handleFileRequest(files, { op: "write", path: "hello.txt", data: null })).rejects.toThrow("local_denied");
    expect(await handleFileRequest(files, { op: "list", path: "" })).toEqual({ "hello.txt": hash("initial") });
    expect(await handleFileRequest(files, { op: "read", path: "hello.txt" })).toEqual({ hash: hash("initial"), data: data("initial") });
  });

  it("checks the hash again after staging and before replacing local content", async () => {
    const { files, writer, edit, handle } = folder();
    const write = { op: "write", path: "hello.txt", data: data("next"), base: hash("initial") };
    await expect(handleFileRequest(files, { ...write, base: null })).rejects.toThrow("local_conflict");
    writer.write.mockImplementationOnce(async () => { edit("edited elsewhere"); });
    await expect(handleFileRequest(files, write)).rejects.toThrow("local_conflict");
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(await handleFileRequest(files, { ...write, base: hash("edited elsewhere") })).toEqual({ hash: hash("next") });
    await handleFileRequest(files, { ...write, base: hash("next"), data: null });
    expect(handle.removeEntry).toHaveBeenCalledWith("hello.txt");
  });

  it("names an oversized file in the manifest so it cannot appear deleted, and still refuses to read it", async () => {
    const { files, edit } = folder();
    edit("x".repeat(MAX_FILE_BYTES + 1));
    expect(await files.list()).toEqual({ "hello.txt": LARGE });
    expect(files.scan).toMatchObject({ files: 0, bytes: 0, skipped: 1 });
    await expect(files.read("hello.txt")).rejects.toThrow("local_too_large");
  });

  it("reports what a scan found per top-level folder", async () => {
    const leaf = (name: string, body: string) => ({ name, kind: "file", getFile: async () => new File([body], name, { lastModified: 1000 }) });
    const dir = (name: string, items: unknown[]) => ({ name, kind: "directory", async *values() { yield* items; } });
    const handle = dir("", [leaf("readme", "12345"), dir("src", [leaf("a.ts", "abc"), dir("deep", [leaf("b.ts", "de")])]), dir("media", [leaf("v.mp4", "x")])]);
    const cache = new Map();
    const files = browserFiles(handle as unknown as FolderHandle, ["/media"], new AbortController().signal, cache);
    const first = await files.list();
    expect(Object.keys(first).sort()).toEqual(["readme", "src/a.ts", "src/deep/b.ts"]);
    expect(files.scan).toEqual({ files: 3, bytes: 10, skipped: 0, folders: { "": { files: 1, bytes: 5 }, src: { files: 2, bytes: 5 } } });
    // The second pass takes every hash from the cache.
    expect(cache.size).toBe(3);
    expect(await files.list()).toEqual(first);
  });
});

it("counts what a pass would move without moving it, and hashes a listing as the server does", async () => {
  const base = { same: "1", edited: "1", fetched: "1", both: "1", gone: "1" };
  const here = { same: "1", edited: "2", fetched: "1", both: "2", added: "9", big: "large", ".env": "x" };
  const there = { same: "1", edited: "1", fetched: "3", both: "4", gone: "1", big: "7" };
  // edited, added and the deletion of gone go up; fetched comes down; both stops; big and .env are left alone.
  expect(differences(here, there, base, [])).toEqual({ upload: 3, download: 1, conflicts: 1 });
  expect(differences(here, here, base, [])).toEqual({ upload: 0, download: 0, conflicts: 0 });
  expect(differences(here, there, base, ["edited", "added", "gone", "fetched", "both"])).toEqual({ upload: 0, download: 0, conflicts: 0 });
  const { manifestText } = await import("../src/shared/local");
  expect(manifestText({ b: "2", a: "1" })).toBe("a\t1\nb\t2\n");
  expect(await manifestDigest({ b: "2", a: "1" })).toBe(hash("a\t1\nb\t2\n"));
});
