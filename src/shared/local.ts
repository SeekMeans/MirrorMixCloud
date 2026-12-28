export interface LocalSettings {
  enabled: boolean;
  mode: "persistent" | "temporary" | "ondemand" | "remote";
  auto: boolean;
  exclude: string[];
  hours: number;
}

export function usesCopy(mode: LocalSettings["mode"]) {
  return mode === "persistent" || mode === "temporary";
}

export interface LocalProject {
  id: string;
  name: string;
  path: string;
  mode: LocalSettings["mode"];
  devices?: SyncDevice[];
  syncDevice?: string | null;
  /** A fresh generation requires approval on the paired PC. Null keeps a paused copy. */
  mirror?: string | null;
  /**
   * Folders of this project left out of sync, as paths from its root (`docs`, `assets/raw`). The page lists the
   * project's top-level folders with a switch each; the account's own rules (`LocalSettings.exclude`) apply on top.
   */
  exclude?: string[];
  /** Files synced although they are over MAX_FILE_BYTES, by exact path: the ones 强制同步 was pressed for. */
  forced?: string[];
}

/** A file over MAX_FILE_BYTES that a listing came across, for the page to name with its size. */
export interface LargeFile {
  path: string;
  size: number;
}

export interface FileTransfer {
  phase: "upload" | "download";
  total: number;
  uploaded: number;
  downloaded: number;
  /** Bytes of file content moved so far in this pass, shown beside the file count. */
  bytes?: number;
}

export interface SyncDevice {
  id: string;
  name: string;
  phase?: "offline" | "permission" | "ready" | "pending" | "syncing" | "error" | "conflict";
  last?: number;
  transfer?: FileTransfer;
  /** What the computer's last scan found in sync: how many files and how many bytes. Shown on the sync bar. */
  files?: number;
  size?: number;
  /**
   * How many files its last check found different between its folder and MMC's copy. The list shows the 同步
   * button and the sync bar only when this is above zero; absent until the computer has checked once.
   */
  differs?: number;
}

export interface LocalView {
  owner: string;
  settings: LocalSettings;
  projects: LocalProject[];
  agentProjects?: string[];
  thisDevice?: string;
}

/**
 * The most one file may hold to be synced without being asked for. There is no cap on how many files a project has
 * or on their total size; a big project only takes longer.
 */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The most a file somebody chose to sync anyway (`LocalProject.forced`) may hold. Browsers hash and write a file from
 * memory, so there has to be an end to it.
 */
export const MAX_FORCED_BYTES = 512 * 1024 * 1024;

/**
 * A file larger than this travels in pieces of this size: base64 in one request, and requests are capped at 12 MiB
 * (here and at the reverse proxy).
 */
export const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * The limit of pages and Windows clients from before files travelled in pieces, which do not send `X-Local-Chunks`.
 * They end the whole pass on a file they cannot take, so what is over their limit is listed to them as LARGE.
 */
export const LEGACY_FILE_BYTES = 8 * 1024 * 1024;

/**
 * What a listing gives in place of a hash for a file over MAX_FILE_BYTES that nobody forced. Such a file is left alone on
 * both sides and counted as skipped. It must still be listed: a path missing from a listing means the file was deleted.
 */
export const LARGE = "large";

// Use the same relative paths on both sides, including Windows device and stream restrictions.
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:lpt|com)[0-9¹²³]) *(?:\.|$)|~[0-9]+(?:\.|$)/i;

export function validPath(file: string): boolean {
  if (typeof file !== "string" || file.length > 1024 || /[\\:*?"<>|\x00-\x1f\ud800-\udfff]/u.test(file)) return false;
  const parts = file.split("/");
  return parts.length <= 64 && parts.every((part) => part.length > 0 && part.length <= 255 && !/[. ]$/.test(part) && !reserved.test(part));
}

const blocked = new Set([
  ".git", ".hg", ".svn", ".claude", ".codex", ".cursor", ".mcp.json", ".mirrormix", ".mirrormixcloud",
  "mirrormix.config.json", ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".netrc", "_netrc",
  ".npmrc", ".pypirc", ".git-credentials", ".gitconfig", "credentials.json", "secrets.json", "auth.json",
  "node_modules", ".venv", "__pycache__", ".cache", ".next", "dist", "build", "coverage",
]);

/** Additional rules match a path from the root, a name at any depth, or a suffix such as *.log. */
export function excluded(file: string, exclude: string[]): boolean {
  const lower = file.toLowerCase();
  const parts = lower.split("/");
  if (parts.some((part) => blocked.has(part) || part.startsWith(".env") || part.startsWith(".mirrormix-") ||
    /^id_(rsa|dsa|ecdsa|ed25519)|\.(key|pem|pfx|p12|jks|keystore)$/.test(part))) return true;
  return exclude.some((rule) => {
    const plain = rule.trim().replace(/\\/g, "/");
    // A leading slash ties a single name to the project's root (`/docs` is the top-level docs only), which is how
    // a project's own excluded folders are written. Without it a bare name matches at any depth, as before.
    const rooted = plain.startsWith("/");
    const pattern = plain.replace(/^\.?\//, "").replace(/\/+$/, "").toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith("*")) return parts.some((part) => part.endsWith(pattern.slice(1)));
    return rooted || pattern.includes("/") ? lower === pattern || lower.startsWith(pattern + "/") : parts.includes(pattern);
  });
}

/**
 * A listing as one text, the same on both sides, so that each can hash its own and two hashes say whether the
 * folders hold the same files without either listing travelling. Paths are sorted by code unit; no valid path
 * holds a tab or a newline.
 */
export function manifestText(manifest: Record<string, string>): string {
  return Object.keys(manifest).sort().map((file) => file + "\t" + manifest[file] + "\n").join("");
}

/** The rules in force for one project: the account's, then the project's own folders tied to its root. */
export function projectRules(account: string[], project?: string[]): string[] {
  return project?.length ? [...account, ...project.map((folder) => "/" + folder)] : account;
}

/** Whether `name` at the project's root is left out by the built-in list (`.git`, `node_modules`, secrets). */
export function alwaysExcluded(name: string): boolean {
  return excluded(name, []);
}
