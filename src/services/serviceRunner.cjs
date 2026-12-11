// Runs one managed service command asynchronously in the background.
// Detached from MirrorMixCloud so long-running services survive server restarts; child processes run with a hidden
// console and inherit the log file descriptor for stdout/stderr, writing the exit code to exitFile when done.
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const path = require("node:path");

const [payloadArg] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(payloadArg, "base64").toString("utf8"));
const env = { ...process.env, FORCE_COLOR: "0" };

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function launchChild() {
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
