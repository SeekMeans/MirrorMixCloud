import { createRequire } from "node:module";

/**
 * Typed access to posixProcess.cjs, which the detached .cjs runners also require. The logic lives in one CommonJS
 * file so the server and those runners stop processes the same way on macOS and Linux.
 */
export interface PosixListener {
  port: number;
  pid: number;
  /** The listening program's name, as lsof prints it (`node`, `Python`). */
  name: string;
  /** The bound address: `127.0.0.1`, `::1`, `*` for every interface. */
  address: string;
}

export interface PosixProcess {
  loginShell(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
  shellCommand(command: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): { file: string; args: string[] };
  parsePs(output: string): Array<{ pid: number; parentPid: number }>;
  parseLsof(output: string): PosixListener[];
  readSnapshot(): Promise<{ processes: Array<{ pid: number; parentPid: number }>; listeners: PosixListener[] }>;
  descendants(processes: Array<{ pid: number; parentPid: number }>, root: number): number[];
  killTree(pid: number): Promise<void>;
  killTreeSync(pid: number): void;
  alive(pid: number): boolean;
}

export const posix = createRequire(import.meta.url)("./posixProcess.cjs") as PosixProcess;

export const isWindows = process.platform === "win32";
