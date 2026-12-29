import { existsSync, statSync } from "node:fs";
import { modelAllowed } from "../shared/roles";
import path from "node:path";
import type { LaunchRequest, ToolBins, ToolId } from "../shared/types";

/**
 * The folder name Claude Code keeps a project's transcripts under. Claude Code turns every character that is not an
 * ASCII letter or digit into "-", not only the drive colon and slashes: "D:\WorkSpace\工作" is stored under
 * "D--WorkSpace---". Keeping the Chinese characters pointed a new session at a file that never appears, so its first
 * message stayed "等待送达" while Claude was already answering it.
 */
export function encodeClaudeProject(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

export function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLocaleLowerCase() === path.resolve(right).toLocaleLowerCase();
}

/** A PTY must advertise its terminal type explicitly; Windows does not apply node-pty's name to env. */
export function terminalEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (typeof value === "string") env[key] = value;
  if (!env.TERM?.trim() || env.TERM.toLowerCase() === "dumb") env.TERM = "xterm-256color";
  if (!env.COLORTERM) env.COLORTERM = "truecolor";
  return env;
}

/**
 * Terminal output with its colour, cursor and window-title sequences removed. Claude Code's screen also switches
 * character sets (ESC ( B, ESC ( 0) and saves the cursor (ESC 7); left in, they show up in the page as stray "(B0".
 */
