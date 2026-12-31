import type { ToolId } from "../shared/types";

/**
 * A rule a condition or a loop checks. `source` is text with `{{…}}` references (an earlier step's output or exit
 * code, or a file it left: `{{文件.<path>}}`); `value` is what it is compared with.
 */
export interface WorkflowCondition {
  source: string;
  op: "contains" | "not_contains" | "equals" | "not_equals" | "matches" | "empty" | "not_empty";
  value: string;
}

/**
 * One value asked for when a workflow starts, filled in a form and referred to as `{{输入.<key>}}`. Every value is
 * kept as text: an integer as its digits, a yes/no as `true` / `false` (what a condition compares with).
 */
export interface WorkflowInput {
  /** What steps write in `{{输入.<key>}}`, and the label in the run form. */
  key: string;
  type: "text" | "int" | "bool" | "enum";
  /** The choices of an `enum`. */
  options?: string[];
  default?: string;
  required?: boolean;
  /** A line under the field in the run form. */
  hint?: string;
}

/**
 * A file a step leaves in the workflow's folder for later steps: how AI tools hand work to each other. `path` is
 * relative to the folder and may hold references (`docs/{{输入.模块}}.md`); `note` tells the tool what goes in it.
 */
export interface WorkflowFile {
  path: string;
  note: string;
}

interface StepBase {
  id: string;
  /** How later steps refer to it: `{{name.输出}}`. */
  name: string;
}

/**
 * Sends a prompt to an AI tool and waits for the reply to finish. `session`: "new" opens a fresh session in the
 * workflow's workspace, "step:<id>" carries on in the session an earlier AI step used, anything else is a session id.
 */
export interface AiStep extends StepBase {
  kind: "ai";
  tool: ToolId;
  session: string;
  prompt: string;
  /** Skills it must use, by the name the tool knows them by (`plugin:skill` for a plugin's). */
  skills?: string[];
  /** Files of earlier steps the tool is told to read before it starts (paths relative to the folder). */
  reads?: string[];
  /** Files it must write; the step fails when one is missing or was not touched by it. */
  writes?: WorkflowFile[];
  /** Minutes before the step gives up waiting; 30 when unset. */
  timeoutMin?: number;
}

/**
 * Asks a model added in 设置 → 模型管理 directly (no session, no tools): `system` is the prompt framework (role,
 * rules, output format), `prompt` the request with references filled in. The reply's text is the output.
 */
export interface ModelStep extends StepBase {
  kind: "model";
  modelId: string;
  system: string;
  prompt: string;
  /** Asks for a JSON object, so later steps can read its fields. */
  json?: boolean;
  /** Files whose text is put into the prompt: a model has no way to open them itself. */
  reads?: string[];
  /** Where its reply is saved, relative to the folder, for later steps to read. */
  saveAs?: string;
  timeoutMin?: number;
}

/** Runs a command in the workspace (or `cwd`, relative to it). Its output and exit code are the step's result. */
export interface CommandStep extends StepBase {
  kind: "command";
  command: string;
  cwd?: string;
  /** Files of earlier steps the command uses: it is not started while one is missing. */
  reads?: string[];
  /** Files it must leave behind, relative to the folder (not to `cwd`), checked like an AI step's. */
  writes?: WorkflowFile[];
  /** Stops the workflow when the exit code is not 0. On by default. */
  failOnError?: boolean;
  timeoutMin?: number;
}

export interface IfStep extends StepBase {
  kind: "if";
  condition: WorkflowCondition;
  then: WorkflowStep[];
  else: WorkflowStep[];
}

/**
 * "until": runs its steps again until the condition holds (checked after each round), at most `max` rounds.
 * "each": runs its steps once for every line of `list`; `{{循环.当前项}}` is that line.
 */
export interface LoopStep extends StepBase {
  kind: "loop";
  mode: "until" | "each";
  condition?: WorkflowCondition;
  list?: string;
  max: number;
  body: WorkflowStep[];
}

export type WorkflowStep = AiStep | ModelStep | CommandStep | IfStep | LoopStep;

export interface Workflow {
  id: string;
  /** Also its folder's name under the workflow root (设置 → 工作流), with what Windows refuses in a name replaced. */
  name: string;
  /**
   * Where its runs work and leave their files: `<root>\<name>`. Worked out when it is read, never stored, so moving
   * the root moves every workflow; empty while no root is set.
   */
  folder?: string;
  /** What the run form asks for. None: one free text box, `{{输入}}` (how workflows began). */
  inputs?: WorkflowInput[];
  steps: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = "running" | "ok" | "failed" | "stopped";

/** One step as it ran. A loop's steps appear once per round, with `round` set. */
export interface StepRun {
  stepId: string;
  name: string;
  kind: WorkflowStep["kind"];
  status: "running" | "ok" | "failed" | "skipped" | "stopped";
  /** Loop rounds the step sits in, outermost first, counted from 1. */
  round?: number[];
  startedAt: string;
  endedAt?: string;
  /** The prompt or command after its references were filled in. */
  input?: string;
  output?: string;
  exitCode?: number;
  /** For a condition: which way it went. */
  branch?: "then" | "else";
  /** The AI session that answered, to open from the run. */
  session?: { tool: ToolId; id: string };
  /** The files it was to write, as they were found when it finished. */
  files?: { path: string; ok: boolean; bytes?: number }[];
  error?: string;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowName: string;
  status: RunStatus;
  /** What was typed when it started: `{{输入}}`; with typed inputs, their values one `key: value` per line. */
  input: string;
  /** The typed inputs' values, by key. */
  inputs?: Record<string, string>;
  startedAt: string;
  endedAt?: string;
  steps: StepRun[];
  error?: string;
}

/** A run in the history list, without its steps' output. */
export type RunSummary = Omit<WorkflowRun, "steps"> & { stepCount: number };
