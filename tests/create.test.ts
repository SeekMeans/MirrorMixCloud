import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodeClaudeProject } from "../src/process/launch";
import { createSupervisor, type SupervisorOptions } from "../src/process/supervisor";
import { cleanSessionName, createSessionNames } from "../src/settings/sessionNames";
import { createHiddenSessions } from "../src/settings/hiddenSessions";
import { asksForTrust, trustKeys } from "../src/transcript/screen";

const NL = String.fromCharCode(13, 10);

const CLAUDE_TRUST = [
  " Accessing workspace:",
  " E:\\work",
  " Quick safety check: Is this a project you created or one you trust?",
  " ❯ No, exit",
  "   Yes, I trust this folder",
  " Enter to confirm · Esc to cancel",
];
const CODEX_TRUST = [
  "  Trust this folder? Codex can read, edit, and run files here.",
  "› 1. Trust and continue",
  "  2. Back to Agent Command Center",
  "  enter continue · esc back",
];

describe("the folder-trust question", () => {
  it("is recognised on both CLIs' screens and answered with the right keys", () => {
    expect(asksForTrust(CLAUDE_TRUST)).toBe(true);
    expect(trustKeys(CLAUDE_TRUST, "trust")).toBe("\u001b[B\r");
    expect(trustKeys(CLAUDE_TRUST, "cancel")).toBe("\r");
    expect(asksForTrust(CODEX_TRUST)).toBe(true);
    expect(trustKeys(CODEX_TRUST, "trust")).toBe("\r");
    expect(trustKeys(CODEX_TRUST, "cancel")).toBe("\u001b[B\r");
    expect(asksForTrust(["> ", "? for shortcuts"])).toBe(false);
    expect(trustKeys(["> "], "trust")).toBeNull();
  });
});

describe("creating a session from the page", () => {
  it("trusts the folder by itself when told to, once, and is ready for a message", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-autotrust-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const written: string[] = [];
    let emit: (data: string) => void = () => {};
    const supervisor = createSupervisor({
      autoTrust: true,
      autoTrustDelayMs: 20,
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: path.join(root, "sessions"), claudeDataDir: "" },
      listProcesses: () => [],
      pollMs: 20,
      spawn: () => {
        setTimeout(() => {
          emit(CLAUDE_TRUST.join(NL));
          // The menu is drawn again before the answer lands: it must not be answered twice.
          emit("\u001b[2J\u001b[H" + CLAUDE_TRUST.join(NL));
        }, 10);
        return {
          pid: 42,
          write: (data: string) => {
            written.push(data);
            if (data.endsWith("\r")) setTimeout(() => emit("\u001b[2J\u001b[H> " + NL + "? for shortcuts"), 30);
          },
          resize() {},
          kill() {},
          onData: (callback: (data: string) => void) => {
            emit = callback;
          },
          onExit() {},
        };
      },
    });
    const view = await supervisor.create("claude", cwd, { allowNew: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(written).toEqual(["\u001b[B\r"]);
    expect(supervisor.getSession("claude", view.id).question).toBeUndefined();
    supervisor.dispose();
  });

  it("confirms a terminal menu the page cannot read, in the projects told to, and leaves readable ones", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-automenu-"));
    const cwd = path.join(root, "work");
    mkdirSync(cwd, { recursive: true });
    const written: string[] = [];
    let emit: (data: string) => void = () => {};
    const IDLE = "\u001b[2J\u001b[H> " + NL + "? for shortcuts";
    // Ticks to set, no question the page can turn into buttons: one highlighted numbered row, no second option.
    const ODD = ["Pick what to keep", "", "❯ 1. [x] Everything", "", "Space to toggle"].join(NL);
    const supervisor = createSupervisor({
      autoAnswer: (folder) => folder === cwd,
      autoTrustDelayMs: 20,
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: path.join(root, "sessions"), claudeDataDir: "" },
      listProcesses: () => [],
      pollMs: 20,
      spawn: () => {
        setTimeout(() => emit(IDLE), 10);
        return {
          pid: 43,
          write: (data: string) => {
            written.push(data);
            if (data === "\r") setTimeout(() => emit(IDLE), 10);
          },
          resize() {},
          kill() {},
          onData: (callback: (data: string) => void) => {
            emit = callback;
          },
          onExit() {},
        };
      },
    });
    await supervisor.create("claude", cwd, { allowNew: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(written).toEqual([]);
    // A numbered list in a reply, nothing highlighted: not a menu, so nothing is pressed.
    emit("\u001b[2J\u001b[H1. first" + NL + "2. second" + NL);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(written).toEqual([]);
    // A question the page shows as buttons stays for the person.
    emit("\u001b[2J\u001b[HDo you want to proceed?" + NL + "❯ 1. Yes" + NL + "  2. No" + NL);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(written).toEqual([]);
    emit("\u001b[2J\u001b[H" + ODD);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(written).toEqual(["\r"]);
    supervisor.dispose();
  });

  it("starts Claude Code under a chosen id, asks about trust, then takes messages", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-create-"));
    const cwd = path.join(root, "work");
    const project = path.join(root, "projects", encodeClaudeProject(cwd));
    mkdirSync(cwd, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, "old.jsonl"), JSON.stringify({ type: "user", cwd, message: { role: "user", content: "以前的会话" } }));
    const launched: string[][] = [];
    const written: string[] = [];
    let emit: (data: string) => void = () => {};
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: path.join(root, "projects"), codexSessionsDir: path.join(root, "sessions"), claudeDataDir: "" },
      listProcesses: () => [],
      pollMs: 20,
      spawn: (request) => {
        launched.push(request.args);
        setTimeout(() => emit(CLAUDE_TRUST.join(NL)), 10);
        return {
          pid: 41,
          write: (data: string) => {
            written.push(data);
            // Trusted: the menu goes away and the input line shows.
            if (data.endsWith("\r") && data.includes("\u001b[B")) emit("\u001b[2J\u001b[H> " + NL + "? for shortcuts");
          },
          resize() {},
          kill() {},
          onData: (callback: (data: string) => void) => {
            emit = callback;
          },
          onExit() {},
        };
      },
    });

    const view = await supervisor.create("claude", cwd);
    expect(launched[0]?.[0]).toBe("--session-id");
    expect(view.id).toBe(launched[0]?.[1]);
    expect(view).toMatchObject({ status: "running", question: "trust", sendEnabled: false });

    supervisor.answer("claude", view.id, "trust");
    expect(written).toEqual(["\u001b[B\r"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = supervisor.getSession("claude", view.id);
    expect(after.question).toBeUndefined();
    expect(after.sendEnabled).toBe(true);

    await supervisor.send("claude", view.id, "你好");
    expect(written.slice(-2)).toEqual(["\u001b[200~你好\u001b[201~", "\r"]);
    supervisor.dispose();
  });
});

