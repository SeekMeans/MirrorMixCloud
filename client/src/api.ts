import type { SkillInstallResult, SkillOverview, SkillRepo, SkillSource, SkillTool } from "../../src/shared/skills";
import type { WechatAccount, WechatBinding } from "../../src/shared/types";
import type {
  GitActionResult,
  GitBranchInfo,
  GitCommitDetail,
  GitCommitSummary,
  GitDiffResult,
  GitDiscoveredRepo,
  GitHandoffRequest,
  GitHandoffResult,
  GitRepoConfig,
  GitRepoDetail,
  GitRepoSummary,
  GitStashItem,
} from "../../src/shared/git";
import { setServerPlatform } from "./platform";

export type {
  GitActionResult,
  GitBranchInfo,
  GitCommitDetail,
  GitCommitSummary,
  GitDiffResult,
  GitDiscoveredRepo,
  GitHandoffRequest,
  GitHandoffResult,
  GitRepoConfig,
  GitRepoDetail,
  GitRepoSummary,
  GitStashItem,
};

export type ToolId = "claude" | "codex" | "cursor" | "deepseek" | "antigravity";

export const ALL_TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];

/** Which tools the person chose to show, and whether each one's app is open on this machine. */
export interface ToolPrefs {
  tools: ToolId[];
  /** Sessions pinned inside MirrorMixCloud (`tool:id`); the tools' own pins are separate and never changed. */
  pinned?: string[];
  /** An explicit interface-language choice. Without one, the browser decides. */
  language?: "zh-CN" | "en";
  status: Record<ToolId, { running: boolean }>;
  /**
   * Only for a user of 用户管理 whose role limits them: the tools they may use (already applied to `tools`) and,
   * for each, the models it lets them switch to. An empty list is every model.
   */
  access?: { tools: Partial<Record<ToolId, string[]>> };
  /** This computer's name. */
  host: string;
  /** This computer's operating system (`win32`, `darwin`, `linux`): examples and hints follow it (see platform.ts). */
  platform?: string;
  capabilities?: { create: Record<ToolId, boolean> };
}

export type SessionStatus =
  | "idle"
  | "starting"
  | "running"
  | "occupied"
  | "exited"
  | "failed"
  | "create_failed";

export interface DiffLine {
  kind: "+" | "-" | " " | "…";
  no?: number;
  text: string;
}

export interface StepResult {
  status: "running" | "ok" | "error";
  summary?: string;
  lines?: string[];
  more?: number;
  diff?: DiffLine[];
  todos?: Array<{ text: string; status: "pending" | "in_progress" | "completed" }>;
}

/**
 * step: a tool call, `tool(text)` with its result. thinking: visible reasoning.
 * turn: closes a round with its timing and output tokens; no `endedAt` means still running.
 */
export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant" | "step" | "thinking" | "turn";
  text: string;
  tool?: string;
  server?: string;
  result?: StepResult;
  startedAt?: string;
  endedAt?: string;
  tokens?: number;
  /** On a turn: closed because its last tool call went past its own time limit with no result and no other record. */
  stalled?: { tool: string; limitMs: number };
}

export interface SessionSummary {
  tool: ToolId;
  id: string;
  title: string;
  updatedAt: string;
  /** When the latest reply finished (the end of the last round); the list shows how long ago, else `updatedAt`. */
  repliedAt?: string;
  status: SessionStatus;
  pinned: boolean;
  /** The latest reply has not finished. */
  working: boolean;
  /** The reply finished and the AI tool still marks it unseen. */
  unseen: boolean;
  /** The reply waits on the person: a permission, a plan or a question. */
  asking?: boolean;
  /** Rounds of conversation started today, shown on the 工作台 card. Absent when there were none. */
  todayTurns?: number;
  /** Started from this page, so it can be deleted here. */
  deletable?: boolean;
}

/** Something the AI tool stopped to ask: allow a command or an edit, approve a plan, pick an answer. */
export interface ToolPrompt {
  id: string;
  kind: "permission" | "question" | "plan" | "trust";
  title: string;
  detail?: string;
  header?: string;
  options: Array<{ id: string; label: string; description?: string; tone?: "yes" | "no"; checked?: boolean }>;
  /** Several of the options may be picked; they are ticked, then sent together. `checked` is the terminal's tick. */
  multi?: boolean;
  /** An answer in the person's own words is taken too: the id of the row it is typed on, and what is on it so far. */
  text?: { id: string; value?: string };
  /** The questions asked together with this one, in order, and which already have an answer. */
  steps?: Array<{ label: string; done: boolean }>;
  /** The last page of several questions: `detail` lists the answers, to be sent or gone back over. */
  review?: boolean;
  /** Esc leaves it unanswered. Absent when Esc would mean something else ("Esc to resume"). */
  cancel?: boolean;
  via: "terminal" | "window";
  /** Only shown here; it is answered in the tool itself. */
  readOnly?: boolean;
}

/** As `PromptAnswer` in src/shared/types.ts. */
export interface PromptAnswer {
  optionId?: string;
  optionIds?: string[];
  text?: string;
  action?: "cancel" | "back";
}

export interface WorkspaceGroup {
  path: string;
  localId?: string;
  localMode?: import("../../src/shared/local").LocalSettings["mode"];
  projectName?: string;
  /** The 用户管理 user whose folder this workspace is in, when it is in one. Absent for the owner's own projects. */
  owner?: { slug: string; name: string };
  /**
   * Only in a 用户管理 user's own catalog: where this folder sits inside their folder, "" for their folder itself.
   * The page names the group by it, so the folder named after the user (their user id) is never shown to them.
   */
  memberPath?: string;

