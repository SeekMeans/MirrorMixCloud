// Runs one managed service command asynchronously in the background.
// Detached from MirrorMixCloud, and parentless (see --detach), so long-running services outlive it; child processes run with a hidden
// console and inherit the log file descriptor for stdout/stderr, writing the exit code to exitFile when done.
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);

// "--detach": started by MirrorMixCloud only to start the real runner and leave at once. The runner's parent is then
// gone, so no process tree that holds MirrorMixCloud holds the service: quitting MirrorMixCloud, "taskkill /T" on it,
// or its own tsx watch restart leave the service running. stderr here is the service's log file; the runner gets it
// as its stdout and stderr.
if (args[0] === "--detach") {
  const detachSpec = JSON.parse(Buffer.from(args[1], "base64").toString("utf8"));
  const runnerChild = spawn(process.execPath, [__filename, args[1]], {
    cwd: detachSpec.cwd,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", 2, 2],
  });
  runnerChild.unref();
  try {
    writeFileSync(detachSpec.pidFile, String(runnerChild.pid ?? ""));
  } catch {
    /* MirrorMixCloud reads no PID and reports the start as failed */
  }
  process.exit(0);
}

const spec = JSON.parse(Buffer.from(args[0], "base64").toString("utf8"));
const env = { ...process.env, FORCE_COLOR: "0" };

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

/**
 * macOS and Linux: there is no cmd.exe or PowerShell, so a command line and a .bat/.cmd/.ps1-less script run in the
 * person's login shell (see posixProcess.cjs). .js/.py/.sh keep their own interpreters, as on Windows; python is
 * python3 on a Mac, where plain `python` is usually missing.
 */
function launchPosix() {
  const { shellCommand } = require("../process/posixProcess.cjs");
  const options = { cwd: spec.cwd, stdio: "inherit", env };
  if (spec.kind === "file") {
    const ext = path.extname(spec.file).toLowerCase();
    const args = Array.isArray(spec.args) ? spec.args : [];
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return spawn(process.execPath, [spec.file, ...args], options);
    if (ext === ".py") return spawn("python3", [spec.file, ...args], options);
    if (ext === ".ps1") return spawn("pwsh", ["-NoProfile", "-File", spec.file, ...args], options);
    const quoted = [spec.file, ...args].map((part) => `'${String(part).replace(/'/g, "'\\''")}'`).join(" ");
    const shell = shellCommand(ext === ".sh" ? `bash ${quoted}` : quoted);
    return spawn(shell.file, shell.args, options);
  }
  const shell = shellCommand(spec.command);
  return spawn(shell.file, shell.args, options);
}

function launchChild() {
  if (process.platform !== "win32") return launchPosix();
  if (spec.kind === "file") {
    const ext = path.extname(spec.file).toLowerCase();
    const args = Array.isArray(spec.args) ? spec.args : [];
    if (ext === ".ps1") {
      return spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", spec.file, ...args], {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: "inherit",
        env,
      });
    }
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return spawn(process.execPath, [spec.file, ...args], {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: "inherit",
        env,
      });
    }
    if (ext === ".py") {
      return spawn("python", [spec.file, ...args], {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: "inherit",
        env,
      });
    }
    if (ext === ".sh") {
      return spawn("bash", [spec.file, ...args], {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: "inherit",
        env,
      });
    }
    const argLine = args.length ? ` ${args.join(" ")}` : "";
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"chcp 65001>nul & call ${quoteCmd(spec.file)}${argLine}"`], {
      cwd: spec.cwd,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: "inherit",
      env,
    });
  }
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"chcp 65001>nul & ${spec.command}"`], {
    cwd: spec.cwd,
    windowsHide: true,
    windowsVerbatimArguments: true,
    stdio: "inherit",
    env,
  });
}

function done(code) {
  try {
    writeFileSync(spec.exitFile, code === null || code === undefined ? "" : String(code));
  } catch {
    /* log folder gone */
  }
  process.exit(typeof code === "number" ? code : 1);
}

let child;
try {
  child = launchChild();
} catch {
  done(1);
}

child.on("exit", (code) => done(code));
child.on("error", () => done(null));
