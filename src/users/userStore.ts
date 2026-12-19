import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { accessPasswordMatches, ACCESS_PASSWORD_MIN, hashAccessPassword } from "../remote/tunnel";
import { codexGuardArgs, writeCodexGuard } from "./codexGuard";

/**
 * 用户管理: several people use this one PC, each through an address of their own (<slug>.<domain>) and each kept to
 * a folder of their own under one root: <root>\<slug>. They only see the sessions whose project is in that folder.
 *
 * Every AI tool and command still runs as this PC's one Windows account, so this keeps people apart, not out:
 * the folder's .claude/settings.json denies Claude Code the other users' folders, but nothing at the OS level does.
 */
export interface UserRecord {
  /** The user's domain identifier: their address is <slug>.<domain>, their folder <root>\<slug>. */
  slug: string;
  /** Shown instead of the slug. */
  name: string;
  /** "scrypt:<salt>:<hash>", as for the access password. */
  passwordHash: string;
  createdAt: number;
  /** Cannot sign in; the folder and sessions stay. */
  disabled?: boolean;
  /** May manage accounts and see usage, with the same project scope as other named users. */
  admin?: boolean;
  /** Set on a replacement account so a recycled slug cannot inherit the old folder or pins. */
  generation?: string;
}

export interface UserView {
  slug: string;
  name: string;
  createdAt: number;
  disabled: boolean;
  admin: boolean;
  /** <root>\<slug>. */
  folder: string;
  folderExists: boolean;
}

export interface UsersView {
  /** The folder every user's folder is made in. Empty until set. */
  root: string;
  users: UserView[];
}

interface Stored {
  root: string;
  users: UserRecord[];
  /** Every root ever set, so the deny rules written for an earlier root can be taken out again. */
  roots?: string[];
  retired?: string[];
}

export class UserError extends Error {
  constructor(
    public code: string,
    public status = 400,
  ) {
    super(code);
  }
}

export const USER_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NAME_MAX = 64;
const PASSWORD_MAX = 256;

