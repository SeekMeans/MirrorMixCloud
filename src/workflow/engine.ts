import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolId } from "../shared/types";
import { folderNameOf } from "./folder";
import { posix } from "../process/posix";
import type {
  RunSummary,
  StepRun,
  Workflow,
  WorkflowCondition,
  WorkflowFile,
  WorkflowInput,
  WorkflowRun,
  WorkflowStep,
} from "./types";

export { folderNameOf };

export class WorkflowError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** Which input or file it is about, for the page to name. */
    readonly detail?: string,
  ) {
    super(code);
  }
}

const TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];
const OPS: WorkflowCondition["op"][] = ["contains", "not_contains", "equals", "not_equals", "matches", "empty", "not_empty"];
/** How much of a step's output is kept: enough to pass on, not a whole build log. */
const OUTPUT_LIMIT = 200_000;
const RUNS_KEPT = 30;
const MAX_STEPS = 200;

// ---------- Shape checks: a workflow comes from the page, so everything in it is checked. ----------

const text = (value: unknown, limit = 20_000): string => (typeof value === "string" ? value.slice(0, limit) : "");

function condition(value: unknown): WorkflowCondition {
  const raw = (value ?? {}) as Record<string, unknown>;
  const op = OPS.includes(raw.op as WorkflowCondition["op"]) ? (raw.op as WorkflowCondition["op"]) : "contains";
  return { source: text(raw.source, 2_000), op, value: text(raw.value, 2_000) };
}

const INPUT_TYPES: WorkflowInput["type"][] = ["text", "int", "bool", "enum"];

function inputs(value: unknown): WorkflowInput[] {
  if (!Array.isArray(value)) return [];
  const out: WorkflowInput[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 30)) {
    const raw = (item ?? {}) as Record<string, unknown>;
    // A key goes into {{输入.<key>}}, so it cannot hold what ends or splits a reference.
    const key = text(raw.key, 30).replace(/[{}.\s]/g, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const type = INPUT_TYPES.includes(raw.type as WorkflowInput["type"]) ? (raw.type as WorkflowInput["type"]) : "text";
    const options =
      type === "enum" && Array.isArray(raw.options)
        ? [...new Set(raw.options.map((option) => text(option, 100).trim()).filter(Boolean))].slice(0, 50)
        : undefined;
    const fallback = text(raw.default, 2_000);
    out.push({
      key,
      type,
      ...(options ? { options } : {}),
      ...(fallback ? { default: fallback } : {}),
      ...(raw.required === true ? { required: true } : {}),
      ...(text(raw.hint, 200).trim() ? { hint: text(raw.hint, 200).trim() } : {}),
    });
  }
  return out;
}

const paths = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out = [...new Set(value.map((item) => text(item, 300).trim()).filter(Boolean))].slice(0, 20);
  return out.length ? out : undefined;
};
const files = (value: unknown): WorkflowFile[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map((item) => {
      const raw = (item ?? {}) as Record<string, unknown>;
      return { path: text(raw.path, 300).trim(), note: text(raw.note, 500).trim() };
    })
    .filter((file) => file.path)
    .slice(0, 20);
  return out.length ? out : undefined;
};

