import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  type Catalog,
  type ModelView,
  type RunSummary,
  type StepRun,
  type ToolId,
  type Workflow,
  type WorkflowCondition,
  type WorkflowFile,
  type WorkflowInput,
  type WorkflowRun,
  type WorkflowSkill,
  type WorkflowStep,
} from "./api";
import { BackIcon, ChevronIcon, CloseIcon, ConsoleIcon, DownIcon, FlowIcon, FolderIcon, ModelIcon, PlayIcon, PlusIcon, Spinner, StopIcon, TrashIcon, UpIcon } from "./icons";
import { ToolIcon } from "./ToolIcon";
import { Select } from "./Select";
import { toolName } from "./text";
import { folderNameOf, folderPathOf } from "../../src/workflow/folder";
import { ROOT_CHANGED } from "./WorkflowSettings";
import { TEMPLATES } from "./workflowTemplates";
import {
  before,
  blankStep,
  findStep,
  flatten,
  insertStep,
  moveStep,
  OPS,
  opWord,
  outputsBefore,
  outputsOf,
  pathProblem,
  removeStep,
  renameOutput,
  renameStep,
  summarize,
  takesReply,
  toggleReply,
  updateStep,
  type Slot,
  type StepOutput,
} from "./workflowSteps";

type Draft = Omit<Workflow, "id" | "createdAt" | "updatedAt" | "folder"> & { id?: string };

const KIND_WORD: Record<WorkflowStep["kind"], string> = { ai: "AI 工具", model: "模型", command: "命令", if: "条件", loop: "循环" };

/** Starting points for a model step's prompt framework: role, task, rules, output. Picked, then edited. */
const FRAMES: { name: string; text: string }[] = [
  {
    name: "通用",
    text: "# 角色\n你是一名……\n\n# 任务\n……\n\n# 要求\n- ……\n- ……\n\n# 输出格式\n……",
  },
  {
    name: "代码评审",
    text: "# 角色\n你是一名资深代码评审。\n\n# 任务\n评审用户给出的改动，找出会出错的地方。\n\n# 要求\n- 只说确定的问题，每条写明文件、原因和改法\n- 没有问题就直接说“没有问题”\n\n# 输出格式\nJSON：{\"ok\": true/false, \"issues\": [{\"file\": \"\", \"problem\": \"\", \"fix\": \"\"}]}",
  },
  {
    name: "总结",
    text: "# 角色\n你是一名技术写作者。\n\n# 任务\n把用户给出的内容总结成要点。\n\n# 要求\n- 不超过 5 条，每条一句话\n- 保留关键数字和名称\n\n# 输出格式\n每行一条，以“- ”开头。",
  },
  {
    name: "判断",
    text: "# 任务\n根据用户给出的内容回答一个是非问题。\n\n# 输出格式\n只回答“是”或“否”，不要别的文字。",
  },
];
const RUN_WORD: Record<string, string> = { running: "运行中", ok: "成功", failed: "失败", stopped: "已停止", skipped: "跳过" };

const errorWord = (code?: string) =>
  ({
    name_required: "先给工作流起个名字",
    name_taken: "已经有同名的工作流了，换个名字",
    root_required: "还没设置工作流根目录",
    root_unusable: "工作流根目录建不了，检查路径和权限",
    running: "这个工作流正在运行",
    no_steps: "还没有步骤",
    too_many_steps: "步骤太多了",
    not_found: "工作流已经不在了",
  })[code ?? ""] ?? "没有成功，请再试一次";
/** An API failure in words; a run form's error names the input it is about. */
const failText = (failure: unknown) => {
  const { code, detail } = failure as { code?: string; detail?: string };
  if (code === "input_required") return `“${detail}”必须填`;
  if (code === "input_invalid") return `“${detail}”填得不对`;
  return errorWord(code);
};

/** What the canvas pieces need from the page without passing it through every level. */
const FlowContext = createContext<{ inputKeys: string[]; tools: ToolId[] }>({ inputKeys: [], tools: [] });

/** `selected` when the 开始 node is open: its inputs are edited in the side panel like a step's settings. */
/** The separator Windows writes between folders. */
const SEP = String.fromCharCode(92);

const START = "__start";

const INPUT_TYPE_WORD: Record<WorkflowInput["type"], string> = { text: "文本", int: "整数", bool: "是/否", enum: "选项" };

