import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { opendir, readFile } from "node:fs/promises";
import path from "node:path";
import { usesCopy } from "../shared/local";
import { CHUNK_BYTES, excluded, LARGE, LEGACY_FILE_BYTES, manifestText, MAX_FILE_BYTES, MAX_FORCED_BYTES, projectRules, validIgnore, validPath, validRules, type LargeFile, type LocalProject, type LocalSettings, type LocalView } from "../shared/local";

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

/** A computer of the account as it is kept: who it is, what it is called, and the mode of the projects made on it. */
export interface Machine {
  id: string;
  name: string;
  mode: LocalSettings["mode"];
}

interface Account {
  owner: string;
  settings: LocalSettings;
  copies: Copy[];
  /** The computers added by hand in 基本配置; one that only linked a folder is known from its projects instead. */
  machines?: Machine[];
  /** Computers that were removed: their reports are ignored until they are added again or link a folder again. */
  removed?: string[];
}

const modes = ["persistent", "temporary", "ondemand", "remote"];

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

// `legacy` is the account's old list of rules, which stands for a copy that has saved none of its own.
function project(copy: Copy, legacy: string[] = []): LocalProject {
  const rules = copy.rules ?? legacy;
  return { id: copy.id, name: copy.name, mode: copy.mode, path: location(copy),
    ...(rules.length && { rules }),
    ...(copy.mirror !== undefined && { mirror: copy.mirror }),
    ...(copy.exclude?.length && { exclude: copy.exclude }),
    ...(copy.ignore?.length && { ignore: copy.ignore }),
    ...(copy.machine && { machine: copy.machine }),
    ...(copy.forced?.length && { forced: copy.forced }),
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

/** The most the file at this path may hold in this project. */
function limitOf(copy: Copy, file: string): number {
  return copy.forced?.includes(file) ? MAX_FORCED_BYTES : MAX_FILE_BYTES;
}

/** Check the actual spelling on Windows too, so aliases cannot bypass the exclusions. Callers check the size. */
function entry(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || realpathSync.native(file) !== file) badPath();
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) badPath();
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

const unchanged = (known: { size: number; mtimeMs: number; ctimeMs: number; ino: number }, stat: Stats) =>
  known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ctimeMs === stat.ctimeMs && known.ino === stat.ino;

/** Hashed as it is read, so that a file of hundreds of megabytes neither fills the memory nor holds up the server. */
async function hashStream(full: string): Promise<{ hash: string; size: number }> {
  const sum = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(full)) {
    sum.update(chunk);
    size += chunk.length;
  }
  return { hash: sum.digest("hex"), size };
}

async function hashOf(full: string, stat: Stats): Promise<string> {
  const known = hashes.get(full);
  if (known && unchanged(known, stat) && Date.now() - stat.mtimeMs > FRESH_MS) return known.hash;
  let value: string;
  let size: number;
  if (stat.size > MAX_FILE_BYTES) {
    ({ hash: value, size } = await hashStream(full));
  } else {
    const contents = await readFile(full);
    value = hash(contents);
    size = contents.length;
  }
  if (size !== stat.size) throw new LocalError("local_conflict", 409);
  if (hashes.size >= MAX_HASHES) hashes.clear();
  hashes.set(full, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, hash: value });
  return value;
}

/** Where a file being sent in pieces is gathered: in the project's own folder, under a name no listing includes. */
const STAGED = ".mirrormix-upload-";

function staged(folder: string, upload: unknown): string {
  if (typeof upload !== "string" || !/^[0-9a-f-]{36}$/.test(upload)) throw new LocalError("local_invalid");
  return path.join(folder, STAGED + upload);
}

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
  return { full, stat };
}

