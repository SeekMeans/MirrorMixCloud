import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The paths go in through the environment, one per line, so nothing in a file name is ever read as a command.
const SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($item in ($env:AIMISS_TRASH -split "\`n")) {
  if (-not $item) { continue }
  if (Test-Path -LiteralPath $item -PathType Container) {
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($item, 'OnlyErrorDialogs', 'SendToRecycleBin')
  } elseif (Test-Path -LiteralPath $item -PathType Leaf) {
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($item, 'OnlyErrorDialogs', 'SendToRecycleBin')
  }
}
`;

/**
 * macOS and Linux: into the user's Trash folder (~/.Trash on a Mac, the freedesktop Trash elsewhere), where Finder
 * shows it and it can be dragged back. A name already there gets a time suffix instead of replacing what is there.
 * Asking Finder to do it would also offer "Put Back", but needs an Automation permission prompt the person may never
 * see from a phone, so the files are moved directly. A folder on another volume cannot be renamed into the Trash and
 * is copied there first.
 */
export function moveToTrash(paths: string[], trashDir = defaultTrashDir(), now = Date.now()): void {
  mkdirSync(trashDir, { recursive: true });
  for (const item of paths) {
    if (!item || !existsSync(item)) continue;
    const parsed = path.parse(item);
    let target = path.join(trashDir, parsed.base);
    for (let n = 1; existsSync(target); n += 1) target = path.join(trashDir, `${parsed.name} ${now}${n > 1 ? `-${n}` : ""}${parsed.ext}`);
    try {
      renameSync(item, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      cpSync(item, target, { recursive: true, preserveTimestamps: true });
      rmSync(item, { recursive: true, force: true });
    }
  }
}

function defaultTrashDir(): string {
  if (process.platform === "darwin") return path.join(os.homedir(), ".Trash");
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "Trash", "files");
}

/** Moves files and folders to the Windows Recycle Bin (the Trash on a Mac), where they can be restored. */
export function moveToRecycleBin(paths: string[]): Promise<void> {
  if (process.platform !== "win32") {
    try {
      moveToTrash(paths);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
      { env: { ...process.env, AIMISS_TRASH: paths.join("\n") }, windowsHide: true, timeout: 30_000 },
      (error, _stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message));
        else resolve();
      },
    );
  });
}
