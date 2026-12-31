export interface LocalSettings {
  enabled: boolean;
  mode: "persistent" | "temporary" | "ondemand" | "remote";
  auto: boolean;
  /**
   * The account-wide exclusion rules of before 2026-12-30. The page no longer edits them: rules belong to each
   * project (`LocalProject.rules`). They still stand for a project that has never saved rules of its own, and
   * are what the page proposes for a new project.
   */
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
   * project's top-level folders with a switch each; the project's own rules (`rules`) apply on top.
   */
  exclude?: string[];
  /**
   * The project's own exclusion rules, as typed (`*.log`, `tmp`, `data/private`): asked for when the project is
   * added and changed with the edit button on its card. A project from before rules were per project (2026-12-30)
   * shows the account's old list (`LocalSettings.exclude`) here until its own is saved.
   */
  rules?: string[];
  /**
   * The rules of the folder's own `.gitignore` files, as `ignoreRules` writes them. The computer that syncs the
   * project reads them from its folder before each pass and sends them here, so MMC's listing leaves out the same
   * files; the page says how many there are. Absent for a project a Windows client syncs.
   */
  ignore?: string[];
  /** The computer the project was created on: what ties an on-demand or remote project, which lists no devices, to it. */
  machine?: string;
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

/**
 * One of the account's computers (执行机): a browser that was added by hand or has linked a folder. 基本配置 lists
 * them with name, mode and whether the page is open there now.
 */
export interface LocalMachine {
  id: string;
  name: string;
  /** The mode a project created on this computer gets. */
  mode: LocalSettings["mode"];
  /** Its page reported within the last 75 seconds. */
  online: boolean;
  /** Projects that go with it when it is removed: the ones no other computer is linked to. The dialog names them. */
  removes: string[];
  /** Projects other computers are linked to as well: removing it only unlinks it from these. */
  unlinks: string[];
}

export interface LocalView {
  owner: string;
  /** For a browser that is one of the account's computers, `mode` is that computer's own. */
  settings: LocalSettings;
  projects: LocalProject[];
  machines?: LocalMachine[];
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

/**
 * How a line of a `.gitignore` travels among the other rules: this mark, the folder the file sits in (empty for the
 * project's root), a tab, and the line as written. No path holds a tab, so no plain rule can be taken for one.
 */
const GIT = "gitignore\t";

/** The rules in one `.gitignore`, in the file's order. `base` is its folder as a path from the root, "" for the root. */
export function ignoreRules(base: string, text: string): string[] {
  const rules: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    // Trailing spaces do not count in git, and a line that is blank or starts with # is not a rule.
    const line = raw.replace(/[ \t]+$/, "");
    if (!line || line.startsWith("#") || line.includes("\t") || line.length > 1024) continue;
    rules.push(GIT + base + "\t" + line);
  }
  return rules;
}

/** Whether `rules` is what `ignoreRules` writes and nothing else: what MMC accepts from the syncing computer. */
export function validIgnore(rules: unknown): rules is string[] {
  return Array.isArray(rules) && rules.length <= 2000 && rules.every((rule) => {
    if (typeof rule !== "string" || !rule.startsWith(GIT) || rule.length > 2200 || /[\r\n\x00]/.test(rule)) return false;
    const [base, line, ...rest] = rule.slice(GIT.length).split("\t");
    return rest.length === 0 && !!line && (base === "" || validPath(base));
  });
}

interface GitRule {
  base: string;
  negate: boolean;
  /** Written with a trailing slash: matches folders only. */
  folder: boolean;
  test: RegExp;
}

/** One `.gitignore` line as a test on a path relative to the file's folder, or null for a line git would not use. */
function gitRule(rule: string): GitRule | null {
  const tab = rule.indexOf("\t", GIT.length);
  if (tab < 0) return null;
  const base = rule.slice(GIT.length, tab).toLowerCase();
  let line = rule.slice(tab + 1);
  const negate = line.startsWith("!");
  if (negate) line = line.slice(1);
  const folder = line.endsWith("/");
  line = line.replace(/\/+$/, "");
  // A slash at the start or in the middle ties the pattern to the file's own folder; without one it matches a
  // name at any depth below it.
  const anchored = line.includes("/");
  line = line.replace(/^\//, "");
  if (!line) return null;
  let out = "";
  for (let i = 0; i < line.length;) {
    const char = line[i];
    if (char === "*" && line[i + 1] === "*" && (i === 0 || line[i - 1] === "/") && (line[i + 2] === "/" || i + 2 === line.length)) {
      // `**/` is any number of folders, none included; a closing `/**` is everything inside.
      out += line[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += line[i + 2] === "/" ? 3 : 2;
    } else if (char === "*") {
      while (line[i] === "*") i++;
      out += "[^/]*";
    } else if (char === "?") {
      out += "[^/]";
      i++;
    } else if (char === "[") {
      const end = line.indexOf("]", i + 2);
      if (end < 0) {
        out += "\\[";
        i++;
      } else {
        const inner = line.slice(i + 1, end).replace(/\\/g, "\\\\").replace(/^!/, "^");
        out += "[" + inner + "]";
        i = end + 1;
      }
    } else if (char === "\\" && i + 1 < line.length) {
      out += line[i + 1].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i += 2;
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i++;
    }
  }
  try {
    return { base, negate, folder, test: new RegExp("^" + (anchored ? "" : "(?:.*/)?") + out + "$", "i") };
  } catch {
    return null;
  }
}

// A listing asks about every file with the same array of rules, so the parsed rules and the verdict on each folder
// are kept per array: a file then costs one look at its folder and one run over the rules for its own name.
const gitSets = new WeakMap<string[], { rules: GitRule[]; folders: Map<string, boolean> }>();

function gitIgnored(lower: string, exclude: string[], folder: boolean): boolean {
  let set = gitSets.get(exclude);
  if (!set) {
    const rules = exclude.filter((rule) => rule.startsWith(GIT)).map(gitRule).filter((rule): rule is GitRule => !!rule);
    gitSets.set(exclude, set = { rules, folders: new Map() });
  }
  const { rules, folders } = set;
  if (!rules.length) return false;
  // As in git, the last rule that matches decides, and `!` takes a path back in.
  const verdict = (path: string, isFolder: boolean) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.folder && !isFolder) continue;
      if (rule.base && !path.startsWith(rule.base + "/")) continue;
      if (rule.test.test(rule.base ? path.slice(rule.base.length + 1) : path)) ignored = !rule.negate;
    }
    return ignored;
  };
  // Also as in git, nothing inside an ignored folder can be taken back in.
  const inIgnored = (dir: string): boolean => {
    const known = folders.get(dir);
    if (known !== undefined) return known;
    const cut = dir.lastIndexOf("/");
    const result = (cut >= 0 && inIgnored(dir.slice(0, cut))) || verdict(dir, true);
    folders.set(dir, result);
    return result;
  };
  const cut = lower.lastIndexOf("/");
  return (cut >= 0 && inIgnored(lower.slice(0, cut))) || verdict(lower, folder);
}