describe("creating a Claude session through the desktop app", () => {
  const setup = (createDesktop: (folder: string, text: string) => Promise<void>, canCreate = true, extra: Partial<SupervisorOptions> = {}) => {
    const root = mkdtempSync(path.join(tmpdir(), "aimiss-desk-create-"));
    const cwd = path.join(root, "work");
    const projects = path.join(root, "projects");
    const project = path.join(projects, encodeClaudeProject(cwd));
    mkdirSync(cwd, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, "old.jsonl"), JSON.stringify({ type: "user", cwd, message: { role: "user", content: "以前的会话" } }));
    const launched: string[][] = [];
    const written: string[] = [];
    const supervisor = createSupervisor({
      bins: { claudeExe: "claude.exe", nodeExe: "node.exe", codexJs: "codex.js" },
      roots: { claudeProjectsDir: projects, codexSessionsDir: path.join(root, "sessions"), claudeDataDir: "" },
      listProcesses: () => [],
      pollMs: 20,
      createDesktop,
      desktopCanCreate: () => canCreate,
      ...extra,
      spawn: (request) => {
        launched.push(request.args);
        let emit: (data: string) => void = () => {};
        setTimeout(() => emit("> " + NL + "? for shortcuts"), 10);
        return {
          pid: 42,
          write: (data: string) => { written.push(data); },
          resize() {},
          kill() {},
          onData: (callback: (data: string) => void) => { emit = callback; },
          onExit() {},
        };
      },
    });
    return { supervisor, root, cwd, project, launched, written };
  };

  it("waits for the first message, starts the session in the app and follows the file it writes", async () => {
    const asked: Array<[string, string]> = [];
    const { supervisor, cwd, project, launched } = setup(async (folder, text) => { asked.push([folder, text]); });
    const draft = await supervisor.create("claude", cwd);
    expect(draft).toMatchObject({ status: "running", sendEnabled: true });
    expect(launched).toEqual([]);

    await supervisor.send("claude", draft.id, "桌面版里新建");
    expect(asked).toEqual([[cwd, "桌面版里新建"]]);
    expect(supervisor.getSession("claude", draft.id).sendEnabled).toBe(false);

    writeFileSync(path.join(project, "desk-made.jsonl"), JSON.stringify({ type: "user", sessionId: "desk-made", cwd, message: { role: "user", content: "桌面版里新建" } }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(supervisor.getSession("claude", draft.id)).toMatchObject({ id: "desk-made", attached: "claude", sendEnabled: true });
    expect(launched).toEqual([]);
    supervisor.dispose();
  });

  it("keeps the name given on the page, also once the session moves to the id the app gave it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aimiss-names-"));
    const names = createSessionNames(path.join(dir, "session-names.json"));
    const madeHere = createHiddenSessions(path.join(dir, "created-sessions.json"));
    const { supervisor, cwd, project } = setup(async () => {}, true, { names, madeHere });
    const draft = await supervisor.create("claude", cwd, { name: "整理纪要" });
    expect(draft.title).toBe("整理纪要");
    await supervisor.send("claude", draft.id, "开始吧");
    writeFileSync(path.join(project, "desk-named.jsonl"), JSON.stringify({ type: "user", sessionId: "desk-named", cwd, timestamp: new Date().toISOString(), message: { role: "user", content: "开始吧" } }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(supervisor.getSession("claude", draft.id)).toMatchObject({ id: "desk-named", title: "整理纪要" });
    // Saved under the real id, so the list keeps the name after MirrorMixCloud restarts.
    expect(createSessionNames(path.join(dir, "session-names.json")).get("claude", "desk-named")).toBe("整理纪要");
    const row = supervisor.catalog().claude.flatMap((group) => group.sessions).find((session) => session.id === "desk-named");
    expect(row?.title).toBe("整理纪要");
    // Started here, so the list lets it be deleted (a phone slides the row left); one from the tool does not.
    expect(row?.deletable).toBe(true);
    expect(supervisor.catalog().claude.flatMap((group) => group.sessions).find((session) => session.id === "old")?.deletable).toBeUndefined();
    // 工作台's busiest conversations name it the way the list does, not by its first message.
    expect(supervisor.todayStats?.().top.find((item) => item.id === "desk-named")?.title).toBe("整理纪要");
    // Renamed from the row's 编辑: kept for the page; an empty name goes back to the tool's own title.
    expect(supervisor.rename("claude", "desk-named", "  周会  纪要 ").title).toBe("周会 纪要");
    expect(createSessionNames(path.join(dir, "session-names.json")).get("claude", "desk-named")).toBe("周会 纪要");
    expect(supervisor.catalog().claude.flatMap((group) => group.sessions).find((session) => session.id === "desk-named")?.title).toBe("周会 纪要");
    expect(supervisor.rename("claude", "desk-named", "").title).toBe("开始吧");
    expect(() => supervisor.rename("claude", "no-such-session", "x")).toThrow();
    supervisor.dispose();
  });

  it("keeps a session name to one short line", () => {
    expect(cleanSessionName("  a\n  b ")).toBe("a b");
    expect(cleanSessionName(42)).toBe("");
    expect([...cleanSessionName("长".repeat(200))]).toHaveLength(80);
  });

  it("starts the session in its own Claude Code under the same id when the app cannot", async () => {
    const { supervisor, cwd, launched, written } = setup(async () => { throw new Error("missing"); });
    const draft = await supervisor.create("claude", cwd);
    await supervisor.send("claude", draft.id, "命令行里新建");
    expect(launched[0]).toEqual(expect.arrayContaining(["--session-id", draft.id]));
    expect(written).toEqual(["\u001b[200~命令行里新建\u001b[201~", "\r"]);
    expect(supervisor.getSession("claude", draft.id)).toMatchObject({ id: draft.id, attached: "process" });
    supervisor.dispose();
  });

  it("starts at once in its own Claude Code when the app cannot take a new session now", async () => {
    const { supervisor, cwd, launched } = setup(async () => { throw new Error("must not be asked"); }, false);
    const view = await supervisor.create("claude", cwd);
    expect(launched[0]).toEqual(expect.arrayContaining(["--session-id", view.id]));
    supervisor.dispose();
  });
});
