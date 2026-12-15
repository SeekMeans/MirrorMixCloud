import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { posix } from "../src/process/posix";
import { keySeal, keyUnseal, posixSeal, posixUnseal } from "../src/settings/secrets";
import { moveToTrash } from "../src/process/recycleBin";
import { deepseekExeFrom, resolveDeepseek } from "../src/process/deepseekAgent";
import { defaultCursorAgentRoot, defaultCursorStateDb } from "../src/process/cursorAgent";
import { resolveClaudeDataDir } from "../src/catalog/claudeData";
import { resolveLaunchSpec } from "../src/services/serviceManager";

const temp = (name: string) => mkdtempSync(path.join(tmpdir(), `mm-mac-${name}-`));

describe("posix process helpers", () => {
  it("reads ps and lsof output and orders a tree deepest first", () => {
    const processes = posix.parsePs("  1     0\n 10     1\n 11    10\n 12    11\n 20     1\n");
    expect(processes).toHaveLength(5);
    expect(posix.descendants(processes, 10)).toEqual([12, 11]);
    const listeners = posix.parseLsof(["p501", "cnode", "n127.0.0.1:3789", "n[::1]:3790", "p77", "cPython", "n*:8000", ""].join("\n"));
    expect(listeners).toEqual([
      { port: 3789, pid: 501, name: "node", address: "127.0.0.1" },
      { port: 3790, pid: 501, name: "node", address: "::1" },
      { port: 8000, pid: 77, name: "Python", address: "*" },
    ]);
  });

  it("runs a typed command in the person's login shell", () => {
    expect(posix.shellCommand("npm run dev", { SHELL: "/bin/bash" }, "darwin")).toEqual({ file: "/bin/bash", args: ["-lc", "npm run dev"] });
    expect(posix.shellCommand("ls", {}, "darwin")).toEqual({ file: "/bin/zsh", args: ["-lc", "ls"] });
  });
});

describe("secrets outside Windows", () => {
  it("seals with the Keychain key and still opens values saved as plain base64", () => {
    const key = randomBytes(32);
    const sealed = posixSeal("口令-123", key);
    expect(sealed.startsWith("mmk1:")).toBe(true);
    expect(sealed).not.toContain(Buffer.from("口令-123").toString("base64"));
    expect(posixUnseal(sealed, () => key)).toBe("口令-123");
    expect(keyUnseal(keySeal("x", key), key)).toBe("x");
    // Saved before the Keychain was used.
    expect(posixUnseal(Buffer.from("old-token").toString("base64"), () => key)).toBe("old-token");
    // No key: base64, as before; a Keychain-sealed value then cannot be opened.
    expect(posixUnseal(posixSeal("plain", null), () => null)).toBe("plain");
    expect(() => posixUnseal(sealed, () => null)).toThrow();
    expect(() => posixUnseal(sealed, () => randomBytes(32))).toThrow();
  });
});

describe("moving deleted files to the Trash", () => {
  it("moves files and folders in without replacing what is already there", () => {
    const root = temp("trash");
    const trash = path.join(root, ".Trash");
    const file = path.join(root, "a.jsonl");
    const folder = path.join(root, "session");
    writeFileSync(file, "one");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "inside.txt"), "two");
    moveToTrash([file, folder, path.join(root, "missing")], trash, 1234);
    expect(existsSync(file) || existsSync(folder)).toBe(false);
    expect(readFileSync(path.join(trash, "a.jsonl"), "utf8")).toBe("one");
    expect(readFileSync(path.join(trash, "session", "inside.txt"), "utf8")).toBe("two");
    writeFileSync(file, "again");
    moveToTrash([file], trash, 1234);
    expect(readdirSync(trash).sort()).toEqual(["a 1234.jsonl", "a.jsonl", "session"]);
  });
});

describe("finding the other tools on a Mac", () => {
  it("finds DeepSeek Harness in its app bundle, from /Applications or a running app", () => {
    const home = temp("dsh");
    const app = path.join(home, "Applications", "DeepSeek Harness.app");
    const exe = path.join(app, "Contents", "MacOS", "DeepSeek Harness");
    mkdirSync(path.dirname(exe), { recursive: true });
    mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
    writeFileSync(exe, "");
    writeFileSync(path.join(app, "Contents", "Resources", "app.asar"), "");
    const cli = path.join(app, "Contents", "Resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
    expect(resolveDeepseek(app, undefined, "darwin", home)).toEqual({ exe, cli });
    expect(resolveDeepseek(undefined, exe, "darwin", "/nowhere")).toEqual({ exe, cli });
    expect(deepseekExeFrom(`${exe} --some-flag`)).toBe(exe);
    expect(deepseekExeFrom(`"C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe" --x`)).toBe("C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe");
  });

  it("knows where Cursor and the Claude desktop app keep their data", () => {
    expect(defaultCursorStateDb("darwin", {}, "/Users/me")).toBe(path.join("/Users/me", "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"));
    expect(defaultCursorStateDb("win32", { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "/x")).toBe(path.join("C:\\Users\\me\\AppData\\Roaming", "Cursor", "User", "globalStorage", "state.vscdb"));
    expect(defaultCursorAgentRoot("darwin", {}, "/Users/me")).toBe(path.join("/Users/me", ".local", "share", "cursor-agent"));
    const home = temp("claude");
    const sessions = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions", "a", "b");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(sessions, "local_1.json"), "{}");
    expect(resolveClaudeDataDir({}, "darwin", home)).toBe(path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions"));
    expect(resolveClaudeDataDir({}, "linux", home)).toBe("");
  });
});

describe("服务管理 scripts on a Mac", () => {
  it("writes an inline script as a shell script, and PowerShell only when chosen", () => {
    const dir = temp("scripts");
    const base = { id: "c1", name: "x", cwd: dir, mode: "script" as const, command: "echo hi\r\nnpm run dev" };
    const shell = resolveLaunchSpec(base as never, dir, "darwin");
    expect(shell).toMatchObject({ kind: "file", file: path.join(dir, "c1.sh") });
    expect(readFileSync(path.join(dir, "c1.sh"), "utf8")).toBe("echo hi\nnpm run dev\n");
  });
});
