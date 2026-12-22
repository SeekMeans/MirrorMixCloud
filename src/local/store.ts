import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { opendir, readFile } from "node:fs/promises";
import path from "node:path";
import { usesCopy } from "../shared/local";
import { excluded, LARGE, manifestText, MAX_FILE_BYTES, projectRules, validPath, type LocalProject, type LocalSettings, type LocalView } from "../shared/local";

export class LocalError extends Error {
  constructor(public code: string, public status = 400) {
    super(code);
  }
}

interface Copy extends Omit<LocalProject, "path"> {
  root: string;
  identity: string;
  touched: number;
  /** Goes up by one each time the copy's files are found changed (`digest`). */
  version?: number;
  /** The hash of the listing that `version` stands for. */
  listing?: string;
}

interface Account {
  owner: string;
  settings: LocalSettings;
  copies: Copy[];
}

function fail(error: unknown): never {
  if (error instanceof LocalError) throw error;
  // The client treats local_missing as evidence of a deletion. A missing project must abort sync.
  if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new LocalError("local_project_missing", 404);
  throw new LocalError("local_io", 500);
}

function io<T>(action: () => T): T {
  try { return action(); } catch (error) { fail(error); }
}

function checkSettings(settings: LocalSettings): LocalSettings {
  const { enabled, mode, auto, exclude, hours } = settings;
  if (typeof enabled !== "boolean" || typeof auto !== "boolean" || !["temporary", "persistent", "ondemand", "remote"].includes(mode) ||
      !Number.isInteger(hours) || hours < 1 || hours > 720 || !Array.isArray(exclude) || exclude.length > 100 ||
      exclude.some((pattern) => typeof pattern !== "string" || pattern.length > 255)) throw new LocalError("local_invalid");
  return { enabled, mode, auto, exclude, hours };
}

function badPath(): never {
  throw new LocalError("local_bad_path", 403);
}

function tooLarge(): never {
  throw new LocalError("local_too_large", 413);
}

function location(copy: Copy): string {
  if (!path.isAbsolute(copy.root) || !/^[0-9a-f-]{36}$/.test(copy.id)) badPath();
  return path.join(copy.root, "local-" + copy.id);
}

function project(copy: Copy): LocalProject {
  return { id: copy.id, name: copy.name, mode: copy.mode, path: location(copy),
    ...(copy.mirror !== undefined && { mirror: copy.mirror }),
    ...(copy.exclude?.length && { exclude: copy.exclude }),
    ...(copy.devices && { devices: copy.devices, syncDevice: copy.syncDevice }) };
}

// A path can be reused after someone moves a copy. Never remove or serve a replacement.
function identity(folder: string): string {
  const stat = lstatSync(folder, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(folder) !== folder) badPath();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function checkedFolder(copy: Copy): string {
  const folder = location(copy);
  if (identity(folder) !== copy.identity) badPath();
  return folder;
}

function erase(copy: Copy): void {
  if (!lstatSync(location(copy), { throwIfNoEntry: false })) return;
  rmSync(checkedFolder(copy), { recursive: true });
}

function saveFile(file: string, contents: Buffer | string): void {
  const temp = path.join(path.dirname(file), ".mirrormix-" + randomUUID());
  try {
    writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decode(data: string): Buffer {
  if (typeof data !== "string") throw new LocalError("local_invalid");
  if (data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) tooLarge();
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_FILE_BYTES) tooLarge();
  if (bytes.toString("base64") !== data) throw new LocalError("local_invalid");
  return bytes;
}

/**
 * Check the actual spelling on Windows too, so aliases cannot bypass the exclusions. `large` lets a file over the
 * size limit through, for a listing that only names it; reading or replacing one is still refused.
 */
function entry(file: string, large = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || realpathSync.native(file) !== file) badPath();
  if (!stat.isDirectory()) {
    if (!stat.isFile() || stat.nlink !== 1) badPath();
    if (stat.size > MAX_FILE_BYTES && !large) tooLarge();
  }
  return stat;
}

/**
 * The hash of each file as it was last read, kept by what `lstat` says of it. A project has no cap on its size any
 * more and its listing is asked for every few seconds while a computer syncs, so reading and hashing every file
 * each time would keep the disk and the server busy for nothing. A file touched in the last two seconds is read
 * again regardless: an edit within the clock's resolution could leave its size and times as they were.
 */
const hashes = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; ino: number; hash: string }>();
const FRESH_MS = 2000;
const MAX_HASHES = 500_000;