const skillNames = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const names = [...new Set(value.map((item) => text(item, 200).replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 10);
  return names.length ? names : undefined;
};

function steps(value: unknown, count: { n: number }): WorkflowStep[] {
  if (!Array.isArray(value)) return [];
  const out: WorkflowStep[] = [];
  for (const item of value) {
    if (++count.n > MAX_STEPS) throw new WorkflowError(400, "too_many_steps");
    const raw = (item ?? {}) as Record<string, unknown>;
    const id = typeof raw.id === "string" && /^[\w-]{1,40}$/.test(raw.id) ? raw.id : randomUUID().slice(0, 8);
    const name = text(raw.name, 40).trim() || "步骤";
    const minutes = (v: unknown) => (typeof v === "number" && v > 0 ? Math.min(v, 24 * 60) : undefined);
    if (raw.kind === "ai") {
      const tool = TOOLS.includes(raw.tool as ToolId) ? (raw.tool as ToolId) : "claude";
      out.push({
        id,
        name,
        kind: "ai",
        tool,
        session: text(raw.session, 200) || "new",
        prompt: text(raw.prompt),
        skills: skillNames(raw.skills),
        reads: paths(raw.reads),
        writes: files(raw.writes),
        timeoutMin: minutes(raw.timeoutMin),
      });
    } else if (raw.kind === "model") {
      out.push({
        id,
        name,
        kind: "model",
        modelId: text(raw.modelId, 100),
        system: text(raw.system),
        prompt: text(raw.prompt),
        json: raw.json === true,
        reads: paths(raw.reads),
        saveAs: text(raw.saveAs, 300).trim() || undefined,
        timeoutMin: minutes(raw.timeoutMin),
      });
    } else if (raw.kind === "command") {
      out.push({
        id,
        name,
        kind: "command",
        command: text(raw.command, 8_000),
        cwd: text(raw.cwd, 1_000) || undefined,
        reads: paths(raw.reads),
        writes: files(raw.writes),
        failOnError: raw.failOnError !== false,
        timeoutMin: minutes(raw.timeoutMin),
      });
    } else if (raw.kind === "if") {
      out.push({ id, name, kind: "if", condition: condition(raw.condition), then: steps(raw.then, count), else: steps(raw.else, count) });
    } else if (raw.kind === "loop") {
      const max = typeof raw.max === "number" ? Math.max(1, Math.min(100, Math.floor(raw.max))) : 3;
      out.push({
        id,
        name,
        kind: "loop",
        mode: raw.mode === "each" ? "each" : "until",
        condition: condition(raw.condition),
        list: text(raw.list, 2_000),
        max,
        body: steps(raw.body, count),
      });
    }
  }
  return out;
}

export function normalizeWorkflow(value: unknown, existing?: Workflow): Workflow {
  const raw = (value ?? {}) as Record<string, unknown>;
  const name = text(raw.name, 60).trim();
  if (!name) throw new WorkflowError(400, "name_required");
  const now = new Date().toISOString();
  return {
    id: existing?.id ?? randomUUID().replace(/-/g, "").slice(0, 16),
    name,
    inputs: inputs(raw.inputs),
    steps: steps(raw.steps, { n: 0 }),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/** The root as it is kept: an absolute folder, without a trailing separator; empty clears it. */
export function cleanRoot(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().replace(/^"(.*)"$/, "$1").trim() : "";
  if (!raw) return "";
  if (!path.isAbsolute(raw) || raw.length > 400) throw new WorkflowError(400, "root_invalid");
  const resolved = path.resolve(raw);
  return resolved.length > path.parse(resolved).root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
}

// ---------- References: {{输入}}, {{步骤名.输出}}, {{步骤名.退出码}}, {{步骤名.字段}} (from a JSON reply), {{文件.路径}}, {{循环.当前项}}. ----------

export interface Scope {
  input: string;
  /** Typed inputs by key: `{{输入.<key>}}`. */
  inputs?: Record<string, string>;
  results: Map<string, { output: string; exitCode?: number }>;
  loop?: { item: string; round: number };
  /** The text of a file in the workflow's folder, for `{{文件.<path>}}`; empty when it is not there. */
  file?: (relative: string) => string;
}

function jsonField(output: string, field: string[]): string {
  // A reply often wraps its JSON in a code fence or a sentence; the first {...} or [...] block is taken.
  const found = output.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? output.match(/[[{][\s\S]*[\]}]/)?.[0];
  if (!found) return "";
  try {
    let value: unknown = JSON.parse(found);
    for (const key of field) value = (value as Record<string, unknown> | undefined)?.[key];
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return "";
  }
}

export function fillIn(template: string, scope: Scope): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, ref: string) => {
    const [head, ...rest] = ref.split(".").map((part) => part.trim());
    if (head === "输入" || head === "input") return rest.length ? (scope.inputs?.[rest.join(".")] ?? "") : scope.input;
    if (head === "循环" || head === "loop") {
      if (!scope.loop) return "";
      return rest[0] === "次数" || rest[0] === "round" ? String(scope.loop.round) : scope.loop.item;
    }
    const result = scope.results.get(head);
    // A step the person called 文件 keeps its own references.
    if (!result && (head === "文件" || head === "file") && rest.length) return scope.file?.(ref.slice(ref.indexOf(".") + 1).trim()) ?? "";
    if (!result) return "";
    const field = rest.join(".");
    if (!field || field === "输出" || field === "output") return result.output;
    if (field === "退出码" || field === "exitCode") return result.exitCode === undefined ? "" : String(result.exitCode);
    return jsonField(result.output, rest);
  });
}

