import { cpSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { serverMode } from "./serverConfig";

/**
 * MirrorMixCloud keeps its own state in ~/.mirrormixcloud. It used to share ~/.mirrormix with the older MirrorMix,
 * and when both ran on one PC each rewrote the other's files (remote.json lost 用户管理's addresses that way).
 */
export const DATA_DIR_NAME = ".mirrormixcloud";
/** The folder the older MirrorMix still uses; read once, to carry this PC's state over. */
export const LEGACY_DATA_DIR_NAME = ".mirrormix";

/** Resolve per process so a terminal started by dev can launch production without inheriting dev's folder. */
export function dataDir(home = os.homedir(), env: NodeJS.ProcessEnv = process.env, mode = serverMode): string {
  if (env.AIMISS_DATA_DIR) return env.AIMISS_DATA_DIR;
  const base = path.join(home, DATA_DIR_NAME);
  return mode === "dev" ? path.join(base, "dev") : base;
}

/** A file or folder inside the data folder. */
export const dataPath = (...parts: string[]) => path.join(dataDir(), ...parts);

/**
 * The first start after the split: copies ~/.mirrormix into the new folder so users, sign-ins, settings and the
 * address carry over. Only when the new folder does not exist yet; from then on the two never touch each other.
 * frpc's short-lived run files hold a token and belong to the run that wrote them, so they stay behind.
 */
export function migrateDataDir(target: string, legacy: string): boolean {
  if (existsSync(target) || !existsSync(legacy)) return false;
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(legacy, target, {
    recursive: true,
    filter: (source) => !/^frpc(-run-.+)?\.toml$/i.test(path.basename(source)),
  });
  return true;
}