function when(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  const today = new Date();
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === today.toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}
function took(start: string, end?: string): string {
  const seconds = Math.max(0, Math.round(((end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime()) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function sizeOf(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function StepMark({ step }: { step: Pick<WorkflowStep, "kind"> & { tool?: ToolId } }) {
  if (step.kind === "ai" && step.tool) return <ToolIcon tool={step.tool} size={18} />;
  if (step.kind === "command") return <ConsoleIcon />;
  if (step.kind === "model") return <ModelIcon />;
  if (step.kind === "if")
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2v4M8 6 4 10v4M8 6l4 4v4" />
      </svg>
    );
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12.5 6.5A4.8 4.8 0 0 0 3.6 5M3.5 9.5a4.8 4.8 0 0 0 8.9 1.5M3.4 2.6V5h2.4M12.6 13.4V11h-2.4" />
    </svg>
  );
}

// ---------------- Blocks ----------------

function Blocks({
  steps,
  slot,
  selected,
  onSelect,
  onAdd,
  onMove,
  onRemove,
  depth = 0,
}: {
  steps: WorkflowStep[];
  slot: Slot;
  selected: string | null;
  onSelect: (id: string) => void;
  onAdd: (slot: Slot, kind: WorkflowStep["kind"], tool?: ToolId) => void;
  onMove: (id: string, by: -1 | 1) => void;
  onRemove: (id: string) => void;
  depth?: number;
}) {
  return (
    <ol className="flow-blocks">
      {steps.map((step, index) => (
        <li key={step.id} className={`flow-block is-${step.kind}`}>
          <div className={selected === step.id ? "flow-card is-on" : "flow-card"}>
            <button type="button" className="flow-card-main" onClick={() => onSelect(step.id)}>
              <span className="flow-card-mark">
                <StepMark step={step.kind === "ai" ? { kind: "ai", tool: step.tool } : step} />
              </span>
              <span className="flow-card-text">
                <span className="flow-card-name">
                  {step.name}
                  <em>{KIND_WORD[step.kind]}</em>
                </span>
                <span className="flow-card-sum">{summarize(step, toolName)}</span>
                <FileChips step={step} />
              </span>
            </button>
            <span className="flow-card-tools">
              <button type="button" className="icon-button" aria-label="上移" title="上移" disabled={index === 0} onClick={() => onMove(step.id, -1)}>
                <UpIcon />
              </button>
              <button type="button" className="icon-button" aria-label="下移" title="下移" disabled={index === steps.length - 1} onClick={() => onMove(step.id, 1)}>
                <DownIcon />
              </button>
              <button type="button" className="icon-button" aria-label="删除这一步" title="删除" onClick={() => onRemove(step.id)}>
                <TrashIcon />
              </button>
            </span>
          </div>
          {step.kind === "if" && (
            <div className="flow-nest">
              <div className="flow-branch">
                <span className="flow-branch-label is-yes">成立</span>
                <Blocks {...{ selected, onSelect, onAdd, onMove, onRemove }} steps={step.then} slot={{ parent: step.id, key: "then" }} depth={depth + 1} />
              </div>
              <div className="flow-branch">
                <span className="flow-branch-label is-no">不成立</span>
                <Blocks {...{ selected, onSelect, onAdd, onMove, onRemove }} steps={step.else} slot={{ parent: step.id, key: "else" }} depth={depth + 1} />
              </div>
            </div>
          )}
          {step.kind === "loop" && (
            <div className="flow-nest">
              <div className="flow-branch">
                <span className="flow-branch-label">{step.mode === "each" ? "每一项" : "每一轮"}</span>
                <Blocks {...{ selected, onSelect, onAdd, onMove, onRemove }} steps={step.body} slot={{ parent: step.id, key: "body" }} depth={depth + 1} />
              </div>
            </div>
          )}
        </li>
      ))}
      <li className="flow-add-row">
        <AddMenu compact={depth > 0} onPick={(kind, tool) => onAdd(slot, kind, tool)} />
      </li>
    </ol>
  );
}

/**
 * What can be added, in two rows: an AI tool picked by name (the node is that tool), or a node of its own kind
 * (a model called through its API, a command, a condition, a loop).
 */
/** On a card: an AI step's skills and the files a step reads and leaves, the handoff between tools at a glance. */
function FileChips({ step }: { step: WorkflowStep }) {
  const reads = (step.kind === "if" || step.kind === "loop" ? [] : (step.reads ?? [])).filter((file) => file.trim());
  const writes = outputsOf(step).map((file) => file.path);
  const skills = step.kind === "ai" ? (step.skills ?? []) : [];
  if (!reads.length && !writes.length && !skills.length) return null;
  return (
    <span className="flow-card-files">
      {skills.map((name) => (
        <span key={`s${name}`} className="flow-file-chip is-read" title={`使用 skill ${name}`}>
          <span aria-hidden="true">✦</span>
          {name}
        </span>
      ))}
      {reads.map((file) => (
        <span key={`r${file}`} className="flow-file-chip is-read" title={`输入 ${file}`}>
          <span aria-hidden="true">↘</span>
          {file}
        </span>
      ))}
      {writes.map((file) => (
        <span key={`w${file}`} className="flow-file-chip is-write" title={`输出 ${file}`}>
          <span aria-hidden="true">↗</span>
          {file}
        </span>
      ))}
    </span>
  );
}

function AddMenu({ onPick, compact }: { onPick: (kind: WorkflowStep["kind"], tool?: ToolId) => void; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const { tools } = useContext(FlowContext);
  const menu = useRef<HTMLDivElement>(null);
  // Opened near the bottom of the canvas (or of a phone screen) it would sit half under the edge.
  useEffect(() => {
    if (open) menu.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open]);
  const choose = (kind: WorkflowStep["kind"], tool?: ToolId) => {
    setOpen(false);
    onPick(kind, tool);
  };
  const others: { kind: WorkflowStep["kind"]; label: string }[] = [
    { kind: "model", label: "自定义模型" },
    { kind: "command", label: "命令" },
    { kind: "if", label: "条件" },
    { kind: "loop", label: "循环" },
  ];
  return open ? (
    <div ref={menu} className="flow-add-menu" role="menu">
      <div className="flow-add-group">
        <span className="flow-add-head">AI 工具</span>
        {tools.map((tool) => (
          <button key={tool} type="button" role="menuitem" onClick={() => choose("ai", tool)}>
            <ToolIcon tool={tool} size={16} />
            {toolName[tool]}
          </button>
        ))}
      </div>
      <div className="flow-add-group">
        <span className="flow-add-head">其他</span>
        {others.map((item) => (
          <button key={item.kind} type="button" role="menuitem" onClick={() => choose(item.kind)}>
            <StepMark step={{ kind: item.kind }} />
            {item.label}
          </button>
        ))}
      </div>
      <button type="button" className="icon-button flow-add-close" aria-label="取消" onClick={() => setOpen(false)}>
        <CloseIcon />
      </button>
    </div>
  ) : (
    <button type="button" className={compact ? "flow-add is-compact" : "flow-add"} onClick={() => setOpen(true)}>
      <PlusIcon />
      添加步骤
    </button>
  );
}

// ---------------- Step settings ----------------

/** `files`: earlier steps' files whose text can be put in the place of a reference. */
function Refs({ names, files = [], inLoop, onPick }: { names: string[]; files?: string[]; inLoop: boolean; onPick: (ref: string) => void }) {
  const { inputKeys } = useContext(FlowContext);
  const refs = [
    ...(inputKeys.length ? inputKeys.map((key) => `输入.${key}`) : ["输入"]),
    ...names.map((name) => `${name}.输出`),
    // A path with a reference of its own cannot sit inside another one.
    ...files.filter((file) => !/[{}]/.test(file)).map((file) => `文件.${file}`),
    ...(inLoop ? ["循环.当前项", "循环.次数"] : []),
  ];
  return (
    <span className="flow-refs" aria-label="可以引用的内容">
      {refs.map((ref) => (
        <button key={ref} type="button" onClick={() => onPick(`{{${ref}}}`)}>
          {`{{${ref}}}`}
        </button>
      ))}
    </span>
  );
}

function useInsert(value: string, set: (next: string) => void) {
  const box = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const insert = (piece: string) => {
    const element = box.current;
    const at = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? at;
    set(value.slice(0, at) + piece + value.slice(end));
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(at + piece.length, at + piece.length);
    });
  };
  return { box, insert };
}

function ConditionFields({ rule, onChange, names, files, inLoop }: { rule: WorkflowCondition; onChange: (rule: WorkflowCondition) => void; names: string[]; files: string[]; inLoop: boolean }) {
  const { box, insert } = useInsert(rule.source, (source) => onChange({ ...rule, source }));
  const noValue = rule.op === "empty" || rule.op === "not_empty";
  return (
    <>
      <label className="flow-field">
        <span>检查的内容</span>
        <input ref={box} value={rule.source} placeholder="如 {{测试.退出码}}" onChange={(event) => onChange({ ...rule, source: event.target.value })} />
        <Refs names={names} files={files} inLoop={inLoop} onPick={insert} />
      </label>
      <div className="flow-field-row">
        <label className="flow-field">
          <span>判断</span>
          <Select ariaLabel="判断" value={rule.op} onChange={(op) => onChange({ ...rule, op: op as WorkflowCondition["op"] })} options={OPS.map((op) => ({ value: op, label: opWord(op) }))} />
        </label>
        {!noValue && (
          <label className="flow-field">
            <span>{rule.op === "matches" ? "正则" : "值"}</span>
            <input value={rule.value} onChange={(event) => onChange({ ...rule, value: event.target.value })} />
          </label>
        )}
      </div>
    </>
  );
}

function StepSettings({
  step,
  steps,
  flowId,
  tools,
  workspace,
  catalog,
  models,
  onChange,
  onRenameOutput,
  onRenameStep,
}: {
  step: WorkflowStep;
  steps: WorkflowStep[];
  /** None while the workflow has not been saved. */
  flowId?: string;
  tools: ToolId[];
  workspace: string;
  catalog: Catalog | null;
  models: ModelView[] | null;
  onChange: (step: WorkflowStep) => void;
  /** An output's path, or the step's name, was changed and left: what refers to it in later steps goes along. */
  onRenameOutput: (from: string, to: string) => void;
  onRenameStep: (from: string, to: string) => void;
}) {
  const { earlier, inLoop } = before(steps, step.id);
  const outputs = outputsBefore(steps, step.id);
  const names = outputs.map((item) => item.name);
  const files = outputs.flatMap((item) => item.files.map((file) => file.path));
  const nameWas = useRef(step.name);
  const clash = flatten(steps).some((item) => item.id !== step.id && item.name === step.name);
  const main = step.kind === "ai" || step.kind === "model" ? step.prompt : step.kind === "command" ? step.command : "";
  const { box, insert } = useInsert(main, (next) =>
    onChange(step.kind === "ai" || step.kind === "model" ? { ...step, prompt: next } : step.kind === "command" ? { ...step, command: next } : step),
  );
  const frame = useInsert(step.kind === "model" ? step.system : "", (next) => step.kind === "model" && onChange({ ...step, system: next }));
  // Sessions of this tool already in the workflow's folder, to carry on one of them.
  const existing = useMemo(() => {
    if (step.kind !== "ai" || !workspace) return [];
    const key = workspace.replace(/[\\/]+$/, "").toLowerCase();
    return (catalog?.[step.tool] ?? [])
      .filter((group) => group.path.replace(/[\\/]+$/, "").toLowerCase() === key)
      .flatMap((group) => group.sessions)
      .slice(0, 30);
  }, [catalog, step, workspace]);

  return (
    <div className="flow-settings">
      <label className="flow-field">
        <span>名称</span>
        <input
          value={step.name}
          maxLength={40}
          onFocus={() => (nameWas.current = step.name)}
          onChange={(event) => onChange({ ...step, name: event.target.value })}
          onBlur={() => onRenameStep(nameWas.current, step.name)}
        />
        {clash && <em className="flow-warn">和另一步重名了，引用时会分不清</em>}
        {!clash && step.kind !== "if" && step.kind !== "loop" && <em className="flow-hint">后面的步骤用 {`{{${step.name}.输出}}`} 拿到它的结果</em>}
      </label>

      {step.kind === "ai" && (
        <>
          <div className="flow-field-row">
            <label className="flow-field">
              <span>AI 工具</span>
              <Select
                ariaLabel="AI 工具"
                value={step.tool}
                onChange={(tool) => onChange({ ...step, tool: tool as ToolId, session: "new" })}
                options={(tools.includes(step.tool) ? tools : [step.tool, ...tools]).map((tool) => ({ value: tool, label: toolName[tool], icon: <ToolIcon tool={tool} size={18} /> }))}
              />
            </label>
            <label className="flow-field">
              <span>会话</span>
              <Select
                ariaLabel="会话"
                value={step.session}
                onChange={(session) => onChange({ ...step, session })}
                searchHint="会话标题"
                options={[
                  { value: "new", label: "新开一条会话" },
                  ...earlier
                    .filter((item) => item.kind === "ai" && item.tool === step.tool)
                    .map((item) => ({ value: `step:${item.id}`, label: `接着“${item.name}”的会话`, group: "这个工作流里的" })),
                  ...existing.map((session) => ({ value: session.id, label: session.title || "（无标题）", group: "已有会话" })),
                ]}
              />
            </label>
          </div>
          <label className="flow-field">
            <span>提示词</span>
            <textarea ref={box} rows={6} value={step.prompt} placeholder="要 AI 做什么。可以引用前面步骤的结果。" onChange={(event) => onChange({ ...step, prompt: event.target.value })} />
            <Refs names={names} inLoop={inLoop} onPick={insert} />
            <em className="flow-hint">想让后面按字段取值，就让它回复 JSON，再用 {"{{名称.字段}}"}。</em>
          </label>
          <SkillsField tool={step.tool} flowId={flowId} value={step.skills ?? []} onChange={(skills) => onChange({ ...step, skills })} />
          <InputsField
            outputs={outputs}
            value={step.reads ?? []}
            hint="勾选的文件，它会在开始前先读；勾选回复，会在提示词末尾加上引用。"
            onChange={(reads) => onChange({ ...step, reads })}
            prompt={step.prompt}
            onPrompt={(prompt) => onChange({ ...step, prompt })}
          />
          <WritesField
            value={step.writes ?? []}
            hint="它会被要求把结果写进这些文件，没写出来这一步就算失败。路径相对工作流文件夹。"
            onChange={(writes) => onChange({ ...step, writes })}
            onRename={onRenameOutput}
          />
        </>
      )}

      {step.kind === "model" && (
        <>
          <label className="flow-field">
            <span>模型</span>
            {/* A step may name its model instead of holding its id (one written before the model was added). */}
            <Select
              ariaLabel="模型"
              placeholder={models === null ? "正在读取…" : models.length ? "选择模型" : "还没有模型，到 设置 → 模型管理 添加"}
              empty="还没有模型，到 设置 → 模型管理 添加"
              value={models?.find((model) => model.id === step.modelId || model.name === step.modelId)?.id ?? step.modelId}
              onChange={(modelId) => onChange({ ...step, modelId })}
              options={[
                ...(step.modelId && models && !models.some((model) => model.id === step.modelId || model.name === step.modelId)
                  ? [{ value: step.modelId, label: `“${step.modelId}”`, hint: "还没添加这个模型", disabled: true }]
                  : []),
                ...(models ?? []).map((model) => ({ value: model.id, label: model.name, hint: model.model })),
              ]}
            />
          </label>
          <div className="flow-field">
            <span className="flow-field-head">
              提示词框架
              <span className="flow-frames">
                {FRAMES.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    onClick={() => {
                      if (step.system.trim() && !window.confirm("用这个框架替换现在的内容？")) return;
                      onChange({ ...step, system: item.text });
                    }}
                  >
                    {item.name}
                  </button>
                ))}
              </span>
            </span>
            <textarea ref={frame.box} rows={8} value={step.system} placeholder="角色、任务、要求、输出格式。作为系统提示词发给模型，可以不填。" onChange={(event) => onChange({ ...step, system: event.target.value })} />
            <Refs names={names} inLoop={inLoop} onPick={frame.insert} />
          </div>
          <label className="flow-field">
            <span>提示词</span>
            <textarea ref={box} rows={5} value={step.prompt} placeholder="这一次要它处理的内容，如：评审下面的改动 {{实现.输出}}" onChange={(event) => onChange({ ...step, prompt: event.target.value })} />
            <Refs names={names} inLoop={inLoop} onPick={insert} />
          </label>
          <label className="flow-check">
            <input type="checkbox" checked={step.json === true} onChange={(event) => onChange({ ...step, json: event.target.checked })} />
            要求回复 JSON（后面用 {`{{${step.name}.字段}}`} 取值）
          </label>
          <InputsField
            outputs={outputs}
            value={step.reads ?? []}
            hint="模型自己打不开文件，勾选的文件内容会附在提示词后面发给它；勾选回复，会在提示词末尾加上引用。"
            onChange={(reads) => onChange({ ...step, reads })}
            prompt={step.prompt}
            onPrompt={(prompt) => onChange({ ...step, prompt })}
          />
          <label className="flow-field">
            <span>输出文件（可不填）</span>
            <PathInput value={step.saveAs ?? ""} placeholder="docs/评审意见.md" onChange={(saveAs) => onChange({ ...step, saveAs })} onRename={onRenameOutput} />
            <em className="flow-hint">它的回复会存成这个文件，后面的步骤在“输入”里可以勾选。</em>
          </label>
        </>
      )}

      {step.kind === "command" && (
        <>
          <label className="flow-field">
            <span>命令</span>
            <textarea ref={box} rows={3} className="is-code" value={step.command} placeholder="npm test" onChange={(event) => onChange({ ...step, command: event.target.value })} />
            <Refs names={names} inLoop={inLoop} onPick={insert} />
          </label>
          <label className="flow-field">
            <span>目录</span>
            <input value={step.cwd ?? ""} placeholder="工作区根目录" onChange={(event) => onChange({ ...step, cwd: event.target.value })} />
          </label>
          <label className="flow-check">
            <input type="checkbox" checked={step.failOnError !== false} onChange={(event) => onChange({ ...step, failOnError: event.target.checked })} />
            退出码不是 0 时停止工作流
          </label>
          <InputsField
            outputs={outputs}
            value={step.reads ?? []}
            hint="命令用到的文件，缺一个就不会开始运行。点“插入路径”把它写进命令。"
            onChange={(reads) => onChange({ ...step, reads })}
            onInsert={insert}
          />
          <WritesField
            value={step.writes ?? []}
            hint="命令跑完要留下的文件，没写出来这一步就算失败。路径相对工作流文件夹，和上面的“目录”无关。"
            onChange={(writes) => onChange({ ...step, writes })}
            onRename={onRenameOutput}
          />
        </>
      )}

      {step.kind === "if" && <ConditionFields rule={step.condition} names={names} files={files} inLoop={inLoop} onChange={(condition) => onChange({ ...step, condition })} />}

      {step.kind === "loop" && (
        <>
          <span className="flow-segment" role="radiogroup" aria-label="循环方式">
            {(["until", "each"] as const).map((mode) => (
              <button key={mode} type="button" role="radio" aria-checked={step.mode === mode} className={step.mode === mode ? "is-on" : ""} onClick={() => onChange({ ...step, mode })}>
                {mode === "until" ? "重复直到" : "逐行处理"}
              </button>
            ))}
          </span>
          {step.mode === "until" ? (
            <>
              <em className="flow-hint">每轮跑完检查一次，条件成立就结束。</em>
              <ConditionFields
                rule={step.condition ?? { source: "", op: "equals", value: "0" }}
                names={[...names, ...flatten(step.body).filter((item) => item.kind !== "if" && item.kind !== "loop").map((item) => item.name)]}
                files={[...new Set([...files, ...flatten(step.body).flatMap((item) => outputsOf(item).map((file) => file.path))])]}
                inLoop
                onChange={(condition) => onChange({ ...step, condition })}
              />
            </>
          ) : (
            <LoopList step={step} names={names} files={files} inLoop={inLoop} onChange={onChange} />
          )}
          <label className="flow-field is-short">
            <span>{step.mode === "each" ? "最多处理几项" : "最多几轮"}</span>
            <input type="number" min={1} max={100} value={step.max} onChange={(event) => onChange({ ...step, max: Math.max(1, Math.min(100, Number(event.target.value) || 1)) })} />
          </label>
        </>
      )}

      {(step.kind === "ai" || step.kind === "model" || step.kind === "command") && (
        <label className="flow-field is-short">
          <span>超时（分钟）</span>
          <input type="number" min={1} max={1440} value={step.timeoutMin ?? (step.kind === "model" ? 10 : 30)} onChange={(event) => onChange({ ...step, timeoutMin: Math.max(1, Number(event.target.value) || 30) })} />
        </label>
      )}
    </div>
  );
}

