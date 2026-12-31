import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeText, toolSkills } from "../catalog/slashCommands";
import {
  SKILL_TOOLS,
  type InstalledSkill,
  type LibrarySkill,
  type LibraryState,
  type SkillGroup,
  type SkillInstallResult,
  type SkillOrigin,
  type SkillOverview,
  type SkillRepo,
  type SkillTool,
} from "../shared/skills";
import { createGithubSkills } from "./githubSkills";
import { SkillError } from "./skillError";

export interface SkillManager {
  overview(): SkillOverview;
  /** The SKILL.md of an installed skill or of one in the library. */
  content(of: { tool: string; name: string } | { library: string }): { text: string; files: string[] };
  /** Looks through a GitHub repository; installs nothing. */
  find(repo: string): Promise<SkillRepo>;
  /** `replace`: a different skill of the same name goes to the Recycle Bin first. Otherwise it is kept. */
  install(value: unknown): Promise<SkillInstallResult>;
  /** Moves a skill out of the tool's own skill folder, to the Recycle Bin. */
  remove(tool: unknown, folder: unknown): Promise<void>;
}

export interface SkillManagerOptions {
  /** Whose tools these are: ~/.claude, ~/.codex… are looked up below it. */
  home: string;
  /** skills-library/ in the program's folder. */
  library: string;
  trash: (paths: string[]) => Promise<void>;
  github?: ReturnType<typeof createGithubSkills>;
}

/** Each tool's folder, and where in it the person's own skills go. */
const TOOL_DIR: Record<SkillTool, string[]> = { claude: [".claude"], codex: [".codex"], cursor: [".cursor"], antigravity: [".gemini", "antigravity"] };

const isFolderName = (value: unknown): value is string =>
  typeof value === "string" && /^[^<>:"\\/|?*\x00-\x1f]{1,100}$/.test(value) && !value.startsWith(".") && !/[. ]$/.test(value);

function filesIn(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    // What running a skill's scripts leaves behind is not part of it.
    if (entry.name === "__pycache__" || entry.name === "node_modules" || entry.name === ".DS_Store" || entry.name === ".git") return [];
    const relative = prefix + entry.name;
    return entry.isDirectory() ? filesIn(path.join(dir, entry.name), `${relative}/`) : [relative];
  });
}

/** The same skill, whatever line endings git gave its files. The licence we add beside a skill does not count. */
function sameSkill(one: string, other: string): boolean {
  const list = (dir: string) => filesIn(dir).filter((file) => !/^licen[cs]e(\.\w+)?$/i.test(file)).sort();
  const read = (dir: string, file: string) => readFileSync(path.join(dir, file)).toString("latin1").replace(/\r\n/g, "\n");
  try {
    const files = list(one);
    return files.join("\n") === list(other).join("\n") && files.every((file) => read(one, file) === read(other, file));
  } catch {
    return false;
  }
}

