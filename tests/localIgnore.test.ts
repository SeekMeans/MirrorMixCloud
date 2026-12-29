import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitRules, type FolderHandle } from "../client/src/localSync";
import { LocalStore } from "../src/local/store";
import { excluded, ignoreRules, projectRules, validIgnore } from "../src/shared/local";

const rules = (text: string, base = "") => ignoreRules(base, text);

describe(".gitignore rules in sync", () => {
  it("reads a .gitignore the way git does", () => {
    const set = rules("# build output\nout/\n*.log\n!keep.log\n/top.txt\ndocs/*.pdf\n**/tmp\nlogs/**\nfoo[0-9].txt\n\n");
    expect(set).toHaveLength(8);
    const out = (file: string, folder = false) => excluded(file, set, folder);
    expect(out("out/a.js")).toBe(true);
    expect(out("src/out/a.js")).toBe(true);
    // A rule with a trailing slash names folders: a file called `out` stays, the folder itself is left out.
    expect(out("out")).toBe(false);
    expect(out("out", true)).toBe(true);
    expect(out("a.log")).toBe(true);
    expect(out("deep/er/b.LOG")).toBe(true);
    expect(out("keep.log")).toBe(false);
    expect(out("top.txt")).toBe(true);
    expect(out("sub/top.txt")).toBe(false);
    expect(out("docs/a.pdf")).toBe(true);
    expect(out("docs/sub/a.pdf")).toBe(false);
    expect(out("other/docs/a.pdf")).toBe(false);
    expect(out("a/b/tmp/x")).toBe(true);
    expect(out("logs/2026/a.txt")).toBe(true);
    expect(out("foo7.txt")).toBe(true);
    expect(out("foox.txt")).toBe(false);
    expect(out("src/main.ts")).toBe(false);
  });

  it("keeps a nested .gitignore to its own folder and cannot take back what a folder above left out", () => {
    const set = [...rules("cache/\n*.tmp\n"), ...rules("*.gen.ts\n!important.tmp\n/local.json\n", "packages/app")];
    expect(excluded("packages/app/a.gen.ts", set)).toBe(true);
    expect(excluded("packages/lib/a.gen.ts", set)).toBe(false);
    expect(excluded("packages/app/local.json", set)).toBe(true);
    expect(excluded("packages/app/sub/local.json", set)).toBe(false);
    expect(excluded("packages/app/important.tmp", set)).toBe(false);
    expect(excluded("packages/lib/important.tmp", set)).toBe(true);
    expect(excluded("cache/important.tmp", set)).toBe(true);
  });

  it("travels with the plain rules without being taken for one, and is checked before MMC keeps it", () => {
    const set = projectRules(["*.bak"], ["raw"], rules("out/\n"));
    expect(excluded("gitignore", set)).toBe(false);
    expect(excluded("a.bak", set)).toBe(true);
    expect(excluded("raw/a.txt", set)).toBe(true);
    expect(excluded("out/a.txt", set)).toBe(true);
    expect(projectRules(["*.bak"], ["raw"])).toEqual(["*.bak", "/raw"]);
    expect(validIgnore(rules("out/\n*.log", "a/b"))).toBe(true);
    expect(validIgnore(["out/"])).toBe(false);
    expect(validIgnore(["gitignore\t../x\tout/"])).toBe(false);
    expect(validIgnore(["gitignore\t\tout/\textra"])).toBe(false);
  });
});

describe("MMC's copy under .gitignore rules", () => {
  const owner = "alice:1";
  let base: string;
  let root: string;
  let store: LocalStore;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "mirror-ignore-"));
    root = path.join(base, "alice");
    store = new LocalStore(path.join(base, "data"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("lists and accepts only what the rules leave in, and keeps what is already there", async () => {
    store.settings(owner, root, { enabled: true, mode: "persistent", hours: 1 });
    const p = store.create(owner, root, "demo");
    mkdirSync(path.join(p.path, "out"));
    writeFileSync(path.join(p.path, "out", "a.js"), "built");
    writeFileSync(path.join(p.path, "main.ts"), "source");
    expect(Object.keys(await store.manifest(owner, root, p.id)).sort()).toEqual(["main.ts", "out/a.js"]);
    const before = await store.digest(owner, root, p.id);
    expect(store.setIgnore(owner, root, p.id, rules("out/\n")).ignore).toEqual(["gitignore\t\tout/"]);
    expect(Object.keys(await store.manifest(owner, root, p.id))).toEqual(["main.ts"]);
    expect((await store.digest(owner, root, p.id)).version).toBe(before.version + 1);
    await expect((async () => store.write(owner, root, p.id, "out/b.js", null, Buffer.from("x").toString("base64")))()).rejects.toThrow("local_bad_path");
    expect(() => store.setIgnore(owner, root, p.id, ["out/"])).toThrow("local_invalid");
    expect(store.setIgnore(owner, root, p.id, []).ignore).toBeUndefined();
    expect(Object.keys(await store.manifest(owner, root, p.id)).sort()).toEqual(["main.ts", "out/a.js"]);
  });
});

/** A folder as the browser hands it over, made of plain objects: strings are files, objects are folders. */
type Tree = { [name: string]: string | Tree };
function handle(tree: Tree): FolderHandle {
  return {
    kind: "directory",
    async getFileHandle(name: string) {
      const item = tree[name];
      if (item === undefined) throw new DOMException("missing", "NotFoundError");
      if (typeof item !== "string") throw new DOMException("folder", "TypeMismatchError");
      return { getFile: async () => ({ size: item.length, text: async () => item }) };
    },
    async *values() {
      for (const [name, item] of Object.entries(tree)) {
        yield typeof item === "string" ? { kind: "file", name } : Object.assign(handle(item), { name });
      }
    },
  } as unknown as FolderHandle;
}

describe("reading .gitignore files from the folder", () => {
  it("collects the root's rules, then each deeper folder's, and stays out of ignored folders", async () => {
    const found = await gitRules(handle({
      ".gitignore": "out/\n# note\n*.log\n",
      out: { ".gitignore": "never-read\n" },
      node_modules: { ".gitignore": "never-read\n" },
      skipped: { ".gitignore": "never-read\n" },
      app: { ".gitignore": "/local.json\n", src: { "a.ts": "" } },
    }), ["/skipped"], new AbortController().signal);
    expect(found).toEqual(["gitignore\t\tout/", "gitignore\t\t*.log", "gitignore\tapp\t/local.json"]);
  });
});

describe("the syncing page and MMC agree on the rules first", () => {
  it("sends changed rules before listing, and a paired client clears them", async () => {
    const { readFileSync } = await import("node:fs");
    const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
    expect(host.indexOf('"/ignore", "POST"')).toBeGreaterThan(0);
    expect(host.indexOf('"/ignore", "POST"')).toBeLessThan(host.indexOf("const files = browserFiles("));
    const routes = readFileSync("src/local/workspaces.ts", "utf8");
    expect(routes).toMatch(/if \(agent && [^\n]*ignore\?\.length\) this\.store\.setIgnore\(owner, root, id, \[\]\)/);
  });
});
