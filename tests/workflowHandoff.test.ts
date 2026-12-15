import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWorkflowEngine, fileIn, inputValues, type AiRequest, type ModelRequest } from "../src/workflow/engine";

const tempDir = (prefix = "mm-handoff-") => mkdtempSync(path.join(os.tmpdir(), prefix));

/** An engine whose AI tool writes `files` (path → text) into the folder it was asked to work in. */
function engineWith(write: (request: AiRequest) => Record<string, string | undefined> = () => ({}), model?: (request: ModelRequest) => Promise<string>) {
  const asked: AiRequest[] = [];
  const root = path.join(tempDir(), "flows");
  const engine = createWorkflowEngine({
    dir: tempDir(),
    ai: async (request) => {
      asked.push(request);
      for (const [file, body] of Object.entries(write(request))) {
        if (body === undefined) continue;
        const full = path.join(request.workspace, file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, body);
      }
      return { output: "完成", sessionId: `s${asked.length}` };
    },
    command: async () => ({ output: "", exitCode: 0 }),
    model,
  });
  engine.setSettings({ root });
  return { engine, asked, root };
}

describe("typed inputs", () => {
  const asked = [
    { key: "需求", type: "text" as const, required: true },
    { key: "端口", type: "int" as const, default: "8080" },
    { key: "要界面", type: "bool" as const },
    { key: "框架", type: "enum" as const, options: ["React", "Vue"], default: "React" },
  ];

  it("fills in defaults and evens out yes/no", () => {
    expect(inputValues(asked, { 需求: " 登录页 ", 要界面: "是" })).toEqual({ 需求: "登录页", 端口: "8080", 要界面: "true", 框架: "React" });
    expect(inputValues(asked, { 需求: "x", 端口: 3000, 要界面: false, 框架: "Vue" })).toEqual({ 需求: "x", 端口: "3000", 要界面: "false", 框架: "Vue" });
  });

  it("names the input that is missing or wrong", () => {
    expect(() => inputValues(asked, {})).toThrow(expect.objectContaining({ code: "input_required", detail: "需求" }));
    expect(() => inputValues(asked, { 需求: "x", 端口: "8o80" })).toThrow(expect.objectContaining({ code: "input_invalid", detail: "端口" }));
    expect(() => inputValues(asked, { 需求: "x", 框架: "Svelte" })).toThrow(expect.objectContaining({ code: "input_invalid", detail: "框架" }));
  });

  it("hands each value to the steps as {{输入.<key>}}", async () => {
    const { engine, asked: sent } = engineWith();
    const flow = engine.save({
      name: "带参数",
      inputs: [...asked, { key: "a.b{c}", type: "text" }],
      steps: [{ id: "a", kind: "ai", name: "做", tool: "claude", session: "new", prompt: "做 {{输入.需求}}，端口 {{输入.端口}}，界面 {{输入.要界面}}" }],
    });
    expect(flow.inputs?.map((input) => input.key)).toEqual(["需求", "端口", "要界面", "框架", "abc"]);
    const run = engine.run(flow.id, { 需求: "登录页", 要界面: true });
    await engine.settled(run.id);
    expect(sent[0].prompt).toBe("做 登录页，端口 8080，界面 true");
    expect(engine.getRun(run.id)).toMatchObject({ status: "ok", inputs: { 需求: "登录页", 端口: "8080" } });
    expect(() => engine.run(flow.id, {})).toThrow("input_required");
  });
});

