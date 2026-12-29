import { CHUNK_BYTES, excluded, ignoreRules, LARGE, manifestText, MAX_FILE_BYTES, MAX_FORCED_BYTES, validPath } from "../../src/shared/local";
import { apiRequest } from "./api";
import { browserKey } from "./localBindings";
import type { FileTransfer, LargeFile } from "../../src/shared/local";

type Hash = string | null;
export type Manifest = Record<string, string>;
export interface Conflict {
  path: string;
  local: Hash;
  cloud: Hash;
}
export interface Resolution extends Conflict {
  keep: "local" | "cloud";
}

/** What the last listing of a folder found: what is in sync, and how it divides among the top-level folders. */
export interface ScanInfo {
  files: number;
  bytes: number;
  /** Files over the size limit, named in the listing but left alone. */
  skipped: number;
  /** Every file over MAX_FILE_BYTES with its size, the forced ones too. Left out when there is none. */
  large?: LargeFile[];
  /** Per top-level folder; the files directly in the project's root are under "". */
  folders: Record<string, { files: number; bytes: number }>;
}

/** A file's hash as last computed, kept by its size and modification time so an unchanged file is not read again. */
export type HashCache = Map<string, { size: number; modified: number; hash: string }>;

export interface FileSide {
  /** Set by `list()` on a side that can tell: the browser's folder. */
  scan?: ScanInfo;
  /** How many files the last `list()` had to read and hash, the cache not knowing them as they are now. */
  hashed?: number;
  list(): Promise<Manifest>;
  read(path: string): Promise<{ data: string; hash: string }>;
  write(path: string, base: Hash, data: string | null): Promise<{ hash: Hash }>;
  /**
   * The same two for a sync pass, which moves files too large for one base64 string or one request: `moved` is told
   * how many bytes of a file sent in pieces have gone through. A side without them is read and written whole.
   */
  load?(path: string, moved?: (bytes: number) => void): Promise<{ bytes: ArrayBuffer; hash: string }>;
  save?(path: string, base: Hash, bytes: ArrayBuffer | null, hash: Hash, moved?: (bytes: number) => void): Promise<{ hash: Hash }>;
}

export function localApi<T>(owner: string, path: string, method = "GET", data?: unknown, signal?: AbortSignal) {
  const key = browserKey(owner);
  return apiRequest<T>("/api/local" + path, {
    method, body: JSON.stringify(data), signal, cache: "no-store",
    headers: { "X-Local-Owner": owner, "X-Local-Chunks": "1", ...(key && { "X-Local-Device": key }) },
  });
}

export function cloudFiles(owner: string, id: string, signal: AbortSignal): FileSide {
  const prefix = "/projects/" + encodeURIComponent(id);
  const side: FileSide = {
    list: () => localApi(owner, prefix + "/manifest", "GET", undefined, signal),
    read: (path) => localApi(owner, prefix + "/file?path=" + encodeURIComponent(path), "GET", undefined, signal),
    write: (path, base, data) => localApi(owner, prefix + "/file", "PUT", { path, base, data }, signal),
    async load(path, moved) {
      let whole: Uint8Array<ArrayBuffer> | undefined;
      let offset = 0;
      do {
        const part = await localApi<{ data: string; size: number; hash?: string }>(
          owner, prefix + "/file?path=" + encodeURIComponent(path) + "&offset=" + offset, "GET", undefined, signal);
        const bytes = decode(part.data);
        if (part.hash) return { bytes, hash: part.hash };
        if (!(part.size <= MAX_FORCED_BYTES)) throw new Error("local_too_large");
        whole ??= new Uint8Array(part.size);
        // Changed between two pieces: left for the next pass, like any file that is not what the listing said.
        if (part.size !== whole.length || !bytes.byteLength || offset + bytes.byteLength > whole.length) throw new Error("local_conflict");
        whole.set(new Uint8Array(bytes), offset);
        offset += bytes.byteLength;
        moved?.(offset);
      } while (offset < whole.length);
      return { bytes: whole.buffer, hash: await digest(whole.buffer) };
    },
    async save(path, base, bytes, hash, moved) {
      if (!bytes || bytes.byteLength <= CHUNK_BYTES) return side.write(path, base, bytes && encode(bytes));
      const upload = crypto.randomUUID();
      for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
        const data = encode(bytes.slice(offset, offset + CHUNK_BYTES));
        await localApi(owner, prefix + "/file", "PUT", { path, upload, offset, data }, signal);
        moved?.(Math.min(offset + CHUNK_BYTES, bytes.byteLength));
      }
      return localApi(owner, prefix + "/file", "PUT", { path, base, upload, hash }, signal);
    },
  };
  return side;
}

