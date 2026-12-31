import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bodyOf, groupState, keptOnly } from "../client/src/SkillManager";
import { memberRefused } from "../src/server/app";
import { PLUGIN_IDS } from "../src/settings/toolSettings";
import { createGithubSkills, parseRepo, safePath } from "../src/skills/githubSkills";
import { createSkillManager } from "../src/skills/skillManager";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "mm-skillman-"));
const put = (file: string, body: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};
const md = (name: string, description = "说明") => `---\nname: ${name}\ndescription: ${description}\n---\n正文\n`;
const COMMIT = "a".repeat(40);

/** A GitHub that holds these files, and drops or garbles the first answers it is told to. */
function fakeGithub(files: Record<string, string>, trouble: ("drop" | "garble")[] = [], modes: Record<string, string> = {}) {
  const asked: string[] = [];
  const fake = (async (url: string) => {
    asked.push(url);
    if (url.includes("api.github.com")) {
      if (!url.includes("/repos/o/r/")) return new Response("{}", { status: 404 });
      const tree = Object.entries(files).map(([file, body]) => ({
        path: file,
        type: "blob",
        mode: modes[file] ?? "100644",
        size: Buffer.byteLength(body),
        sha: createHash("sha1").update(`blob ${Buffer.byteLength(body)}\0${body}`).digest("hex"),
      }));
      return new Response(JSON.stringify({ sha: COMMIT, tree }));
    }
    const wrong = trouble.shift();
    if (wrong === "drop") throw new TypeError("fetch failed");
    if (wrong === "garble") return new Response("something else");
    return new Response(files[decodeURIComponent(url.split(COMMIT + "/")[1])]);
  }) as unknown as typeof fetch;
  return { asked, github: createGithubSkills(fake, 0) };
}

function managerWith(github?: ReturnType<typeof createGithubSkills>) {
  const home = tempDir();
  const library = tempDir();
  const bin = tempDir();
  for (const dir of [".claude", ".codex"]) mkdirSync(path.join(home, dir));
  const entry = (id: string) => ({ id, group: "g", zh: id, en: id, repo: "o/r", commit: COMMIT, path: id, license: "MIT" });
  put(path.join(library, "library.json"), JSON.stringify({ groups: [{ id: "g", zh: "组", en: "Group", zhLead: "", enLead: "" }], skills: [entry("plan"), entry("debug"), entry("missing")] }));
  put(path.join(library, "plan", "SKILL.md"), md("plan"));
  put(path.join(library, "plan", "scripts", "run.py"), "print(1)\n");
  put(path.join(library, "debug", "SKILL.md"), md("debug"));
  const manager = createSkillManager({
    home,
    library,
    trash: async (paths) => paths.forEach((item, index) => renameSync(item, path.join(bin, `${readdirSync(bin).length + index}-${path.basename(item)}`))),
    ...(github ? { github } : {}),
  });
  return { home, bin, manager, claude: path.join(home, ".claude", "skills"), codex: path.join(home, ".codex", "skills") };
}
const library = (...ids: string[]) => ({ kind: "library", ids });