/**
 * Skill: which of the tool's skills the step must use. One the tool does not have (the tool was changed, the skill
 * removed) stays listed with a warning, as the run would stop at it.
 */
function SkillsField({ tool, flowId, value, onChange }: { tool: ToolId; flowId?: string; value: string[]; onChange: (skills: string[]) => void }) {
  const [skills, setSkills] = useState<WorkflowSkill[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let gone = false;
    setSkills(null);
    setFailed(false);
    api
      .workflowSkills(tool, flowId)
      .then((result) => !gone && setSkills(result.skills))
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, [tool, flowId]);
  const find = (name: string) => skills?.find((skill) => skill.name.toLowerCase() === name.toLowerCase());
  return (
    <div className="flow-field" role="group" aria-label="Skill">
      <span>Skill</span>
      {value.length > 0 && (
        <section className="flow-files">
          <ul>
            {value.map((name) => (
              <li key={name} className="flow-file-row flow-skill-row">
                <span className="flow-skill-text">
                  <strong>{name}</strong>
                  {skills && !find(name) ? (
                    <em className="flow-warn">{toolName[tool]} 里没有这个 skill，运行到这一步会停下</em>
                  ) : (
                    <span title={find(name)?.description}>{find(name)?.description}</span>
                  )}
                </span>
                <button type="button" className="icon-button" aria-label={`去掉 ${name}`} title="去掉" onClick={() => onChange(value.filter((item) => item !== name))}>
                  <CloseIcon />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Select
        ariaLabel="添加 skill"
        value=""
        icon={<PlusIcon />}
        placeholder={skills || failed ? "添加 skill" : "正在读取…"}
        disabled={!skills || value.length >= 10}
        searchHint="搜索 skill"
        empty={`${toolName[tool]} 还没有可选的 skill`}
        onChange={(name) => onChange([...value, name])}
        options={(skills ?? [])
          .filter((skill) => !value.some((name) => name.toLowerCase() === skill.name.toLowerCase()))
          .sort((a, b) => Number(b.project) - Number(a.project))
          .map((skill) => ({ value: skill.name, label: skill.name, hint: skill.description, group: skill.project ? "工作流文件夹里的" : `${toolName[tool]} 的` }))}
      />
      {failed ? <em className="flow-warn">读取 skill 列表失败，关掉这一步再打开试试</em> : <em className="flow-hint">选中的 skill，它会先载入再动手。不选也可以，它会自己判断要不要用。</em>}
    </div>
  );
}

/**
 * 输入: what each earlier step leaves, to tick as what this one takes: its files and, where there is a prompt to put
 * it in, its reply. Plus paths typed by hand (a file the person put in the folder). A ticked file that no earlier step
 * writes any more stays listed, so nothing is dropped without being seen.
 */
function InputsField({
  outputs,
  value,
  hint,
  onChange,
  prompt = "",
  onPrompt,
  onInsert,
}: {
  outputs: StepOutput[];
  value: string[];
  hint: string;
  onChange: (reads: string[]) => void;
  prompt?: string;
  onPrompt?: (prompt: string) => void;
  /** A command names its files itself: puts a path where the cursor is. */
  onInsert?: (piece: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const known = new Set(outputs.flatMap((output) => output.files.map((file) => file.path)));
  const others = value.filter((file) => !known.has(file));
  const shown = outputs.filter((output) => onPrompt || output.files.length > 0);
  const toggle = (file: string) => onChange(value.includes(file) ? value.filter((item) => item !== file) : [...value, file]);
  const add = () => {
    const file = typed.trim();
    if (file && !value.includes(file)) onChange([...value, file]);
    setTyped("");
  };
  const row = (file: string, note: string) => (
    <li key={file} className="flow-file-row">
      <label>
        <input type="checkbox" checked={value.includes(file)} onChange={() => toggle(file)} />
        <span className="flow-file-path" title={file}>
          {file}
        </span>
        {note && (
          <span className="flow-file-from" title={note}>
            {note}
          </span>
        )}
      </label>
      {onInsert && (
        <button type="button" className="link-button" onClick={() => onInsert(/[\s&()']/.test(file) ? `"${file}"` : file)}>
          插入路径
        </button>
      )}
    </li>
  );
  return (
    <div className="flow-field" role="group" aria-label="输入">
      <span>输入</span>
      {shown.map((output) => (
        <section key={output.id} className="flow-files">
          <h4>{output.name}</h4>
          <ul>
            {output.files.map((file) => row(file.path, file.note))}
            {onPrompt && (
              <li className="flow-file-row">
                <label>
                  <input type="checkbox" checked={takesReply(prompt, output.name)} onChange={() => onPrompt(toggleReply(prompt, output.name))} />
                  <span>{output.kind === "command" ? "命令打印的内容" : "回复的文字"}</span>
                </label>
              </li>
            )}
          </ul>
        </section>
      ))}
      {others.length > 0 && (
        <section className="flow-files">
          <h4>其他文件</h4>
          <ul>{others.map((file) => row(file, ""))}</ul>
        </section>
      )}
      <span className="flow-file-add">
        <input
          value={typed}
          placeholder="其他文件，如 docs/已有说明.md"
          aria-label="其他文件的路径"
          spellCheck={false}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="quiet-button" disabled={!typed.trim()} onClick={add}>
          添加
        </button>
      </span>
      <em className="flow-hint">{hint}</em>
    </div>
  );
}

/**
 * The path of an output. Later steps follow a changed path once the field is left, not at each letter: half-typed,
 * it could match another file for a moment and take over its inputs.
 */
function PathInput({ value, placeholder, onChange, onRename }: { value: string; placeholder: string; onChange: (path: string) => void; onRename: (from: string, to: string) => void }) {
  const was = useRef(value);
  const problem = pathProblem(value);
  return (
    <>
      <input
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        aria-label="输出文件路径"
        aria-invalid={problem ? true : undefined}
        onFocus={() => (was.current = value)}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => onRename(was.current, value)}
      />
      {problem && <em className="flow-warn">{problem}</em>}
    </>
  );
}

/** 输出文件: what the step must leave in the folder; it fails when one is not written. */
function WritesField({
  value,
  hint,
  onChange,
  onRename,
}: {
  value: WorkflowFile[];
  hint: string;
  onChange: (writes: WorkflowFile[]) => void;
  onRename: (from: string, to: string) => void;
}) {
  const set = (index: number, change: Partial<WorkflowFile>) => onChange(value.map((file, at) => (at === index ? { ...file, ...change } : file)));
  return (
    <div className="flow-field" role="group" aria-label="输出文件">
      <span>输出文件</span>
      {value.map((file, index) => (
        <div key={index} className="flow-write-row">
          <div>
            <PathInput value={file.path} placeholder="docs/技术方案.md" onChange={(path) => set(index, { path })} onRename={onRename} />
            <input value={file.note} placeholder="里面写什么，如：接口、数据结构" aria-label="文件说明" onChange={(event) => set(index, { note: event.target.value })} />
          </div>
          <button type="button" className="icon-button" aria-label="删掉这个文件" onClick={() => onChange(value.filter((_, at) => at !== index))}>
            <CloseIcon />
          </button>
        </div>
      ))}
      <button type="button" className="flow-add is-compact" onClick={() => onChange([...value, { path: "", note: "" }])}>
        <PlusIcon />
        添加输出文件
      </button>
      <em className="flow-hint">{hint}后面的步骤在“输入”里可以勾选。</em>
    </div>
  );
}

function LoopList({ step, names, files, inLoop, onChange }: { step: Extract<WorkflowStep, { kind: "loop" }>; names: string[]; files: string[]; inLoop: boolean; onChange: (step: WorkflowStep) => void }) {
  const { box, insert } = useInsert(step.list ?? "", (list) => onChange({ ...step, list }));
  return (
    <label className="flow-field">
      <span>列表（每行一项）</span>
      <textarea ref={box} rows={3} value={step.list ?? ""} placeholder="{{上一步.输出}}" onChange={(event) => onChange({ ...step, list: event.target.value })} />
      <Refs names={names} files={files} inLoop={inLoop} onPick={insert} />
      <em className="flow-hint">循环里的步骤用 {"{{循环.当前项}}"} 拿到这一项。</em>
    </label>
  );
}

// ---------------- Start: inputs ----------------

/** The 开始 node on the canvas: the values a run asks for. */
function StartCard({ inputs, selected, onSelect }: { inputs: WorkflowInput[]; selected: boolean; onSelect: () => void }) {
  return (
    <button type="button" className={selected ? "flow-start is-on" : "flow-start"} onClick={onSelect}>
      <span className="flow-start-dot" />
      <span className="flow-start-text">
        <strong>开始</strong>
        <span className="flow-start-inputs">
          {inputs.length ? (
            inputs.map((input) => (
              <span key={input.key} className="flow-input-chip">
                {input.key}
                <em>{INPUT_TYPE_WORD[input.type]}</em>
                {input.required && <i aria-label="必填">*</i>}
              </span>
            ))
          ) : (
            <span className="flow-start-none">运行时填一段文字 {"{{输入}}"}，点这里改成多个输入</span>
          )}
        </span>
      </span>
      <ChevronIcon />
    </button>
  );
}

/** The value control for one input: what the run form and a default both use. */
function InputControl({ input, value, onChange, id }: { input: WorkflowInput; value: string; onChange: (value: string) => void; id?: string }) {
  if (input.type === "bool") {
    const on = value === "true";
    return (
      <span className="flow-segment" role="radiogroup" aria-label={input.key}>
        {[true, false].map((choice) => (
          <button key={String(choice)} type="button" role="radio" aria-checked={on === choice} className={on === choice ? "is-on" : ""} onClick={() => onChange(String(choice))}>
            {choice ? "是" : "否"}
          </button>
        ))}
      </span>
    );
  }
  if (input.type === "enum") {
    return (
      <Select
        ariaLabel={input.key}
        sheet={false}
        placeholder={input.options?.length ? "选择" : "先在下面写选项"}
        value={value}
        onChange={onChange}
        options={(input.options ?? []).map((option) => ({ value: option, label: option }))}
      />
    );
  }
  if (input.type === "int") {
    return <input id={id} inputMode="numeric" value={value} placeholder="整数" onChange={(event) => onChange(event.target.value.replace(/[^\d-]/g, ""))} />;
  }
  return <textarea id={id} rows={2} value={value} onChange={(event) => onChange(event.target.value)} />;
}

function InputsEditor({ inputs, onChange }: { inputs: WorkflowInput[]; onChange: (inputs: WorkflowInput[]) => void }) {
  const set = (index: number, change: Partial<WorkflowInput>) => onChange(inputs.map((input, at) => (at === index ? { ...input, ...change } : input)));
  const add = () => {
    const taken = new Set(inputs.map((input) => input.key));
    let key = "参数";
    for (let n = 2; taken.has(key); n += 1) key = `参数${n}`;
    onChange([...inputs, { key, type: "text" }]);
  };
  const keys = inputs.map((input) => input.key);
  return (
    <div className="flow-settings">
      <p className="flow-hint flow-inputs-lead">运行时会弹出一张表让你填这些值，步骤里用 {"{{输入.名称}}"} 引用。</p>
      {inputs.map((input, index) => {
        const clash = keys.indexOf(input.key) !== index;
        return (
          <section key={index} className="flow-input-card">
            <div className="flow-field-row">
              <label className="flow-field">
                <span>名称</span>
                <input value={input.key} maxLength={30} onChange={(event) => set(index, { key: event.target.value.replace(/[{}.\s]/g, "") })} />
              </label>
              <label className="flow-field">
                <span>类型</span>
                <Select
                  ariaLabel="类型"
                  sheet={false}
                  value={input.type}
                  onChange={(type) =>
                    set(index, {
                      type: type as WorkflowInput["type"],
                      default: undefined,
                      options: type === "enum" ? (input.options?.length ? input.options : ["选项一", "选项二"]) : undefined,
                    })
                  }
                  options={(Object.keys(INPUT_TYPE_WORD) as WorkflowInput["type"][]).map((type) => ({ value: type, label: INPUT_TYPE_WORD[type] }))}
                />
              </label>
            </div>
            {clash && <em className="flow-warn">和另一个输入重名了</em>}
            {input.type === "enum" && (
              <label className="flow-field">
                <span>选项（每行一个）</span>
                <textarea
                  rows={3}
                  value={(input.options ?? []).join("\n")}
                  onChange={(event) => set(index, { options: event.target.value.split("\n") })}
                  onBlur={() => set(index, { options: (input.options ?? []).map((option) => option.trim()).filter(Boolean) })}
                />
              </label>
            )}
            <div className="flow-field">
              <span>默认值</span>
              <InputControl input={input} value={input.default ?? ""} onChange={(value) => set(index, { default: value || undefined })} />
            </div>
            <label className="flow-field">
              <span>说明（可不填）</span>
              <input value={input.hint ?? ""} placeholder="填表时显示在下面" onChange={(event) => set(index, { hint: event.target.value || undefined })} />
            </label>
            <div className="flow-input-foot">
              <label className="flow-check">
                <input type="checkbox" checked={input.required === true} onChange={(event) => set(index, { required: event.target.checked || undefined })} />
                必填
              </label>
              <span className="flow-ref-tag">{`{{输入.${input.key}}}`}</span>
              <button type="button" className="icon-button" aria-label={`删除输入 ${input.key}`} onClick={() => onChange(inputs.filter((_, at) => at !== index))}>
                <TrashIcon />
              </button>
            </div>
          </section>
        );
      })}
      <button type="button" className="flow-add" onClick={add}>
        <PlusIcon />
        添加输入
      </button>
    </div>
  );
}

/** A centred card on a desk, a sheet from the bottom on a phone. */
function Dialog({ title, phone, onClose, children }: { title: string; phone: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <div className={phone ? "flow-dialog-backdrop is-sheet" : "flow-dialog-backdrop"} onClick={onClose}>
      <div className="flow-dialog" role="dialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <header className="flow-dialog-head">
          <h3>{title}</h3>
          <button type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

/** The run form: one field per input, or the one free text box of a workflow without inputs. */
function RunDialog({
  flow,
  phone,
  busy,
  error,
  onRun,
  onClose,
}: {
  flow: Pick<Workflow, "name" | "inputs">;
  phone: boolean;
  busy: boolean;
  error: string;
  onRun: (input: string | Record<string, string>) => void;
  onClose: () => void;
}) {
  const inputs = flow.inputs ?? [];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(inputs.map((input) => [input.key, input.default ?? (input.type === "bool" ? "false" : "")])),
  );
  const [text, setText] = useState("");
  const missing = inputs.filter((input) => input.required && !(values[input.key] ?? "").trim()).map((input) => input.key);
  return (
    <Dialog title={`运行“${flow.name}”`} phone={phone} onClose={onClose}>
      <div className="flow-dialog-body">
        {inputs.length ? (
          inputs.map((input) => (
            <div key={input.key} className="flow-field">
              <span>
                {input.key}
                {input.required && <i className="flow-required">*</i>}
                <em className="flow-type-tag">{INPUT_TYPE_WORD[input.type]}</em>
              </span>
              <InputControl id={`run-${input.key}`} input={input} value={values[input.key] ?? ""} onChange={(value) => setValues((now) => ({ ...now, [input.key]: value }))} />
              {input.hint && <em className="flow-hint">{input.hint}</em>}
            </div>
          ))
        ) : (
          <label className="flow-field">
            <span>输入 {"{{输入}}"}（可不填）</span>
            <textarea rows={4} value={text} autoFocus={!phone} onChange={(event) => setText(event.target.value)} />
          </label>
        )}
        {error && <p className="banner is-warning">{error}</p>}
      </div>
      <footer className="flow-dialog-foot">
        {missing.length > 0 && <span className="flow-hint">还要填：{missing.join("、")}</span>}
        <button type="button" className="quiet-button" onClick={onClose}>
          取消
        </button>
        <button type="button" className="quiet-button is-primary" disabled={busy || missing.length > 0} onClick={() => onRun(inputs.length ? values : text)}>
          {busy ? <Spinner /> : <PlayIcon />}
          开始运行
        </button>
      </footer>
    </Dialog>
  );
}

/** 新建工作流: its name (also its folder's) and what it starts from. */
function NewFlowDialog({
  root,
  taken,
  phone,
  busy,
  error,
  tools,
  onCreate,
  onClose,
}: {
  root: string;
  taken: Set<string>;
  phone: boolean;
  busy: boolean;
  error: string;
  tools: ToolId[];
  onCreate: (name: string, template: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [template, setTemplate] = useState("blank");
  const clean = name.trim();
  const clash = Boolean(clean) && taken.has(folderNameOf(clean).toLowerCase());
  const ready = Boolean(clean) && !clash && !busy;
  return (
    <Dialog title="新建工作流" phone={phone} onClose={onClose}>
      <div className="flow-dialog-body">
        <label className="flow-field">
          <span>名称</span>
          <input
            value={name}
            maxLength={60}
            autoFocus={!phone}
            placeholder="如：登录功能开发"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && ready) onCreate(clean, template);
            }}
          />
          {clash ? (
            <em className="flow-warn">已经有同名的工作流了</em>
          ) : root ? (
            <em className="flow-hint flow-new-path">
              <FolderIcon />
              <span className="flow-folder-root">{root}</span>
              <span className="flow-folder-name">{`${SEP}${folderNameOf(clean || "名称")}`}</span>
            </em>
          ) : (
            <em className="flow-warn">还没设置工作流根目录，可以先建好，设了根目录才能运行</em>
          )}
        </label>
        <div className="flow-field">
          <span>从哪里开始</span>
          <div className="flow-templates" role="radiogroup" aria-label="从哪里开始">
            {TEMPLATES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={template === item.id}
                className={template === item.id ? "flow-template is-on" : "flow-template"}
                onClick={() => setTemplate(item.id)}
              >
                <span className="flow-template-name">
                  {item.name}
                  {item.tools.length > 0 && (
                    <span className="flow-template-tools">
                      {item.tools.map((tool) => (
                        <ToolIcon key={tool} tool={tool} size={14} />
                      ))}
                    </span>
                  )}
                </span>
                <span className="flow-template-lead">{item.lead}</span>
                {item.tools.some((tool) => !tools.includes(tool)) && (
                  <span className="flow-warn">
                    {item.tools
                      .filter((tool) => !tools.includes(tool))
                      .map((tool) => toolName[tool])
                      .join("、")}
                    没有开启，运行前到 设置 → AI 工具 打开
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        {error && <p className="banner is-warning">{error}</p>}
      </div>
      <footer className="flow-dialog-foot">
        <button type="button" className="quiet-button" onClick={onClose}>
          取消
        </button>
        <button type="button" className="quiet-button is-primary" disabled={!ready} onClick={() => onCreate(clean, template)}>
          {busy ? <Spinner /> : <PlusIcon />}
          创建
        </button>
      </footer>
    </Dialog>
  );
}

// ---------------- Runs ----------------

function RunView({ run, onOpenSession, onStop }: { run: WorkflowRun; onOpenSession: (tool: ToolId, id: string) => void; onStop: () => void }) {
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const [, tick] = useState(0);
  useEffect(() => {
    if (run.status !== "running") return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [run.status]);
  const depthOf = (entry: StepRun) => entry.round?.length ?? 0;
  return (
    <div className="flow-run">
      <header className="flow-run-head">
        <span className={`flow-status is-${run.status}`}>
          {run.status === "running" && <Spinner />}
          {RUN_WORD[run.status]}
        </span>
        <span className="flow-run-time">
          {when(run.startedAt)} · {took(run.startedAt, run.endedAt)}
        </span>
        {run.status === "running" && (
          <button type="button" className="quiet-button" onClick={onStop}>
            <StopIcon />
            停止
          </button>
        )}
      </header>
      {run.inputs ? (
        <dl className="flow-run-inputs">
          {Object.entries(run.inputs).map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value === "true" ? "是" : value === "false" ? "否" : value || "—"}</dd>
            </div>
          ))}
        </dl>
      ) : (
        run.input && (
          <p className="flow-run-input">
            <span>输入</span>
            {run.input}
          </p>
        )
      )}
      {run.error && <p className="banner is-warning">{run.error}</p>}
      <ol className="flow-run-steps">
        {run.steps.map((entry, index) => {
          const shown = open.has(index) || (entry.status === "failed" && !open.has(-index - 1));
          const detail = entry.input || entry.output || entry.error;
          return (
            <li key={index} className={`flow-run-step is-${entry.status}`} style={{ marginLeft: depthOf(entry) * 18 }}>
              <button
                type="button"
                className="flow-run-row"
                aria-expanded={shown}
                disabled={!detail}
                onClick={() =>
                  setOpen((current) => {
                    const next = new Set(current);
                    if (shown) {
                      next.delete(index);
                      next.add(-index - 1);
                    } else {
                      next.add(index);
                      next.delete(-index - 1);
                    }
                    return next;
                  })
                }
              >
                <span className="flow-run-dot" aria-hidden="true">
                  {entry.status === "running" ? <Spinner /> : null}
                </span>
                <span className="flow-run-name">
                  {entry.name}
                  {entry.round && <em>第 {entry.round.join("-")} 轮</em>}
                  {entry.branch && <em>{entry.branch === "then" ? "→ 成立" : "→ 不成立"}</em>}
                  {entry.exitCode !== undefined && <em>退出码 {entry.exitCode}</em>}
                </span>
                <span className="flow-run-took">{RUN_WORD[entry.status] === "运行中" ? took(entry.startedAt) : took(entry.startedAt, entry.endedAt)}</span>
                {detail && (
                  <span className={shown ? "flow-run-caret is-open" : "flow-run-caret"}>
                    <ChevronIcon />
                  </span>
                )}
              </button>
              {entry.session && (
                <button type="button" className="flow-run-session" onClick={() => onOpenSession(entry.session!.tool, entry.session!.id)}>
                  <ToolIcon tool={entry.session.tool} size={14} />
                  打开会话
                </button>
              )}
              {entry.files && entry.files.length > 0 && (
                <ul className="flow-run-files">
                  {entry.files.map((file) => (
                    <li key={file.path} className={file.ok ? "is-ok" : "is-missing"}>
                      <span aria-hidden="true">{file.ok ? "✓" : "✕"}</span>
                      <code>{file.path}</code>
                      <em>{file.ok ? (file.bytes !== undefined ? sizeOf(file.bytes) : "") : file.bytes !== undefined ? "这一步没有更新它" : "没有写出"}</em>
                    </li>
                  ))}
                </ul>
              )}
              {shown && detail && (
                <div className="flow-run-detail">
                  {entry.error && <p className="flow-run-error">{entry.error}</p>}
                  {entry.input && (
                    <>
                      <span>{entry.kind === "ai" || entry.kind === "model" ? "发送" : entry.kind === "command" ? "命令" : "检查"}</span>
                      <pre>{entry.input}</pre>
                    </>
                  )}
                  {entry.output && (
                    <>
                      <span>输出</span>
                      <pre>{entry.output}</pre>
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ---------------- The page ----------------

export function Workflows({
  variant,
  catalog,
  tools,
  onOpenSession,
  onOpenSettings,
}: {
  /** "desk": list beside the editor. "page": a phone screen, one thing at a time. */
  variant: "desk" | "page";
  catalog: Catalog | null;
  tools: ToolId[];
  onOpenSession: (tool: ToolId, id: string) => void;
  /** 设置 → 工作流, where the root folder is set. */
  onOpenSettings?: () => void;
}) {
  const phone = variant === "page";
  const [flows, setFlows] = useState<Workflow[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<"edit" | "runs">("edit");
  const [selected, setSelected] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [creating, setCreating] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The root every workflow's folder is in: null while it is being read, "" when it is not set.
  const [root, setRoot] = useState<string | null>(null);
  useEffect(() => {
    api
      .workflowSettings()
      .then((result) => setRoot(result.root))
      .catch(() => setRoot(""));
    const changed = (event: Event) => setRoot(String((event as CustomEvent<string>).detail ?? ""));
    window.addEventListener(ROOT_CHANGED, changed);
    return () => window.removeEventListener(ROOT_CHANGED, changed);
  }, []);
  const [models, setModels] = useState<ModelView[] | null>(null);
  useEffect(() => {
    api
      .models()
      .then((result) => setModels(result.models))
      .catch(() => setModels([]));
  }, []);
  const usable = tools.length ? tools : (["claude"] as ToolId[]);

  const load = useCallback(async () => {
    try {
      setFlows((await api.workflows()).workflows);
    } catch (failure) {
      setError(failText(failure));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const pick = (flow: Workflow | null) => {
    if (dirty && !window.confirm("有没保存的修改，放弃吗？")) return false;
    setDraft(flow ? { id: flow.id, name: flow.name, inputs: flow.inputs ?? [], steps: flow.steps } : null);
    setDirty(false);
    setSelected(null);
    setRun(null);
    setRuns([]);
    setTab("edit");
    setError("");
    return true;
  };
  /** Opens a workflow just created, without asking about edits (there are none). */
  const pickSaved = (flow: Workflow) => {
    setDraft({ id: flow.id, name: flow.name, inputs: flow.inputs ?? [], steps: flow.steps });
    setDirty(false);
    setSelected(null);
    setRun(null);
    setRuns([]);
    setTab("edit");
  };

  // The desk opens on the first workflow; a phone starts from the list.
  useEffect(() => {
    if (!phone && flows && !draft && flows[0]) pick(flows[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flows, phone]);

  const loadRuns = useCallback(async (id?: string) => {
    if (!id) return;
    try {
      setRuns((await api.workflowRuns(id)).runs);
    } catch {
      /* the list just stays as it was */
    }
  }, []);
  useEffect(() => {
    if (tab === "runs") void loadRuns(draft?.id);
  }, [tab, draft?.id, loadRuns]);

  // A running run is read again every 1.5 s until it ends.
  useEffect(() => {
    if (!run || run.status !== "running") return;
    const timer = window.setInterval(async () => {
      try {
        const next = await api.workflowRun(run.id);
        setRun(next);
        if (next.status !== "running") void loadRuns(next.workflowId);
      } catch {
        /* tried again next tick */
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [run, loadRuns]);

  const change = (next: Partial<Draft>) => {
    setDraft((current) => (current ? { ...current, ...next } : current));
    setDirty(true);
  };
  const changeSteps = (fn: (steps: WorkflowStep[]) => WorkflowStep[]) => {
    setDraft((current) => (current ? { ...current, steps: fn(current.steps) } : current));
    setDirty(true);
  };

  // 新建 asks for the name first: it is also the folder made under the root, straight away.
  const create = () => {
    if (dirty && !window.confirm("有没保存的修改，放弃吗？")) return;
    setError("");
    setCreating(true);
  };
  const createNamed = async (name: string, templateId: string) => {
    const template = TEMPLATES.find((item) => item.id === templateId) ?? TEMPLATES[0];
    setBusy(true);
    setError("");
    try {
      const saved = await api.saveWorkflow({ name, ...template.make() });
      setDirty(false);
      setCreating(false);
      await load();
      pickSaved(saved);
    } catch (failure) {
      setError(failText(failure));
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<Workflow | null> => {
    if (!draft) return null;
    setBusy(true);
    setError("");
    try {
      const saved = await api.saveWorkflow({ name: draft.name, inputs: draft.inputs ?? [], steps: draft.steps }, draft.id);
      setDraft((current) => (current ? { ...current, id: saved.id } : current));
      setDirty(false);
      await load();
      return saved;
    } catch (failure) {
      setError(failText(failure));
      return null;
    } finally {
      setBusy(false);
    }
  };

  // 运行: saved first, then the form, unless there is nothing to ask (no inputs and no {{输入}} anywhere).
  const start = async () => {
    const saved = dirty || !draft?.id ? await save() : null;
    if ((dirty || !draft?.id) && !saved) return;
    const flow = saved ?? draft;
    if (!flow) return;
    const asks = (flow.inputs ?? []).length > 0 || JSON.stringify(flow.steps).includes("{{输入");
    setRunError("");
    if (asks) setRunning(true);
    else void launch("");
  };
  const launch = async (input: string | Record<string, string>) => {
    const id = draft?.id;
    if (!id) return;
    setBusy(true);
    setRunError("");
    try {
      const started = await api.runWorkflow(id, input);
      setRunning(false);
      setRun(started);
      setTab("runs");
      void loadRuns(id);
    } catch (failure) {
      if (running) setRunError(failText(failure));
      else setError(failText(failure));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!draft) return;
    if (!window.confirm(`删除工作流“${draft.name}”和它的运行记录？`)) return;
    if (draft.id) {
      try {
        await api.deleteWorkflow(draft.id);
      } catch (failure) {
        setError(failText(failure));
        return;
      }
    }
    setDirty(false);
    setDraft(null);
    await load();
  };

  const openRun = async (id: string) => {
    try {
      setRun(await api.workflowRun(id));
    } catch (failure) {
      setError(failText(failure));
    }
  };

  const stop = async () => {
    if (!run) return;
    try {
      setRun(await api.stopWorkflowRun(run.id));
    } catch {
      /* the next read shows where it is */
    }
  };

  const names = draft ? new Set(flatten(draft.steps).map((step) => step.name)) : new Set<string>();
  const add = (slot: Slot, kind: WorkflowStep["kind"], tool?: ToolId) => {
    let step = blankStep(kind, names, tool ?? usable[0]);
    // An AI node is named after its tool, which is what it is to the person (“Codex”, “Codex2”).
    if (step.kind === "ai" && tool) {
      let name = toolName[tool];
      for (let n = 2; names.has(name); n += 1) name = `${toolName[tool]}${n}`;
      step = { ...step, name };
    }
    changeSteps((steps) => insertStep(steps, slot, step));
    setSelected(step.id);
  };
  const current = draft && selected ? findStep(draft.steps, selected) : null;

  // ---- pieces ----

  // Where this workflow works and leaves its files, as it is named right now.
  const folder = draft && root ? folderPathOf(root, draft.name) : "";
  const noRoot = root === "" && (
    <div className="banner is-warning flow-root-missing">
      <span>还没设置工作流根目录。每个工作流会在根目录下用自己的名字建一个文件夹，运行产生的文件都放在里面。</span>
      {onOpenSettings && (
        <button type="button" className="quiet-button" onClick={onOpenSettings}>
          去设置
        </button>
      )}
    </div>
  );

  const list = (
    <div className="flow-list">
      {flows === null ? (
        <p className="blank loading-note">正在读取…</p>
      ) : flows.length === 0 ? (
        <div className="flow-empty">
          <span className="flow-empty-icon">
            <FlowIcon size={28} />
          </span>
          <p>把 AI 工具和命令串成一条流水线：按顺序执行、按条件分支、循环到满足为止，上一步的结果交给下一步。</p>
          <button type="button" className="quiet-button is-primary" onClick={create}>
            <PlusIcon />
            新建工作流
          </button>
        </div>
      ) : (
        (
          <section className="flow-list-group">
            <ul>
              {flows.map((flow) => (
                <li key={flow.id}>
                  <button
                    type="button"
                    className={draft?.id === flow.id ? "flow-list-item is-on" : "flow-list-item"}
                    aria-current={draft?.id === flow.id ? "page" : undefined}
                    onClick={() => pick(flow)}
                  >
                    <span className="flow-list-name">{flow.name}</span>
                    <span className="flow-list-meta">{flatten(flow.steps).length} 步</span>
                    {phone && (
                      <span className="flow-list-caret">
                        <ChevronIcon />
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )
      )}
    </div>
  );

  const editor = draft && (
    <div className={`flow-editor${current || selected === START ? " has-step" : ""}`}>
      <div className="flow-canvas">
        {folder && (
          <div className="flow-meta">
            {/* A long root gives way; the workflow's own folder at the end always shows. */}
            <span className="flow-folder" title={folder}>
              <FolderIcon />
              <span className="flow-folder-root">{root}</span>
              <span className="flow-folder-name">{`\\${folderNameOf(draft.name)}`}</span>
            </span>
          </div>
        )}
        <StartCard inputs={draft.inputs ?? []} selected={selected === START} onSelect={() => setSelected((now) => (now === START && !phone ? null : START))} />
        <Blocks
          steps={draft.steps}
          slot={{ parent: null, key: "steps" }}
          selected={selected}
          onSelect={(id) => setSelected((now) => (now === id && !phone ? null : id))}
          onAdd={add}
          onMove={(id, by) => changeSteps((steps) => moveStep(steps, id, by))}
          onRemove={(id) => {
            changeSteps((steps) => removeStep(steps, id));
            if (selected === id) setSelected(null);
          }}
        />
      </div>
      {selected === START && (
        <aside className="flow-side" aria-label="开始节点">
          {phone && <div className="flow-sheet-backdrop" onClick={() => setSelected(null)} />}
          <div className="flow-side-inner">
            <header className="flow-side-head">
              <span className="flow-card-mark">
                <span className="flow-start-dot" />
              </span>
              <h3>开始 · 输入</h3>
              <button type="button" className="icon-button" aria-label="关闭" onClick={() => setSelected(null)}>
                <CloseIcon />
              </button>
            </header>
            <InputsEditor inputs={draft.inputs ?? []} onChange={(inputs) => change({ inputs })} />
          </div>
        </aside>
      )}
      {current && (
        <aside className="flow-side" aria-label="步骤设置">
          {phone && <div className="flow-sheet-backdrop" onClick={() => setSelected(null)} />}
          <div className="flow-side-inner">
            <header className="flow-side-head">
              <span className="flow-card-mark">
                <StepMark step={current.kind === "ai" ? { kind: "ai", tool: current.tool } : current} />
              </span>
              <h3>{current.kind === "ai" ? `${toolName[current.tool]} 步骤` : current.kind === "model" ? "自定义模型步骤" : `${KIND_WORD[current.kind]}步骤`}</h3>
              <button type="button" className="icon-button" aria-label="关闭" onClick={() => setSelected(null)}>
                <CloseIcon />
              </button>
            </header>
            <StepSettings
              key={current.id}
              step={current}
              steps={draft.steps}
              flowId={draft.id}
              tools={usable}
              workspace={folder}
              catalog={catalog}
              models={models}
              onChange={(next) => changeSteps((steps) => updateStep(steps, current.id, () => next))}
              onRenameOutput={(from, to) => from !== to && changeSteps((steps) => renameOutput(steps, from, to))}
              onRenameStep={(from, to) => from !== to && changeSteps((steps) => renameStep(steps, from, to))}
            />
          </div>
        </aside>
      )}
    </div>
  );

  const runsPane = draft && (
    <div className="flow-runs">
      {run ? (
        <>
          <button type="button" className="flow-back-link" onClick={() => setRun(null)}>
            <BackIcon />
            全部运行记录
          </button>
          <RunView run={run} onOpenSession={onOpenSession} onStop={() => void stop()} />
        </>
      ) : !draft.id ? (
        <p className="blank">保存后才有运行记录。</p>
      ) : runs.length === 0 ? (
        <p className="blank">还没有运行过。</p>
      ) : (
        <ul className="flow-run-list">
          {runs.map((item) => (
            <li key={item.id}>
              <button type="button" className="flow-run-item" onClick={() => void openRun(item.id)}>
                <span className={`flow-status is-${item.status}`}>
                  {item.status === "running" && <Spinner />}
                  {RUN_WORD[item.status]}
                </span>
                <span className="flow-run-item-text">
                  {when(item.startedAt)}
                  {item.input && <em>{item.input.slice(0, 40)}</em>}
                </span>
                <span className="flow-run-took">{took(item.startedAt, item.endedAt)}</span>
                <ChevronIcon />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const head = draft && (
    <header className="flow-head">
      {phone && (
        <button type="button" className="icon-button settings-back" aria-label="返回工作流列表" onClick={() => pick(null)}>
          <BackIcon />
        </button>
      )}
      <input className="flow-name" value={draft.name} maxLength={60} aria-label="工作流名称" onChange={(event) => change({ name: event.target.value })} />
      <span className="flow-head-actions">
        {dirty && (
          <button type="button" className="quiet-button" disabled={busy} onClick={() => void save()}>
            保存
          </button>
        )}
        <button type="button" className="quiet-button is-primary" disabled={busy || !draft.steps.length || !root || run?.status === "running"} onClick={() => void start()}>
          {busy ? <Spinner /> : <PlayIcon />}
          运行
        </button>
        <button type="button" className="icon-button" aria-label="删除工作流" title="删除工作流" onClick={() => void remove()}>
          <TrashIcon />
        </button>
      </span>
    </header>
  );

  const tabs = draft && (
    <nav className="flow-tabs" role="tablist">
      {(["edit", "runs"] as const).map((key) => (
        <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "is-on" : ""} onClick={() => setTab(key)}>
          {key === "edit" ? "编辑" : "运行记录"}
          {key === "runs" && run?.status === "running" && <span className="flow-tab-live" />}
        </button>
      ))}
    </nav>
  );

  const taken = new Set((flows ?? []).map((flow) => folderNameOf(flow.name).toLowerCase()));
  const dialogs = (
    <>
      {creating && (
        <NewFlowDialog
          root={root ?? ""}
          taken={taken}
          phone={phone}
          busy={busy}
          error={error}
          tools={usable}
          onCreate={(name, template) => void createNamed(name, template)}
          onClose={() => setCreating(false)}
        />
      )}
      {running && draft && (
        <RunDialog flow={draft} phone={phone} busy={busy} error={runError} onRun={(input) => void launch(input)} onClose={() => setRunning(false)} />
      )}
    </>
  );

  const body: ReactNode = draft ? (
    <>
      {head}
      {tabs}
      {noRoot}
      {error && <p className="banner is-warning flow-error">{error}</p>}
      {tab === "edit" ? editor : runsPane}
    </>
  ) : null;

  const context = { inputKeys: (draft?.inputs ?? []).map((input) => input.key).filter(Boolean), tools: usable };

  if (phone) {
    return (
      <FlowContext.Provider value={context}>
      {dialogs}
      <section className={`flow-page is-phone${draft ? " is-detail" : ""}`} aria-label="工作流">
        {draft ? (
          body
        ) : (
          <>
            <header className="flow-phone-head">
              <h2>工作流</h2>
              <button type="button" className="icon-button" aria-label="新建工作流" onClick={create}>
                <PlusIcon />
              </button>
            </header>
            {noRoot}
            {error && <p className="banner is-warning flow-error">{error}</p>}
            {list}
          </>
        )}
      </section>
      </FlowContext.Provider>
    );
  }

  return (
    <FlowContext.Provider value={context}>
    {dialogs}
    <div className="flow-page plugin-desk">
      <nav className="plugin-desk-nav" aria-label="工作流">
        <header className="plugin-desk-head">
          <h2>工作流</h2>
          <button type="button" className="icon-button" aria-label="新建工作流" title="新建工作流" onClick={create}>
            <PlusIcon />
          </button>
        </header>
        {list}
      </nav>
      <section className="plugin-desk-main flow-main">
        {body ?? (
          <>
            {noRoot}
            {flows?.length ? <p className="blank">选一个工作流，或新建一个。</p> : null}
          </>
        )}
      </section>
    </div>
    </FlowContext.Provider>
  );
}
