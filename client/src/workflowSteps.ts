import type { ToolId, WorkflowCondition, WorkflowFile, WorkflowStep } from "./api";

/** Where a list of steps lives: the workflow's own list, or a slot of a condition or loop. */
export type Slot = { parent: string | null; key: "steps" | "then" | "else" | "body" };

export const newId = () => Math.random().toString(36).slice(2, 10);

/** A fresh step of a kind, named so it does not clash with the names already used. */
export function blankStep(kind: WorkflowStep["kind"], taken: Set<string>, tool: ToolId): WorkflowStep {
  const base = { ai: "AI", model: "模型", command: "命令", if: "条件", loop: "循环" }[kind];
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}${n}`;
  const id = newId();
  if (kind === "ai") return { id, name, kind, tool, session: "new", prompt: "" };
  if (kind === "model") return { id, name, kind, modelId: "", system: "", prompt: "" };
  if (kind === "command") return { id, name, kind, command: "", failOnError: true };
  if (kind === "if") return { id, name, kind, condition: { source: "", op: "contains", value: "" }, then: [], else: [] };
  return { id, name, kind, mode: "until", condition: { source: "", op: "equals", value: "0" }, list: "", max: 3, body: [] };
}

/** Every step, depth first, in the order they run. */
export function flatten(steps: WorkflowStep[]): WorkflowStep[] {
  return steps.flatMap((step) => [
    step,
    ...(step.kind === "if" ? [...flatten(step.then), ...flatten(step.else)] : step.kind === "loop" ? flatten(step.body) : []),
  ]);
}

export function findStep(steps: WorkflowStep[], id: string): WorkflowStep | null {
  return flatten(steps).find((step) => step.id === id) ?? null;
}

/**
 * The steps that run before `id` (what its references can point at), and whether it sits inside a loop. Those inside
 * an earlier condition or loop count too; the other branch of a condition `id` itself sits in does not.
 */
export function before(steps: WorkflowStep[], id: string): { earlier: WorkflowStep[]; inLoop: boolean } {
  const walk = (list: WorkflowStep[], loop: boolean): { earlier: WorkflowStep[]; inLoop: boolean } | null => {
    const passed: WorkflowStep[] = [];
    for (const step of list) {
      if (step.id === id) return { earlier: passed, inLoop: loop };
      const inside = step.kind === "if" ? (walk(step.then, loop) ?? walk(step.else, loop)) : step.kind === "loop" ? walk(step.body, true) : null;
      if (inside) return { ...inside, earlier: [...passed, ...inside.earlier] };
      passed.push(...flatten([step]));
    }
    return null;
  };
  // A step inside a loop can also use what the loop's later steps left from the round before; kept simple: earlier only.
  return walk(steps, false) ?? { earlier: [], inLoop: false };
}

/** The files a step leaves in the workflow's folder. A condition or loop leaves none itself: the steps in it do. */
export function outputsOf(step: WorkflowStep): WorkflowFile[] {
  const files = step.kind === "ai" || step.kind === "command" ? (step.writes ?? []) : step.kind === "model" && step.saveAs ? [{ path: step.saveAs, note: "" }] : [];
  return files.map((file) => ({ ...file, path: file.path.trim() })).filter((file) => file.path);
}

/** One earlier step's results a later step can take: its reply or printed text (always), and its files. */
export interface StepOutput {
  id: string;
  name: string;
  kind: WorkflowStep["kind"];
  files: WorkflowFile[];
}

/** What the steps before `id` leave, in order. A file two of them write is listed under the last one. */
export function outputsBefore(steps: WorkflowStep[], id: string): StepOutput[] {
  const { earlier } = before(steps, id);
  const last = new Map(earlier.flatMap((step) => outputsOf(step).map((file) => [file.path, step.id] as const)));
  return earlier
    .filter((step) => step.kind !== "if" && step.kind !== "loop")
    .map((step) => ({ id: step.id, name: step.name, kind: step.kind, files: outputsOf(step).filter((file) => last.get(file.path) === step.id) }));
}

/** Changes every text of a step that can hold references. */
function mapTexts(step: WorkflowStep, fn: (text: string) => string): WorkflowStep {
  const files = (list?: WorkflowFile[]) => list?.map((file) => ({ path: fn(file.path), note: fn(file.note) }));
  const rule = (value: WorkflowCondition) => ({ ...value, source: fn(value.source), value: fn(value.value) });
  if (step.kind === "ai") return { ...step, prompt: fn(step.prompt), reads: step.reads?.map(fn), writes: files(step.writes) };
  if (step.kind === "model") return { ...step, system: fn(step.system), prompt: fn(step.prompt), reads: step.reads?.map(fn), saveAs: step.saveAs && fn(step.saveAs) };
  if (step.kind === "command") return { ...step, command: fn(step.command), cwd: step.cwd && fn(step.cwd), reads: step.reads?.map(fn), writes: files(step.writes) };
  if (step.kind === "if") return { ...step, condition: rule(step.condition) };
  return { ...step, condition: step.condition && rule(step.condition), list: step.list && fn(step.list) };
}

/**
 * An output file was given another path: the steps that took it as input go along, so it stays ticked there. Not while
 * another step still writes the old path, which is then the one they mean.
 */
export function renameOutput(steps: WorkflowStep[], from: string, to: string): WorkflowStep[] {
  const old = from.trim();
  const next = to.trim();
  if (!old || !next || old === next || flatten(steps).some((step) => outputsOf(step).some((file) => file.path === old))) return steps;
  return mapLists(steps, (list) =>
    list.map((step) => {
      const moved = mapTexts(step, (text) => text.replaceAll(`{{文件.${old}}}`, () => `{{文件.${next}}}`));
      if (moved.kind === "if" || moved.kind === "loop" || !moved.reads?.includes(old)) return moved;
      return { ...moved, reads: [...new Set(moved.reads.map((file) => (file === old ? next : file)))] };
    }),
  );
}

/** A step was given another name: `{{old.输出}}` and the like follow it, unless another step has the old name too. */
export function renameStep(steps: WorkflowStep[], from: string, to: string): WorkflowStep[] {
  const old = from.trim();
  const next = to.trim();
  if (!old || !next || old === next || flatten(steps).some((step) => step.name.trim() === old)) return steps;
  const escaped = old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ref = new RegExp(`\\{\\{\\s*${escaped}\\s*(?=[.}])`, "g");
  return mapLists(steps, (list) => list.map((step) => mapTexts(step, (text) => text.replace(ref, () => `{{${next}`))));
}

/** Whether a prompt takes a step's whole reply. */
export const takesReply = (prompt: string, name: string) => prompt.includes(`{{${name}.输出}}`);

/** Ticks or unticks a step's reply as input: its reference goes to the end of the prompt, or out of it. */
export function toggleReply(prompt: string, name: string): string {
  const ref = `{{${name}.输出}}`;
  if (!prompt.includes(ref)) return prompt.trim() ? `${prompt.trimEnd()}\n\n${ref}` : ref;
  return prompt.replaceAll(`\n\n${ref}`, "").replaceAll(ref, "");
}

/** What is wrong with an output path, or "": it is kept inside the workflow's folder (the server refuses the rest). */
export function pathProblem(file: string): string {
  const value = file.trim();
  if (!value) return "";
  if (/^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes("..")) return "要写成工作流文件夹里的相对路径";
  if (/[\\/]$/.test(value)) return "要写到文件名，不能只写文件夹";
  return "";
}

function mapLists(steps: WorkflowStep[], fn: (list: WorkflowStep[], slot: Slot) => WorkflowStep[], parent: string | null = null, key: Slot["key"] = "steps"): WorkflowStep[] {
  const mapped = steps.map((step) => {
    if (step.kind === "if") return { ...step, then: mapLists(step.then, fn, step.id, "then"), else: mapLists(step.else, fn, step.id, "else") };
    if (step.kind === "loop") return { ...step, body: mapLists(step.body, fn, step.id, "body") };
    return step;
  });
  return fn(mapped, { parent, key });
}

export function updateStep(steps: WorkflowStep[], id: string, change: (step: WorkflowStep) => WorkflowStep): WorkflowStep[] {
  return mapLists(steps, (list) => list.map((step) => (step.id === id ? change(step) : step)));
}

export function removeStep(steps: WorkflowStep[], id: string): WorkflowStep[] {
  return mapLists(steps, (list) => list.filter((step) => step.id !== id));
}

export function moveStep(steps: WorkflowStep[], id: string, by: -1 | 1): WorkflowStep[] {
  return mapLists(steps, (list) => {
    const at = list.findIndex((step) => step.id === id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= list.length) return list;
    const next = [...list];
    [next[at], next[to]] = [next[to], next[at]];
    return next;
  });
}

export function insertStep(steps: WorkflowStep[], slot: Slot, step: WorkflowStep): WorkflowStep[] {
  return mapLists(steps, (list, here) => (here.parent === slot.parent && here.key === slot.key ? [...list, step] : list));
}

const OP_WORD: Record<string, string> = {
  contains: "包含",
  not_contains: "不包含",
  equals: "等于",
  not_equals: "不等于",
  matches: "匹配正则",
  empty: "为空",
  not_empty: "不为空",
};
export const OPS = Object.keys(OP_WORD);
export const opWord = (op: string) => OP_WORD[op] ?? op;

/** One line under a block's name: what it will do. */
export function summarize(step: WorkflowStep, toolName: Record<ToolId, string>): string {
  const cut = (value: string) => (value.length > 60 ? `${value.slice(0, 60)}…` : value);
  if (step.kind === "ai") return `${toolName[step.tool]} · ${step.prompt ? cut(step.prompt.replace(/\s+/g, " ")) : "还没写提示词"}`;
  if (step.kind === "command") return step.command ? cut(step.command.replace(/\s+/g, " ")) : "还没写命令";
  if (step.kind === "model") return step.prompt ? cut(step.prompt.replace(/\s+/g, " ")) : "还没写提示词";
  const rule = (step.kind === "if" ? step.condition : step.condition) ?? { source: "", op: "", value: "" };
  const said = `${rule.source || "…"} ${opWord(rule.op)}${rule.op === "empty" || rule.op === "not_empty" ? "" : ` ${rule.value || "…"}`}`;
  if (step.kind === "if") return `如果 ${cut(said)}`;
  return step.mode === "each" ? `逐行处理 ${cut(step.list || "…")}，最多 ${step.max} 项` : `重复，直到 ${cut(said)}，最多 ${step.max} 轮`;
}
