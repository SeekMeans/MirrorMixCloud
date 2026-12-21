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
}

export interface FileTransfer {
  phase: "upload" | "download";
  total: number;
  uploaded: number;
  downloaded: number;
}

export interface SyncDevice {
  id: string;
  name: string;
  phase?: "offline" | "permission" | "ready" | "pending" | "syncing" | "error" | "conflict";
  last?: number;
  transfer?: FileTransfer;
}

export interface LocalView {
  owner: string;
  settings: LocalSettings;
  projects: LocalProject[];
  agentProjects?: string[];
  thisDevice?: string;
}

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 5000;
export const MAX_PROJECT_BYTES = 256 * 1024 * 1024;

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
    const pattern = rule.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "").toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith("*")) return parts.some((part) => part.endsWith(pattern.slice(1)));
    return pattern.includes("/") ? lower === pattern || lower.startsWith(pattern + "/") : parts.includes(pattern);
  });
}