  pinned?: boolean;
  /** Shown instead of the folder name, for groups that are not a folder in the tool's own list. */
  label?: string;
  missing: boolean;
  sessions: SessionSummary[];
}

export interface ToolQuota {
  label: string;
  title: string;
  level: "ok" | "high" | "full";
  /** Share of the 5-hour window used, 0–100; absent or null when the tool does not say. */
  percent?: number | null;
  /** Unix milliseconds when the window resets; absent when not known. */
  resetsAt?: number | null;
  /** When only the day is known (Cursor's month: "11月19日重置"), shown in place of a countdown. */
  resetLabel?: string;
  /**
   * The wider window the same plan also counts — Claude's and Codex's weekly limit — shown under this one in the
   * tool's card. Only ever set on the 5-hour window, never on itself.
   */
  weekly?: ToolQuota | null;
}

export interface Catalog {
  claude: WorkspaceGroup[];
  codex: WorkspaceGroup[];
  cursor: WorkspaceGroup[];
  deepseek: WorkspaceGroup[];
  antigravity: WorkspaceGroup[];
  /** Absent until the desk process that serves this page has the quota reader. */
  quotas?: {
    claude?: ToolQuota | null;
    codex?: ToolQuota | null;
    cursor?: ToolQuota | null;
    deepseek?: ToolQuota | null;
    antigravity?: ToolQuota | null;
  };
}

export interface ScheduleJob {
  tool: ToolId;
  id: string;
  name: string;
  kind: string;
  status: string;
  cadence: string;
  prompt: string;
  location: string;
  updatedAt: string;
}

export interface SessionView {
  id: string;
  tool: ToolId;
  title: string;
  workspacePath: string;
  status: SessionStatus;
  sendEnabled: boolean;
  queueError?: string;
  attached: "process" | "claude" | "desktop";
  /** The desktop app could not take a message, so MirrorMixCloud resumed the session in its own Claude Code. */
  takenOver?: boolean;
  /** The terminal is asking whether to trust the session folder. */
  question?: "trust";
  /** What the tool is waiting on the person for. */
  prompt?: ToolPrompt;
  /** What the process printed before it stopped, when it stopped almost at once. */
  exitNote?: string;
  inputPrompt?: string;
  readOnlyReason?: string;
  /** The model the session is on, as the tool names it (`claude-opus-5-5`). */
  model?: string;
  /** Codex's reasoning effort. */
  effort?: string;
  /** Current conversation context size, in tokens, from the latest turn. */
  contextTokens?: number;
  /** The page can switch the model: Claude through `/model <name>`, Codex by starting its command line again on it. */
  modelSwitch?: boolean;
  /** Created from this page, so it can be deleted here. Sessions the AI tools made themselves cannot. */
  deletable?: boolean;
  messages: TranscriptMessage[];
}

/** A page of a transcript: `messages[0]` sits at `offset` in a transcript of `total` messages. */
export interface SessionWindow extends SessionView {
  total: number;
  offset: number;
}

export interface LiveFrame extends SessionWindow {
  type: "snapshot" | "patch";
}

/** Reaching this PC from outside through your own server. Mirrors the server's RemoteConfig. */
export interface RemoteConfig {
  enabled: boolean;
  subdomain: string;
  /** The entry in use: the 负载域名 under 负载, the forwarding server's suffix under 直连. */
  customDomain?: string;
  /** 负载 (absent or "lb"): the balancer picks the forwarding server. 直连 ("direct"): straight to api.<suffix>. */
  entryMode?: "lb" | "direct";
  /** The 直连 suffix, kept while 负载 is in use. */
  directDomain?: string;
}

export interface RemoteView extends RemoteConfig {
  /** The shared server, from mirrormix.config.json: every PC is <subdomain>.<domain> on port 443. */
  server: string;
  serverPort: number;
  /** The domain addresses are made with: the owner's own when one is set under 外网访问, else the default. */
  domain: string;
  /** The domain from mirrormix.config.json, offered as the default choice. Absent from an older server. */
  defaultDomain?: string;
  /** The 负载域名 in use under 负载 (the page's own or the config's). Absent when the server offers no 负载 / 直连. */
  lbDomain?: string;
  /** The config's 负载域名, what an empty 负载域名 goes back to. */
  defaultLbDomain?: string;
  configFile: string;
  hasToken: boolean;
  /** An access password is set for signing in through the public address. */
  hasAccessPassword?: boolean;
  /**
   * `retryAt`: when the server tries again by itself (ms since 1970), while it is not connected. `unbound`: on, but no
   * binding holds for the domain in use, so nothing is connecting and the page asks to bind.
   */
  status: { state: "off" | "starting" | "connected" | "error" | "unbound"; message: string; url: string; retryAt?: number };
  /** The address this PC is bound to (by its subdomain), and the WeChat accounts bound to it. */
  binding: RemoteBinding;
  /** Applications sent from this PC, newest first. */
  applications: RemoteApplication[];
}

export interface RemoteBinding {
  bound: boolean;
  slug: string;
  wechat: boolean;
  /** The server the address is on can bind a WeChat account, so the page offers it. */
  wechatAvailable?: boolean;
  /** Every WeChat account bound to this address, the first bound first. `nickname` and `boundAt` are the last one's. */
  wechats: WechatAccount[];
  nickname: string;
  boundAt?: number;
  /** DNSMgr could not be reached, refused, or said the token no longer works. */
  error?: string;
  /** Bound before, but not under the domain in use (or the token stopped working): the status says 需要重新绑定. */
  rebind?: boolean;
}

