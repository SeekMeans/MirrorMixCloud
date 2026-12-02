import { spawn } from "node:child_process";
import type { ToolBins } from "../shared/types";

/** What `queueCodexMessage` needs of a spawned process, so a test can stand in for one. */
export interface QueueChild {
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit", listener: (code: number | null) => void): void;
  stdout?: { on(event: "data", listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: "data", listener: (chunk: unknown) => void): void } | null;
  kill(): void;
}

export type QueueSpawn = (file: string, args: string[], cwd: string) => QueueChild;

/**
 * The command that hands a message to a Codex session through its local daemon. A native install is run
 * directly, as `launchSpec` does; an npm install goes through Node. `--resume` asks the daemon to pick the
 * thread up afterwards, and says itself that a failed resume is only a warning.
 */
export function codexQueueSpec(bins: ToolBins, id: string, cwd: string, text: string, extraArgs: string[] = []): { file: string; args: string[] } {
  const options = [...(bins.codexArgs ?? []), "queue", "--thread", id, "--message", text, "--resume", "-C", cwd, ...extraArgs];
  return bins.codexExe ? { file: bins.codexExe, args: options } : { file: bins.nodeExe, args: [bins.codexJs, ...options] };
}

/** The first line of what the command printed, for saying why it would not go through. */
function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? "";
}

/**
 * Hands a message to a Codex session through its local daemon.
 * The interactive terminal stops reading while the screen is locked; the daemon does not need that terminal.
 * What the command printed travels with the error: without it a refusal is indistinguishable from a crash,
 * and the page can only guess at what to tell the person.
 */
export function queueCodexMessage(
  bins: ToolBins,
  id: string,
  cwd: string,
  text: string,
  extraArgs: string[] = [],
  // `--resume` waits on the daemon, which can be busy with a reply of its own, so this is not a short wait.
  options: { spawnFn?: QueueSpawn; timeoutMs?: number } = {},
): Promise<void> {
  const spawnFn: QueueSpawn =
    options.spawnFn ?? ((file, args, where) => spawn(file, args, { cwd: where, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }) as QueueChild);
  const timeoutMs = options.timeoutMs ?? 45_000;
  return new Promise((resolve, reject) => {
    if (!bins.codexExe && !bins.codexJs) {
      reject(new Error("Codex 命令行没找到"));
      return;
    }
    const { file, args } = codexQueueSpec(bins, id, cwd, text, extraArgs);
    const child = spawnFn(file, args, cwd);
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
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(firstLine(said) || `exit ${code ?? 1}`));
    });
  });
}
