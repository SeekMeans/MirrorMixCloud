import { beforeEach, describe, expect, it } from "vitest";
import { LineTracker, readHistory, rememberCommand, scriptCommands, suggest } from "../client/src/cmdSuggest";

describe("命令行联想", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.assign(globalThis, {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    });
  });

  it("offers lines that start with what is typed first, history before scripts before everyday commands", () => {
    const found = suggest("npm r", {
      history: ["npm run lint", "git status"],
      scripts: ["npm run dev", "npm run lint"],
      shortcuts: [],
      common: ["npm run build"],
    });
    expect(found.map((item) => [item.command, item.source])).toEqual([
      ["npm run lint", "history"],
      ["npm run dev", "script"],
      ["npm run build", "common"],
    ]);
  });

  it("falls back to lines that contain the text, and never offers what is already typed", () => {
    expect(suggest("status", { history: ["git status"], common: [] }).map((item) => item.command)).toEqual(["git status"]);
    expect(suggest("git status", { history: ["git status"], common: [] })).toEqual([]);
    // One letter only matches from the start.
    expect(suggest("t", { history: ["git status", "tsc"], common: [] }).map((item) => item.command)).toEqual(["tsc"]);
    expect(suggest("   ", { history: ["git status"] })).toEqual([]);
  });

  it("keeps each folder's history apart, newest first and without repeats", () => {
    rememberCommand("E:\\a\\", "npm run dev");
    rememberCommand("E:\\a", "git status");
    rememberCommand("E:\\A", "npm run dev");
    rememberCommand("E:\\b", "dir");
    rememberCommand("E:\\a", "   ");
    expect(readHistory("e:\\a")).toEqual(["npm run dev", "git status"]);
    expect(readHistory("E:\\b")).toEqual(["dir"]);
  });

  it("reads npm scripts from package.json, and nothing from anything else", () => {
    expect(scriptCommands(JSON.stringify({ scripts: { dev: "vite", test: "vitest", "build:web": "vite build" } }))).toEqual([
      "npm run dev",
      "npm test",
      "npm run build:web",
    ]);
    expect(scriptCommands("not json")).toEqual([]);
    expect(scriptCommands("{}")).toEqual([]);
  });

  it("follows a line typed straight through, and gives up on it once the cursor moves", () => {
    const line = new LineTracker();
    expect(line.feed("npm rn")).toBeNull();
    line.feed("\u007fun dev");
    expect(line.line).toBe("npm run dev");
    expect(line.feed("\r")).toBe("npm run dev");
    expect(line.line).toBe("");

    line.feed("git st");
    line.feed("\u001b[D");
    expect(line.lost).toBe(true);
    // The line after Enter is trusted again, but the lost one is not reported as run.
    expect(line.feed("\r")).toBeNull();
    expect(line.lost).toBe(false);

    line.feed("dir");
    line.feed("\u0003");
    expect(line.line).toBe("");
  });
});