/** Claude Code matches permission paths in POSIX form on Windows: C:\ws\bob is //c/ws/bob. */
export function claudePath(folder: string): string {
  const resolved = path.resolve(folder);
  const drive = /^([a-zA-Z]):[\\/]?(.*)$/.exec(resolved);
  const rest = drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : resolved;
  return rest.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** The same folder, whatever the case of its letters on Windows, and with links followed when it exists. */
function canonical(target: string): string {
  let full = path.resolve(target);
  const tail: string[] = [];
  while (!existsSync(full) && path.dirname(full) !== full) {
    tail.unshift(path.basename(full));
    full = path.dirname(full);
  }
  full = path.join(realpathSync.native(full), ...tail);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

/** `target` is `folder` itself or somewhere inside it. */
export function insideFolder(folder: string, target: string): boolean {
  if (!folder || !target) return false;
  try {
    const base = canonical(folder);
    const full = canonical(target);
    return full === base || full.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
  } catch {
    return false;
  }
}

/** The deny rules MirrorMixCloud keeps in a user's .claude/settings.json; anything else there is left alone. */
export function guardRules(ownFolder: string, otherFolders: string[]): string[] {
  const rules: string[] = [];
  for (const folder of otherFolders) {
    const where = `/${claudePath(folder)}/**`;
    rules.push(`Read(${where})`, `Edit(${where})`, `Write(${where})`);
  }
  // The rules themselves (Claude Code's and Codex's) must not be edited away from inside the session.
  for (const kept of [".claude", ".codex"]) {
    const own = `/${claudePath(path.join(ownFolder, kept))}/**`;
    rules.push(`Edit(${own})`, `Write(${own})`);
  }
  // MirrorMixCloud's own data: the users' password hashes, sign-ins, saved tokens. The older ~/.mirrormix it was
  // copied from holds the same, so both stay out of reach.
  for (const dir of ["~/.mirrormixcloud", "~/.mirrormix"]) rules.push(`Read(${dir}/**)`, `Edit(${dir}/**)`, `Write(${dir}/**)`);
  return rules;
}

function managedRule(rule: string, roots: string[]): boolean {
  if (/^(Read|Edit|Write)\(~\/\.mirrormix(cloud)?\/\*\*\)$/.test(rule)) return true;
  const match = /^(?:Read|Edit|Write)\(\/(\/.*)\)$/.exec(rule);
  if (!match) return false;
  const lower = match[1].toLowerCase();
  return roots.some((root) => {
    const prefix = claudePath(root).toLowerCase();
    return lower === prefix || lower.startsWith(`${prefix}/`);
  });
}

/**
 * Writes the deny rules into <folder>/.claude/settings.json, keeping whatever else the file holds. Rules written
 * earlier for any of `roots` are replaced, so a user removed since is no longer listed.
 */
export function writeGuard(folder: string, rules: string[], roots: string[]): void {
  const dir = path.join(folder, ".claude");
  const file = path.join(dir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch (error) {
    // A file that is there but not JSON is someone's: not overwritten.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new UserError("bad_settings_file", 409);
  }
  const permissions =
    settings.permissions && typeof settings.permissions === "object" && !Array.isArray(settings.permissions)
      ? { ...(settings.permissions as Record<string, unknown>) }
      : {};
  const kept = Array.isArray(permissions.deny) ? (permissions.deny as unknown[]).filter((rule) => typeof rule !== "string" || !managedRule(rule, roots)) : [];
  permissions.deny = [...kept, ...rules];
  // Skipping every permission check would skip the deny rules too.
  permissions.disableBypassPermissionsMode = "disable";
  settings.permissions = permissions;
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx" });
  renameSync(temp, file);
}

export interface UserStore {
  view(): UsersView;
  setRoot(root: string): UsersView;
  add(input: { slug?: unknown; name?: unknown; password?: unknown }): UsersView;
  update(slug: string, change: { name?: unknown; password?: unknown; disabled?: unknown; admin?: unknown }): UsersView;
  /** Takes the user off the list. Their folder and its files stay. */
  remove(slug: string): UsersView;
  get(slug: string): UserRecord | null;
  /** The user whose address a request was made to: the host's first label is their slug. */
  byHost(host: string): UserRecord | null;
  verify(slug: string, password: string): boolean;
  /** <root>\<slug>, or null when there is no such user or no root. */
  folder(slug: string): string | null;
  /** `target` is in the user's folder. */
  inside(slug: string, target: string): boolean;
  /** Writes the deny rules into a folder of the user's (their own, or a project inside it). */
  guard(slug: string, folder: string): void;
  /**
   * The `-c` overrides for a Codex started in `cwd`, when that is inside a user's folder; [] otherwise.
   * `legacy`: ~/.codex/config.toml sets sandbox_mode, so permission profiles would be ignored.
   */
  codexArgs(cwd: string, legacy: boolean): string[];
}

export function createUserStore(
  file: string,
  options: {
    /** Slugs no user may take: this PC's own subdomain, say. */
    reserved?: () => string[];
  } = {},
): UserStore {
  let stored: Stored = { root: "", users: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored>;
    stored = {
      root: typeof parsed.root === "string" ? parsed.root : "",
      users: Array.isArray(parsed.users) ? parsed.users.filter((user) => user && USER_SLUG.test(String(user.slug))) : [],
      roots: Array.isArray(parsed.roots) ? parsed.roots.filter((root) => typeof root === "string") : [],
      retired: Array.isArray(parsed.retired) ? parsed.retired.filter((slug) => typeof slug === "string") : [],
    };
  } catch {
    /* nothing saved yet */
  }

  const save = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  };

  const folderOf = (slug: string) => {
    const generation = stored.users.find((user) => user.slug === slug)?.generation;
    return stored.root ? path.join(stored.root, generation ? `${slug}.${generation}` : slug) : "";
  };
  const safeHome = (slug: string) => {
    const folder = folderOf(slug);
    return folder && !lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() ? folder : null;
  };
  const roots = () => [...new Set([...(stored.roots ?? []), ...(stored.root ? [stored.root] : [])])];

  const view = (): UsersView => ({
    root: stored.root,
    users: stored.users.map((user) => {
      const folder = folderOf(user.slug);
      return {
        slug: user.slug,
        name: user.name,
        createdAt: user.createdAt,
        disabled: Boolean(user.disabled),
        admin: Boolean(user.admin),
        folder,
        folderExists: Boolean(folder) && existsSync(folder),
      };
    }),
  });

  const rulesFor = (slug: string) =>
    guardRules(
      folderOf(slug),
      stored.users.filter((user) => user.slug !== slug).map((user) => folderOf(user.slug)),
    );

  const othersOf = (slug: string) => stored.users.filter((user) => user.slug !== slug).map((user) => folderOf(user.slug));

  /** Claude Code's deny rules and Codex's permission profile, in one of the user's folders. */
  const guardFolder = (slug: string, folder: string) => {
    const home = safeHome(slug);
    if (!home || !insideFolder(home, folder)) throw new UserError("outside_workspace", 403);
    for (const name of [".claude", ".claude/settings.json", ".codex", ".codex/config.toml"]) {
      const entry = lstatSync(path.join(folder, name), { throwIfNoEntry: false });
      if (entry?.isSymbolicLink() || (entry?.isFile() && entry.nlink > 1)) throw new UserError("outside_workspace", 403);
    }
    writeGuard(folder, rulesFor(slug), roots());
    writeCodexGuard(folder, folderOf(slug), othersOf(slug));
  };

  /** Every user's own folder gets the current list of the others. */
  const guardAll = () => {
    for (const user of stored.users) {
      const folder = folderOf(user.slug);
      if (!folder) continue;
      mkdirSync(folder, { recursive: true });
      guardFolder(user.slug, folder);
    }
  };

  const cleanPassword = (value: unknown) => {
    const password = typeof value === "string" ? value : "";
    if (password.length < ACCESS_PASSWORD_MIN || password.length > PASSWORD_MAX) throw new UserError("bad_password");
    return password;
  };
  const cleanName = (value: unknown, fallback: string) => {
    const name = typeof value === "string" ? value.trim().slice(0, NAME_MAX) : "";
    return name || fallback;
  };

  const get = (slug: string) => stored.users.find((user) => user.slug === slug) ?? null;

  return {
    view,
    get,
    setRoot(input) {
      const root = typeof input === "string" ? input.trim() : "";
      if (!root || !path.isAbsolute(root)) throw new UserError("bad_root");
      const resolved = path.resolve(root);
      if (existsSync(resolved) && !statSync(resolved).isDirectory()) throw new UserError("bad_root");
      mkdirSync(resolved, { recursive: true });
      stored = { ...stored, root: resolved, roots: [...new Set([...roots(), resolved])] };
      save();
      guardAll();
      return view();
    },
    add(input) {
      if (!stored.root) throw new UserError("no_root", 409);
      const slug = String(input.slug ?? "").trim().toLowerCase();
      if (!USER_SLUG.test(slug) || slug.endsWith("-preview")) throw new UserError("bad_slug");
      if (get(slug)) throw new UserError("user_exists", 409);
      if ((options.reserved?.() ?? []).map((item) => item.toLowerCase()).includes(slug)) throw new UserError("slug_reserved", 409);
      const password = cleanPassword(input.password);
      stored = {
        ...stored,
        users: [...stored.users, {
          slug, name: cleanName(input.name, slug), passwordHash: hashAccessPassword(password), createdAt: Date.now(),
          ...(stored.retired?.includes(slug) ? { generation: randomUUID() } : {}),
        }],
      };
      save();
      guardAll();
      return view();
    },
    update(slug, change) {
      const user = get(slug);
      if (!user) throw new UserError("unknown_user", 404);
      const next: UserRecord = { ...user };
      if (change.name !== undefined) next.name = cleanName(change.name, user.slug);
      if (change.password !== undefined) next.passwordHash = hashAccessPassword(cleanPassword(change.password));
      if (change.disabled !== undefined) next.disabled = change.disabled === true ? true : undefined;
      if (change.admin !== undefined) next.admin = change.admin === true ? true : undefined;
      stored = { ...stored, users: stored.users.map((item) => (item.slug === slug ? next : item)) };
      save();
      return view();
    },
    remove(slug) {
      if (!get(slug)) throw new UserError("unknown_user", 404);
      stored = {
        ...stored,
        retired: [...new Set([...(stored.retired ?? []), slug])],
        users: stored.users.filter((user) => user.slug !== slug),
      };
      save();
      guardAll();
      return view();
    },
    byHost(host) {
      const name = String(host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
      const label = name.split(".")[0] ?? "";
      if (!label || !name.includes(".")) return null;
      return get(label);
    },
    verify(slug, password) {
      const user = get(slug);
      return Boolean(user && !user.disabled && accessPasswordMatches(user.passwordHash, password));
    },
    folder(slug) {
      return get(slug) ? safeHome(slug) : null;
    },
    inside(slug, target) {
      const folder = get(slug) && safeHome(slug) || "";
      return insideFolder(folder, target);
    },
    guard(slug, folder) {
      if (!get(slug)) throw new UserError("outside_workspace", 403);
      guardFolder(slug, folder);
    },
    codexArgs(cwd, legacy) {
      if (!stored.root || !cwd) return [];
      const owner = stored.users.find((user) => insideFolder(safeHome(user.slug) ?? "", cwd));
      return owner ? codexGuardArgs(folderOf(owner.slug), othersOf(owner.slug), legacy) : [];
    },
  };
}