function target(folder: string, file: string, exclude: string[], create: boolean) {
  if (!validPath(file) || excluded(file, exclude)) badPath();
  const parts = file.split("/");
  const leaf = parts.pop()!;
  for (const name of parts) {
    folder = path.join(folder, name);
    const stat = entry(folder);
    if (stat && !stat.isDirectory()) badPath();
    if (!stat && create) mkdirSync(folder);
  }
  const full = path.join(folder, leaf);
  const stat = entry(full);
  if (stat?.isDirectory()) badPath();
  const bytes = stat ? readFileSync(full) : null;
  if (bytes && bytes.length !== stat!.size) throw new LocalError("local_conflict", 409);
  return { full, bytes };
}

/** Count edits by a running CLI even if the browser has gone offline. Never follow links. */
function recentlyEdited(folder: string, since: number): boolean {
  const pending = [folder];
  while (pending.length) {
    const current = pending.pop()!;
    const stat = lstatSync(current);
    if (stat.mtimeMs > since) return true;
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      for (const name of readdirSync(current)) pending.push(path.join(current, name));
    }
  }
  return false;
}

/** The account index is private to the app. Only generated project directories live in the workspace. */
export class LocalStore {
  private readonly index: string;

  constructor(dataDir: string) {
    this.index = path.join(dataDir, "local-projects.json");
  }

  private accounts(): Account[] {
    if (!lstatSync(this.index, { throwIfNoEntry: false })) return [];
    return JSON.parse(readFileSync(this.index, "utf8"));
  }

  private save(accounts: Account[]) {
    mkdirSync(path.dirname(this.index), { recursive: true });
    saveFile(this.index, JSON.stringify(accounts));
  }

  private account(owner: string) {
    const accounts = this.accounts();
    let account = accounts.find((a) => a.owner === owner);
    if (!account) {
      account = { owner, settings: { enabled: false, mode: "persistent", auto: false, hours: 24, exclude: [] }, copies: [] };
      accounts.push(account);
    }
    return { accounts, account };
  }

  view(owner: string, root: string): LocalView {
    return io(() => {
      const { account } = this.account(owner);
      const projects = account.copies.filter((copy) => root && !path.relative(copy.root, root)).map(project);
      return { owner, settings: account.settings, projects };
    });
  }

  settings(owner: string, root: string, change: Partial<LocalSettings>): LocalView {
    return io(() => {
      if (!change || typeof change !== "object" || Array.isArray(change)) throw new LocalError("local_invalid");
      const { accounts, account } = this.account(owner);
      account.settings = checkSettings({ ...account.settings, ...change });
      this.save(accounts);
      return this.view(owner, root);
    });
  }

  create(owner: string, root: string, name: string): LocalProject {
    return io(() => {
      const { accounts, account } = this.account(owner);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (typeof name !== "string" || !name.trim() || name.length > 255 || /[\x00-\x1f]/.test(name)) throw new LocalError("local_invalid");
      if (!path.isAbsolute(root)) badPath();
      mkdirSync(root, { recursive: true });
      const canonical = realpathSync.native(root);
      if (path.relative(root, canonical) || lstatSync(root).isSymbolicLink()) badPath();
      const copy: Copy = {
        id: randomUUID(), name: name.trim(), root: canonical, mode: account.settings.mode, touched: Date.now(), identity: "",
      };
      const folder = location(copy);
      mkdirSync(folder);
      try {
        copy.identity = identity(folder);
        account.copies.push(copy);
        this.save(accounts);
      } catch (error) {
        rmdirSync(folder);
        throw error;
      }
      return project(copy);
    });
  }

