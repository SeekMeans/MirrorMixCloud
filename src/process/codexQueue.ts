import { spawn } from "node:child_process";
import type { ToolBins } from "../shared/types";

/** What `queueCodexMessage` needs of a spawned process, so a test can stand in for one. */
export interface QueueChild {
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "close", listener: (code: number | null) => void): void;
  stdout?: { on(event: "data", listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: "data", listener: (chunk: unknown) => void): void } | null;
  kill(): void;
}

export type QueueSpawn = (file: string, args: string[], cwd: string) => QueueChild;

export class CodexDaemonElevationError extends Error {}

/**
 * Queue must discover the shared server. Prefer the npm package when the native TUI uses --no-daemon.
 * --resume asks the daemon to pick the thread up afterwards. A failed resume is only a warning.
 */
export function codexQueueSpec(bins: ToolBins, id: string, cwd: string, text: string, extraArgs: string[] = []): { file: string; args: string[] } {
  const options = ["queue", "--thread", id, `--message=${text}`, "--resume", "-C", cwd, ...extraArgs];
  if (bins.codexExe && (!bins.codexJs || !bins.codexArgs?.includes("--no-daemon"))) {
    return { file: bins.codexExe, args: options };
  }
  return { file: bins.nodeExe, args: [bins.codexJs, ...options] };
}

/** Prefer the actual error over any startup warnings the CLI prints before it. */
function failureLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /^error\b/i.test(line)) ?? lines.find((line) => !/^warning\b/i.test(line)) ?? lines[0] ?? "";
}

/**
 * Hands a message to a Codex session through its local daemon.
 * The interactive terminal stops reading while the screen is locked; the daemon does not need that terminal.
 * What the command printed travels with the error: without it a refusal is indistinguishable from a crash,
 * and the page can only guess at what to tell the person.
 */
export async function queueCodexMessage(
  bins: ToolBins,
  id: string,
  cwd: string,
  text: string,
  extraArgs: string[] = [],
  // `--resume` waits on the daemon, which can be busy with a reply of its own, so this is not a short wait.
  options: { spawnFn?: QueueSpawn; timeoutMs?: number } = {},
): Promise<void> {
  if (!bins.codexExe && !bins.codexJs) throw new Error("Codex 命令行没找到");
  const spawnFn: QueueSpawn =
    options.spawnFn ?? ((file, args, where) => spawn(file, args, { cwd: where, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }) as QueueChild);
  const timeoutMs = options.timeoutMs ?? 45_000;
  const { file, args } = codexQueueSpec(bins, id, cwd, text, extraArgs);
  const run = (command: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawnFn(file, command, cwd);
    let said = "";
    const keep = (chunk: unknown) => {
      if (said.length < 4_000) said += String(chunk);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("等了太久没有回应"));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(failureLine(said) || `exit ${code ?? 1}`));
    });
  });
  // Codex can persist a queued message without the daemon, but only the daemon can resume it
  // in the background. Keep workspace-specific sandbox overrides on the existing queue path.
  if (!extraArgs.length) {
    const prefix = file === bins.nodeExe ? [bins.codexJs] : [];
    try {
      await run([...prefix, "app-server", "daemon", "start"]);
    } catch (error) {
      if (error instanceof Error && /start the Windows daemon from a non-elevated terminal/i.test(error.message)) {
        throw new CodexDaemonElevationError(error.message);
      }
      throw error;
    }
  }
  await run(args);
}