describe("the skill library", () => {
  it("installs into the tools chosen and says where each skill is", async () => {
    const { manager, claude, codex } = managerWith();
    expect(manager.overview()).toMatchObject({ tools: ["claude", "codex"], installed: [], library: [{ id: "plan" }, { id: "debug" }] });
    expect(await manager.install({ source: library("plan", "debug"), tools: ["claude"] })).toEqual({ done: ["claude/plan", "claude/debug"], kept: [] });
    await manager.install({ source: library("plan"), tools: ["codex"] });
    expect(readFileSync(path.join(claude, "plan", "scripts", "run.py"), "utf8")).toBe("print(1)\n");
    expect(readdirSync(codex)).toEqual(["plan"]);
    const { library: listed, installed } = manager.overview();
    expect(listed.map((skill) => [skill.state.claude, skill.state.codex])).toEqual([["same", "same"], ["same", "none"]]);
    expect(installed.map((skill) => `${skill.tool}/${skill.name}/${skill.origin}`).sort()).toEqual(["claude/debug/own", "claude/plan/own", "codex/plan/own"]);
  });

  it("keeps a different skill of the same name unless told to replace it, and then it can be restored", async () => {
    const { manager, claude, bin } = managerWith();
    put(path.join(claude, "plan", "SKILL.md"), md("plan", "我自己改的"));
    expect(await manager.install({ source: library("plan", "debug"), tools: ["claude"] })).toEqual({ done: ["claude/debug"], kept: ["claude/plan"] });
    expect(readFileSync(path.join(claude, "plan", "SKILL.md"), "utf8")).toContain("我自己改的");
    expect(manager.overview().library[0].state.claude).toBe("different");
    expect(await manager.install({ source: library("plan"), tools: ["claude"], replace: true })).toEqual({ done: ["claude/plan"], kept: [] });
    expect(manager.overview().library[0].state.claude).toBe("same");
    expect(readFileSync(path.join(bin, "0-plan", "SKILL.md"), "utf8")).toContain("我自己改的");
  });

  it("does not take line endings or left-over caches for a different version", async () => {
    const { manager, claude } = managerWith();
    put(path.join(claude, "plan", "SKILL.md"), md("plan").replace(/\n/g, "\r\n"));
    put(path.join(claude, "plan", "scripts", "run.py"), "print(1)\r\n");
    put(path.join(claude, "plan", "scripts", "__pycache__", "run.pyc"), "x");
    expect(manager.overview().library[0].state.claude).toBe("same");
  });

  it("copies one tool's skill to another, and deletes only the person's own skills", async () => {
    const { manager, claude, codex, bin } = managerWith();
    put(path.join(claude, "mine", "SKILL.md"), md("mine"));
    put(path.join(claude, "synced", "account", "pdf", "SKILL.md"), md("pdf"));
    await manager.install({ source: { kind: "installed", tool: "claude", folder: "mine" }, tools: ["codex"] });
    expect(existsSync(path.join(codex, "mine", "SKILL.md"))).toBe(true);
    await manager.remove("claude", "mine");
    expect(readdirSync(bin)).toEqual(["0-mine"]);
    expect(manager.overview().installed.map((skill) => skill.name)).toEqual(["anthropic-skills:pdf", "mine"]);
    for (const folder of ["synced", "..", "../skills", "synced/account/pdf", ".system", "", 3]) await expect(manager.remove("claude", folder)).rejects.toThrow();
    await expect(manager.remove("deepseek", "mine")).rejects.toThrow("bad_request");
  });

  it("reads a skill's text, of the library and of a tool", async () => {
    const { manager, claude } = managerWith();
    put(path.join(claude, "mine", "SKILL.md"), md("mine"));
    expect(manager.content({ library: "plan" })).toEqual({ text: md("plan"), files: ["SKILL.md", "scripts/run.py"] });
    expect(bodyOf(manager.content({ tool: "claude", name: "mine" }).text)).toBe("正文");
    expect(() => manager.content({ library: "../plan" })).toThrow("skill_not_found");
  });
});