  private find(owner: string, root: string, id: string) {
    const { accounts, account } = this.account(owner);
    const copy = account.copies.find((p) => p.id === id && root && !path.relative(p.root, root));
    if (!copy) throw new LocalError("local_project_missing", 404);
    return { accounts, account, copy };
  }

  updateDevices(owner: string, root: string, id: string, change: (project: LocalProject) => void) {
    io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled || !usesCopy(copy.mode)) throw new LocalError("local_disabled", 403);
      const next = project(copy);
      change(next);
      copy.devices = next.devices;
      copy.syncDevice = next.syncDevice;
      this.save(accounts);
    });
  }

  setMirror(owner: string, root: string, id: string, enabled: boolean) {
    return io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (copy.mode !== "remote" || typeof enabled !== "boolean") throw new LocalError("local_invalid");
      if (enabled !== !!copy.mirror) {
        copy.mirror = enabled ? randomUUID() : null;
        this.save(accounts);
      }
      return project(copy);
    });
  }

  /** The folders of one project to leave out of sync, as paths from its root. Replaces the list it had. */
  setExclude(owner: string, root: string, id: string, exclude: unknown) {
    return io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (!Array.isArray(exclude) || exclude.length > 200 || exclude.some((folder) => typeof folder !== "string" || !validPath(folder))) {
        throw new LocalError("local_invalid");
      }
      const unique = [...new Map((exclude as string[]).map((folder) => [folder.toLowerCase(), folder])).values()];
      if (unique.length) copy.exclude = unique;
      else delete copy.exclude;
      this.save(accounts);
      return project(copy);
    });
  }

  remove(owner: string, root: string, id: string): void {
    io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      erase(copy);
      account.copies.splice(account.copies.indexOf(copy), 1);
      this.save(accounts);
    });
  }

  private access(owner: string, root: string, id: string, sync: boolean) {
    const { accounts, account, copy } = this.find(owner, root, id);
    if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
    if (sync && copy.mode === "ondemand") throw new LocalError("local_ondemand", 403);
    if (sync && copy.mode === "remote" && !copy.mirror) throw new LocalError("local_remote", 403);
    const folder = checkedFolder(copy);
    const now = Date.now();
    if (copy.mode === "temporary" && copy.touched !== now) {
      copy.touched = now;
      this.save(accounts);
    }
    return { folder, exclude: projectRules(account.settings.exclude, copy.exclude), copy };
  }

  folder(owner: string, root: string, id: string): string {
    return io(() => this.access(owner, root, id, false).folder);
  }

  touch(owner: string, root: string, id: string): void {
    this.folder(owner, root, id);
  }

  /**
   * The copy's version: a number that goes up by one each time its files are found changed, with the hash of the
   * listing (`manifestText`) it stands for. The syncing computer keeps the number it last synced to and asks for
   * this around each turn; an unchanged number means nothing an AI tool or anyone else did here needs fetching.
   * The change is noticed when asked, not when it happens: every writer (the CLIs, their shells, the page's file
   * manager) would otherwise have to report in, and one that did not would be a change nobody syncs.
   */
  async digest(owner: string, root: string, id: string): Promise<{ version: number; digest: string; files: number }> {
    const manifest = await this.manifest(owner, root, id);
    const digest = hash(Buffer.from(manifestText(manifest), "utf8"));
    return io(() => {
      const { accounts, copy } = this.find(owner, root, id);
      if (copy.listing !== digest) {
        copy.version = (copy.version ?? 0) + 1;
        copy.listing = digest;
        this.save(accounts);
      }
      return { version: copy.version ?? 0, digest, files: Object.keys(manifest).length };
    });
  }

  async manifest(owner: string, root: string, id: string): Promise<Record<string, string>> {
    const { folder, exclude } = io(() => this.access(owner, root, id, true));
    const result: Record<string, string> = Object.create(null);
    // Never return a partial manifest. Missing entries could cause a deletion on the device.
    async function walk(dir: string, prefix: string) {
      const names = new Set<string>();
      for await (const item of await opendir(dir)) {
        const file = prefix + item.name;
        if (excluded(file, exclude)) continue;
        if (!validPath(file) || names.has(item.name.toLowerCase())) badPath();
        names.add(item.name.toLowerCase());
        const full = path.join(dir, item.name);
        const stat = entry(full, true);
        if (!stat) throw new LocalError("local_conflict", 409);
        if (stat.isDirectory()) {
          await walk(full, file + "/");
        } else if (stat.size > MAX_FILE_BYTES) {
          // Named, so that it does not read as deleted, but not synced.
          result[file] = LARGE;
        } else {
          const known = hashes.get(full);
          if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ctimeMs === stat.ctimeMs &&
              known.ino === stat.ino && Date.now() - stat.mtimeMs > FRESH_MS) {
            result[file] = known.hash;
            continue;
          }
          const contents = await readFile(full);
          if (contents.length !== stat.size) throw new LocalError("local_conflict", 409);
          const value = hash(contents);
          if (hashes.size >= MAX_HASHES) hashes.clear();
          hashes.set(full, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, hash: value });
          result[file] = value;
        }
      }
    }
    try {
      await walk(folder, "");
      // Directory traversal yields to other requests, including changes to the user's sync settings.
      const current = this.access(owner, root, id, true);
      if (JSON.stringify(current.exclude) !== JSON.stringify(exclude)) throw new LocalError("local_conflict", 409);
      return result;
    } catch (error) { fail(error); }
  }

  async read(owner: string, root: string, id: string, file: string): Promise<{ data: string; hash: string }> {
    return io(() => {
      const { folder, exclude, copy } = this.access(owner, root, id, true);
      const { bytes } = target(folder, file, exclude, false);
      if (!bytes) {
        checkedFolder(copy);
        throw new LocalError("local_missing", 404);
      }
      return { data: bytes.toString("base64"), hash: hash(bytes) };
    });
  }

  async write(owner: string, root: string, id: string, file: string, base: string | null, data: string | null): Promise<{ hash: string | null }> {
    // Keep comparison and replacement synchronous so another request cannot interleave them.
    return io(() => {
      const { folder, exclude } = this.access(owner, root, id, true);
      const next = data === null ? null : decode(data);
      const { full, bytes } = target(folder, file, exclude, base === null && next !== null);
      if ((bytes ? hash(bytes) : null) !== base) throw new LocalError("local_conflict", 409);
      if (next) saveFile(full, next);
      else if (bytes) unlinkSync(full);
      return { hash: next ? hash(next) : null };
    });
  }

  cleanup(active: string[] = []): void {
    io(() => {
      const accounts = this.accounts();
      let changed = false;
      for (const account of accounts) {
        const since = Date.now() - checkSettings(account.settings).hours * 3600_000;
        account.copies = account.copies.filter((copy) => {
          if (copy.mode !== "temporary" || !(copy.touched <= since)) return true;
          try {
            if (active.some((cwd) => !path.relative(location(copy), cwd))) {
              copy.touched = Date.now();
              changed = true;
              return true;
            }
            if (lstatSync(location(copy), { throwIfNoEntry: false }) && recentlyEdited(checkedFolder(copy), since)) return true;
            erase(copy);
            changed = true;
            return false;
          } catch {
            // Keep the record on failure (e.g. a Windows file lock), and retry on the next pass.
            return true;
          }
        });
      }
      if (changed) this.save(accounts);
    });
  }
}
