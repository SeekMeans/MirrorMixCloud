// Runs tsx with stdin closed, on every platform. `tsx watch` restarts the server whenever Enter is pressed in its
// terminal, and every restart kills the Claude/Codex CLIs the server hosts in node-pty, so the scripts used to append
// `< NUL`. That redirect only exists in cmd.exe; macOS and Linux shells fail with "NUL: No such file or directory".
// Spawning tsx ourselves with stdin set to "ignore" gives the same closed stdin everywhere.
//
// Usage: node scripts/no-stdin.mjs <tsx arguments...>
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// Resolving tsx's own CLI file and running it with this Node avoids `tsx.cmd` shims and `shell: true` on Windows.
const tsxCli = require.resolve("tsx/cli");

const child = spawn(process.execPath, [tsxCli, ...process.argv.slice(2)], {
  stdio: ["ignore", "inherit", "inherit"],
});

// Ctrl+C reaches the whole console process group, tsx included, so this launcher only has to stay alive until tsx has
// finished shutting the server down, then exit with its status.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}

child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
