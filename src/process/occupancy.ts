export interface ProcessInfo {
  pid: number;
  parentPid: number;
  commandLine: string;
  name?: string;
  windowTitle?: string;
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
    (processInfo) => processInfo.commandLine.includes(sessionId) && !skipped(processInfo.pid),
  );
}
