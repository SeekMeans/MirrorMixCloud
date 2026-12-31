import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalStore } from "../src/local/store";
import { excluded, LARGE, MAX_FILE_BYTES, projectRules, validPath } from "../src/shared/local";

const owner = "alice:1";
const text = (value: string) => Buffer.from(value).toString("base64");
let base: string;
let root: string;
let data: string;
let store: LocalStore;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mirror-local-"));
  root = path.join(base, "alice");
  data = path.join(base, "data");
  store = new LocalStore(data);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

function project(mode: "persistent" | "temporary" | "ondemand" = "persistent") {
  store.settings(owner, root, { enabled: true, mode, hours: 1 });
  return store.create(owner, root, "本地项目");
}

describe("account-owned local workspaces", () => {
  it("defaults to cloud and binds the project to both the account and workspace root", async () => {
    expect(store.view(owner, root).settings.enabled).toBe(false);
    expect(() => store.create(owner, root, "demo")).toThrow("local_disabled");
    expect(existsSync(root)).toBe(false);
    const p = project();
    store = new LocalStore(data);
    expect(store.view(owner, root).projects).toEqual([p]);
    expect(path.dirname(p.path)).toBe(root);
    expect(store.folder(owner, root, p.id)).toBe(p.path);
    expect(store.view("alice:2", root).settings.enabled).toBe(false);
    for (const [user, location] of [["alice:2", root], [owner, path.join(base, "bob")]]) {
      store.settings(user, location, { enabled: true });
      expect(store.view(user, location).projects).toEqual([]);
      expect(() => store.folder(user, location, p.id)).toThrow("local_project_missing");
      expect(() => store.remove(user, location, p.id)).toThrow("local_project_missing");
      await expect(store.manifest(user, location, p.id)).rejects.toMatchObject({ status: 404 });
    }
    store.settings(owner, root, { enabled: false });
    await expect(store.write(owner, root, p.id, "a", null, text("b"))).rejects.toMatchObject({ status: 403 });
    expect(existsSync(p.path)).toBe(true);
  });

  it("distinguishes deleted files from projects that disappeared mid-sync", async () => {
    const p = project();
    const read = () => store.read(owner, root, p.id, "a");
    await expect(read()).rejects.toThrow("local_missing");
    renameSync(p.path, path.join(root, "moved"));
    await expect(read()).rejects.toThrow("local_project_missing");
    store.remove(owner, root, p.id);
    await expect(read()).rejects.toThrow("local_project_missing");
  });

  it("discards an in-flight manifest when the user changes exclusions or disables sync", async () => {
    const p = project();
    writeFileSync(path.join(p.path, "private"), "private");
    const changed = store.manifest(owner, root, p.id);
    store.settings(owner, root, { exclude: ["private"] });
    await expect(changed).rejects.toThrow("local_conflict");
    const disabled = store.manifest(owner, root, p.id);
    store.settings(owner, root, { enabled: false });
    await expect(disabled).rejects.toThrow("local_disabled");
  });

  it("rejects invalid settings and preserves project mode across later settings changes", async () => {
    for (const invalid of [{ hours: 0 }, { hours: 721 }, { exclude: [0] }, { enabled: 1 }, { mode: "none" }]) {
      expect(() => store.settings(owner, root, invalid as never)).toThrow("local_invalid");
    }
    const p = project("ondemand");
    store.settings(owner, root, { mode: "persistent" });
    expect(readdirSync(store.folder(owner, root, p.id))).toEqual([]);
    await expect(store.manifest(owner, root, p.id)).rejects.toThrow("local_ondemand");
    await expect(store.read(owner, root, p.id, "a")).rejects.toThrow("local_ondemand");
    await expect(store.write(owner, root, p.id, "a", null, text("b"))).rejects.toThrow("local_ondemand");
  });

  it("hashes bytes, detects concurrent writes and uses the same compare-and-swap for deletion", async () => {
    const { id } = project();
    const file = "src/你好.txt";
    const write = (hash: string | null, data: string | null) => store.write(owner, root, id, file, hash, data);
    const { hash } = await write(null, text("abc"));
    expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await store.read(owner, root, id, file)).toEqual({ data: text("abc"), hash });
    expect(await store.manifest(owner, root, id)).toEqual({ [file]: hash });
    await expect(write(null, text("stale"))).rejects.toMatchObject({ status: 409 });
    const results = await Promise.allSettled([write(hash, ""), write(hash, "/w==")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(write(hash, null)).rejects.toThrow("local_conflict");
    const current = await store.read(owner, root, id, file);
    expect(await write(current.hash, null)).toEqual({ hash: null });
    await expect(store.read(owner, root, id, file)).rejects.toMatchObject({ status: 404 });
    expect(await store.manifest(owner, root, id)).toEqual({});
  });

  it("never syncs excluded files, Windows aliases or paths outside the project", async () => {
    const { id, path: folder } = project();
    const rules = ["*.log", "src/private/", "cache"];
    store.settings(owner, root, { exclude: rules });
    const write = (file: string) => store.write(owner, root, id, file, null, text("x"));
    for (const file of ["", "..", "../a", "foo\\a", "/foo", "C:/a", "x//b", "f.", "a /b", "a:ads", "cOn.txt", "COM¹", "CLAUDE~1/a"]) {
      expect(validPath(file)).toBe(false);
      await expect(write(file)).rejects.toThrow("local_bad_path");
    }
    for (const file of [".CoDex/config.toml", ".claude/settings.json", "x/.git/config", ".env.local", ".npmrc", "key.pem", "src/private/x", "sub/CACHE/a", "a.LOG"]) {
      expect(excluded(file, rules)).toBe(true);
      await expect(write(file)).rejects.toThrow("local_bad_path");
    }
    writeFileSync(path.join(folder, ".env"), "secret");
    writeFileSync(path.join(folder, "debug.log"), "private");
    expect(await store.manifest(owner, root, id)).toEqual({});
    await expect(store.read(owner, root, id, ".env")).rejects.toThrow("local_bad_path");
    await write("src/Name.ts");
    await expect(write("SRC/other.ts")).rejects.toThrow("local_bad_path");
    await expect(store.read(owner, root, id, "src/name.ts")).rejects.toThrow("local_bad_path");
  });

  it("counts server edits made while the client is offline as temporary project activity", () => {
    const p = project("temporary");
    const file = path.join(p.path, "edit");
    writeFileSync(file, "new");
    const now = Date.now();
    const edited = new Date(now + 50 * 60_000);
    utimesSync(file, edited, edited);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 70 * 60_000);
    store.cleanup();
    expect(existsSync(file)).toBe(true);
    clock.mockReturnValue(now + 120 * 60_000);
    store.cleanup();
    expect(existsSync(p.path)).toBe(false);
  });

  it("rejects malformed payloads, and names an oversized file in the manifest without reading it", async () => {
    const p = project();
    const write = (value: string) => store.write(owner, root, p.id, "a", null, value);
    await expect(write("!")).rejects.toMatchObject({ status: 400 });
    await expect(write(Buffer.alloc(MAX_FILE_BYTES + 1).toString("base64"))).rejects.toMatchObject({ status: 413 });
    const file = path.join(p.path, "a");
    writeFileSync(file, "");
    truncateSync(file, MAX_FILE_BYTES + 1);
    writeFileSync(path.join(p.path, "b"), "small");
    // Listed, so that it cannot read as deleted; the rest of the project still syncs.
    const listed = await store.manifest(owner, root, p.id);
    expect(listed.a).toBe(LARGE);
    expect(listed.b).toMatch(/^[0-9a-f]{64}$/);
    await expect(store.read(owner, root, p.id, "a")).rejects.toMatchObject({ status: 413 });
  });

  it("gives the copy a version that goes up only when its files change, and survives a restart", async () => {
    const p = project();
    const first = await store.digest(owner, root, p.id);
    expect(first).toMatchObject({ version: 1, files: 0 });
    expect(await store.digest(owner, root, p.id)).toEqual(first);
    // An AI tool edits the copy on the host: the next question finds a new version.
    writeFileSync(path.join(p.path, "made-by-ai.txt"), "x");
    const second = await store.digest(owner, root, p.id);
    expect(second).toMatchObject({ version: 2, files: 1 });
    expect(second.digest).not.toBe(first.digest);
    // The same hash the browser computes for the same listing.
    const { createHash } = await import("node:crypto");
    const { manifestText } = await import("../src/shared/local");
    expect(second.digest).toBe(createHash("sha256").update(manifestText(await store.manifest(owner, root, p.id))).digest("hex"));
    expect(await new LocalStore(data).digest(owner, root, p.id)).toEqual(second);
    // An excluded file is not part of the copy as synced, so it is no new version.
    writeFileSync(path.join(p.path, ".env"), "secret");
    expect((await store.digest(owner, root, p.id)).version).toBe(2);
  });

  it("lists a project of any size, and reads a changed file again", async () => {
    const p = project();
    mkdirSync(path.join(p.path, "many"));
    for (let i = 0; i < 5200; i++) writeFileSync(path.join(p.path, "many", "f" + i), "x");
    const old = new Date(Date.now() - 60_000);
    const file = path.join(p.path, "many", "f0");
    utimesSync(file, old, old);
    const first = await store.manifest(owner, root, p.id);
    expect(Object.keys(first)).toHaveLength(5200);
    expect(await store.manifest(owner, root, p.id)).toEqual(first);
    writeFileSync(file, "changed");
    utimesSync(file, old, old);
    const next = await store.manifest(owner, root, p.id);
    expect(next["many/f0"]).not.toBe(first["many/f0"]);
    expect(next["many/f1"]).toBe(first["many/f1"]);
  });

  it("keeps exclusion rules per project, the account's old list standing only until a project saves its own", async () => {
    store.settings(owner, root, { exclude: ["*.log"] });
    const old = project();
    const fresh = store.create(owner, root, "fresh", undefined, undefined, ["tmp"]);
    expect(store.view(owner, root).projects.map((p) => p.rules)).toEqual([["*.log"], ["tmp"]]);
    for (const p of [old, fresh]) {
      writeFileSync(path.join(p.path, "a.log"), "a");
      mkdirSync(path.join(p.path, "tmp"));
      writeFileSync(path.join(p.path, "tmp", "b.txt"), "b");
    }
    expect(Object.keys(await store.manifest(owner, root, old.id))).toEqual(["tmp/b.txt"]);
    expect(Object.keys(await store.manifest(owner, root, fresh.id))).toEqual(["a.log"]);
    // An empty list of its own is a choice, not a way back to the account's.
    expect(store.setRules(owner, root, old.id, []).rules).toBeUndefined();
    expect(Object.keys(await store.manifest(owner, root, old.id)).sort()).toEqual(["a.log", "tmp/b.txt"]);
    expect(store.setRules(owner, root, old.id, ["tmp", "tmp"]).rules).toEqual(["tmp"]);
    expect(() => store.setRules(owner, root, old.id, [0])).toThrow("local_invalid");
    expect(() => store.setRules(owner, root, old.id, Array(101).fill("x"))).toThrow("local_invalid");
    expect(() => store.create(owner, root, "bad", undefined, undefined, "tmp")).toThrow("local_invalid");
  });

  it("leaves a project's excluded folders out, tied to its root", async () => {
    const p = project();
    await store.write(owner, root, p.id, "assets/a.bin", null, text("a"));
    await store.write(owner, root, p.id, "src/assets/b.ts", null, text("b"));
    await store.write(owner, root, p.id, "src/c.ts", null, text("c"));
    expect(excluded("assets/a.bin", projectRules([], ["assets"]))).toBe(true);
    expect(excluded("src/assets/b.ts", projectRules([], ["assets"]))).toBe(false);
    expect(store.setExclude(owner, root, p.id, ["assets", "Assets"]).exclude).toEqual(["Assets"]);
    expect(Object.keys(await store.manifest(owner, root, p.id)).sort()).toEqual(["src/assets/b.ts", "src/c.ts"]);
    await expect(store.read(owner, root, p.id, "assets/a.bin")).rejects.toThrow("local_bad_path");
    // Leaving a folder out does not remove what was already uploaded.
    expect(existsSync(path.join(p.path, "assets", "a.bin"))).toBe(true);
    for (const bad of ["../x", "/abs", "a\\b", 5, null]) {
      expect(() => store.setExclude(owner, root, p.id, [bad])).toThrow("local_invalid");
    }
    expect(store.setExclude(owner, root, p.id, []).exclude).toBeUndefined();
    expect(Object.keys(await store.manifest(owner, root, p.id))).toHaveLength(3);
  });

  it("rejects junction and hard link access and removes only the managed copy", async () => {
    const p = project();
    const original = path.join(root, "original");
    mkdirSync(original);
    const file = path.join(original, "keep");
    writeFileSync(file, "safe");
    symlinkSync(original, path.join(p.path, "link"), "junction");
    linkSync(file, path.join(p.path, "hard"));
    await expect(store.read(owner, root, p.id, "hard")).rejects.toThrow("local_bad_path");
    await expect(store.read(owner, root, p.id, "link/keep")).rejects.toThrow("local_bad_path");
    await expect(store.write(owner, root, p.id, "link/out", null, "")).rejects.toThrow("local_bad_path");
    await expect(store.manifest(owner, root, p.id)).rejects.toThrow("local_bad_path");
    store.remove(owner, root, p.id);
    expect(readFileSync(file, "utf8")).toBe("safe");
    expect(existsSync(p.path)).toBe(false);
  });

  it("expires only inactive temporary copies after restart and preserves replacement directories", () => {
    const permanent = project();
    const expired = project("temporary");
    const active = project("temporary");
    const running = project("temporary");
    const replaced = project("temporary");
    renameSync(replaced.path, path.join(root, "moved"));
    mkdirSync(replaced.path);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 50 * 60_000);
    store.touch(owner, root, active.id);
    clock.mockReturnValue(now + 70 * 60_000);
    store = new LocalStore(data);
    store.cleanup([running.path]);
    expect(existsSync(expired.path)).toBe(false);
    expect(existsSync(running.path)).toBe(true);
    expect(existsSync(permanent.path)).toBe(true);
    expect(existsSync(active.path)).toBe(true);
    expect(existsSync(replaced.path)).toBe(true);
    expect(() => store.remove(owner, root, replaced.id)).toThrow("local_bad_path");
    expect(store.view(owner, root).projects).not.toContainEqual(expired);
  });
});
