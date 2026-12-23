import type { FolderHandle, HashCache, Manifest } from "./localSync";

export interface Binding {
  handle: FolderHandle;
  base: Manifest;
  /** The version of MMC's copy this folder was last in step with, and the hash of this folder's listing then. */
  version?: number;
  digest?: string;
  /** A pass was started and has not yet ended with both sides in step: the page keeps trying, across reloads. */
  unfinished?: boolean;
  /** Each file's hash by its size and time, kept so a reloaded page does not read the whole folder again. */
  seen?: HashCache;
}

// File System Access handles are structured-cloneable. Keep the handle and its own baseline
// together so a replacement directory never inherits another directory's deletion history.
function transaction<T>(work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("mirrormix-local", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("folders");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("folders", "readwrite");
      try {
        const request = work(tx.objectStore("folders"));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function getBinding(owner: string, id: string): Promise<Binding | undefined> {
  return transaction((store) => store.get([owner, id]));
}

export function setBinding(owner: string, id: string, value: Binding) {
  return transaction((store) => store.put(value, [owner, id]));
}

export function forgetBinding(owner: string, id: string) {
  return transaction((store) => store.delete([owner, id]));
}

export function projectLock(owner: string, id: string) {
  return JSON.stringify(["mirrormix-local", owner, id]);
}

export function pickFolder(): Promise<FolderHandle> {
  return (window as typeof window & {
    showDirectoryPicker(options: { mode: "readwrite" }): Promise<FolderHandle>;
  }).showDirectoryPicker({ mode: "readwrite" });
}

export function browserSupported() {
  return typeof window !== "undefined" && window.isSecureContext && "showDirectoryPicker" in window &&
    "indexedDB" in window && !!navigator.locks && !!crypto.subtle;
}

export function browserKey(owner: string) {
  if (!browserSupported()) return;
  const key = "mmc-device:" + owner;
  try {
    if (!localStorage.getItem(key)) localStorage.setItem(key, crypto.randomUUID());
    return localStorage.getItem(key) ?? undefined;
  } catch { return; }
}

export function computerName(owner: string) {
  const key = browserKey(owner);
  if (!key) return "";
  const os = /Windows/.test(navigator.userAgent) ? "Windows" : /Macintosh/.test(navigator.userAgent) ? "Mac" : "PC";
  return localStorage.getItem("mmc-device-name:" + owner) || os + " · " + key.slice(-4);
}

export function renameComputer(owner: string, name: string) {
  localStorage.setItem("mmc-device-name:" + owner, name.trim());
}
