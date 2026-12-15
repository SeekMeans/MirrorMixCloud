// macOS and Linux stand-ins for what Windows does with cmd.exe, Get-CimInstance, Get-NetTCPConnection and
// `taskkill /T /F`. CommonJS, because the detached runners (taskRunner.cjs, serviceRunner.cjs and their restarters)
// load it with require() as well as the TypeScript server; it only uses ps, lsof and signals, all present on a Mac.
const { execFile, execFileSync } = require("node:child_process");

/**
 * The shell a command line typed into 任务 or 服务管理 runs in: the person's own login shell, so it sees the PATH their
 * Terminal has (Homebrew, nvm, pyenv). MirrorMixCloud started from a launcher or a tray app inherits a bare PATH, and
 * `npm run dev` there would otherwise be "command not found".
 */
function loginShell(env = process.env, platform = process.platform) {
  const own = typeof env.SHELL === "string" ? env.SHELL.trim() : "";
  return own || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
}

function shellCommand(command, env = process.env, platform = process.platform) {
  return { file: loginShell(env, platform), args: ["-lc", command] };
}

/** `ps -axo pid=,ppid=` → every process and its parent. */
function parsePs(output) {
  const processes = [];
  for (const line of String(output).split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)/);
    if (match) processes.push({ pid: Number(match[1]), parentPid: Number(match[2]) });
  }
  return processes;
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` → each listening TCP port, the process holding it and that process's name.
 * lsof prints one field per line: `p<pid>` starts a process, `c<name>` names it, `n<address>:<port>` is a socket.
 * `address` is the bound address (`*` for every interface), so callers can leave out what is not on loopback.
 */
function parseLsof(output) {
  const listeners = [];
  let pid = 0;
  let name = "";
  for (const line of String(output).split("\n")) {
    const tag = line[0];
    const value = line.slice(1).trim();
    if (tag === "p") {
      pid = Number(value);
      name = "";
    } else if (tag === "c") {
      name = value;
    } else if (tag === "n" && pid) {
      const at = value.lastIndexOf(":");
      const port = Number(value.slice(at + 1));
      if (at < 0 || !Number.isInteger(port) || port <= 0) continue;
      const address = value.slice(0, at).replace(/^\[|\]$/g, "");
      listeners.push({ port, pid, name, address });
    }
  }
  return listeners;
}

const OPTIONS = { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 };

function run(file, args) {
  return new Promise((resolve) => {
    // lsof exits 1 when nothing matches; what it printed is still the answer.
    execFile(file, args, OPTIONS, (_error, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });
}

/** Processes and listening ports, the same snapshot Windows reads with Win32_Process and Get-NetTCPConnection. */
async function readSnapshot() {
  const [ps, lsof] = await Promise.all([run("ps", ["-axo", "pid=,ppid="]), run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])]);
  return { processes: parsePs(ps), listeners: parseLsof(lsof) };
}

/** Every descendant of `root`, deepest first, so children go before the parents that would restart them. */
function descendants(processes, root) {
  const children = new Map();
  for (const { pid, parentPid } of processes) {
    if (!children.has(parentPid)) children.set(parentPid, []);
    children.get(parentPid).push(pid);
  }
  const order = [];
  const seen = new Set([root]);
  const walk = (pid) => {
    for (const child of children.get(pid) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      walk(child);
      order.push(child);
    }
  };
  walk(root);
  return order;
}

function signal(pid, sig) {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * `taskkill /pid <pid> /T /F`: the process and everything it started, at once. The tree is read from ps first; the
 * process group is signalled too, because the runners start their command detached (a group of its own) and a
 * program that double-forked has left the tree but not the group. A pid that is not a group leader just refuses that.
 */
function killTreeWith(processes, pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  for (const child of descendants(processes, pid)) signal(child, "SIGKILL");
  signal(-pid, "SIGKILL");
  signal(pid, "SIGKILL");
}

function killTreeSync(pid) {
  let processes = [];
  try {
    processes = parsePs(execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    /* without the list, the process and its group still go */
  }
  killTreeWith(processes, pid);
}

async function killTree(pid) {
  killTreeWith(parsePs(await run("ps", ["-axo", "pid=,ppid="])), pid);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

module.exports = { loginShell, shellCommand, parsePs, parseLsof, readSnapshot, descendants, killTree, killTreeSync, alive };
