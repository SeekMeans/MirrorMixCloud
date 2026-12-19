import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * 用户管理 for Codex: what .claude/settings.json does for Claude Code.
 *
 * Codex has two ways to fence a session in, and they do not mix:
 * - permission profiles (`default_permissions` + `[permissions.<name>]`): can deny reading a folder too;
 * - the older `sandbox_mode = "workspace-write"`: writes only in the writable roots, reads anywhere.
 * When `sandbox_mode` is in any config file Codex loads, it uses the older one and ignores the profiles. So the
 * launch arguments are chosen by what ~/.codex/config.toml says, and the project file below only takes effect for a
 * trusted project on a machine whose config leaves `sandbox_mode` out.
 */
export const CODEX_PROFILE = "mirrormix-user";
const MARKER = "# Managed by MirrorMixCloud (用户管理).";

/** A TOML basic string: JSON's escaping is valid TOML. */
const toml = (value: string) => JSON.stringify(value);

/** Codex falls back to the older sandbox settings while any loaded config sets sandbox_mode. */
export function usesLegacySandbox(configText: string): boolean {
  return /^\s*sandbox_mode\s*=/m.test(configText);
}

export function readCodexConfig(codexHome: string): string {
  try {
    return readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return "";
  }
}

/**
 * `-c` overrides for a Codex started in a user's folder. Codex never asks to step outside the fence
 * (approval_policy "never"): an approval card would let the user wave it through.
 */
export function codexGuardArgs(ownFolder: string, otherFolders: string[], legacy: boolean): string[] {
  const set = (key: string, value: string) => ["-c", `${key}=${value}`];
  if (legacy) {
    return [
      ...set("sandbox_mode", toml("workspace-write")),
      ...set("approval_policy", toml("never")),
      // The whole user folder, not only the session's project inside it.
      ...set("sandbox_workspace_write.writable_roots", `[${toml(ownFolder)}]`),
    ];
  }
  const deny = [...otherFolders.map((folder) => `${toml(folder)} = "deny"`), `${toml("~/.mirrormixcloud")} = "deny"`, `${toml("~/.mirrormix")} = "deny"`];
  return [
    ...set("default_permissions", toml(CODEX_PROFILE)),
    ...set(`permissions.${CODEX_PROFILE}.extends`, toml(":workspace")),
    ...set(`permissions.${CODEX_PROFILE}.workspace_roots`, `{ ${toml(ownFolder)} = true }`),
    ...set(`permissions.${CODEX_PROFILE}.filesystem`, `{ ${deny.join(", ")} }`),
    ...set("approval_policy", toml("never")),
  ];
}

/** <folder>/.codex/config.toml: the same profile, for Codex started there by anything other than MirrorMixCloud. */
export function codexProjectConfig(ownFolder: string, otherFolders: string[]): string {
  return [
    MARKER,
    "# Rewritten whenever users are added or removed. Remove this first line to keep your own version instead.",
    "# Only used for a trusted project, and only while ~/.codex/config.toml does not set sandbox_mode.",
    `default_permissions = ${toml(CODEX_PROFILE)}`,
    `approval_policy = "never"`,
    "",
    `[permissions.${CODEX_PROFILE}]`,
    `extends = ":workspace"`,
    "",
    `[permissions.${CODEX_PROFILE}.workspace_roots]`,
    `${toml(ownFolder)} = true`,
    "",
    `[permissions.${CODEX_PROFILE}.filesystem]`,
    ...otherFolders.map((folder) => `${toml(folder)} = "deny"`),
    `${toml("~/.mirrormixcloud")} = "deny"`,
    `${toml("~/.mirrormix")} = "deny"`,
    "",
  ].join("\n");
}

/** Writes the project file unless someone keeps their own there (no marker line). True when written. */
export function writeCodexGuard(folder: string, ownFolder: string, otherFolders: string[]): boolean {
  const dir = path.join(folder, ".codex");
  const file = path.join(dir, "config.toml");
  try {
    if (!readFileSync(file, "utf8").startsWith(MARKER)) return false;
  } catch {
    /* not there yet */
  }
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, codexProjectConfig(ownFolder, otherFolders), { flag: "wx" });
  renameSync(temp, file);
  return true;
}
