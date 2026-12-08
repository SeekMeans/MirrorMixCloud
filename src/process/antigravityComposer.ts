import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "antigravityComposer.ps1");

interface ComposerResponse {
  id?: string;
  ok?: boolean;
  error?: string;
  text?: string;
}

/**
 * Drives the open Antigravity desktop window via Windows UI Automation for conversations that live in
 * `~/.gemini/antigravity` (which the `agy` CLI cannot continue). Replies are still read back from `transcript.jsonl`.
 */
export function createAntigravityComposer() {
  let child: ChildProcessWithoutNullStreams | null = null;
  let chain: Promise<void> = Promise.resolve();
  let nextId = 1;
  const waiters = new Map<string, { owner: ChildProcessWithoutNullStreams; settle: (response: ComposerResponse) => void }>();

  const failThoseOf = (owner: ChildProcessWithoutNullStreams) => {
    for (const [id, waiter] of [...waiters]) {
      if (waiter.owner !== owner) continue;
      waiters.delete(id);
      waiter.settle({ ok: false, error: "failed" });
    }
  };

  const ensure = () => {
    if (child && child.exitCode === null) return;
    // -STA is required for System.Windows.Forms.Clipboard in Windows PowerShell 5.1.
    const started = spawn("powershell.exe", ["-STA", "-NoProfile", "-NoLogo", "-File", scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = started;
    started.stderr.on("data", (chunk) => {
      const line = String(chunk).trim();
      if (line) console.error(`[antigravity window] ${line}`);
    });
    const lines = createInterface({ input: started.stdout });
    lines.on("line", (line) => {
      let response: ComposerResponse;
      try {
        response = JSON.parse(line) as ComposerResponse;
      } catch {
        return;
      }
      const waiter = response.id ? waiters.get(response.id) : undefined;
      if (!waiter || !response.id) return;
      waiters.delete(response.id);
      waiter.settle(response);
    });
    started.on("exit", () => {
      if (child === started) child = null;
      failThoseOf(started);
    });
  };

  const request = (op: "send" | "stop" | "dump", title: string, text = "", replace = false) => {
    const run = chain.then(
      () =>
        new Promise<ComposerResponse>((resolve, reject) => {
          ensure();
          const target = child;
          if (!target) {
            reject(new Error("failed"));
            return;
          }
          const id = String(nextId++);
          const timer = setTimeout(() => {
            waiters.delete(id);
            if (child === target) child = null;
            target.kill();
            resolve({ ok: false, error: "failed" });
          }, 25_000);
          waiters.set(id, {
            owner: target,
            settle: (response) => {
              clearTimeout(timer);
              resolve(response);
            },
          });
          target.stdin.write(
            `${JSON.stringify({
              id,
              op,
              ...(replace ? { replace: true } : {}),
              title: Buffer.from(title, "utf8").toString("base64"),
              text: Buffer.from(text, "utf8").toString("base64"),
            })}\n`,
          );
        }),
      () => Promise.reject(new Error("failed")),
    );
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return {
    async submit(title: string, text: string, replaceDraft = false) {
      const response = await request("send", title, text, replaceDraft);
      if (response.ok) return;
      const detail = response.text ? Buffer.from(response.text, "base64").toString("utf8") : "";
      console.warn(`[antigravity window] could not send to "${title}": ${response.error || "failed"}${detail ? ` (${detail})` : ""}`);
      throw new Error(response.error || "failed");
    },
    async stop(title: string) {
      const response = await request("stop", title, "");
      if (response.ok) return;
      const detail = response.text ? Buffer.from(response.text, "base64").toString("utf8") : "";
      if (response.error !== "idle") {
        console.warn(`[antigravity window] could not stop "${title}": ${response.error || "failed"}${detail ? ` (${detail})` : ""}`);
      }
      throw new Error(response.error || "failed");
    },
    async dump(title = "") {
      await request("dump", title, "");
    },
    dispose() {
      child?.kill();
      child = null;
    },
  };
}
