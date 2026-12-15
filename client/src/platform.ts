/**
 * The operating system of the computer MirrorMixCloud runs on (not the browser's): the settings answer carries it,
 * and every settings read records it here. Examples, hints and the command-line helpers follow it, so a Mac shows
 * ~/project paths and zsh commands while Windows keeps its D:\ paths and cmd.exe ones. Until the first answer it is
 * unknown, and the Windows wording stays, as before.
 */
let platform = "";

export function setServerPlatform(value: unknown): void {
  if (typeof value === "string" && value) platform = value;
}

export function serverPlatform(): string {
  return platform;
}

/** The computer is a Mac or Linux: no cmd.exe, PowerShell, DPAPI or drive letters. */
export function posixServer(): boolean {
  return platform !== "" && platform !== "win32";
}

/** A Windows example on Windows (or before the platform is known), the POSIX one elsewhere. */
export function byServer<T>(windows: T, posix: T): T {
  return posixServer() ? posix : windows;
}