function contentsOf(full: string, stat: Stats): Buffer {
  const bytes = readFileSync(full);
  if (bytes.length !== stat.size) throw new LocalError("local_conflict", 409);
  return bytes;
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
      const projects = account.copies.filter((copy) => root && !path.relative(copy.root, root)).map((copy) => project(copy, account.settings.exclude));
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

  machines(owner: string): { machines: Machine[]; removed: string[] } {
    return io(() => {
      const { account } = this.account(owner);
      return { machines: account.machines ?? [], removed: account.removed ?? [] };
    });
  }

  /** Adds a computer or changes its name and mode. Adding one that was removed takes it back in. */
  setMachine(owner: string, id: string, name: unknown, mode: unknown) {
    io(() => {
      const { accounts, account } = this.account(owner);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (typeof name !== "string" || !name.trim() || name.length > 48 || /[\x00-\x1f]/.test(name) ||
          typeof mode !== "string" || !modes.includes(mode)) throw new LocalError("local_invalid");
      const machine: Machine = { id, name: name.trim(), mode: mode as LocalSettings["mode"] };
      const rest = (account.machines ?? []).filter((item) => item.id !== id);
      if (rest.length >= 50) throw new LocalError("local_invalid");
      account.machines = [...rest, machine];
      account.removed = account.removed?.filter((item) => item !== id);
      // The name a computer is listed under is the same wherever it shows.
      for (const copy of account.copies) for (const device of copy.devices ?? []) if (device.id === id) device.name = machine.name;
      this.save(accounts);
    });
  }

  /**
   * Takes a computer off the account. A project only it is linked to (or that was made on it and lists no
   * computer) cannot be reached any more: those ids are returned for the caller to remove whole. A project other
   * computers hold too only loses this one, and pauses if this one was syncing it.
   */
  dropMachine(owner: string, root: string, id: string): string[] {
    return io(() => {
      const { accounts, account } = this.account(owner);
      const gone: string[] = [];
      for (const copy of account.copies) {
        if (!root || path.relative(copy.root, root)) continue;
        const listed = copy.devices?.some((device) => device.id === id);
        if (!listed && copy.machine !== id) continue;
        const others = (copy.devices ?? []).filter((device) => device.id !== id);
        if (!others.length) {
          gone.push(copy.id);
          continue;
        }
        copy.devices = others;
        if (copy.syncDevice === id) copy.syncDevice = null;
        if (copy.machine === id) delete copy.machine;
      }
      account.machines = account.machines?.filter((item) => item.id !== id);
      account.removed = [...(account.removed ?? []).filter((item) => item !== id), id].slice(-200);
      this.save(accounts);
      return gone;
    });
  }

  /** `rules` are the project's own exclusion rules; left out, it follows the account's old list until it saves some. */
  create(owner: string, root: string, name: string, mode?: LocalSettings["mode"], machine?: string, rules?: unknown): LocalProject {
    return io(() => {
      const { accounts, account } = this.account(owner);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (typeof name !== "string" || !name.trim() || name.length > 255 || /[\x00-\x1f]/.test(name)) throw new LocalError("local_invalid");
      if (rules !== undefined && !validRules(rules)) throw new LocalError("local_invalid");
      if (!path.isAbsolute(root)) badPath();
      mkdirSync(root, { recursive: true });
      const canonical = realpathSync.native(root);
      if (path.relative(root, canonical) || lstatSync(root).isSymbolicLink()) badPath();
      const copy: Copy = {
        id: randomUUID(), name: name.trim(), root: canonical, mode: mode ?? account.settings.mode, touched: Date.now(), identity: "",
        ...(machine && { machine }),
        ...(rules !== undefined && { rules: rules as string[] }),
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
      return project(copy, account.settings.exclude);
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
      const next = project(copy, account.settings.exclude);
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
      return project(copy, account.settings.exclude);
    });
  }

  /**
   * One project's own exclusion rules, replacing the list it had. An empty list is kept as such: it says the
   * project has no rules, where a missing one would bring the account's old list back.
   */
  setRules(owner: string, root: string, id: string, rules: unknown) {
    return io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (!validRules(rules)) throw new LocalError("local_invalid");
      copy.rules = [...new Set(rules)];
      this.save(accounts);
      return project(copy, account.settings.exclude);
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
      return project(copy, account.settings.exclude);
    });
  }

  /**
   * The `.gitignore` rules the syncing computer read from its folder. Replaces the ones the copy had; an empty list
   * goes back to following none.
   */
  setIgnore(owner: string, root: string, id: string, ignore: unknown) {
    return io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (!validIgnore(ignore)) throw new LocalError("local_invalid");
      if (ignore.length) copy.ignore = ignore;
      else delete copy.ignore;
      this.save(accounts);
      return project(copy, account.settings.exclude);
    });
  }

  /** Syncs one file whatever its size (up to MAX_FORCED_BYTES), or goes back to leaving it alone when it is large. */
  setForced(owner: string, root: string, id: string, file: unknown, forced: unknown) {
    return io(() => {
      const { accounts, account, copy } = this.find(owner, root, id);
      if (!account.settings.enabled) throw new LocalError("local_disabled", 403);
      if (copy.mode === "ondemand" || typeof file !== "string" || !validPath(file) || typeof forced !== "boolean") throw new LocalError("local_invalid");
      const next = (copy.forced ?? []).filter((item) => item !== file);
      if (forced) next.push(file);
      if (next.length > 200) throw new LocalError("local_invalid");
      if (next.length) copy.forced = next;
      else delete copy.forced;
      this.save(accounts);
      return project(copy, account.settings.exclude);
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
    return { folder, exclude: projectRules(copy.rules ?? account.settings.exclude, copy.exclude, copy.ignore), copy };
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
  async digest(owner: string, root: string, id: string): Promise<{ version: number; digest: string; files: number; large: LargeFile[] }> {
    const large: LargeFile[] = [];
    const manifest = await this.manifest(owner, root, id, { large });
    const digest = hash(Buffer.from(manifestText(manifest), "utf8"));
    return io(() => {
      const { accounts, copy } = this.find(owner, root, id);
      if (copy.listing !== digest) {
        copy.version = (copy.version ?? 0) + 1;
        copy.listing = digest;
        this.save(accounts);
      }
      return { version: copy.version ?? 0, digest, files: Object.keys(manifest).length, large };
    });
  }

  /**
   * Every file with its hash. `large` collects those over MAX_FILE_BYTES with their sizes, forced or not; `legacy`
   * is for a reader that cannot take a file in pieces (LEGACY_FILE_BYTES).
   */
  async manifest(owner: string, root: string, id: string, { large, legacy = false }: { large?: LargeFile[]; legacy?: boolean } = {}): Promise<Record<string, string>> {
    const { folder, exclude, copy } = io(() => this.access(owner, root, id, true));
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
        const stat = entry(full);
        if (!stat) throw new LocalError("local_conflict", 409);
        if (stat.isDirectory()) {
          await walk(full, file + "/");
        } else {
          if (stat.size > MAX_FILE_BYTES) large?.push({ path: file, size: stat.size });
          // Over the limit it is named, so that it does not read as deleted, but not synced.
          result[file] = stat.size > (legacy ? LEGACY_FILE_BYTES : limitOf(copy, file)) ? LARGE : await hashOf(full, stat);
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
      const { full, stat } = target(folder, file, exclude, false);
      if (!stat) {
        checkedFolder(copy);
        throw new LocalError("local_missing", 404);
      }
      if (stat.size > MAX_FILE_BYTES) tooLarge();
      const bytes = contentsOf(full, stat);
      return { data: bytes.toString("base64"), hash: hash(bytes) };
    });
  }

  /**
   * One piece of a file, from `offset`, with the size of the whole. The hash comes only with a file that fits in one
   * piece: for a longer one the reader hashes what it gathered and holds it against the listing, which also catches
   * a file that changed between two pieces.
   */
  async readPart(owner: string, root: string, id: string, file: string, offset: number): Promise<{ data: string; size: number; hash?: string }> {
    return io(() => {
      const { folder, exclude, copy } = this.access(owner, root, id, true);
      const { full, stat } = target(folder, file, exclude, false);
      if (!stat) {
        checkedFolder(copy);
        throw new LocalError("local_missing", 404);
      }
      if (stat.size > limitOf(copy, file)) tooLarge();
      if (!Number.isSafeInteger(offset) || offset < 0) throw new LocalError("local_invalid");
      if (offset > stat.size) throw new LocalError("local_conflict", 409);
      const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, stat.size - offset));
      const fd = openSync(full, "r");
      try {
        let filled = 0;
        while (filled < bytes.length) {
          const count = readSync(fd, bytes, filled, bytes.length - filled, offset + filled);
          if (!count) throw new LocalError("local_conflict", 409);
          filled += count;
        }
      } finally {
        closeSync(fd);
      }
      return { data: bytes.toString("base64"), size: stat.size, ...(bytes.length === stat.size && { hash: hash(bytes) }) };
    });
  }

  /** Takes one piece of a file being sent. Nothing of the project changes until `finishUpload`. */
  async writePart(owner: string, root: string, id: string, file: string, upload: unknown, offset: unknown, data: string): Promise<{ size: number }> {
    return io(() => {
      const { folder, exclude, copy } = this.access(owner, root, id, true);
      target(folder, file, exclude, false);
      const temp = staged(folder, upload);
      const bytes = decode(data);
      if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw new LocalError("local_invalid");
      const size = (offset as number) + bytes.length;
      if (size > limitOf(copy, file)) tooLarge();
      if (offset === 0) {
        // One computer syncs a project at a time, one file after another: anything still here was broken off.
        for (const name of readdirSync(folder)) if (name.startsWith(STAGED)) rmSync(path.join(folder, name), { force: true });
        writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      } else {
        const stat = entry(temp);
        if (!stat?.isFile() || stat.size !== offset) throw new LocalError("local_conflict", 409);
        appendFileSync(temp, bytes);
      }
      return { size };
    });
  }

  /** Puts a file sent in pieces in its place, if it arrived whole and the one it replaces is still `base`. */
  async finishUpload(owner: string, root: string, id: string, file: string, base: string | null, upload: unknown, expected: unknown): Promise<{ hash: string }> {
    const temp = io(() => staged(this.access(owner, root, id, true).folder, upload));
    try {
      if (!io(() => entry(temp))?.isFile()) throw new LocalError("local_conflict", 409);
      const { hash: value } = await hashStream(temp);
      if (value !== expected) throw new LocalError("local_conflict", 409);
      const before = await this.hashLarge(owner, root, id, file);
      return io(() => {
        const { full } = this.compare(owner, root, id, file, base, before, base === null);
        renameSync(temp, full);
        return { hash: value };
      });
    } catch (error) {
      rmSync(temp, { force: true });
      fail(error);
    }
  }

  /** The hash of the file now at this path when it is too large to be read in one go, taken before `compare`. */
  private async hashLarge(owner: string, root: string, id: string, file: string) {
    const found = io(() => {
      const { folder, exclude, copy } = this.access(owner, root, id, true);
      const { full, stat } = target(folder, file, exclude, false);
      if (stat && stat.size > limitOf(copy, file)) tooLarge();
      return stat && stat.size > MAX_FILE_BYTES ? { full, stat } : undefined;
    });
    if (!found) return;
    try {
      return { stat: found.stat, hash: await hashOf(found.full, found.stat) };
    } catch (error) { fail(error); }
  }

  /** Refuses unless the file at this path is still `base`. Synchronous, so the caller can replace it right after. */
  private compare(owner: string, root: string, id: string, file: string, base: string | null,
    large: { stat: Stats; hash: string } | undefined, create: boolean) {
    const { folder, exclude } = this.access(owner, root, id, true);
    const { full, stat } = target(folder, file, exclude, create);
    let current: string | null = null;
    if (stat && large && unchanged(large.stat, stat)) current = large.hash;
    else if (stat && stat.size > MAX_FILE_BYTES) throw new LocalError("local_conflict", 409);
    else if (stat) current = hash(contentsOf(full, stat));
    if (current !== base) throw new LocalError("local_conflict", 409);
    return { full, stat };
  }

  async write(owner: string, root: string, id: string, file: string, base: string | null, data: string | null): Promise<{ hash: string | null }> {
    const large = await this.hashLarge(owner, root, id, file);
    // Keep comparison and replacement synchronous so another request cannot interleave them.
    return io(() => {
      const next = data === null ? null : decode(data);
      const { full, stat } = this.compare(owner, root, id, file, base, large, base === null && next !== null);
      if (next) saveFile(full, next);
      else if (stat) unlinkSync(full);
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
