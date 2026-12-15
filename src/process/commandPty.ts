import os from "node:os";
import type { TerminalProject } from "../shared/terminalScope";

/** Ordinary command terminals use the system ConPTY renderer, which matches xterm 5's resize handling. */
export function commandPtyCompatibility() {
  const buildNumber = Number(os.release().split(".")[2]);
  const windowsPty: TerminalProject["windowsPty"] = process.platform === "win32"
    ? { backend: buildNumber >= 18309 ? "conpty" : "winpty", buildNumber }
    : undefined;
  return {
    windowsPty,
    // The bundled ConPTY 1.23 passthrough renderer and xterm 5 disagree about cursor position after resize.
    // Keep the previous backend available explicitly, without changing the AI session PTYs.
    useConptyDll: process.platform === "win32" && process.env.MIRRORMIX_COMMAND_CONPTY_DLL === "1",
  };
}

/**
 * The shell a page terminal runs. Windows keeps cmd.exe (ComSpec), as before. macOS and Linux have no cmd.exe, so
 * starting it failed on every ＋ and the project stayed at "暂无终端"; they get the person's own shell instead, as a
 * login shell (`-l`) so it reads ~/.zprofile and friends and finds what Homebrew, nvm and the like put on PATH.
 */
export function commandShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] } {
  if (platform === "win32") return { file: env.ComSpec || "cmd.exe", args: [] };
  const fallback = platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  return { file: env.SHELL?.trim() || fallback, args: ["-l"] };
}