describe("file handoff between AI steps", () => {
  const design = {
    id: "d",
    kind: "ai",
    name: "需求分析",
    tool: "claude",
    session: "new",
    prompt: "分析 {{输入}}",
    writes: [
      { path: "docs/技术方案.md", note: "接口与数据结构" },
      { path: "docs/UI规范.md", note: "页面与组件" },
    ],
  };
  const backend = { id: "b", kind: "ai", name: "后端", tool: "codex", session: "new", prompt: "实现后端", reads: ["docs/技术方案.md"], writes: [{ path: "server/README.md", note: "" }] };
  const ui = { id: "u", kind: "ai", name: "界面", tool: "antigravity", session: "new", prompt: "实现界面", reads: ["docs/UI规范.md", "server/README.md"] };

  it("tells each tool what to read and write, and checks the files were written", async () => {
    const { engine, asked, root } = engineWith((request) =>
      request.tool === "claude" ? { "docs/技术方案.md": "API", "docs/UI规范.md": "UI" } : request.tool === "codex" ? { "server/README.md": "run" } : {},
    );
    const flow = engine.save({ name: "需求到界面", steps: [design, backend, ui] });
    const folder = path.join(root, "需求到界面");
    expect(existsSync(folder)).toBe(true);
    const run = engine.run(flow.id, "登录页");
    await engine.settled(run.id);
    const done = engine.getRun(run.id);
    expect(done.status).toBe("ok");
    expect(asked.map((request) => [request.tool, request.workspace, request.name])).toEqual([
      ["claude", folder, "需求到界面 · 需求分析"],
      ["codex", folder, "需求到界面 · 后端"],
      ["antigravity", folder, "需求到界面 · 界面"],
    ]);
    // The prompt still opens the message; the handoff follows it.
    expect(asked[0].prompt.startsWith("分析 登录页\n\n---\n【工作流】")).toBe(true);
    expect(asked[0].prompt).toContain("- docs/技术方案.md：接口与数据结构");
    expect(asked[1].prompt).toContain("先完整阅读这些文件");
    expect(asked[1].prompt).toContain("- docs/技术方案.md");
    expect(asked[2].prompt).not.toContain("必须把结果写成");
    expect(done.steps[0].files).toEqual([
      { path: "docs/技术方案.md", ok: true, bytes: 3 },
      { path: "docs/UI规范.md", ok: true, bytes: 2 },
    ]);
  });

  it("fails a step that did not write its file, before later steps start", async () => {
    const { engine, asked } = engineWith((request) => (request.tool === "claude" ? { "docs/技术方案.md": "API" } : {}));
    const flow = engine.save({ name: "漏写", steps: [design, backend] });
    const run = engine.run(flow.id, "x");
    await engine.settled(run.id);
    const done = engine.getRun(run.id);
    expect(done.status).toBe("failed");
    expect(done.steps[0]).toMatchObject({ status: "failed", error: "没有写出：docs/UI规范.md" });
    expect(asked).toHaveLength(1);
  });

  it("does not count a file left from an earlier run", async () => {
    const { engine, root } = engineWith();
    const flow = engine.save({ name: "旧文件", steps: [{ ...design, writes: [{ path: "a.md", note: "" }] }] });
    const old = path.join(root, "旧文件", "a.md");
    writeFileSync(old, "old");
    const { utimesSync } = await import("node:fs");
    utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const run = engine.run(flow.id, "x");
    await engine.settled(run.id);
    expect(engine.getRun(run.id).steps[0]).toMatchObject({ status: "failed", files: [{ path: "a.md", ok: false, bytes: 3 }] });
  });

  it("stops before asking a tool to read a file that is not there", async () => {
    const { engine, asked } = engineWith();
    const flow = engine.save({ name: "缺文件", steps: [backend] });
    const run = engine.run(flow.id, "");
    await engine.settled(run.id);
    expect(engine.getRun(run.id).steps[0]).toMatchObject({ status: "failed", error: "要读的文件还没有：docs/技术方案.md" });
    expect(asked).toHaveLength(0);
  });

  it("keeps files inside the workflow's folder", () => {
    expect(() => fileIn("E:\\ws\\a", "..\\b\\x.md")).toThrow("文件路径要在工作流文件夹里");
    expect(() => fileIn("E:\\ws\\a", "C:\\x.md")).toThrow("文件路径要在工作流文件夹里");
    expect(fileIn("E:\\ws\\a", "/docs/x.md")).toBe(path.resolve("E:\\ws\\a", "docs/x.md"));
  });

  it("gives a model step the files' text and saves its reply", async () => {
    const seen: ModelRequest[] = [];
    const { engine, root } = engineWith(
      () => ({ "docs/技术方案.md": "接口：GET /users" }),
      async (request) => {
        seen.push(request);
        return "# 评审\n没有问题";
      },
    );
    const flow = engine.save({
      name: "模型读写",
      steps: [
        { ...design, writes: [{ path: "docs/技术方案.md", note: "" }] },
        { id: "m", kind: "model", name: "评审", modelId: "x", system: "", prompt: "评审方案", reads: ["docs/技术方案.md"], saveAs: "docs/评审.md" },
      ],
    });
    const run = engine.run(flow.id, "x");
    await engine.settled(run.id);
    expect(engine.getRun(run.id).status).toBe("ok");
    expect(seen[0].prompt).toBe("评审方案\n\n【文件 docs/技术方案.md】\n接口：GET /users");
    expect(readFileSync(path.join(root, "模型读写", "docs", "评审.md"), "utf8")).toBe("# 评审\n没有问题");
  });
});
