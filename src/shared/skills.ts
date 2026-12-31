import type { ToolId } from "./types";

/** The tools whose own skill folder the Skill 管理 plugin installs into. DeepSeek Harness has none. */
export const SKILL_TOOLS = ["claude", "codex", "cursor", "antigravity"] as const satisfies readonly ToolId[];
export type SkillTool = (typeof SKILL_TOOLS)[number];

/** Where a skill comes from. Only "own" ones, in the tool's own skill folder, can be deleted here. */
export type SkillOrigin = "own" | "plugin" | "account" | "builtin";

export interface InstalledSkill {
  tool: SkillTool;
  /** As the tool names it; `plugin:skill` for a plugin's. */
  name: string;
  description: string;
  origin: SkillOrigin;
  /** Its folder's name inside the tool's skill folder: what 删除 and 装到… refer to it by. */
  folder: string;
  /** Its folder, absolute, for the page to show. */
  path: string;
}

/** A library skill in one tool: not there, there as shipped here, or there with other contents. */
export type LibraryState = "none" | "same" | "different";

export interface LibrarySkill {
  id: string;
  /** Which group it is listed in. */
  group: string;
  zh: string;
  en: string;
  /** `owner/repo` on GitHub, the commit it was taken at and its folder there. */
  repo: string;
  commit: string;
  path: string;
  license: string;
  state: Record<SkillTool, LibraryState>;
}

export interface SkillGroup {
  id: string;
  zh: string;
  en: string;
  /** What the group is for, one line. */
  zhLead: string;
  enLead: string;
}

export interface SkillOverview {
  /** The tools that are on this computer. */
  tools: SkillTool[];
  installed: InstalledSkill[];
  groups: SkillGroup[];
  library: LibrarySkill[];
}

/** A skill found in a GitHub repository, before anything is installed. */
export interface RepoSkill {
  path: string;
  /** The folder it would be installed as. */
  folder: string;
  description: string;
  files: number;
  bytes: number;
  /** Files that are programs (.py, .sh, .js…): the person should know before trusting them. */
  scripts: number;
}

export interface SkillRepo {
  repo: string;
  commit: string;
  skills: RepoSkill[];
}

export type SkillSource =
  | { kind: "library"; ids: string[] }
  | { kind: "installed"; tool: SkillTool; folder: string }
  | { kind: "repo"; repo: string; commit: string; paths: string[] };

export interface SkillInstallResult {
  /** `tool/folder` of each one put in place. */
  done: string[];
  /** Left alone: a different skill of that name is there and replacing was not asked for. */
  kept: string[];
}