function plainOutput(output: string): string {
  return output
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[()*+][0-9A-Za-z]/g, "")
    .replace(/\u001b[78=>DEHMc]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * Learn a compatibility override from the CLI's startup error: an older config value, or a desktop
 * executable that needs --no-daemon because it does not ship a complete background-server package.
 */
export function codexConfigFix(output: string): string[] | null {
  if (plainOutput(output).includes("this CLI has no complete local package")) return ["--no-daemon"];
  const match = plainOutput(output).match(
    /Error loading config\.toml: unknown variant `[^`]*`, expected (?:one of )?`([^`]+)`[^\r\n]*\s+in `([A-Za-z0-9_.]+)`/,
  );
  return match ? ["-c", `${match[2]}="${match[1]}"`] : null;
}

/** What a short-lived process printed, for telling the person why it would not stay up. */
export function exitNote(output: string): string {
  const plain = plainOutput(output);
  if (plain.length > 2000) return "";
  return plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 300);
}

/** The model a Claude session started from MirrorMixCloud begins on. A resumed session keeps the one it had. */
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

export function launchSpec(
  tool: ToolId,
  cwd: string,
  bins: ToolBins,
  sessionId?: string,
  codexOptions: string[] = [],
  /** A new Claude session started under this id, so it is known before its transcript exists. */
  newSessionId?: string,
  /** Pass the first message at launch when terminal input is unavailable. */
  initialPrompt?: string,
  /** The only models this Claude session may be on (a role of 用户管理); none for no limit. */
  claudeModels: string[] = [],
): LaunchRequest {
  if (tool === "claude") {
    // Claude Code's own allowlist, so `/model` typed into its terminal is held to the role as well. A new session
    // starts on the usual model when the role has it, otherwise on the first one it does have.
    const fence = claudeModels.length ? ["--settings", JSON.stringify({ availableModels: claudeModels })] : [];
    const first = modelAllowed(claudeModels, DEFAULT_CLAUDE_MODEL) ? DEFAULT_CLAUDE_MODEL : claudeModels[0];
    return {
      file: bins.claudeExe,
      args: sessionId
        ? [...fence, "--resume", sessionId, ...(initialPrompt ? [initialPrompt] : [])]
        : newSessionId ? [...fence, "--session-id", newSessionId, "--model", first] : fence,
      cwd,
    };
  }
  // Suppress the update menu before the TUI renders it, only for MMC-launched sessions.
  codexOptions = [...(bins.codexArgs ?? []), "-c", "check_for_update_on_startup=false", ...codexOptions];
  const args = sessionId ? [...codexOptions, "resume", sessionId] : codexOptions;
  if (initialPrompt) args.push("--", initialPrompt);
  return {
    file: bins.codexExe ?? bins.nodeExe,
    args: bins.codexExe ? args : [bins.codexJs, ...args],
    cwd,
  };
}

/**
 * npm puts a global shim next to its prefix (`nodejs/claude.cmd` → `nodejs/node_modules/...`) and a project shim
 * inside `node_modules/.bin`, which is already beside the package. The same CLI, two directory layouts.
 */
function packageBin(shim: string, ...segments: string[]): string {
  const dir = path.dirname(shim);
  const modules = path.basename(dir).toLowerCase() === ".bin" ? path.dirname(dir) : path.join(dir, "node_modules");
  return path.join(modules, ...segments);
}

/**
 * The CLI this app declares in package.json. where.exe only searches PATH, so the copy under node_modules stays
 * invisible unless npm itself started the process and prepended node_modules/.bin.
 *
 * On Windows the platform package ships `claude.exe`. Elsewhere it ships a plain `claude`, and the wrapper's
 * `bin/claude.exe` is only a stub script that prints "native binary not installed" until the package's install script
 * has copied the real one over it (npm 12 and pnpm skip install scripts), so the platform package comes first there.
 * pnpm keeps the platform package beside the wrapper inside its own store rather than in node_modules/@anthropic-ai,
 * so that sibling, found through the wrapper's real path, is tried too.
 */
export function projectCliPaths(
  appRoot: string,
  name: string,
  arch = process.arch,
  platform: NodeJS.Platform = process.platform,
  realPath: (file: string) => string = (file) => file,
): string[] {
  const modules = path.join(appRoot, "node_modules");
  if (name === "codex") return [path.join(modules, "@openai", "codex", "bin", "codex.js")];
  if (name !== "claude") return [];
  const scope = path.join(modules, "@anthropic-ai");
  const wrapper = path.join(scope, "claude-code");
  if (platform !== "win32") {
    const pkg = `claude-code-${platform}-${arch}`;
    let store = "";
    try {
      store = path.join(path.dirname(realPath(wrapper)), pkg, "claude");
    } catch {
      /* the wrapper is not installed */
    }
    const candidates = [
      path.join(scope, pkg, "claude"),
      path.join(wrapper, "node_modules", "@anthropic-ai", pkg, "claude"),
      ...(store ? [store] : []),
      path.join(wrapper, "bin", "claude.exe"),
    ];
    return [...new Set(candidates)];
  }
  const winPackage = `claude-code-win32-${arch}`;
  // npm may nest the optional platform package. It can run even when the postinstall link was skipped.
  return [
    path.join(wrapper, "node_modules", "@anthropic-ai", winPackage, "claude.exe"),
    path.join(scope, winPackage, "claude.exe"),
    path.join(wrapper, "bin", "claude.exe"),
  ];
}

/**
 * Whether a Claude Code file found on disk can actually run. Outside Windows the npm wrapper's `bin/claude.exe` is a
 * kilobyte-sized stub until its install script ran (see projectCliPaths); picking it would start a CLI that only prints
 * an install error, ahead of a working `claude` on PATH. The real binary is hundreds of megabytes.
 */
export function runnableClaude(file: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return true;
  try {
    // A platform package folder without its package.json is the remains of an interrupted install, not a package: on
    // one Mac it held an unsigned, half-written `claude` that macOS killed at once (exit 137) on every launch.
    const dir = path.dirname(file);
    if (path.basename(dir).startsWith("claude-code-") && !existsSync(path.join(dir, "package.json"))) return false;
    return statSync(file).size > 1_000_000;
  } catch {
    return false;
  }
}

/**
 * Where the Claude Code and Codex CLIs are. One that is not installed is left empty: MirrorMixCloud still runs, follows
 * the desktop apps and Cursor, and says so only when that CLI would have to be started.
 */
export function resolveBins(
  where: (name: string) => string | string[] | null,
  nodeExe: string,
  readHelp?: (file: string) => string,
  fileExists: (file: string) => boolean = () => true,
  platform: NodeJS.Platform = process.platform,
): ToolBins {
  const candidates = (name: string) => {
    const result = where(name);
    return typeof result === "string" ? [result] : result ?? [];
  };
  // On Windows PATH holds npm's .cmd/.ps1 shims, which a PTY cannot start, so the real claude.exe behind them is used.
  // Elsewhere what `which` finds (the native installer's ~/.local/bin/claude, a Homebrew or npm symlink) runs as is.
  const claudeExe = candidates("claude").map((shim) => platform !== "win32" || shim.toLowerCase().endsWith("claude.exe")
    ? shim
    : packageBin(shim, "@anthropic-ai", "claude-code", "bin", "claude.exe")).find(fileExists) ?? "";
  let codexExe: string | undefined;
  let codexJs = "";
  for (const candidate of candidates("codex")) {
    const lower = candidate.toLowerCase();
    if (lower.endsWith(".exe")) {
      // Keep PATH precedence for the TUI, but also find a complete package for background commands.
      if (!codexJs && !codexExe && fileExists(candidate)) codexExe = candidate;
      continue;
    }
    const script = lower.endsWith("codex.js") ? candidate : packageBin(candidate, "@openai", "codex", "bin", "codex.js");
    if (!fileExists(script)) continue;
    codexJs = script;
    break;
  }
  let codexArgs: string[] = [];
  if (codexExe && readHelp) {
    try {
      if (readHelp(codexExe).includes("--no-daemon")) codexArgs = ["--no-daemon"];
    } catch { /* older installations keep the error-guided compatibility retry */ }
  }
  return { claudeExe, nodeExe, codexJs, ...(codexExe ? { codexExe } : {}), ...(codexArgs.length ? { codexArgs } : {}) };
}