export function createSkillManager({ home, library, trash, github = createGithubSkills() }: SkillManagerOptions): SkillManager {
  const toolDir = (tool: SkillTool) => path.join(home, ...TOOL_DIR[tool]);
  const ownDir = (tool: SkillTool) => path.join(toolDir(tool), "skills");
  const asTool = (value: unknown): SkillTool => {
    if (!SKILL_TOOLS.includes(value as SkillTool)) throw new SkillError(400, "bad_request");
    return value as SkillTool;
  };
  const libraryList = (): { groups: SkillGroup[]; skills: Omit<LibrarySkill, "state">[] } => {
    try {
      const { groups, skills } = JSON.parse(readFileSync(path.join(library, "library.json"), "utf8")) as { groups: SkillGroup[]; skills: Omit<LibrarySkill, "state">[] };
      // One whose files did not come along with the program cannot be installed, so it is not offered.
      return { groups, skills: skills.filter((skill) => existsSync(path.join(library, skill.id, "SKILL.md"))) };
    } catch {
      return { groups: [], skills: [] };
    }
  };

  const installedIn = (tool: SkillTool): (InstalledSkill & { file: string })[] =>
    toolSkills(tool, "", home).map(({ name, description, file }) => {
      const dir = path.dirname(file);
      const own = path.dirname(dir) === ownDir(tool);
      const origin: SkillOrigin = own ? "own" : name.startsWith("anthropic-skills:") ? "account" : name.includes(":") ? "plugin" : "builtin";
      return { tool, name, description, origin, folder: path.basename(dir), path: dir, file };
    });

  const stateOf = (tool: SkillTool, id: string): LibraryState => {
    const there = path.join(ownDir(tool), id);
    if (!existsSync(there)) return "none";
    return sameSkill(path.join(library, id), there) ? "same" : "different";
  };

  const overview = (): SkillOverview => {
    const { groups, skills } = libraryList();
    return {
      tools: SKILL_TOOLS.filter((tool) => existsSync(toolDir(tool))),
      installed: SKILL_TOOLS.flatMap((tool) => installedIn(tool).map(({ file: _file, ...skill }) => skill)),
      groups,
      library: skills.map((skill) => ({ ...skill, state: Object.fromEntries(SKILL_TOOLS.map((tool) => [tool, stateOf(tool, skill.id)])) as LibrarySkill["state"] })),
    };
  };

  const content: SkillManager["content"] = (of) => {
    let dir: string | undefined;
    if ("library" in of) dir = libraryList().skills.some((skill) => skill.id === of.library) ? path.join(library, of.library) : undefined;
    else dir = installedIn(asTool(of.tool)).find((skill) => skill.name === of.name)?.path;
    if (!dir) throw new SkillError(404, "skill_not_found");
    try {
      return { text: readFileSync(path.join(dir, "SKILL.md"), "utf8").replace(/^﻿/, "").slice(0, 300_000), files: filesIn(dir).sort().slice(0, 500) };
    } catch {
      throw new SkillError(404, "skill_not_found");
    }
  };

  /** Takes away what is at `target`. A link (some keep one skill folder for all tools) only loses the link. */
  const clear = async (target: string) => {
    if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
    else await trash([target]);
  };

  /** Copied beside its place and then renamed, so a tool never sees half a skill. */
  const put = async (from: string, tool: SkillTool, folder: string, replace: boolean): Promise<boolean> => {
    const target = path.join(ownDir(tool), folder);
    const there = Boolean(lstatSync(target, { throwIfNoEntry: false }));
    if (there && sameSkill(from, target)) return true;
    if (there && !replace) return false;
    mkdirSync(ownDir(tool), { recursive: true });
    const staged = path.join(ownDir(tool), `.mmc-${randomUUID().slice(0, 8)}`);
    try {
      cpSync(from, staged, { recursive: true, dereference: true });
      if (there) await clear(target);
      renameSync(staged, target);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
    return true;
  };

  const install: SkillManager["install"] = async (value) => {
    const raw = (value ?? {}) as { source?: Record<string, unknown>; tools?: unknown; replace?: unknown };
    const source = raw.source ?? {};
    const tools = Array.isArray(raw.tools) ? [...new Set(raw.tools.map(asTool))] : [];
    const strings = (list: unknown) => (Array.isArray(list) ? [...new Set(list.filter((item): item is string => typeof item === "string"))].slice(0, 50) : []);
    if (!tools.length) throw new SkillError(400, "bad_request");
    let temp = "";
    try {
      let from: { folder: string; dir: string }[];
      if (source.kind === "library") {
        const known = libraryList().skills;
        from = strings(source.ids).map((id) => {
          if (!known.some((skill) => skill.id === id)) throw new SkillError(404, "skill_not_found");
          return { folder: id, dir: path.join(library, id) };
        });
      } else if (source.kind === "installed") {
        const skill = installedIn(asTool(source.tool)).find((item) => item.origin === "own" && item.folder === source.folder);
        if (!skill) throw new SkillError(404, "skill_not_found");
        from = [{ folder: skill.folder, dir: skill.path }];
      } else if (source.kind === "repo") {
        temp = mkdtempSync(path.join(os.tmpdir(), "mmc-skill-"));
        from = await github.download(String(source.repo ?? ""), String(source.commit ?? ""), strings(source.paths), temp);
        if (from.some((item) => !isFolderName(item.folder))) throw new SkillError(400, "skill_bad_path");
      } else throw new SkillError(400, "bad_request");
      if (!from.length) throw new SkillError(400, "bad_request");
      const result: SkillInstallResult = { done: [], kept: [] };
      for (const tool of tools) {
        for (const { folder, dir } of from) ((await put(dir, tool, folder, raw.replace === true)) ? result.done : result.kept).push(`${tool}/${folder}`);
      }
      return result;
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  };

  const remove: SkillManager["remove"] = async (toolValue, folder) => {
    const tool = asTool(toolValue);
    if (!isFolderName(folder)) throw new SkillError(400, "bad_request");
    const target = path.join(ownDir(tool), folder);
    // Only a skill: other things people keep in that folder (Claude Code's synced ones, for one) are not ours to move.
    if (!existsSync(path.join(target, "SKILL.md"))) throw new SkillError(404, "skill_not_found");
    await clear(target);
  };

  return { overview, content, find: (repo) => github.find(repo, describeText), install, remove };
}
