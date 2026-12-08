export interface ProcessInfo {
  pid: number;
  parentPid: number;
  commandLine: string;
  name?: string;
  windowTitle?: string;
}

const AGENT_EXEC = /^(?:claude|codex|node)(?:\.exe)?$/i;
const AGENT_CLI = /(?:^|[\s"'\\/])(?:claude(?:-code)?|codex)(?:\.exe|\.cmd|\.js|\.mjs)?(?:[\s"'\\/]|$)/i;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True only when this process is an actual Claude Code or Codex CLI holding `sessionId` via its resume/session flag.
 * Unrelated programs (browsers using a session's scratchpad dir, shells inspecting transcripts, etc.) must not block
 * MirrorMixCloud from reconnecting.
 */
function holdsSession(processInfo: ProcessInfo, sessionId: string): boolean {
  const commandLine = processInfo.commandLine;
  if (!commandLine || !commandLine.includes(sessionId)) return false;
  if (processInfo.name && !AGENT_EXEC.test(processInfo.name)) return false;
  if (!AGENT_CLI.test(commandLine)) return false;
  const id = escapeRegex(sessionId);
  return new RegExp(`(?:--resume|--session-id|-r|\\bresume)(?:=|\\s+)["']?${id}["']?(?:\\s|$)`, "i").test(commandLine);
}

/**
 * Another program on this PC holds the session: its id is on a command line that is neither ours nor, through
 * `ignoredPids`, one of the tools' own desktop apps. The apps run their sessions through the same command line
 * (Claude's app starts `claude --resume=<id>` itself), and MirrorMixCloud resumes a session beside them on
 * purpose — it only ever talks to a tool through the CLI — so their processes are passed in here and skipped.
 * What is left is a command line the person opened themselves, where a second one really would collide.
 */
export function isOccupied(sessionId: string, processes: ProcessInfo[], ownedPids: number[], ignoredPids: number[] = []): boolean {
  if (!sessionId) return false;
  const skip = new Set([...ownedPids, ...ignoredPids]);
  const byPid = new Map(processes.map((processInfo) => [processInfo.pid, processInfo]));

  const skipped = (pid: number) => {
    const seen = new Set<number>();
    let current = pid;
    while (current && !seen.has(current)) {
      if (skip.has(current)) return true;
      seen.add(current);
      current = byPid.get(current)?.parentPid ?? 0;
    }
    return false;
  };

  return processes.some(
    (processInfo) => holdsSession(processInfo, sessionId) && !skipped(processInfo.pid),
  );
}