describe("skills from GitHub", () => {
  it("understands a name, an address, and a link to a folder or its SKILL.md", () => {
    expect(parseRepo(" obra/superpowers ")).toEqual({ repo: "obra/superpowers", ref: "HEAD", dir: "" });
    expect(parseRepo("https://github.com/obra/superpowers.git")).toMatchObject({ repo: "obra/superpowers" });
    expect(parseRepo("https://github.com/a/b/tree/main/skills/x%20y/?tab=readme")).toEqual({ repo: "a/b", ref: "main", dir: "skills/x y" });
    expect(parseRepo("github.com/a/b/blob/main/skills/x/SKILL.md")).toMatchObject({ dir: "skills/x" });
    for (const bad of ["", "abc", "https://evil.com/a/b", "a/..", "a/b/issues/3"]) expect(() => parseRepo(bad)).toThrow("bad_repo");
  });

  it("finds the skills, then installs the ones picked even over a poor connection", async () => {
    const files = { "README.md": "x", "skills/one/SKILL.md": md("one", "第一个"), "skills/one/run.sh": "echo 1\n", "skills/two/SKILL.md": md("two"), "skills/one/link": "../two" };
    const { github, asked } = fakeGithub(files, ["drop", "garble"], { "skills/one/link": "120000" });
    const { manager, claude } = managerWith(github);
    const found = await manager.find("o/r");
    expect(found).toMatchObject({ repo: "o/r", commit: COMMIT, skills: [{ path: "skills/one", folder: "one", description: "第一个", files: 2, scripts: 1 }, { folder: "two" }] });
    expect(asked.some((url) => url.includes("jsdelivr"))).toBe(true);
    expect(await manager.install({ source: { kind: "repo", repo: "o/r", commit: COMMIT, paths: ["skills/one"] }, tools: ["claude"] })).toEqual({ done: ["claude/one"], kept: [] });
    expect(readdirSync(path.join(claude, "one")).sort()).toEqual(["SKILL.md", "run.sh"]);
    expect(readdirSync(claude)).toEqual(["one"]);
  });

  it("names a repository that is one skill after itself", async () => {
    const { github } = fakeGithub({ "SKILL.md": md("whole"), ".gitignore": "x", "docs/a.md": "a" });
    expect((await managerWith(github).manager.find("o/r")).skills).toMatchObject([{ path: "", folder: "r", files: 2 }]);
  });

  it("installs nothing when a file never arrives as GitHub lists it", async () => {
    const { github } = fakeGithub({ "a/SKILL.md": md("a") }, Array(20).fill("garble"));
    const { manager, claude } = managerWith(github);
    await expect(manager.install({ source: { kind: "repo", repo: "o/r", commit: COMMIT, paths: ["a"] }, tools: ["claude"] })).rejects.toThrow("github_unreachable");
    expect(existsSync(claude)).toBe(false);
  });

  it("refuses paths that would leave the skill's folder or mean something else on Windows", async () => {
    for (const bad of ["../x", "a/../../x", "a\\b", "C:x", "a//b", "nul", "con.txt", "x.", ".git/hooks/x"]) expect(safePath(bad)).toBe(false);
    expect(safePath("scripts/run it.py")).toBe(true);
    const { github } = fakeGithub({ "a/SKILL.md": md("a"), "a/../../evil.txt": "x" });
    const { manager, claude } = managerWith(github);
    await expect(manager.install({ source: { kind: "repo", repo: "o/r", commit: COMMIT, paths: ["a"] }, tools: ["claude"] })).rejects.toThrow("skill_bad_path");
    expect(existsSync(claude)).toBe(false);
  });
});

describe("the Skill 管理 page", () => {
  it("is offered by the market and kept from users of 用户管理", async () => {
    // The terminal add-on the SSH plugin brings in looks for a browser's `self` as it loads.
    Object.assign(globalThis, { self: globalThis });
    const { PLUGINS } = await import("../client/src/Plugins");
    expect(PLUGINS.map((plugin) => plugin.id).sort()).toEqual([...PLUGIN_IDS].sort());
    expect(memberRefused("GET", "/api/skills")).toBe(403);
    expect(memberRefused("POST", "/api/skills/install")).toBe(403);
  });

  it("offers a whole group until nothing is missing, and replaces only what was kept", () => {
    const skill = (claude: "none" | "same" | "different") => ({ state: { claude, codex: "none", cursor: "none", antigravity: "none" } as const });
    expect(groupState([skill("same"), skill("none"), skill("different")], "claude")).toBe("none");
    expect(groupState([skill("same"), skill("different")], "claude")).toBe("different");
    expect(groupState([skill("same")], "claude")).toBe("same");
    expect(keptOnly({ kind: "library", ids: ["a", "b"] }, ["claude/b"])).toEqual({ kind: "library", ids: ["b"] });
    expect(keptOnly({ kind: "repo", repo: "o/r", commit: COMMIT, paths: ["", "x/a"] }, ["claude/r"])).toMatchObject({ paths: [""] });
  });
});

describe("skills-library/", () => {
  const root = path.resolve(__dirname, "..", "skills-library");
  const { groups, skills } = JSON.parse(readFileSync(path.join(root, "library.json"), "utf8")) as { groups: { id: string }[]; skills: { id: string; group: string; commit: string; license: string }[] };

  it("has every listed skill with a licence that allows passing it on, and nothing unlisted", () => {
    expect(readdirSync(root).filter((name) => name !== "library.json").sort()).toEqual(skills.map((skill) => skill.id).sort());
    for (const skill of skills) {
      const files = readdirSync(path.join(root, skill.id));
      expect(files, skill.id).toContain("SKILL.md");
      expect(files.some((name) => /^LICENSE/.test(name)), `${skill.id} licence`).toBe(true);
      expect(["MIT", "Apache-2.0"]).toContain(skill.license);
      expect(skill.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(groups.some((group) => group.id === skill.group)).toBe(true);
    }
  });
});