/**
 * Additional rules match a path from the root, a name at any depth, or a suffix such as *.log; the ones
 * `ignoreRules` wrote are read as git reads a `.gitignore`. `folder` says the path is known to be a folder, which a
 * rule written with a trailing slash needs; without it such a rule still leaves out everything inside the folder.
 */
export function excluded(file: string, exclude: string[], folder = false): boolean {
  const lower = file.toLowerCase();
  const parts = lower.split("/");
  if (parts.some((part) => blocked.has(part) || part.startsWith(".env") || part.startsWith(".mirrormix-") ||
    /^id_(rsa|dsa|ecdsa|ed25519)|\.(key|pem|pfx|p12|jks|keystore)$/.test(part))) return true;
  if (gitIgnored(lower, exclude, folder)) return true;
  return exclude.some((rule) => {
    if (rule.startsWith(GIT)) return false;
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

/**
 * The rules in force for one project: its own typed rules (`LocalProject.rules`), then its switched-off folders
 * tied to its root, then what its `.gitignore` files say (`ignore`, left out for a reader that does not know those).
 */
export function projectRules(rules: string[], project?: string[], ignore?: string[]): string[] {
  if (!project?.length && !ignore?.length) return rules;
  return [...rules, ...(project ?? []).map((folder) => "/" + folder), ...(ignore ?? [])];
}

/** Whether `name` at the project's root is left out by the built-in list (`.git`, `node_modules`, secrets). */
/** What someone typed into a rules box, one rule per comma or line. */
export function parseRules(text: string): string[] {
  return text.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
}

/** Whether `rules` is a list a project may keep: at most 100 rules of at most 255 characters. */
export function validRules(rules: unknown): rules is string[] {
  return Array.isArray(rules) && rules.length <= 100 &&
    rules.every((rule) => typeof rule === "string" && rule.length <= 255 && !/[\x00-\x1f]/.test(rule));
}

export function alwaysExcluded(name: string): boolean {
  return excluded(name, []);
}