export interface RemoteApplication {
  slug: string;
  status: "pending" | "ready" | "rejected";
  message: string;
  submittedAt: number;
  checkedAt?: number;
  /** What the address is under: the forwarding server's suffix once approved, the 负载域名 before that. */
  site?: string;
  /** This PC is bound to this address. */
  current?: boolean;
  /** Approved and the token is kept here: show it (eye button) for the person to keep safe. */
  hasToken?: boolean;
  /** Approved, but binding it to this PC was refused. */
  bindError?: string;
  /** The user's address record is managed separately from this PC's applications. */
  forUser?: boolean;
}

/** The mini program code for 绑定微信: `image` is base64 (empty when DNSMgr could not make one). */
export interface RemoteBindCode {
  image: string;
  ticket: string;
  /** What the mini program code carries, for trying it in WeChat DevTools. */
  scene?: string;
  expiresIn: number;
  imageError?: string;
}

export const AUTH_EXPIRED = "mirrormix:auth-expired";

/**
 * The last time the person touched the page. Each request tells the server how long ago that was, and only recent
 * use extends the sign-in: a tab left open keeps polling, but signs out 15 hours after it was last used.
 */
let lastInput = Date.now();
if (typeof window !== "undefined") {
  const touched = () => {
    lastInput = Date.now();
  };
  for (const kind of ["pointerdown", "keydown", "wheel", "touchstart"]) window.addEventListener(kind, touched, { capture: true, passive: true });
}

/** All protected HTTP endpoints return to the login screen when the server forgets a session. */
async function authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("x-mirrormix-idle", String(Math.max(0, Math.round((Date.now() - lastInput) / 1000))));
  const response = await fetch(url, { ...init, headers });
  if (response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event(AUTH_EXPIRED));
  return response;
}

/** For plugin pages with endpoints of their own (SSH): the same sign-in handling and error shape as `api`. */
export { authenticatedFetch as apiFetch, request as apiRequest };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await authenticatedFetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    const error = new Error(body.error ?? "failed") as Error & { code?: string; status?: number; detail?: string };
    error.code = body.error;
    error.status = response.status;
    // The server's own words, when it gave some (DNSMgr's reasons for the address application).
    // Or which field it is about (a workflow's run form names the input that is wrong).
    const detail = (body as { message?: unknown }).message ?? (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail) error.detail = detail;
    throw error;
  }
  return body;
}

let catalogText = "";
let catalogValue: Catalog | null = null;

/** Returns the same object while the server's answer is unchanged, so polling does not re-render the list. */
async function catalog(): Promise<Catalog> {
  const response = await authenticatedFetch("/api/catalog");
  if (!response.ok) throw new Error("failed");
  const text = await response.text();
  if (catalogValue && text === catalogText) return catalogValue;
  catalogText = text;
  catalogValue = JSON.parse(text) as Catalog;
  return catalogValue;
}

export function liveUrl(path: "live" | "terminal" | "cmd", tool: ToolId, id: string, tid?: string): string {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const extra = tid ? `&tid=${encodeURIComponent(tid)}` : "";
  return `${protocol}://${location.host}/api/${path}?tool=${tool}&id=${encodeURIComponent(id)}${extra}`;
}

/** One row of the file browser. */
export interface FolderEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
}

/** An entry of the "/" menu in the message box. */
export interface WorkflowSkill {
  name: string;
  description: string;
  /** In the workflow's folder, rather than with the tool. */
  project: boolean;
}

export interface SlashCommand {
  name: string;
  description: string;
  source: "builtin" | "user" | "project" | "skill";
}

/** An HTML file in a session folder, newest first. `path` is relative to that folder. */
export interface HtmlFile {
  path: string;
  title?: string;
  size: number;
  modifiedAt: string;
}

/** What to preview: a dev server's port, a file in the session folder, or an HTML file anywhere by its full path. */
/** What the preview menu shows for one project folder. Null picks: nothing chosen yet, the menu asks first. */
export interface PreviewPicks {
  files: string[];
  ports: Array<{ port: number; name?: string }>;
  updatedAt: string;
}

export interface PreviewPickView {
  root: string;
  picks: PreviewPicks | null;
  /** The picked files as they are now; `missing` when one was moved or deleted. */
  files: Array<HtmlFile | { path: string; missing: true }>;
}

export type PreviewRequest = { port: number } | { tool: ToolId; id: string; file: string } | { path: string };

/** Something listening on this PC that looks like a web server. */
export interface ListeningPort {
  port: number;
  name: string;
}

/** A command line kept running on this PC for one session. */
export interface TerminalInfo {
  tid: string;
  label: string;
  createdAt: string;
  /** A tab opened for one of the project's services: its name. */
  service?: string;
}
export type { ProjectService, ServiceView, ServiceList, ServiceAction } from "../../src/shared/projectServices";
import type { ProjectService, ServiceList, ServiceAction } from "../../src/shared/projectServices";
export type { TerminalKey } from "../../src/shared/terminalKeys";
import type { TerminalKey } from "../../src/shared/terminalKeys";
export type { TerminalProject } from "../../src/shared/terminalScope";
import type { TerminalProject } from "../../src/shared/terminalScope";
export interface TerminalList { project: TerminalProject; terminals: TerminalInfo[] }

let prefsText = "";
let prefsValue: ToolPrefs | null = null;

/** Same object while nothing changed, so the regular check does not re-render the page. */
function keepPrefs(text: string): ToolPrefs {
  if (prefsValue && text === prefsText) return prefsValue;
  prefsText = text;
  prefsValue = JSON.parse(text) as ToolPrefs;
  setServerPlatform(prefsValue.platform);
  return prefsValue;
}

