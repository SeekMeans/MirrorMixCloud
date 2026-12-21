import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { browserFiles, cloudFiles, handleFileRequest, reconcile, type FileSide, type FolderHandle } from "../client/src/localSync";
import { MAX_FILE_BYTES } from "../src/shared/local";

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
      { phase: "upload", total: 2, uploaded: 0, downloaded: 0 },
      { phase: "download", total: 2, uploaded: 1, downloaded: 0 },
    ]);
  });
  it("merges additions both ways, skips unchanged files and propagates deletions", async () => {
    const local = memory({ a: "A", b: "", ["__proto__"]: "safe" });
    const cloud = memory({ c: "C", constructor: "name" });
    const base = {};
    expect(await reconcile(local.side, cloud.side, base, [])).toEqual({ uploaded: 3, downloaded: 2, conflicts: [] });
    expect(local.files).toEqual(cloud.files);
    expect(base).toEqual(await cloud.side.list());
    expect(await reconcile(local.side, cloud.side, base, [])).toEqual({ uploaded: 0, downloaded: 0, conflicts: [] });
    local.files.delete("a");
    cloud.files.delete("c");
    local.files.set("b", "new value");
    expect(await reconcile(local.side, cloud.side, base, [])).toEqual({ uploaded: 2, downloaded: 1, conflicts: [] });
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
    await expect(reconcile(local.side, cloud.side, base, [])).rejects.toThrow("local_conflict");
    expect(cloud.files.get("a")).toEqual("intervening edit");
    expect(base.a).toEqual(hash("old"));
    local.side.read = read;
    local.side.list = async () => ({});
    cloud.files.set("a", "old");
    await expect(reconcile(local.side, cloud.side, base, [])).rejects.toThrow("local_conflict");
    expect(cloud.files.get("a")).toBe("old");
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

  it("aborts the whole manifest on oversized files so they cannot appear deleted", async () => {
    const { files, edit } = folder();
    edit("x".repeat(MAX_FILE_BYTES + 1));
    await expect(files.list()).rejects.toThrow("local_too_large");
  });
});
