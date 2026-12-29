import type { ToolId } from "./types";

/**
 * What a role of 用户管理 lets its users work with: the AI tools named here, and for each the models listed. An
 * empty list is every model the tool has. A tool that is not named cannot be used at all.
 */
export type RoleTools = Partial<Record<ToolId, string[]>>;

/** A role as kept in users.json and as the page lists it. */
export interface Role {
  id: string;
  name: string;
  tools: RoleTools;
}

export const ROLE_TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];

/**
 * The tools whose model MirrorMixCloud sets itself, through the command line it starts. The others pick their model
 * in their own app or settings, out of reach from here, so a role can only allow or refuse them as a whole.
 */
export const MODEL_TOOLS: ToolId[] = ["claude", "codex"];

/** What 角色 offers to tick for Claude Code: the names its `/model` takes. Any other id can be typed in. */
export const CLAUDE_ROLE_MODELS = ["claude-fable-5-2", "claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "sonnet", "haiku"];

/**
 * Whether a role's list for one tool lets `model` through. A bare family name in the list ("sonnet") covers every
 * model of that family; a full id covers only itself, so "opus" is not let through by "claude-opus-5-6".
 */
export function modelAllowed(allowed: string[] | undefined, model: string): boolean {
  if (!allowed?.length) return true;
  const asked = model.trim().toLowerCase().replace(/\[1m\]$/, "");
  return allowed.some((item) => {
    const entry = item.toLowerCase();
    return entry === asked || (!/\d/.test(entry) && asked.split("-").includes(entry));
  });
}