export function holds(rule: WorkflowCondition, scope: Scope): boolean {
  const source = fillIn(rule.source, scope).trim();
  const value = fillIn(rule.value, scope).trim();
  switch (rule.op) {
    case "contains":
      return source.includes(value);
    case "not_contains":
      return !source.includes(value);
    case "equals":
      return source === value;
    case "not_equals":
      return source !== value;
    case "empty":
      return source === "";
    case "not_empty":
      return source !== "";
    case "matches":
      try {
        return new RegExp(value, "m").test(source);
      } catch {
        return false;
      }
  }
}

// ---------- Run inputs: the form's values, checked against what the workflow asks for. ----------

/** The values a run starts with, by key, or a WorkflowError naming the input that is wrong. */
export function inputValues(asked: WorkflowInput[], given: unknown): Record<string, string> {
  const raw = (given && typeof given === "object" ? given : {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const input of asked) {
    let value = raw[input.key];
    if (value === undefined || value === null || value === "") value = input.default ?? "";
    let shown = typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
    if (input.type === "bool") {
      if (shown === "" && !input.required) shown = "false";
      if (["true", "是", "1", "yes"].includes(shown.toLowerCase())) shown = "true";
      else if (["false", "否", "0", "no"].includes(shown.toLowerCase())) shown = "false";
      else if (shown) throw new WorkflowError(400, "input_invalid", input.key);
    }
    if (!shown) {
      if (input.required) throw new WorkflowError(400, "input_required", input.key);
      out[input.key] = "";
      continue;
    }
    if (input.type === "int" && !/^-?\d{1,15}$/.test(shown)) throw new WorkflowError(400, "input_invalid", input.key);
    if (input.type === "enum" && !(input.options ?? []).includes(shown)) throw new WorkflowError(400, "input_invalid", input.key);
    out[input.key] = shown.slice(0, 20_000);
  }
  return out;
}

// ---------- File handoff: what one step leaves in the folder for the next. ----------

/** A step's file, inside the workflow's folder; a path leading out of it is refused. */
export function fileIn(folder: string, relative: string): string {
  const cleaned = relative.trim().replace(/^[\\/]+/, "");
  const full = path.resolve(folder, cleaned);
  const inside = path.relative(folder, full);
  if (!cleaned || path.isAbsolute(cleaned) || inside.startsWith("..") || path.isAbsolute(inside)) throw new Error(`文件路径要在工作流文件夹里：${relative}`);
  return full;
}

const READ_LIMIT = 60_000;

/** The files a list of steps leaves, those inside its conditions and loops included. */
function filesLeft(list: WorkflowStep[]): string[] {
  return list.flatMap((step) => {
    if (step.kind === "if") return [...filesLeft(step.then), ...filesLeft(step.else)];
    if (step.kind === "loop") return filesLeft(step.body);
    if (step.kind === "model") return step.saveAs ? [step.saveAs] : [];
    return (step.writes ?? []).map((file) => file.path);
  });
}

/**
 * What an AI step is told besides its prompt: which files to read first and which to leave behind. Put after the
 * prompt, so the prompt still opens the message (that is how its reply is found in the transcript).
 */
export function handoffNote(flowName: string, stepName: string, reads: string[], writes: WorkflowFile[]): string {
  if (!reads.length && !writes.length) return "";
  const lines = ["", "", "---", `【工作流】这是工作流“${flowName}”里的“${stepName}”这一步。当前目录就是工作流的文件夹，前后步骤通过其中的文件交接。`];
  if (reads.length) {
    lines.push("", "开始前先完整阅读这些文件（前面步骤的产出），按其中的约定来做：");
    for (const file of reads) lines.push(`- ${file}`);
  }
  if (writes.length) {
    lines.push("", "完成后必须把结果写成下面这些文件（路径相对当前目录，已有就更新）。后面的步骤只能从这些文件里拿到你的成果：");
    for (const file of writes) lines.push(`- ${file.path}${file.note ? `：${file.note}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * The skills an AI step must use, named so the tool calls them its own way (Codex takes `$name` in a message), and
 * with the file each is described in for one the tool does not load by itself. After the prompt, as handoffNote.
 */
export function skillNote(tool: ToolId, skills: { name: string; file?: string }[]): string {
  if (!skills.length) return "";
  const how = tool === "claude" ? "用 Skill 工具逐个载入" : "逐个载入";
  return [
    "",
    "",
    "---",
    `【Skill】这一步必须使用下面的 skill。开始前先${how}，再按其中的说明来做；载入不了的，就完整阅读它的说明文件：`,
    ...skills.map(({ name, file }) => `- ${tool === "codex" ? "$" : ""}${name}${file ? ` （说明文件：${file}）` : ""}`),
  ].join("\n");
}

// ---------- What a step needs from the rest of MirrorMixCloud. ----------

export interface AiRequest {
  tool: ToolId;
  /** null: a new session in `workspace`. */
  sessionId: string | null;
  workspace: string;
  /** A new session's name in the list: the workflow's and the step's. */
  name?: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** Called as soon as the session is known, so the run can link to it while it replies. */
  onSession: (id: string) => void;
}

export interface CommandRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface ModelRequest {
  modelId: string;
  system: string;
  prompt: string;
  json: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface WorkflowDeps {
  /** Where workflows and their runs are kept (~/.mirrormix). */
  dir: string;
  ai: (request: AiRequest) => Promise<{ output: string; sessionId: string }>;
  command?: (request: CommandRequest) => Promise<{ output: string; exitCode: number }>;
  /** A model from 设置 → 模型管理. */
  model?: (request: ModelRequest) => Promise<string>;
  /** The skills a tool has when it works in a folder. Without it, a step's skills are passed on by name, unchecked. */
  skills?: (tool: ToolId, workspace: string) => { name: string; file: string }[];
}

/** 设置 → 工作流: the folder every workflow gets a folder of its own in. */
export interface WorkflowSettings {
  /** Absolute; empty while not set, and then nothing can run. */
  root: string;
}

export interface WorkflowEngine {
  settings(): WorkflowSettings;
  /** Sets the root (made if it is not there yet); an empty one clears it. */
  setSettings(value: unknown): WorkflowSettings;
  list(): Workflow[];
  get(id: string): Workflow;
  save(value: unknown, id?: string): Workflow;
  remove(id: string): void;
  /** `input`: the free text of a workflow without typed inputs, or the run form's values by key. */
  run(id: string, input: string | Record<string, unknown>): WorkflowRun;
  stop(runId: string): WorkflowRun;
  runs(workflowId: string): RunSummary[];
  getRun(runId: string): WorkflowRun;
  /** Resolves when the run ends (for tests). */
  settled(runId: string): Promise<void>;
}

class Stopped extends Error {}

/** Runs a command through the system shell, collecting what it prints. */
export function runShell(request: CommandRequest): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = windows
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${request.command}`], {
          cwd: request.cwd,
          windowsHide: true,
        })
      : // macOS and Linux: the person's login shell (zsh on a Mac), so the command finds what Homebrew and nvm put
        // on PATH. detached gives it a process group of its own, which kill() below stops with everything inside.
        spawn(posix.shellCommand(request.command).file, posix.shellCommand(request.command).args, { cwd: request.cwd, detached: true });
    let output = "";
    const take = (chunk: Buffer) => {
      if (output.length < OUTPUT_LIMIT) output += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const kill = () => {
      if (windows && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
      else if (child.pid) void posix.killTree(child.pid);
      else child.kill("SIGTERM");
    };
    let note = "";
    const timer = setTimeout(() => {
      note = "\n[超时，已停止]";
      kill();
    }, request.timeoutMs);
    const onAbort = () => {
      note = "\n[已停止]";
      kill();
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    const finish = (exitCode: number) => {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", onAbort);
      resolve({ output: (output + note).slice(0, OUTPUT_LIMIT), exitCode });
    };
    child.on("error", (error) => {
      output += String(error.message);
      finish(127);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

export function createWorkflowEngine(deps: WorkflowDeps): WorkflowEngine {
  const flowsDir = path.join(deps.dir, "workflows");
  const runsDir = path.join(deps.dir, "workflow-runs");
  const command = deps.command ?? runShell;
  const live = new Map<string, { run: WorkflowRun; abort: AbortController; done: Promise<void> }>();

  const writeJson = (file: string, value: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value, null, 2));
    renameSync(temp, file);
  };
  const readJson = <T>(file: string): T | null => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      return null;
    }
  };
  const safeId = (id: string) => {
    if (!/^[\w-]{1,64}$/.test(id)) throw new WorkflowError(404, "not_found");
    return id;
  };
  const flowFile = (id: string) => path.join(flowsDir, `${safeId(id)}.json`);
  const settingsFile = path.join(deps.dir, "workflow-settings.json");

  const settings = (): WorkflowSettings => {
    const stored = readJson<Partial<WorkflowSettings>>(settingsFile);
    try {
      return { root: cleanRoot(stored?.root) };
    } catch {
      return { root: "" };
    }
  };
  const setSettings = (value: unknown): WorkflowSettings => {
    const root = cleanRoot((value as Partial<WorkflowSettings> | null)?.root);
    if (root) {
      try {
        mkdirSync(root, { recursive: true });
      } catch {
        throw new WorkflowError(400, "root_unusable");
      }
    }
    writeJson(settingsFile, { root });
    return { root };
  };
  /** `<root>\<folder name>`, or "" while there is no root. */
  const folderOf = (name: string, root = settings().root) => (root ? path.join(root, folderNameOf(name)) : "");
  /** A workflow as the page gets it: with its folder, and without what older versions kept (`workspace`). */
  const shown = (flow: Workflow & { workspace?: string }, root = settings().root): Workflow => {
    const { workspace: _old, ...rest } = flow;
    void _old;
    return { ...rest, folder: folderOf(flow.name, root) };
  };
  const runFile = (id: string) => path.join(runsDir, `${safeId(id)}.json`);

  const allRuns = (): WorkflowRun[] => {
    if (!existsSync(runsDir)) return [];
    return readdirSync(runsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readJson<WorkflowRun>(path.join(runsDir, name)))
      .filter((run): run is WorkflowRun => Boolean(run));
  };

  // A run that was going when MirrorMixCloud stopped cannot carry on: its steps' processes went with it.
  for (const run of allRuns()) {
    if (run.status !== "running") continue;
    run.status = "failed";
    run.error = "MirrorMixCloud 重启，运行中断";
    run.endedAt = new Date().toISOString();
    for (const step of run.steps) if (step.status === "running") step.status = "stopped";
    writeJson(runFile(run.id), run);
  }

  const stored = (): Workflow[] => {
    if (!existsSync(flowsDir)) return [];
    return readdirSync(flowsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readJson<Workflow>(path.join(flowsDir, name)))
      .filter((flow): flow is Workflow => Boolean(flow))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };
  const list = (): Workflow[] => {
    const root = settings().root;
    return stored().map((flow) => shown(flow, root));
  };

  const read = (id: string): Workflow => {
    const flow = readJson<Workflow>(flowFile(id));
    if (!flow) throw new WorkflowError(404, "not_found");
    return flow;
  };
  const get = (id: string): Workflow => shown(read(id));

  const save = (value: unknown, id?: string): Workflow => {
    const before = id ? read(id) : undefined;
    const flow = normalizeWorkflow(value, before);
    // Two workflows in one folder would write over each other's files.
    const folder = folderNameOf(flow.name).toLowerCase();
    if (stored().some((other) => other.id !== flow.id && folderNameOf(other.name).toLowerCase() === folder)) {
      throw new WorkflowError(409, "name_taken");
    }
    // Renamed: its folder goes along, when there is one and the new name's folder is not taken by something else.
    const root = settings().root;
    if (before && root && folderNameOf(before.name) !== folderNameOf(flow.name)) {
      const from = folderOf(before.name, root);
      const to = folderOf(flow.name, root);
      try {
        if (existsSync(from) && (!existsSync(to) || from.toLowerCase() === to.toLowerCase())) renameSync(from, to);
      } catch {
        /* a file open in the old folder keeps it there; the next run starts the new one */
      }
    }
    writeJson(flowFile(flow.id), flow);
    // The folder is there from the start, so the person can put files in it before the first run.
    if (root) {
      try {
        mkdirSync(folderOf(flow.name, root), { recursive: true });
      } catch {
        /* made again when it runs, which reports why it cannot */
      }
    }
    return shown(flow, root);
  };

  const remove = (id: string) => {
    for (const entry of live.values()) if (entry.run.workflowId === id) throw new WorkflowError(409, "running");
    rmSync(flowFile(id), { force: true });
    for (const run of allRuns()) if (run.workflowId === id) rmSync(runFile(run.id), { force: true });
  };

  const prune = (workflowId: string) => {
    const old = allRuns()
      .filter((run) => run.workflowId === workflowId && run.status !== "running")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(RUNS_KEPT);
    for (const run of old) rmSync(runFile(run.id), { force: true });
  };

  const run = (id: string, input: string | Record<string, unknown>): WorkflowRun => {
    const flow = get(id);
    for (const entry of live.values()) if (entry.run.workflowId === id) throw new WorkflowError(409, "running");
    if (!flow.steps.length) throw new WorkflowError(400, "no_steps");
    // Every run works in the workflow's own folder under the root, made the first time it is needed.
    const workspace = flow.folder ?? "";
    if (!workspace) throw new WorkflowError(400, "root_required");
    try {
      mkdirSync(workspace, { recursive: true });
    } catch {
      throw new WorkflowError(400, "root_unusable");
    }
    const asked = flow.inputs ?? [];
    const values = asked.length ? inputValues(asked, input) : undefined;
    const record: WorkflowRun = {
      id: randomUUID().replace(/-/g, "").slice(0, 16),
      workflowId: flow.id,
      workflowName: flow.name,
      status: "running",
      input: values ? asked.map((item) => `${item.key}: ${values[item.key]}`).join("\n") : text(typeof input === "string" ? input : ""),
      ...(values ? { inputs: values } : {}),
      startedAt: new Date().toISOString(),
      steps: [],
    };
    const abort = new AbortController();
    const save = () => writeJson(runFile(record.id), record);
    save();

    const scope: Scope = { input: record.input, inputs: values, results: new Map() };
    const sameFile = (file: string) => path.normalize(fileIn(workspace, file)).toLowerCase();
    /** Files a step of this run wrote. */
    const written = new Set<string>();
    // Files whose step this run passed over (the other branch of a condition, a loop with nothing to go through) and
    // that no step has written. A step after the condition may name them all the same: they are left out for it,
    // rather than failing it or handing it what an earlier run left there.
    const passedOver = new Set<string>();
    const passOver = (list: WorkflowStep[]) => {
      for (const file of filesLeft(list)) {
        try {
          const key = sameFile(fillIn(file, scope));
          if (!written.has(key)) passedOver.add(key);
        } catch {
          /* no usable path: its step says so, if it ever runs */
        }
      }
    };
    const wrote = (file: string) => {
      written.add(sameFile(file));
      passedOver.delete(sameFile(file));
    };
    scope.file = (relative) => {
      if (passedOver.has(sameFile(relative))) return "";
      try {
        return readFileSync(fileIn(workspace, relative), "utf8").replace(/^\uFEFF/, "").slice(0, OUTPUT_LIMIT);
      } catch {
        return "";
      }
    };
    /** What a step reads, its references filled in; fails when one is not there yet. */
    const readsOf = (list: string[] | undefined): string[] => {
      const reads = (list ?? [])
        .map((file) => fillIn(file, scope).trim())
        .filter((file) => file && !passedOver.has(sameFile(file)));
      const missing = reads.filter((file) => !existsSync(fileIn(workspace, file)));
      if (missing.length) throw new Error(`要读的文件还没有：${missing.join("、")}`);
      return reads;
    };
    /** Looked up as the step starts: an earlier one may have put a skill in the folder. Fails on one that is gone. */
    const skillsOf = (tool: ToolId, names: string[] = []): { name: string; file?: string }[] => {
      if (!names.length || !deps.skills) return names.map((name) => ({ name }));
      const known = new Map(deps.skills(tool, workspace).map((skill) => [skill.name.toLowerCase(), skill]));
      const missing = names.filter((name) => !known.has(name.toLowerCase()));
      if (missing.length) throw new Error(`找不到 skill：${missing.join("、")}`);
      return names.map((name) => known.get(name.toLowerCase())!);
    };
    const writesOf = (list: WorkflowFile[] | undefined): WorkflowFile[] => {
      const writes = (list ?? []).map((file) => ({ path: fillIn(file.path, scope).trim(), note: fillIn(file.note, scope) })).filter((file) => file.path);
      for (const file of writes) fileIn(workspace, file.path);
      return writes;
    };
    /** Each file must be there and written during the step (a second earlier allows for coarse clocks). */
    const checkWrites = (writes: WorkflowFile[], began: number): NonNullable<StepRun["files"]> =>
      writes.map((file) => {
        try {
          const stat = statSync(fileIn(workspace, file.path));
          const ok = stat.isFile() && stat.mtimeMs >= began - 1_000;
          if (ok) wrote(file.path);
          return { path: file.path, ok, bytes: stat.size };
        } catch {
          return { path: file.path, ok: false };
        }
      });
    // AI sessions an earlier step used, for "step:<id>".
    const sessions = new Map<string, string>();

    const begin = (step: WorkflowStep, rounds: number[]): StepRun => {
      const entry: StepRun = {
        stepId: step.id,
        name: step.name,
        kind: step.kind,
        status: "running",
        startedAt: new Date().toISOString(),
        ...(rounds.length ? { round: [...rounds] } : {}),
      };
      record.steps.push(entry);
      save();
      return entry;
    };
    const end = (entry: StepRun, status: StepRun["status"]) => {
      entry.status = status;
      entry.endedAt = new Date().toISOString();
      save();
    };

    const execute = async (list: WorkflowStep[], rounds: number[]): Promise<void> => {
      for (const step of list) {
        if (abort.signal.aborted) throw new Stopped();
        const entry = begin(step, rounds);
        try {
          if (step.kind === "ai") {
            const prompt = fillIn(step.prompt, scope).trim();
            entry.input = prompt;
            if (!prompt) throw new Error("提示词为空");
            const earlier = step.session.startsWith("step:") ? sessions.get(step.session.slice(5)) : undefined;
            if (step.session.startsWith("step:") && !earlier) throw new Error("要接着的那一步还没有会话");
            const sessionId = step.session === "new" ? null : earlier ?? step.session;
            const writes = writesOf(step.writes);
            const reads = readsOf(step.reads);
            const skills = skillsOf(step.tool, step.skills);
            const sent = prompt + skillNote(step.tool, skills) + handoffNote(flow.name, step.name, reads, writes);
            entry.input = sent;
            const began = Date.now();
            const reply = await deps.ai({
              tool: step.tool,
              sessionId,
              workspace,
              name: `${flow.name} · ${step.name}`,
              prompt: sent,
              timeoutMs: (step.timeoutMin ?? 30) * 60_000,
              signal: abort.signal,
              onSession: (sid) => {
                entry.session = { tool: step.tool, id: sid };
                save();
              },
            });
            sessions.set(step.id, reply.sessionId);
            entry.session = { tool: step.tool, id: reply.sessionId };
            entry.output = reply.output.slice(0, OUTPUT_LIMIT);
            scope.results.set(step.name, { output: entry.output });
            entry.files = checkWrites(writes, began);
            const unwritten = entry.files.filter((file) => !file.ok).map((file) => file.path);
            if (unwritten.length) {
              entry.error = `没有写出：${unwritten.join("、")}`;
              end(entry, "failed");
              throw new Error(entry.error);
            }
            end(entry, "ok");
          } else if (step.kind === "model") {
            if (!deps.model) throw new Error("模型管理不可用");
            if (!step.modelId) throw new Error("还没选模型");
            const system = fillIn(step.system, scope).trim();
            let prompt = fillIn(step.prompt, scope).trim();
            if (!prompt) throw new Error("提示词为空");
            // A model cannot open files, so what it is to read goes into the prompt itself.
            for (const file of readsOf(step.reads)) {
              const body = readFileSync(fileIn(workspace, file), "utf8");
              prompt += `\n\n【文件 ${file}】\n${body.length > READ_LIMIT ? `${body.slice(0, READ_LIMIT)}\n……（后面省略）` : body}`;
            }
            entry.input = system ? `【提示词框架】\n${system}\n\n【提示词】\n${prompt}` : prompt;
            const reply = await deps.model({
              modelId: step.modelId,
              system,
              prompt,
              json: step.json === true,
              timeoutMs: (step.timeoutMin ?? 10) * 60_000,
              signal: abort.signal,
            });
            if (abort.signal.aborted) throw new Stopped();
            entry.output = reply.slice(0, OUTPUT_LIMIT);
            scope.results.set(step.name, { output: entry.output });
            const saveAs = step.saveAs ? fillIn(step.saveAs, scope).trim() : "";
            if (saveAs) {
              const target = fileIn(workspace, saveAs);
              mkdirSync(path.dirname(target), { recursive: true });
              writeFileSync(target, reply);
              wrote(saveAs);
              entry.files = [{ path: saveAs, ok: true, bytes: Buffer.byteLength(reply) }];
            }
            end(entry, "ok");
          } else if (step.kind === "command") {
            const line = fillIn(step.command, scope).trim();
            entry.input = line;
            if (!line) throw new Error("命令为空");
            const cwd = step.cwd ? path.resolve(workspace, fillIn(step.cwd, scope)) : workspace;
            const writes = writesOf(step.writes);
            readsOf(step.reads);
            // A command that writes docs/x.txt fails when there is no docs yet, unlike an AI tool, which makes it.
            for (const file of writes) mkdirSync(path.dirname(fileIn(workspace, file.path)), { recursive: true });
            const began = Date.now();
            const result = await command({ command: line, cwd, timeoutMs: (step.timeoutMin ?? 30) * 60_000, signal: abort.signal });
            if (abort.signal.aborted) throw new Stopped();
            entry.output = result.output;
            entry.exitCode = result.exitCode;
            scope.results.set(step.name, { output: result.output, exitCode: result.exitCode });
            if (writes.length) entry.files = checkWrites(writes, began);
            if (result.exitCode !== 0 && step.failOnError !== false) {
              entry.error = `退出码 ${result.exitCode}`;
              end(entry, "failed");
              throw new Error(`“${step.name}”失败：退出码 ${result.exitCode}`);
            }
            // A command allowed to fail may have left nothing for that reason; the exit code already says so.
            const unwritten = (entry.files ?? []).filter((file) => !file.ok).map((file) => file.path);
            if (unwritten.length && result.exitCode === 0) {
              entry.error = `没有写出：${unwritten.join("、")}`;
              end(entry, "failed");
              throw new Error(entry.error);
            }
            end(entry, "ok");
          } else if (step.kind === "if") {
            const yes = holds(step.condition, scope);
            entry.branch = yes ? "then" : "else";
            entry.input = fillIn(step.condition.source, scope).slice(0, 2_000);
            save();
            passOver(yes ? step.else : step.then);
            await execute(yes ? step.then : step.else, rounds);
            end(entry, "ok");
          } else {
            const items =
              step.mode === "each"
                ? fillIn(step.list ?? "", scope)
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean)
                    .slice(0, step.max)
                : [];
            const total = step.mode === "each" ? items.length : step.max;
            if (!total) passOver(step.body);
            let round = 0;
            let met = false;
            while (round < total) {
              round += 1;
              const outer = scope.loop;
              scope.loop = { item: step.mode === "each" ? items[round - 1] : String(round), round };
              try {
                await execute(step.body, [...rounds, round]);
              } finally {
                scope.loop = outer;
              }
              if (step.mode === "until" && step.condition && holds(step.condition, scope)) {
                met = true;
                break;
              }
            }
            entry.output = step.mode === "each" ? `${round} 项` : met ? `第 ${round} 轮满足条件` : `${round} 轮后仍未满足条件`;
            end(entry, "ok");
          }
        } catch (error) {
          if (entry.status === "running") {
            const stopped = error instanceof Stopped || abort.signal.aborted;
            if (!stopped && !entry.error) entry.error = (error as Error).message;
            end(entry, stopped ? "stopped" : "failed");
          }
          throw error;
        }
      }
    };

    const done = (async () => {
      try {
        await execute(flow.steps, []);
        record.status = "ok";
      } catch (error) {
        const stopped = error instanceof Stopped || abort.signal.aborted;
        record.status = stopped ? "stopped" : "failed";
        if (!stopped) record.error = (error as Error).message;
      } finally {
        record.endedAt = new Date().toISOString();
        save();
        live.delete(record.id);
        prune(flow.id);
      }
    })();
    live.set(record.id, { run: record, abort, done });
    return record;
  };

  const getRun = (runId: string): WorkflowRun => {
    const held = live.get(runId);
    if (held) return held.run;
    const stored = readJson<WorkflowRun>(runFile(runId));
    if (!stored) throw new WorkflowError(404, "not_found");
    return stored;
  };

  const stop = (runId: string): WorkflowRun => {
    const held = live.get(runId);
    if (held) held.abort.abort();
    return getRun(runId);
  };

  const runs = (workflowId: string): RunSummary[] => {
    const found = new Map<string, WorkflowRun>();
    for (const stored of allRuns()) if (stored.workflowId === workflowId) found.set(stored.id, stored);
    for (const entry of live.values()) if (entry.run.workflowId === workflowId) found.set(entry.run.id, entry.run);
    return [...found.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map(({ steps: done, ...rest }) => ({ ...rest, stepCount: done.length }));
  };

  return {
    settings,
    setSettings,
    list,
    get,
    save,
    remove,
    run,
    stop,
    runs,
    getRun,
    settled: async (runId) => {
      await live.get(runId)?.done;
    },
  };
}