async function settings(): Promise<ToolPrefs> {
  const response = await authenticatedFetch("/api/settings");
  if (!response.ok) throw new Error("failed");
  return keepPrefs(await response.text());
}

async function resetSettings(): Promise<ToolPrefs> {
  const response = await authenticatedFetch("/api/settings/reset", { method: "POST" });
  if (!response.ok) throw new Error("failed");
  return keepPrefs(await response.text());
}

async function saveSettings(change: { tools: ToolId[] } | { pinned: string[] } | { language: "zh-CN" | "en" }): Promise<ToolPrefs> {
  const response = await authenticatedFetch("/api/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(change),
  });
  if (!response.ok) throw new Error("failed");
  return keepPrefs(await response.text());
}

export type { Shortcut, ShortcutLibrary } from "../../src/shared/shortcuts";
export type {
  Workflow,
  WorkflowStep,
  WorkflowCondition,
  WorkflowFile,
  WorkflowInput,
  WorkflowRun,
  RunSummary,
  StepRun,
  AiStep,
  ModelStep,
  CommandStep,
  IfStep,
  LoopStep,
} from "../../src/workflow/types";
import type { Workflow, WorkflowRun, RunSummary } from "../../src/workflow/types";
export type { ModelView } from "../../src/models/modelStore";
import type { ModelView } from "../../src/models/modelStore";
import type { Shortcut, ShortcutLibrary } from "../../src/shared/shortcuts";

/** A command kept in Settings. once: runs to the end. service: keeps running (a dev server) until stopped. */
export type TaskKind = "once" | "service";
export type TaskStatus = "idle" | "running" | "exited" | "failed" | "stopped";

export interface TaskDraft {
  name: string;
  cwd: string;
  command: string;
  kind: TaskKind;
}

export interface CommandTask extends TaskDraft {
  id: string;
  status: TaskStatus;
  pid?: number;
  startedAt?: string;
  endedAt?: string;
  /** Null when the process ended while MirrorMixCloud was not watching it (it restarted in between). */
  exitCode?: number | null;
  /** Running only: TCP ports its processes listen on. Absent until they were looked up. */
  ports?: number[];
  /** Running only: it is the MirrorMixCloud serving this page. */
  self?: boolean;
}

export type ServiceCommandMode = "command" | "script";
export type ScriptShell = "auto" | "powershell" | "cmd";
export type ServiceRunStatus = "idle" | "running" | "exited" | "failed" | "stopped";

export interface ManagedServiceDraft {
  name: string;
  description?: string;
  cwd?: string;
}

export interface ServiceCommandDraft {
  name: string;
  mode: ServiceCommandMode;
  command: string;
  scriptShell?: ScriptShell;
  watchPorts?: number[];
  cwd: string;
}

export interface ServiceCommandItem extends ServiceCommandDraft {
  id: string;
  status: ServiceRunStatus;
  pid?: number;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number | null;
  ports?: number[];
  self?: boolean;
}

export interface ManagedService extends ManagedServiceDraft {
  id: string;
  commands: ServiceCommandItem[];
}

/** A file or picture added to a message, saved on this computer. The message names it by `path`. */
export interface Upload {
  path: string;
  name: string;
  size: number;
  image: boolean;
}

/**
 * Sends the file itself as the body; its name goes in a header so any name survives. With a session it is kept in that
 * project's `attachments` folder, where the file browser shows it.
 */
