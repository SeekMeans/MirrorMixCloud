// Restarts a managed service command whose process tree holds MirrorMixCloud itself.
// Hands off to a detached second copy outside the tree so stopping the tree does not stop the restart.
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [mode, payload] = process.argv.slice(2);

if (mode === "--hand-off") {
  spawn(process.execPath, [__filename, "--run", payload], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
  process.exit(0);
}

const job = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeJson(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temp, file);
}

(async () => {
  await sleep(400);
  const pids = Array.isArray(job.oldPids) && job.oldPids.length ? job.oldPids : [job.oldPid];
  for (const pid of pids) {
    try {
      if (process.platform === "win32") execFileSync("taskkill.exe", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else require("../process/posixProcess.cjs").killTreeSync(pid);
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 100 && pids.some((pid) => alive(pid)); i++) await sleep(100);
  await sleep(800);

  const logDir = path.join(job.dir, "service-manager-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${job.commandId}.log`);
  const exitFile = path.join(logDir, `${job.commandId}.exit`);
  try {
    fs.unlinkSync(exitFile);
  } catch {
    /* none */
  }
  const startedAt = new Date().toISOString();
  const fd = fs.openSync(logFile, "a");
  fs.writeSync(fd, `\n── ${startedAt}  ${job.label}  (重启)\n`);
  const runnerPayload = Buffer.from(JSON.stringify({ ...job.launch, exitFile }), "utf8").toString("base64");
  const child = spawn(process.execPath, [path.join(__dirname, "serviceRunner.cjs"), runnerPayload], {
    cwd: job.launch.cwd,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  fs.closeSync(fd);

  const runsFile = path.join(job.dir, "service-manager-runs.json");
  let runs = {};
  try {
    runs = JSON.parse(fs.readFileSync(runsFile, "utf8"));
  } catch {
    /* none yet */
  }
  runs[job.commandId] = { pid: child.pid, startedAt };
  writeJson(runsFile, runs);
  process.exit(0);
})();
