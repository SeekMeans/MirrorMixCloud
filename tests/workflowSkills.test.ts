import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { toolSkills } from "../src/catalog/slashCommands";
import { createWorkflowEngine, type AiRequest } from "../src/workflow/engine";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "mm-skills-"));
const put = (file: string, body: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};
const skill = (dir: string, name: string, description = "说明") => put(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`);
const names = (list: { name: string }[]) => list.map((item) => item.name).sort();

describe("the skills a tool has", () => {
  it("lists Claude's: the folder's first, its own, and the account synced last", () => {
    const home = tempDir();
    const cwd = tempDir();
    skill(path.join(cwd, ".claude", "skills"), "review", "项目的");
    skill(path.join(home, ".claude", "skills"), "review", "自己的");
    skill(path.join(home, ".claude", "skills"), "writing");
    const synced = path.join(home, ".claude", "skills", "synced");
    skill(path.join(synced, "old"), "gone");
    skill(path.join(synced, "new"), "pdf");
    utimesSync(path.join(synced, "old"), 1_000, 1_000);
    const found = toolSkills("claude", cwd, home);
    expect(names(found)).toEqual(["anthropic-skills:pdf", "review", "writing"]);
    expect(found.find((item) => item.name === "review")).toMatchObject({ description: "项目的", project: true });
    expect(names(toolSkills("claude", "", home))).toEqual(["anthropic-skills:pdf", "review", "writing"]);
  });

  it("lists Codex's with those of plugins switched on, from the newest version", () => {
    const home = tempDir();
    const codex = path.join(home, ".codex");
    put(path.join(codex, "config.toml"), 'model = "x"\n[plugins."pdf@market"]\nenabled = true\n\n[plugins."off@market"]\nenabled = false\n[other]\nenabled = true\n');
    skill(path.join(codex, "skills"), "plans");
    skill(path.join(codex, "skills", ".system"), "imagegen");
    skill(path.join(codex, "plugins", "cache", "market", "pdf", "1", "skills"), "old");
    skill(path.join(codex, "plugins", "cache", "market", "pdf", "2", "skills"), "read");
    utimesSync(path.join(codex, "plugins", "cache", "market", "pdf", "1"), 1_000, 1_000);
    skill(path.join(codex, "plugins", "cache", "market", "off", "1", "skills"), "no");
    expect(names(toolSkills("codex", "", home))).toEqual(["imagegen", "pdf:read", "plans"]);
  });
});

describe("a skill's description", () => {
  it("is read when written over several lines", () => {
    const home = tempDir();
    put(path.join(home, ".cursor", "skills", "canvas", "SKILL.md"), "---\r\nname: canvas\r\ndescription: >-\r\n  Draws a\r\n  board.\r\nother: x\r\n---\r\n");
    expect(toolSkills("cursor", "", home)).toMatchObject([{ name: "canvas", description: "Draws a board." }]);
  });
});

describe("an AI step with skills", () => {
  const run = async (tool: string, skills: unknown, known?: { name: string; file: string }[]) => {
    const asked: AiRequest[] = [];
    const engine = createWorkflowEngine({
      dir: tempDir(),
      ai: async (request) => {
        asked.push(request);
        return { output: "完成", sessionId: "s1" };
      },
      ...(known ? { skills: () => known } : {}),
    });
    engine.setSettings({ root: path.join(tempDir(), "flows") });
    const flow = engine.save({ name: "流程", steps: [{ id: "a", kind: "ai", name: "写", tool, session: "new", prompt: "写文章", skills }] });
    const started = engine.run(flow.id, "");
    await engine.settled(started.id);
    return { flow, asked, done: engine.getRun(started.id) };
  };

  it("keeps the names and tells the tool to use them, after the prompt", async () => {
    const { flow, asked } = await run("claude", ["Writing", " Writing ", "", 3], [{ name: "writing", file: "C:\\s\\SKILL.md" }]);
    expect(flow.steps[0]).toMatchObject({ skills: ["Writing"] });
    expect(asked[0].prompt.startsWith("写文章\n")).toBe(true);
    expect(asked[0].prompt).toContain("- writing （说明文件：C:\\s\\SKILL.md）");
  });

  it("names them the way Codex takes them", async () => {
    expect((await run("codex", ["plans"])).asked[0].prompt).toContain("\n- $plans");
  });

  it("does not start with a skill the tool does not have", async () => {
    const { asked, done } = await run("claude", ["gone"], []);
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ status: "failed", error: "找不到 skill：gone" });
  });

  it("sends the prompt alone without skills", async () => {
    expect((await run("claude", [], [])).asked[0].prompt).toBe("写文章");
  });
});