function checkPath(path: string, exclude: string[]) {
  if (typeof path !== "string" || !validPath(path) || excluded(path, exclude)) throw new Error("local_bad_path");
}

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

async function bytesOf(handle: FileSystemFileHandle, limit: number) {
  const file = await handle.getFile();
  if (file.size > limit) throw new Error("local_too_large");
  return file.arrayBuffer();
}

function encode(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let result = "";
  for (let i = 0; i < bytes.length; i += 16384) {
    result += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(result);
}

function decode(data: string) {
  if (typeof data !== "string" || data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new Error("local_too_large");
  const binary = atob(data);
  if (binary.length > MAX_FILE_BYTES) throw new Error("local_too_large");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface FolderHandle extends FileSystemDirectoryHandle {
  queryPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
  values(): AsyncIterable<FileSystemFileHandle | FolderHandle>;
}

/** More rules than this are not kept: a project's own `.gitignore` files stay far below it. */
const MAX_IGNORE_RULES = 2000;

/**
 * The rules of every `.gitignore` in the folder, the root's first and each deeper one after the ones above it, which
 * is the order git reads them in. A folder that is already left out is not looked into, as git does not either.
 * Only folders are opened, so this costs one pass over the directory names and reads no other file.
 */
export async function gitRules(root: FolderHandle, exclude: string[], signal: AbortSignal): Promise<string[]> {
  const rules: string[] = [];
  async function walk(folder: FolderHandle, prefix: string) {
    signal.throwIfAborted();
    let text = "";
    try {
      const file = await (await folder.getFileHandle(".gitignore")).getFile();
      // A file this large is not a list of rules somebody wrote.
      if (file.size <= 256 * 1024) text = await file.text();
    } catch (error) {
      // Absent, or a folder by that name: no rules here. Anything else (permission, I/O) must stop the pass.
      if (!(error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError"))) throw error;
    }
    if (text) rules.push(...ignoreRules(prefix.slice(0, -1), text));
    if (rules.length > MAX_IGNORE_RULES) rules.length = MAX_IGNORE_RULES;
    const live = [...exclude, ...rules];
    for await (const entry of folder.values()) {
      if (entry.kind !== "directory") continue;
      const path = prefix + entry.name;
      if (!validPath(path) || excluded(path, live, true)) continue;
      await walk(entry, path + "/");
    }
  }
  await walk(root, "");
  return rules;
}

/**
 * Listing must fail as a whole on permission, I/O or size errors. A missing entry means deletion. `forced` names the
 * files synced although they are over the size limit.
 */
export function browserFiles(root: FolderHandle, exclude: string[], signal: AbortSignal, cache?: HashCache, forced: string[] = []): FileSide {
  const limit = (path: string) => forced.includes(path) ? MAX_FORCED_BYTES : MAX_FILE_BYTES;

  async function parent(path: string, create = false) {
    checkPath(path, exclude);
    const parts = path.split("/");
    const name = parts.pop()!;
    let dir: FileSystemDirectoryHandle = root;
    for (const part of parts) {
      signal.throwIfAborted();
      dir = await dir.getDirectoryHandle(part, { create });
    }
    return { dir, name };
  }

  async function current(dir: FileSystemDirectoryHandle, name: string, path: string) {
    try {
      return await digest(await bytesOf(await dir.getFileHandle(name), limit(path)));
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return null;
      throw error;
    }
  }

  const side: FileSide & Required<Pick<FileSide, "load" | "save">> = {
    // No cap on how many files or how much: a large folder takes longer, and the cache keeps later passes short.
    async list() {
      const result: Manifest = Object.create(null);
      const scan: ScanInfo = { files: 0, bytes: 0, skipped: 0, folders: {} };
      let hashed = 0;
      async function walk(folder: FolderHandle, prefix: string) {
        for await (const entry of folder.values()) {
          signal.throwIfAborted();
          const path = prefix + entry.name;
          if (excluded(path, exclude)) continue;
          checkPath(path, exclude);
          if (entry.kind === "directory") {
            await walk(entry, path + "/");
            continue;
          }
          const file = await entry.getFile();
          if (file.size > MAX_FILE_BYTES) (scan.large ??= []).push({ path, size: file.size });
          if (file.size > limit(path)) {
            // Named, so that it does not read as deleted, but not synced.
            result[path] = LARGE;
            scan.skipped++;
            continue;
          }
          const known = cache?.get(path);
          const modified = file.lastModified;
          // A file changed in the last two seconds is read again: an edit within the clock's resolution could
          // leave its size and time as they were.
          if (known && known.size === file.size && known.modified === modified && Date.now() - modified > 2000) {
            result[path] = known.hash;
          } else {
            result[path] = await digest(await file.arrayBuffer());
            hashed++;
            if (cache && typeof modified === "number") cache.set(path, { size: file.size, modified, hash: result[path] });
          }
          const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : "";
          const group = scan.folders[top] ??= { files: 0, bytes: 0 };
          group.files++;
          group.bytes += file.size;
          scan.files++;
          scan.bytes += file.size;
        }
      }
      await walk(root, "");
      side.scan = scan;
      side.hashed = hashed;
      // A file that is gone is forgotten, so the cache kept with the folder does not grow with every rename.
      if (cache) for (const path of cache.keys()) if (!Object.hasOwn(result, path)) cache.delete(path);
      return result;
    },
    async read(path) {
      const { bytes, hash } = await side.load(path);
      return { data: encode(bytes), hash };
    },
    async load(path) {
      try {
        const { dir, name } = await parent(path);
        const bytes = await bytesOf(await dir.getFileHandle(name), limit(path));
        return { bytes, hash: await digest(bytes) };
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotFoundError") throw new Error("local_missing");
        throw error;
      }
    },
    async write(path, base, data) {
      checkPath(path, exclude);
      return side.save(path, base, data === null ? null : decode(data), null);
    },
    async save(path, base, bytes) {
      checkPath(path, exclude);
      if (base !== null && typeof base !== "string") throw new Error("local_conflict");
      if (bytes && bytes.byteLength > limit(path)) throw new Error("local_too_large");
      const { dir, name } = await parent(path, bytes !== null && base === null);
      if (await current(dir, name, path) !== base) throw new Error("local_conflict");
      signal.throwIfAborted();
      if (!bytes) {
        if (base !== null) await dir.removeEntry(name);
        return { hash: null };
      }
      const handle = await dir.getFileHandle(name, { create: base === null });
      const writer = await handle.createWritable();
      try {
        await writer.write(bytes);
        // Chromium stages writes in a temporary file until close(). Check for external edits again.
        const expected = base ?? await digest(new ArrayBuffer(0));
        if (await current(dir, name, path) !== expected) throw new Error("local_conflict");
        signal.throwIfAborted();
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
      return { hash: await digest(bytes) };
    },
  };
  return side;
}

/**
 * The folders directly inside a linked folder, or inside the folder at `path` within it, by name: what the page
 * lists with a switch to leave each out. A folder that is gone has none.
 */
export async function topFolders(root: FolderHandle, path = ""): Promise<string[]> {
  let dir: FileSystemDirectoryHandle = root;
  try {
    for (const part of path ? path.split("/") : []) dir = await dir.getDirectoryHandle(part);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return [];
    throw error;
  }
  const names: string[] = [];
  for await (const entry of (dir as FolderHandle).values()) if (entry.kind === "directory") names.push(entry.name);
  return names.sort((a, b) => a.localeCompare(b));
}

function hashAt(files: Manifest, path: string): Hash {
  return Object.hasOwn(files, path) ? files[path] : null;
}

/** The hash of a listing, the same one the server gives for its copy (`LocalStore.digest`). */
export function manifestDigest(manifest: Manifest) {
  return digest(new TextEncoder().encode(manifestText(manifest)).buffer as ArrayBuffer);
}

/** How many files a pass would move each way, and how many it would stop at. */
export interface Difference {
  upload: number;
  download: number;
  conflicts: number;
}

/** What `reconcile` would do with these two listings, counted and not done. */
export function differences(here: Manifest, there: Manifest, base: Manifest, exclude: string[]): Difference {
  const result: Difference = { upload: 0, download: 0, conflicts: 0 };
  for (const path of new Set([...Object.keys(base), ...Object.keys(here), ...Object.keys(there)])) {
    if (excluded(path, exclude)) continue;
    const left = hashAt(here, path);
    const right = hashAt(there, path);
    if (left === right || left === LARGE || right === LARGE) continue;
    const previous = hashAt(base, path);
    if (right === previous) result.upload++;
    else if (left === previous) result.download++;
    else result.conflicts++;
  }
  return result;
}

function loadFrom(side: FileSide, path: string, moved: (bytes: number) => void) {
  if (side.load) return side.load(path, moved);
  return side.read(path).then(({ data, hash }) => ({ bytes: decode(data), hash }));
}

function saveTo(side: FileSide, path: string, base: Hash, bytes: ArrayBuffer | null, hash: Hash, moved: (bytes: number) => void) {
  return side.save ? side.save(path, base, bytes, hash, moved) : side.write(path, base, bytes && encode(bytes));
}

/** Advance each common ancestor only after both sides agree. An interrupted pass can be retried. */
export async function reconcile(
  local: FileSide, cloud: FileSide, base: Manifest, exclude: string[], choice?: Resolution,
  progress?: (transfer: FileTransfer) => void,
) {
  const [here, there] = await Promise.all([local.list(), cloud.list()]);
  const paths = new Set([...Object.keys(base), ...Object.keys(here), ...Object.keys(there)]);
  const conflicts: Conflict[] = [];
  let uploaded = 0;
  let downloaded = 0;
  let total = 0;
  let skipped = 0;
  let bytes = 0;
  let changed = 0;
  // Too large to travel on either side: left as it is on both, and its ancestor kept, so it is never a deletion.
  const large = (path: string) => hashAt(here, path) === LARGE || hashAt(there, path) === LARGE;
  const visited = new Set<string>();
  for (const path of paths) {
    if (excluded(path, exclude)) {
      paths.delete(path);
      continue;
    }
    checkPath(path, exclude);
    // Avoid treating case-only renames on Windows as independent delete and create operations.
    if (hashAt(here, path) !== hashAt(there, path) && !large(path)) total++;
    const key = path.toLowerCase();
    if (visited.has(key)) throw new Error("local_case_conflict");
    visited.add(key);
  }
  for (const path of paths) {
    if (large(path)) {
      skipped++;
      continue;
    }
    const left = hashAt(here, path);
    const right = hashAt(there, path);
    const previous = hashAt(base, path);
    let next = left;
    if (left !== right) {
      let keep = left === previous ? "cloud" : right === previous ? "local" : null;
      if (!keep && choice?.path === path && choice.local === left && choice.cloud === right) keep = choice.keep;
      if (!keep) {
        conflicts.push({ path, local: left, cloud: right });
        continue;
      }
      const push = keep === "local";
      const tell = (moved: number) =>
        progress?.({ phase: push ? "upload" : "download", total, uploaded, downloaded, bytes: bytes + moved });
      tell(0);
      const source = push ? local : cloud;
      const target = push ? cloud : local;
      next = push ? left : right;
      // A file deleted during an earlier scan may have been recreated by an editor.
      const file = await loadFrom(source, path, tell).catch((error) => {
        if (error.message === "local_missing") return null;
        if (error.message === "local_conflict") return undefined;
        throw error;
      });
      // A file that is no longer what the listings said (a running service's state file, a database's journal, an
      // editor saving) is left for the next pass, with its ancestor as it was: nothing is overwritten on a guess.
      // It used to end the whole pass, so one file a program kept rewriting meant the project never finished.
      if (file === undefined || (file?.hash ?? null) !== next || (file && !push && await digest(file.bytes) !== next)) {
        changed++;
        continue;
      }
      let result: { hash: Hash };
      try {
        result = await saveTo(target, path, push ? right : left, file?.bytes ?? null, next, tell);
      } catch (error) {
        if ((error as Error).message !== "local_conflict") throw error;
        changed++;
        continue;
      }
      if (result.hash !== next) throw new Error("local_conflict");
      if (push) uploaded++;
      else downloaded++;
      if (file) bytes += file.bytes.byteLength;
    }
    if (next === null) delete base[path];
    else Object.defineProperty(base, path, { value: next, enumerable: true, configurable: true, writable: true });
  }
  return { conflicts, uploaded, downloaded, skipped, bytes, changed };
}

export async function handleFileRequest(side: FileSide, input: {
  op: string; path: string; base?: Hash; data?: string | null;
}) {
  if (input.op === "list" && input.path === "") return side.list();
  if (input.op === "read") return side.read(input.path);
  if (input.op === "write" && input.base !== undefined && input.data !== undefined) {
    return side.write(input.path, input.base, input.data);
  }
  throw new Error("local_denied");
}
