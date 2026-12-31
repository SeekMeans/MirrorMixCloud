import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkflowStep } from "../client/src/api";
import { before, findStep, outputsBefore, pathProblem, renameOutput, renameStep, toggleReply } from "../client/src/workflowSteps";
import { createWorkflowEngine, type AiRequest, type CommandRequest } from "../src/workflow/engine";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "mm-outputs-"));

/** `command` returns the files it writes into the folder, and maybe an exit code. */
function engineWith(command: (request: CommandRequest) => { files?: Record<string, string>; exitCode?: number } = () => ({})) {
  const asked: AiRequest[] = [];
  const ran: string[] = [];
  const root = path.join(tempDir(), "flows");
  const engine = createWorkflowEngine({
    dir: tempDir(),
    ai: async (request) => {
      asked.push(request);
      return { output: "完成", sessionId: `s${asked.length}` };
    },
    command: async (request) => {
      ran.push(request.command);
      const { files = {}, exitCode = 0 } = command(request);
      for (const [file, body] of Object.entries(files)) writeFileSync(path.join(request.cwd, file), body);
      return { output: "printed", exitCode };
    },
  });
  engine.setSettings({ root });
  const run = async (name: string, steps: unknown[]) => {
    const flow = engine.save({ name, steps });
    const started = engine.run(flow.id, "");
    await engine.settled(started.id);
    return engine.getRun(started.id);
  };
  return { asked, ran, root, run };
}

const command = (id: string, more: object = {}) => ({ id, kind: "command", name: id, command: `run ${id}`, ...more });
const ai = (id: string, more: object = {}) => ({ id, kind: "ai", name: id, tool: "claude", session: "new", prompt: `do ${id}`, ...more });
const file = (name: string) => ({ path: name, note: "" });

describe("a command's outputs and inputs", () => {
  it("makes the output's folder first, records the file and hands it on", async () => {
    const { run, asked } = engineWith(() => ({ files: { "out/report.txt": "3 passed" } }));
    const done = await run("报告", [command("测试", { writes: [file("out/report.txt")] }), ai("总结", { reads: ["out/report.txt"] })]);
    expect(done.status).toBe("ok");
    expect(done.steps[0].files).toEqual([{ path: "out/report.txt", ok: true, bytes: 8 }]);
    expect(asked[0].prompt).toContain("- out/report.txt");
  });

  it("fails when an output is not written, unless the command itself was allowed to fail", async () => {
    const step = command("测试", { writes: [file("a.txt")], failOnError: false });
    expect((await engineWith().run("漏写", [step])).steps[0]).toMatchObject({ status: "failed", error: "没有写出：a.txt" });
    expect(await engineWith(() => ({ exitCode: 1 })).run("可失败", [step])).toMatchObject({ status: "ok", steps: [{ files: [{ ok: false }] }] });
  });

  it("does not start while an input is missing", async () => {
    const { run, ran } = engineWith();
    expect((await run("缺", [command("用", { reads: ["no.txt"] })])).error).toBe("要读的文件还没有：no.txt");
    expect(ran).toEqual([]);
  });

  it("refuses an output outside the folder", async () => {
    const { run, ran } = engineWith();
    expect((await run("越界", [command("写", { writes: [file("../x.txt")] })])).status).toBe("failed");
    expect(ran).toEqual([]);
  });
});

describe("files in references and branches", () => {
  it("puts a file's text into a loop's list", async () => {
    const { run, asked } = engineWith(() => ({ files: { "list.txt": "\uFEFFa\nb\n" } }));
    await run("逐行", [
      command("列出", { writes: [file("list.txt")] }),
      { id: "l", kind: "loop", name: "循环", mode: "each", list: "{{文件.list.txt}}", max: 5, body: [ai("做", { prompt: "做 {{循环.当前项}}" })] },
    ]);
    expect(asked.map((request) => request.prompt)).toEqual(["做 a", "做 b"]);
  });

  it("leaves out the files of a branch not taken, an old copy from an earlier run too", async () => {
    const { run, asked, root } = engineWith();
    mkdirSync(path.join(root, "分支"), { recursive: true });
    writeFileSync(path.join(root, "分支", "old.md"), "old");
    const done = await run("分支", [
      {
        id: "i",
        kind: "if",
        name: "条件",
        condition: { source: "", op: "empty", value: "" },
        then: [],
        else: [ai("界面", { writes: [file("old.md"), file("ui.md")] })],
      },
      ai("汇总", { reads: ["old.md", "ui.md"] }),
    ]);
    expect(done.status).toBe("ok");
    expect(asked[0].prompt).toBe("do 汇总");
  });
});

describe("choosing earlier outputs in the editor", () => {
  const steps = [
    ai("设计", { writes: [file("a.md")] }),
    {
      id: "条件",
      kind: "if",
      name: "条件",
      condition: { source: "{{设计.输出}}{{文件.a.md}}", op: "not_empty", value: "" },
      then: [command("后端", { reads: ["a.md"], writes: [file("b.md")] })],
      else: [ai("别的", { writes: [file("c.md")] })],
    },
    ai("汇总", { prompt: "看 {{设计.输出}} 和 {{设计稿.输出}}", reads: ["a.md", "b.md"] }),
  ] as WorkflowStep[];

  it("lists steps inside an earlier condition, but not the other branch of one's own", () => {
    expect(outputsBefore(steps, "汇总").map((item) => [item.name, item.files.map((entry) => entry.path)])).toEqual([
      ["设计", ["a.md"]],
      ["后端", ["b.md"]],
      ["别的", ["c.md"]],
    ]);
    expect(before(steps, "别的").earlier.map((step) => step.name)).toEqual(["设计"]);
  });

  it("keeps an input ticked when its path changes", () => {
    const edited = [ai("设计", { writes: [file("docs/a.md")] }), ...steps.slice(1)] as WorkflowStep[];
    const after = renameOutput(edited, "a.md", "docs/a.md");
    expect(findStep(after, "汇总")).toMatchObject({ reads: ["docs/a.md", "b.md"] });
    expect(findStep(after, "后端")).toMatchObject({ reads: ["docs/a.md"] });
    expect(findStep(after, "条件")).toMatchObject({ condition: { source: "{{设计.输出}}{{文件.docs/a.md}}" } });
    // Still written under the old path by a step: that is the one meant.
    expect(renameOutput(steps, "a.md", "x.md")).toBe(steps);
  });

  it("carries references along when a step is renamed", () => {
    const edited = [ai("方案", { id: "设计" }), ...steps.slice(1)] as WorkflowStep[];
    expect(findStep(renameStep(edited, "设计", "方案"), "汇总")).toMatchObject({ prompt: "看 {{方案.输出}} 和 {{设计稿.输出}}" });
  });

  it("ticks a reply into the prompt and back out", () => {
    expect(toggleReply("评审", "实现")).toBe("评审\n\n{{实现.输出}}");
    expect(toggleReply(toggleReply("评审", "实现"), "实现")).toBe("评审");
  });

  it("says when an output path cannot be used", () => {
    expect(pathProblem("docs/a.md")).toBe("");
    for (const bad of ["../a.md", "C:\\a.md", "docs/"]) expect(pathProblem(bad)).not.toBe("");
  });
});
