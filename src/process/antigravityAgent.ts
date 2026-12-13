import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Antigravity CLI (`agy`) binary. Runs one prompt per turn in headless streaming-JSON mode (`-p ... --output-format stream-json`),
 * continuing an existing session with `--conversation <id>`.
 */
export interface AntigravityBins {
  exe: string;
  args?: string[];
}

function candidateInDir(dir: string): string | null {
  for (const name of ["agy.exe", "agy.cmd", "agy"]) {
    const full = path.join(dir, name);
    if (existsSync(full)) return full;
  }
  const nested = path.join(dir, "bin");
  if (existsSync(nested)) {
    for (const name of ["agy.exe", "agy.cmd", "agy"]) {
      const full = path.join(nested, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/** Finds `agy` from an explicit path/folder, PATH lookup, or the standard Windows/user install locations. */
export function resolveAntigravity(
  given: string | undefined,
  whereFn?: (name: string) => string[],
  home = os.homedir(),
  localAppData = process.env.LOCALAPPDATA || "",
): AntigravityBins | null {
  if (given) {
    if (existsSync(given)) {
      try {
        if (statSync(given).isDirectory()) {
          const inside = candidateInDir(given);
          if (inside) return { exe: inside };
        } else {
          return { exe: given };
        }
      } catch {
        /* try other locations */
      }
    }
  }

  const onPath = whereFn?.("agy") ?? [];
  for (const entry of onPath) {
    if (entry && existsSync(entry)) return { exe: entry };
  }

  const dirs = [
    localAppData ? path.join(localAppData, "agy", "bin") : "",
    localAppData ? path.join(localAppData, "Programs", "agy") : "",
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "antigravity-cli", "bin"),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const found = candidateInDir(dir);
    if (found) return { exe: found };
  }

  return null;
}

export interface AntigravityRunResult {
  code: number;
  /** Why the run failed, from its stream event or stderr tail. */
  error?: string;
  /** Classified error code (`AUTH`, …), when known. */
  errorCode?: string;
}

export interface AntigravityRun {
  kill: () => void;
  /** The conversation id the run is answering in, resolved as soon as the CLI reports it. */
  session: Promise<string>;
  /** Resolves once the CLI confirms it accepted the prompt (`step_update`), or rejects if it fails before that. */
  started?: Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTH_ERROR = /\b(?:unauthenticated|not\s+(?:signed|logged)\s+in|login\s+required|auth(?:entication)?\s+(?:failed|required|error)|oauth)\b/i;
const NOT_FOUND_ERROR = /\b(?:trajectory not found|conversation not found|not_found)\b/i;

function stringField(obj: Record<string, unknown> | undefined, keys: string[]): string {
  if (!obj) return "";
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function extractAntigravitySessionId(event: Record<string, unknown>): string {
  const direct = stringField(event, ["conversation_id", "conversationId", "session_id", "sessionId"]);
  if (direct) return direct;
  const result = event.result && typeof event.result === "object" ? (event.result as Record<string, unknown>) : undefined;
  const fromResult = stringField(result, ["conversation_id", "conversationId", "session_id", "sessionId"]);
  if (fromResult) return fromResult;
  const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : undefined;
  return stringField(data, ["conversation_id", "conversationId", "session_id", "sessionId"]);
}

function extractEventError(event: Record<string, unknown>): string {
  const kind = stringField(event, ["event", "type"]).toLowerCase();
  const errorValue = event.error;
  if (typeof errorValue === "string" && errorValue.trim()) return errorValue.trim();
  if (errorValue && typeof errorValue === "object") {
    const message = stringField(errorValue as Record<string, unknown>, ["message", "error"]);
    if (message) return message;
  }
  const result = event.result && typeof event.result === "object" ? (event.result as Record<string, unknown>) : undefined;
  if (result) {
    const resError = result.error;
    if (typeof resError === "string" && resError.trim()) return resError.trim();
    if (resError && typeof resError === "object") {
      const message = stringField(resError as Record<string, unknown>, ["message", "error"]);
      if (message) return message;
    }
    const status = stringField(result, ["status"]).toUpperCase();
    if (status && status !== "SUCCESS" && status !== "OK" && status !== "COMPLETED") {
      return stringField(result, ["message"]) || status;
    }
  }
  if (kind === "error" || event.is_error === true) {
    return stringField(event, ["message", "detail"]) || "error";
  }
  return "";
}

/**
 * Runs one Antigravity CLI reply in the background. `sessionId` continues that conversation; without it `agy`
 * creates a new conversation in `cwd` and emits its `conversation_id` in the JSON stream.
 */
export function startAntigravityRun(
  bins: AntigravityBins,
  cwd: string,
  text: string,
  sessionId: string | undefined,
  onExit: (result: AntigravityRunResult) => void,
  /**
   * Which of agy's data folders under ~/.gemini holds the conversation. A conversation made in the Antigravity desktop
   * app lives in `antigravity`, beside the CLI's own `antigravity-cli`, and agy continues it there without the app's
   * window, which is what makes it reachable while the screen is locked.
   */
  appDataDir?: string,
): AntigravityRun {
  const args = [
    ...(bins.args ?? []),
    ...(appDataDir ? [`--app_data_dir=${appDataDir}`] : []),
    "-p",
    text,
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    ...(sessionId ? ["--conversation", sessionId] : []),
  ];
  const isBatch = /\.(?:cmd|bat)$/i.test(bins.exe);
  const child: ChildProcess = spawn(bins.exe, args, {
    cwd,
    windowsHide: true,
    shell: isBatch,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let resolveSession: (id: string) => void = () => {};
  let rejectSession: (error: Error) => void = () => {};
  const session = new Promise<string>((resolve, reject) => {
    resolveSession = resolve;
    rejectSession = reject;
  });
  session.catch(() => {});
  if (sessionId) resolveSession(sessionId);

  let resolveStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  let pending = "";
  let error = "";
  let stderr = "";

  const onLine = (line: string) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      const uuid = line.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
      if (uuid && UUID.test(uuid)) resolveSession(uuid);
      return;
    }
    if (!event || typeof event !== "object") return;
    const foundId = extractAntigravitySessionId(event);
    if (foundId) resolveSession(foundId);
    const kind = stringField(event, ["event", "type"]).toLowerCase();
    if (kind === "step_update") resolveStarted();
    const foundError = extractEventError(event);
    if (foundError) error = foundError;
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onLine(line);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
  });
  child.on("error", (failure) => {
    rejectSession(failure);
    onExit({ code: 1, error: failure.message });
  });
  child.on("exit", (code) => {
    if (pending.trim()) onLine(pending);
    const detail = error || stderr.trim().slice(-400);
    const errorCode = AUTH_ERROR.test(detail) ? "AUTH" : NOT_FOUND_ERROR.test(detail) ? "NOT_FOUND" : "";
    rejectSession(new Error(detail || "no session"));
    const failed = (code ?? 1) !== 0 || Boolean(error);
    if (!failed) resolveStarted();
    onExit({ code: failed ? code || 1 : 0, ...(failed ? { error: detail, ...(errorCode ? { errorCode } : {}) } : {}) });
  });

  return {
    kill() {
      child.kill();
    },
    session,
    started,
  };
}