async function upload(file: Blob, name: string, session?: { tool: ToolId; id: string }): Promise<Upload> {
  const query = session ? `?tool=${session.tool}&id=${encodeURIComponent(session.id)}` : "";
  const response = await authenticatedFetch(`/api/uploads${query}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name) },
    body: file,
  });
  const body = (await response.json().catch(() => ({}))) as Upload & { error?: string };
  if (!response.ok) {
    const error = new Error(body.error ?? "failed") as Error & { code?: string; status?: number };
    error.code = body.error ?? (response.status === 413 ? "too_large" : "upload_failed");
    error.status = response.status;
    throw error;
  }
  return body;
}

export const api = {
  upload,
  models: () => request<{ models: ModelView[] }>("/api/models"),
  saveModel: (model: Record<string, unknown>, id?: string) =>
    request<ModelView>(id ? `/api/models/${id}` : "/api/models", { method: id ? "PUT" : "POST", body: JSON.stringify(model) }),
  deleteModel: (id: string) => request<{ ok: true }>(`/api/models/${id}`, { method: "DELETE" }),
  /** The model names a service offers. No `apiKey`: the saved key of `id` is used, for the same service only. */
  availableModels: (input: { id?: string; baseUrl: string; apiKey: string }) =>
    request<{ ok: true; models: string[] } | { ok: false; message: string }>("/api/models/available", { method: "POST", body: JSON.stringify(input) }),
  testModel: (id: string) =>
    request<{ ok: true; reply: string; ms: number } | { ok: false; message: string; reply?: undefined; ms?: undefined }>(`/api/models/${id}/test`, { method: "POST" }),
  writeScript: (id: string, input: { kind: "linux" | "windows" | "python"; description: string; current?: string }) =>
    request<{ ok: true; label: string; command: string } | { ok: false; message: string }>(`/api/models/${id}/script`, { method: "POST", body: JSON.stringify(input) }),
  /** 设置 → 工作流: the root folder every workflow gets a folder of its own in ("" while not set). */
  workflowSettings: () => request<{ root: string }>("/api/workflows/settings"),
  setWorkflowSettings: (root: string) => request<{ root: string }>("/api/workflows/settings", { method: "PUT", body: JSON.stringify({ root }) }),
  /** The skills an AI step of `tool` can be given; `flow`: also those in that workflow's folder. */
  workflowSkills: (tool: ToolId, flow?: string) =>
    request<{ skills: WorkflowSkill[] }>(`/api/workflows/skills?tool=${tool}${flow ? `&flow=${encodeURIComponent(flow)}` : ""}`),
  workflows: () => request<{ workflows: Workflow[] }>("/api/workflows"),
  saveWorkflow: (flow: Partial<Workflow>, id?: string) =>
    request<Workflow>(id ? `/api/workflows/${id}` : "/api/workflows", { method: id ? "PUT" : "POST", body: JSON.stringify(flow) }),
  deleteWorkflow: (id: string) => request<{ ok: true }>(`/api/workflows/${id}`, { method: "DELETE" }),
  /** `input`: the free text of a workflow without typed inputs, or the run form's values by key. */
  runWorkflow: (id: string, input: string | Record<string, string>) =>
    request<WorkflowRun>(`/api/workflows/${id}/run`, { method: "POST", body: JSON.stringify(typeof input === "string" ? { input } : { inputs: input }) }),
  workflowRuns: (id: string) => request<{ runs: RunSummary[] }>(`/api/workflows/${id}/runs`),
  workflowRun: (runId: string) => request<WorkflowRun>(`/api/workflows/runs/${runId}`),
  stopWorkflowRun: (runId: string) => request<WorkflowRun>(`/api/workflows/runs/${runId}/stop`, { method: "POST" }),
  commands: () => request<ShortcutLibrary>("/api/commands"),
  saveCommands: (commands: Shortcut[], revision: string) => request<ShortcutLibrary>("/api/commands", { method: "PUT", body: JSON.stringify({ commands, revision }) }),
  prepareCommand: (entry: Shortcut, revision: string, message?: string) => request<{ command: string }>("/api/commands/prepare", { method: "POST", body: JSON.stringify({ group: entry.group, name: entry.name, revision, message }) }),
  catalog,
  settings,
  saveSettings,
  resetSettings,
  schedules: () => request<ScheduleJob[]>("/api/schedules"),
  /** The plugins added from the plugin market. */
  plugins: () => request<{ installed: string[] }>("/api/plugins"),
  setPlugins: (installed: string[]) =>
    request<{ installed: string[] }>("/api/plugins", { method: "PUT", body: JSON.stringify({ installed }) }),
  remote: () => request<RemoteView>("/api/remote"),
  /** The saved connection token in plain text, for the eye button only. */
  remoteToken: (slug?: string) => request<{ token: string }>(`/api/remote/token${slug ? `?slug=${encodeURIComponent(slug)}` : ""}`),
  retryRemote: () => request<RemoteView>("/api/remote/retry", { method: "POST" }),
  applyRemote: (subdomain: string) => request<RemoteView>("/api/remote/apply", { method: "POST", body: JSON.stringify({ subdomain }) }),
  deleteRemoteApplication: (subdomain: string) =>
    request<RemoteView>(`/api/remote/applications/${encodeURIComponent(subdomain)}`, { method: "DELETE" }),
  bindRemote: (subdomain: string, token: string) => request<RemoteView>("/api/remote/bind", { method: "POST", body: JSON.stringify({ subdomain, token }) }),
  unbindRemote: () => request<RemoteView>("/api/remote/unbind", { method: "POST" }),
  refreshRemote: () => request<RemoteView>("/api/remote/refresh", { method: "POST" }),
  remoteBindCode: () => request<RemoteBindCode>("/api/remote/bind-code", { method: "POST" }),
  saveRemote: (change: Partial<RemoteConfig> & { token?: string; accessPassword?: string }) =>
    request<RemoteView>("/api/remote", { method: "PUT", body: JSON.stringify(change) }),
  page: (tool: ToolId, id: string, before: number, limit: number) =>
    request<SessionWindow>(`/api/sessions/${tool}/${encodeURIComponent(id)}?before=${before}&limit=${limit}`),
  latest: (tool: ToolId, id: string) =>
    request<SessionWindow>(`/api/sessions/${tool}/${encodeURIComponent(id)}`),
  open: (tool: ToolId, id: string) =>
    request<SessionWindow>("/api/sessions/open", { method: "POST", body: JSON.stringify({ tool, id }) }),
  /** `name` names the session on this page; `folder` (users only) puts it in that folder inside their own folder. */
  /** Unlinks one WeChat account from this PC's address: the one with `id`, or the only one a server keeps. */
  unbindRemoteWechat: (id?: string) => request<RemoteView>("/api/remote/wechat/unbind", { method: "POST", body: JSON.stringify({ id }) }),
  /** 用户管理: the WeChat accounts bound to the signed-in user's own address. */
  myWechat: () => request<WechatBinding>("/api/me/wechat"),
  unbindMyWechat: (id?: string) => request<WechatBinding>(`/api/me/wechat${id ? `?id=${encodeURIComponent(id)}` : ""}`, { method: "DELETE" }),
  /** 用户管理: a mini program code that binds a WeChat account to the signed-in user's own address. */
  myWechatCode: () => request<RemoteBindCode>("/api/me/wechat/code", { method: "POST" }),
  /** The folders directly inside a 用户管理 user's own folder, to start a new session in. Empty for anyone else. */
  sessionFolders: () => request<{ folders: string[] }>("/api/sessions/folders"),
  /** `openFolder`: `workspacePath` is a folder the host typed, which no tool has to know yet. */
  create: (tool: ToolId, workspacePath: string, extra: { name?: string; folder?: string; openFolder?: boolean } = {}) =>
    request<SessionWindow>("/api/sessions/create", { method: "POST", body: JSON.stringify({ tool, workspacePath, ...extra }) }),
  close: (tool: ToolId, id: string) =>
    request<SessionWindow>("/api/sessions/close", { method: "POST", body: JSON.stringify({ tool, id }) }),
  /** "trash": the files went to the Recycle Bin. "hidden": an app keeps the session, so it only left this list. */
  /** Names a session on this page only; an empty name goes back to the tool's own title. */
  renameSession: (tool: ToolId, id: string, name: string) =>
    request<{ title: string }>("/api/sessions/rename", { method: "POST", body: JSON.stringify({ tool, id, name }) }),
  deleteSession: (tool: ToolId, id: string) =>
    request<{ removed: "trash" | "hidden" }>("/api/sessions/delete", { method: "POST", body: JSON.stringify({ tool, id }) }),
  send: (tool: ToolId, id: string, text: string, replaceDraft = false) =>
    request<{ ok: true }>("/api/sessions/send", { method: "POST", body: JSON.stringify({ tool, id, text, ...(replaceDraft ? { replaceDraft: true } : {}) }) }),
  previewPorts: () => request<{ ports: ListeningPort[] }>("/api/preview/ports"),
  files: (tool: ToolId, id: string, dir: string) =>
    request<{ root: string; dir: string; entries: FolderEntry[]; truncated: boolean }>(
      `/api/files?tool=${tool}&id=${encodeURIComponent(id)}&dir=${encodeURIComponent(dir)}`,
    ),
  /** A file of the session's folder, for an <img>, a download link, or reading as text. */
  fileUrl: (tool: ToolId, id: string, path: string, download = false) =>
    `/api/files/raw?tool=${tool}&id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`,
  slashCommands: (tool: ToolId, id: string) =>
    request<{ commands: SlashCommand[] }>(`/api/slash?tool=${tool}&id=${encodeURIComponent(id)}`),
  previewFiles: (tool: ToolId, id: string) =>
    request<{ root: string; files: HtmlFile[] }>(`/api/preview/files?tool=${tool}&id=${encodeURIComponent(id)}`),
  previewPicks: (tool: ToolId, id: string) =>
    request<PreviewPickView>(`/api/preview/picks?tool=${tool}&id=${encodeURIComponent(id)}`),
  savePreviewPicks: (tool: ToolId, id: string, picks: { files: string[]; ports: Array<{ port: number; name?: string }> }) =>
    request<PreviewPickView>("/api/preview/picks", { method: "PUT", body: JSON.stringify({ tool, id, ...picks }) }),
  openPreview: (what: PreviewRequest) => request<{ url: string }>("/api/preview/open", { method: "POST", body: JSON.stringify(what) }),
  tasks: () => request<{ tasks: CommandTask[] }>("/api/tasks"),
  createTask: (draft: TaskDraft) => request<CommandTask>("/api/tasks", { method: "POST", body: JSON.stringify(draft) }),
  updateTask: (id: string, draft: TaskDraft) =>
    request<CommandTask>(`/api/tasks/${id}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteTask: (id: string) => request<{ ok: true }>(`/api/tasks/${id}`, { method: "DELETE" }),
  startTask: (id: string) => request<CommandTask>(`/api/tasks/${id}/start`, { method: "POST" }),
  stopTask: (id: string) => request<CommandTask>(`/api/tasks/${id}/stop`, { method: "POST" }),
  restartTask: (id: string) => request<CommandTask>(`/api/tasks/${id}/restart`, { method: "POST" }),
  taskLog: (id: string) => request<{ text: string; truncated: boolean }>(`/api/tasks/${id}/log`),
  managedServices: () => request<{ services: ManagedService[] }>("/api/service-manager"),
  createManagedService: (draft: ManagedServiceDraft) =>
    request<ManagedService>("/api/service-manager", { method: "POST", body: JSON.stringify(draft) }),
  updateManagedService: (serviceId: string, draft: ManagedServiceDraft) =>
    request<ManagedService>(`/api/service-manager/${serviceId}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteManagedService: (serviceId: string) =>
    request<{ ok: true }>(`/api/service-manager/${serviceId}`, { method: "DELETE" }),
  startManagedService: (serviceId: string) =>
    request<ManagedService>(`/api/service-manager/${serviceId}/start`, { method: "POST" }),
  stopManagedService: (serviceId: string) =>
    request<ManagedService>(`/api/service-manager/${serviceId}/stop`, { method: "POST" }),
  restartManagedService: (serviceId: string) =>
    request<ManagedService>(`/api/service-manager/${serviceId}/restart`, { method: "POST" }),
  addServiceCommand: (serviceId: string, draft: ServiceCommandDraft) =>
    request<ServiceCommandItem>(`/api/service-manager/${serviceId}/commands`, { method: "POST", body: JSON.stringify(draft) }),
  updateServiceCommand: (serviceId: string, commandId: string, draft: ServiceCommandDraft) =>
    request<ServiceCommandItem>(`/api/service-manager/${serviceId}/commands/${commandId}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteServiceCommand: (serviceId: string, commandId: string) =>
    request<{ ok: true }>(`/api/service-manager/${serviceId}/commands/${commandId}`, { method: "DELETE" }),
  startServiceCommand: (serviceId: string, commandId: string) =>
    request<ServiceCommandItem>(`/api/service-manager/${serviceId}/commands/${commandId}/start`, { method: "POST" }),
  stopServiceCommand: (serviceId: string, commandId: string) =>
    request<ServiceCommandItem>(`/api/service-manager/${serviceId}/commands/${commandId}/stop`, { method: "POST" }),
  restartServiceCommand: (serviceId: string, commandId: string) =>
    request<ServiceCommandItem>(`/api/service-manager/${serviceId}/commands/${commandId}/restart`, { method: "POST" }),
  serviceCommandLog: (serviceId: string, commandId: string) =>
    request<{ text: string; truncated: boolean }>(`/api/service-manager/${serviceId}/commands/${commandId}/log`),
  terminals: (tool: ToolId, id: string) =>
    request<TerminalList>(`/api/cmd/list?tool=${tool}&id=${encodeURIComponent(id)}`),
  newTerminal: (tool: ToolId, id: string, ensure = false) =>
    request<TerminalList & { terminal: TerminalInfo }>("/api/cmd/new", { method: "POST", body: JSON.stringify({ tool, id, ensure }) }),
  closeTerminal: (tool: ToolId, id: string, tid: string) =>
    request<TerminalList>("/api/cmd/close", { method: "POST", body: JSON.stringify({ tool, id, tid }) }),
  services: (tool: ToolId, id: string) =>
    request<ServiceList>(`/api/services?tool=${tool}&id=${encodeURIComponent(id)}`),
  detectServices: (tool: ToolId, id: string) =>
    request<{ root: string; services: ProjectService[] }>(`/api/services/detect?tool=${tool}&id=${encodeURIComponent(id)}`),
  saveServices: (tool: ToolId, id: string, services: ProjectService[]) =>
    request<ServiceList>("/api/services", { method: "PUT", body: JSON.stringify({ tool, id, services }) }),
  /** No names: every service of the project. `focus` is the tab to show. */
  runServices: (tool: ToolId, id: string, action: ServiceAction, names: string[] = []) =>
    request<ServiceList & TerminalList & { focus?: string }>("/api/services/run", { method: "POST", body: JSON.stringify({ tool, id, action, names }) }),
  answer: (tool: ToolId, id: string, choice: "trust" | "cancel") =>
    request<SessionWindow>("/api/sessions/answer", { method: "POST", body: JSON.stringify({ tool, id, choice }) }),
  /** Answers what the tool asked (`SessionWindow.prompt`) : an option, several, own words, or a way out of it. */
  answerPrompt: (tool: ToolId, id: string, promptId: string, answer: PromptAnswer) =>
    request<SessionWindow>("/api/sessions/prompt", { method: "POST", body: JSON.stringify({ tool, id, promptId, ...answer }) }),
  /** One key into the session's own terminal, for a question the page cannot show as a menu. */
  pressKey: (tool: ToolId, id: string, key: TerminalKey) =>
    request<{ ok: true }>("/api/sessions/key", { method: "POST", body: JSON.stringify({ tool, id, key }) }),
  /** Stops the reply under way: Esc in MirrorMixCloud's own terminal, the Stop button in the desktop app. */
  interrupt: (tool: ToolId, id: string) =>
    /** `returned`: messages that were queued behind the stopped reply, unsent, to put back in the input box. */
    request<{ ok: true; returned?: string[] }>("/api/sessions/interrupt", { method: "POST", body: JSON.stringify({ tool, id }) }),
  sendNow: (tool: ToolId, id: string, text: string) =>
    request<{ ok: true }>("/api/sessions/send-now", { method: "POST", body: JSON.stringify({ tool, id, text }) }),
  /** The models the installed Codex offers in its own /model list. */
  codexModels: () => request<{ models: CodexModel[] }>("/api/codex-models"),
  /** 切换模型 for a Codex session: its command line is started again on the model (`codex resume <id> -m …`). */
  switchModel: (tool: ToolId, id: string, model: string, effort: string) =>
    request<{ model: string; effort: string }>("/api/sessions/model", { method: "POST", body: JSON.stringify({ tool, id, model, effort }) }),
  /** Skill 管理 plugin. */
  skills: () => request<SkillOverview>("/api/skills"),
  skillContent: (of: { library: string } | { tool: SkillTool; name: string }) =>
    request<{ text: string; files: string[] }>(`/api/skills/content?${new URLSearchParams(of)}`),
  findSkills: (repo: string) => request<SkillRepo>("/api/skills/find", { method: "POST", body: JSON.stringify({ repo }) }),
  installSkills: (source: SkillSource, tools: SkillTool[], replace = false) =>
    request<SkillInstallResult>("/api/skills/install", { method: "POST", body: JSON.stringify({ source, tools, replace }) }),
  removeSkill: (tool: SkillTool, folder: string) => request<{ ok: true }>("/api/skills/remove", { method: "POST", body: JSON.stringify({ tool, folder }) }),
  gitRepos: (locale: "zh-CN" | "en" = "zh-CN") =>
    request<{ repos: GitRepoSummary[] }>(`/api/git/repos?locale=${encodeURIComponent(locale)}`),
  gitDiscover: () => request<{ repos: GitDiscoveredRepo[] }>("/api/git/discover"),
  gitAddRepos: (paths: string[], options?: { name?: string; locale?: "zh-CN" | "en" }) =>
    request<{ repos: GitRepoSummary[] }>("/api/git/repos", { method: "POST", body: JSON.stringify({ paths, ...options }) }),
  gitUpdateRepo: (id: string, patch: { name?: string; pinned?: boolean }) =>
    request<GitRepoConfig>(`/api/git/repos/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  gitRemoveRepo: (id: string) => request<{ ok: true }>(`/api/git/repos/${id}`, { method: "DELETE" }),
  gitFetchAll: (locale: "zh-CN" | "en" = "zh-CN") =>
    request<{ repos: GitRepoSummary[]; errors: Array<{ id: string; name: string; error: string }> }>("/api/git/fetch-all", {
      method: "POST",
      body: JSON.stringify({ locale }),
    }),
  gitDetail: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitRepoDetail>(`/api/git/repos/${id}/detail?locale=${encodeURIComponent(locale)}`),
  gitFetch: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/fetch`, { method: "POST", body: JSON.stringify({ locale }) }),
  gitStage: (id: string, paths?: string[], locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitRepoDetail>(`/api/git/repos/${id}/stage`, { method: "POST", body: JSON.stringify({ paths, locale }) }),
  gitUnstage: (id: string, paths?: string[], locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitRepoDetail>(`/api/git/repos/${id}/unstage`, { method: "POST", body: JSON.stringify({ paths, locale }) }),
  gitDiscard: (id: string, path: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitRepoDetail>(`/api/git/repos/${id}/discard`, { method: "POST", body: JSON.stringify({ path, locale }) }),
  gitDiscardAll: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/discard-all`, { method: "POST", body: JSON.stringify({ locale }) }),
  gitDiff: (id: string, path: string, staged = false) =>
    request<GitDiffResult>(`/api/git/repos/${id}/diff?path=${encodeURIComponent(path)}&staged=${staged ? "1" : "0"}`),
  gitCommitPush: (
    id: string,
    options?: { message?: string; locale?: "zh-CN" | "en"; pullIfBehind?: boolean; commitOnly?: boolean },
  ) =>
    request<GitActionResult>(`/api/git/repos/${id}/commit-push`, { method: "POST", body: JSON.stringify(options ?? {}) }),
  gitCommitToBranch: (
    id: string,
    options: {
      branchName: string;
      message?: string;
      syncBase?: boolean;
      mergeBase?: boolean;
      pushNewBranch?: boolean;
      locale?: "zh-CN" | "en";
    },
  ) =>
    request<GitActionResult>(`/api/git/repos/${id}/commit-to-branch`, { method: "POST", body: JSON.stringify(options) }),
  gitPull: (
    id: string,
    options?: { mode?: "normal" | "commit_then_pull" | "autostash"; message?: string; locale?: "zh-CN" | "en"; pushAfter?: boolean },
  ) => request<GitActionResult>(`/api/git/repos/${id}/pull`, { method: "POST", body: JSON.stringify(options ?? {}) }),
  gitPush: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/push`, { method: "POST", body: JSON.stringify({ locale }) }),
  gitResolve: (id: string, path: string, side: "ours" | "theirs", locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitRepoDetail>(`/api/git/repos/${id}/resolve`, { method: "POST", body: JSON.stringify({ path, side, locale }) }),
  gitCompleteMerge: (id: string, options?: { pushAfter?: boolean; message?: string; locale?: "zh-CN" | "en" }) =>
    request<GitActionResult>(`/api/git/repos/${id}/complete-merge`, { method: "POST", body: JSON.stringify(options ?? {}) }),
  gitAbort: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/abort`, { method: "POST", body: JSON.stringify({ locale }) }),
  gitUndoCommit: (id: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/undo-commit`, { method: "POST", body: JSON.stringify({ locale }) }),
  gitRevertCommit: (id: string, hash: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/revert`, { method: "POST", body: JSON.stringify({ hash, locale }) }),
  gitBranches: (id: string) => request<{ branches: GitBranchInfo[] }>(`/api/git/repos/${id}/branches`),
  gitCheckout: (
    id: string,
    options: { name: string; create?: boolean; startPoint?: string; locale?: "zh-CN" | "en" },
  ) => request<GitActionResult>(`/api/git/repos/${id}/checkout`, { method: "POST", body: JSON.stringify(options) }),
  gitMerge: (id: string, branch: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/merge`, { method: "POST", body: JSON.stringify({ branch, locale }) }),
  gitSyncMerge: (id: string, branch: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/sync-merge`, { method: "POST", body: JSON.stringify({ branch, locale }) }),
  gitStashes: (id: string) => request<{ stashes: GitStashItem[] }>(`/api/git/repos/${id}/stashes`),
  gitStashSave: (id: string, message?: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/stashes`, { method: "POST", body: JSON.stringify({ message, locale }) }),
  gitStashApply: (id: string, ref: string, pop = true, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/stashes/apply`, { method: "POST", body: JSON.stringify({ ref, pop, locale }) }),
  gitStashDrop: (id: string, ref: string, locale: "zh-CN" | "en" = "zh-CN") =>
    request<GitActionResult>(`/api/git/repos/${id}/stashes?ref=${encodeURIComponent(ref)}&locale=${encodeURIComponent(locale)}`, {
      method: "DELETE",
    }),
  gitLog: (id: string, limit = 30) => request<{ commits: GitCommitSummary[] }>(`/api/git/repos/${id}/log?limit=${limit}`),
  gitCommitDetail: (id: string, hash: string) =>
    request<GitCommitDetail>(`/api/git/repos/${id}/commits/${encodeURIComponent(hash)}`),
  gitCommitFileDiff: (id: string, hash: string, path: string) =>
    request<GitDiffResult>(`/api/git/repos/${id}/commits/${encodeURIComponent(hash)}/diff?path=${encodeURIComponent(path)}`),
  gitHandoffAi: (id: string, body: GitHandoffRequest) =>
    request<GitHandoffResult>(`/api/git/repos/${id}/handoff-ai`, { method: "POST", body: JSON.stringify(body) }),
};

/** A model the installed Codex offers (mirrors `CodexModel` in src/settings/modelChoices.ts). */
export interface CodexModel {
  /** What `codex -m` takes, e.g. `gpt-6.2-sol`. */
  id: string;
  name: string;
  /** Codex's own one-line description, in English. */
  description: string;
  /** Reasoning efforts it accepts, lightest first. */
  efforts: string[];
  defaultEffort: string;
}
