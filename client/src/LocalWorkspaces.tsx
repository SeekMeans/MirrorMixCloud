import { useEffect, useRef, useState } from "react";
import type { FileTransfer, LargeFile, LocalMachine, LocalProject, LocalSettings, LocalView, SyncDevice } from "../../src/shared/local";
import { alwaysExcluded, excluded, MAX_FILE_BYTES, MAX_FORCED_BYTES, parseRules, usesCopy, validRules } from "../../src/shared/local";
import { ConfirmDialog } from "./ConfirmDialog";
import { AgentSyncProgress, LocalAgentPanel } from "./LocalAgentPanel";
import { Select } from "./Select";
import { ClockIcon, ComputerIcon, EditIcon, FolderIcon, TrashIcon } from "./icons";
import { differing, syncForced, useLocalState, type LocalProgress } from "./LocalSyncHost";
import { browserSupported, computerName, forgetBinding, getBinding, pickFolder, projectLock, renameComputer, setBinding } from "./localBindings";
import { localApi, type Resolution } from "./localSync";
import { tr, uiLocale } from "./i18n";
import "./localWorkspaces.css";

export { LocalSyncHost } from "./LocalSyncHost";

function changed() {
  window.dispatchEvent(new CustomEvent("local-workspaces-changed"));
}

export function localProblemText(code?: string) {
  switch (code) {
    case "local_mode_changed": return tr("工作模式已变更，请核对后重试。", "The project mode changed. Check it and try again.");
    case "sync_busy": return tr("同步请求正在处理，请稍后再试。", "A sync is in progress. Try again shortly.");
    case "sync_offline": return tr("同步电脑离线，请在该电脑上打开 MirrorMixCloud。", "Open MirrorMixCloud on the offline computer.");
    case "sync_device": return tr("同步电脑已变更，请检查项目设置。", "The sync computer changed. Check project settings.");
    case "sync_permission": return tr("请在同步电脑上重新授权文件夹。", "Allow folder access again on the sync computer.");
    case "local_case_conflict": return tr("文件名仅大小写不同，请先统一大小写。", "Resolve filenames that differ only in case.");
    case "local_conflict": return tr("文件在同步时发生变化，请重试。", "A file changed during sync. Try again.");
    case "local_too_large": return tr("文件超过可传输的大小。可以排除它所在的文件夹。", "A file is too large to transfer. You can exclude its folder.");
    case "local_bad_path": return tr("请排除链接或 Windows 不支持的路径。", "Exclude links or paths unsupported by Windows.");
    case "local_disabled": return tr("本地工作区未启用，请先打开开关。", "Local workspaces are disabled. Turn them on first.");
    case "local_project_missing": return tr("该项目已被移除或到期清理。", "This project was removed or expired.");
    case "local_ondemand": return tr("按需访问项目不支持文件副本同步。", "On-demand projects do not use cloud file sync.");
    case "local_io": return tr("服务端读写副本失败，请检查磁盘空间和文件占用。", "Server failed to read or write the copy. Check disk space and locks.");
    case "agent_bound": return tr("该项目已配对 Windows 客户端，请由客户端管理同步。", "This project is paired with a Windows Agent, which manages its sync.");
    case "no_root": return tr("管理员还没有为你设置文件夹，请联系管理员配置。", "The admin has not set up a folder for you yet.");
    case "user_disabled": return tr("当前账号已被停用。", "This account is disabled.");
    case "forbidden": return tr("当前会话无权访问该本地工作区，请刷新后重试。", "Access denied for this local workspace. Refresh and try again.");
    case "duplicate": return tr("这个文件夹与已关联的目录重叠。", "This folder overlaps an existing connection.");
    case "local_machine": return tr("请先在「基本配置」的执行机列表里添加本机。", "Add this computer under Basics → Computers first.");
    case "offline": return tr("连接已断开，正在重试。", "Disconnected. Reconnecting…");
    case "local_invalid": return tr("请检查名称、保留时间和排除规则。", "Check the name, retention time and exclusions.");
    default: return tr("操作失败，请检查网络、文件夹权限和浏览器存储。", "Check your connection, folder access and browser storage.");
  }
}

export function computerStatus(device: SyncDevice) {
  switch (device.phase) {
    case "pending": return tr("等待电脑响应…", "Waiting for computer…");
    case "syncing": return tr("同步中…", "Syncing…");
    case "permission": return localProblemText("sync_permission");
    case "error": return tr("同步失败，请在同步电脑上检查。", "Sync failed. Check the sync computer.");
    case "conflict": return tr("有文件冲突，请在同步电脑上处理。", "Resolve conflicts on the sync computer.");
    case "ready": return device.last
      ? tr("上次同步 ", "Last sync ") + new Date(device.last).toLocaleString(uiLocale())
      : tr("在线，等待同步", "Online, ready to sync");
    default: return localProblemText("sync_offline");
  }
}

/** A size as people read it: `0 B`, `812 KB`, `56.7 MB`, `3.2 GB`. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes) || 0)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

const countOf = (files: number) => tr(`${files.toLocaleString(uiLocale())} 个文件`, `${files.toLocaleString(uiLocale())} files`);

/**
 * The sync bar of one project, always there: moving while a pass runs (how many files of how many, and how much
 * has been moved), full once both sides agree, empty before the first sync. Beside it, what is in sync in all.
 */
export function SyncBar({ label, syncing, synced, transfer, files, size, detail }: {
  /** What to say while idle. Left out where the card says it elsewhere (beside the folders): then the line holds
      only what is in sync in all, and is not drawn when that is not known either. */
  label?: string;
  syncing: boolean;
  /** Both sides agreed at the end of the last pass. */
  synced: boolean;
  transfer?: FileTransfer;
  files?: number;
  size?: number;
  detail?: string;
}) {
  const done = transfer ? transfer.uploaded + transfer.downloaded : 0;
  const percent = transfer?.total ? Math.floor(done * 100 / transfer.total) : 0;
  // A pass with nothing counted yet is still reading the folders: a moving bar, no number.
  const scanning = syncing && !transfer?.total;
  const moved = transfer?.bytes ? tr(` · 已传 ${formatSize(transfer.bytes)}`, ` · ${formatSize(transfer.bytes)} moved`) : "";
  return <div className={syncing ? "local-transfer local-syncbar is-syncing" : "local-transfer local-syncbar"} role="status">
    {(syncing || label || files !== undefined) && <div className="local-row">
      <span>{scanning ? tr("正在扫描文件…", "Scanning files…")
        : syncing ? transfer?.phase === "download" ? tr("正在下载到电脑", "Downloading to PC") : tr("正在上传到 MMC", "Uploading to MMC")
        : label ?? tr("已同步的内容", "In sync")}</span>
      <strong>{syncing && transfer?.total
        ? `${done}/${transfer.total} · ${percent}%${moved}`
        : files !== undefined ? `${countOf(files)} · ${formatSize(size ?? 0)}` : ""}</strong>
    </div>}
    <progress aria-label={tr("文件同步进度", "File sync progress")} max={100}
      value={scanning ? undefined : syncing ? percent : synced ? 100 : 0} />
    {detail && <p>{detail}</p>}
  </div>;
}

/** Whether two folder paths are the same folder, or the first holds the second. Case does not tell folders apart. */
const holds = (outer: string, inner: string) => {
  const a = outer.toLowerCase();
  const b = inner.toLowerCase();
  return a === b || b.startsWith(a + "/");
};

/**
 * One folder of a project in the list: its name, what it holds where that is known, and its switch. It opens to
 * the folders inside it, each with a switch of its own, read from the computer when opened; on a device that does
 * not hold the folder only the ones left out are known, which is enough to put them back.
 */
function SyncFolder({ project, status, rules, disabled, path, onChange }: {
  project: LocalProject;
  status?: LocalProgress;
  rules: string[];
  disabled: boolean;
  /** From the project's root, with forward slashes. */
  path: string;
  onChange: (exclude: string[]) => void;
}) {
  const out = project.exclude ?? [];
  const name = path.slice(path.lastIndexOf("/") + 1);
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<string[]>();
  // What is left out below this folder is known on every device, and reason enough to let it open.
  const below = [...new Set(out.filter((folder) => holds(path, folder) && folder.length > path.length)
    .map((folder) => folder.slice(path.length + 1).split("/")[0]))];
  const fixed = alwaysExcluded(name) ? tr("默认排除", "Always excluded")
    : excluded(path, rules) ? tr("已被排除规则排除", "Excluded by a rule") : "";
  const own = out.some((folder) => folder.toLowerCase() === path.toLowerCase());
  // Left out with a folder above it: shown as not synced, and only that folder's switch brings it back.
  const inherited = !own && out.some((folder) => holds(folder, path));
  const off = own || inherited;
  const held = path.includes("/") ? undefined : status?.scan?.folders[path];
  const canOpen = !fixed && (!!status?.browse || below.length > 0);
  const children = [...new Map([...(found ?? []), ...below].map((child) => [child.toLowerCase(), child])).values()]
    .sort((a, b) => a.localeCompare(b));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && status?.browse) void status.browse(path).then(setFound, () => setFound([]));
  };
  return <li className={path.includes("/") ? "is-nested" : undefined}>
    <div className="local-folder-row">
      {canOpen
        ? <button type="button" className="local-folder-name local-folder-toggle" aria-expanded={open} onClick={toggle}>
          <span className="local-folder-caret" aria-hidden="true" /><FolderIcon />{name}
        </button>
        : <span className="local-folder-name"><span className="local-folder-caret is-none" aria-hidden="true" /><FolderIcon />{name}</span>}
      <span className="local-folder-note">{fixed || (off ? tr("不同步", "Not synced")
        : held ? `${countOf(held.files)} · ${formatSize(held.bytes)}` : !path.includes("/") && status?.scan ? tr("空", "Empty") : "")}</span>
      {!fixed && <button type="button" className="switch" role="switch" aria-checked={!off} disabled={disabled || inherited}
        aria-label={project.name + " · " + path + " · " + tr("同步", "Sync")}
        // Leaving a folder out covers everything inside it, so what was left out below it need not be kept.
        onClick={() => onChange(off ? out.filter((folder) => folder.toLowerCase() !== path.toLowerCase())
          : [...out.filter((folder) => !holds(path, folder)), path])}>
        <span />
      </button>}
    </div>
    {open && (children.length > 0
      ? <ul>{children.map((child) => <SyncFolder key={child} project={project} status={status} rules={rules}
          disabled={disabled} path={path + "/" + child} onChange={onChange} />)}</ul>
      : <p className="local-folder-empty">{found || !status?.browse ? tr("没有子文件夹", "No folders inside") : tr("读取中…", "Reading…")}</p>)}
  </li>;
}

/**
 * The folders of a project, each with a switch to leave it out of sync, and each opening to the folders inside it.
 * On the computer that holds the folder they are read from it, with what each top-level one holds; elsewhere only
 * the ones left out are known, to put back.
 */
export function SyncFolders({ project, status, rules, disabled, aside, totals, onChange }: {
  /** How many files are synced and their size in all (" · 1,234 个文件 · 56.7 MB"), always after the title. */
  totals?: string;
  /** The project's state in words ("已同步…", "3 个文件待同步"), shown on the same line, to the right. */
  aside?: string;
  project: LocalProject;
  status?: LocalProgress;
  rules: string[];
  disabled: boolean;
  onChange: (exclude: string[]) => void;
}) {
  const out = project.exclude ?? [];
  const names = [...new Map([...(status?.folders ?? []), ...out.map((folder) => folder.split("/")[0])]
    .map((name) => [name.toLowerCase(), name])).values()].sort((a, b) => a.localeCompare(b));
  // No folder known yet (nothing linked in this browser, or an empty project): the state alone, on its line.
  if (!names.length) return aside ? <p className="local-folders-aside is-alone" role="status">{aside}{totals}</p> : null;
  const title = tr("同步文件夹", "Synced folders");
  const root = status?.scan?.folders[""];
  return <details className="local-folders">
    <summary>
      <span className="local-folders-title">{title}{totals && <span>{totals}</span>}{out.length > 0 && <span>{tr(` · 已排除 ${out.length} 个`, ` · ${out.length} excluded`)}</span>}
        {/* The folder's own .gitignore files are followed too; said here because nothing else on the card shows it. */}
        {(project.ignore?.length ?? 0) > 0 && <span title={tr(".gitignore 里写的文件和文件夹不同步，两端已有的内容都保留", "Files and folders named in .gitignore are not synced; what both sides already hold is kept")}>
          {tr(` · 按 .gitignore 忽略 ${project.ignore!.length} 条规则`, ` · ${project.ignore!.length} .gitignore rules`)}</span>}</span>
      {aside && <span className="local-folders-aside" role="status">{aside}</span>}
    </summary>
    <ul>
      {names.map((name) => <SyncFolder key={name} project={project} status={status} rules={rules}
        disabled={disabled} path={name} onChange={onChange} />)}
      {root && <li>
        <div className="local-folder-row">
          <span className="local-folder-name">{tr("（根目录下的文件）", "(files in the root)")}</span>
          <span className="local-folder-note">{countOf(root.files)} · {formatSize(root.bytes)}</span>
        </div>
      </li>}
    </ul>
  </details>;
}

/**
 * The files over the size limit, each with its size and 强制同步, which syncs it from then on as any other file. Both
 * sides are listed: a large file an AI tool made in MMC's copy is as unsynced as one in the folder.
 */
export function LargeFiles({ project, local = [], host = [], disabled, onForce }: {
  project: LocalProject;
  /** What the computer's folder holds over the limit. */
  local?: LargeFile[];
  /** What MMC's copy holds over the limit. */
  host?: LargeFile[];
  disabled: boolean;
  onForce: (path: string, forced: boolean) => void;
}) {
  const here = new Map(local.map((file) => [file.path, file.size]));
  const there = new Map(host.map((file) => [file.path, file.size]));
  const files = [...new Set([...here.keys(), ...there.keys()])].map((path) => {
    const size = Math.max(here.get(path) ?? 0, there.get(path) ?? 0);
    return { path, size, forced: !!project.forced?.includes(path), over: size > MAX_FORCED_BYTES, hostOnly: !here.has(path) };
  }).sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  if (!files.length) return null;
  const synced = files.filter((file) => file.forced && !file.over).length;
  const left = files.length - synced;
  const limit = formatSize(MAX_FILE_BYTES);
  return <details className="local-folders local-large">
    <summary><span className="local-folders-title">
      {left > 0 ? tr(`${left} 个文件超过 ${limit}，未同步`, `${left} files over ${limit}, not synced`)
        : tr(`超过 ${limit} 的文件`, `Files over ${limit}`)}
      {synced > 0 && <span>{tr(` · 已强制同步 ${synced} 个`, ` · ${synced} force-synced`)}</span>}
    </span></summary>
    <ul>{files.map(({ path, size, forced, over, hostOnly }) => <li key={path}>
      <div className="local-folder-row">
        <span className="local-folder-name">{path}</span>
        <span className="local-folder-note">{[formatSize(size), hostOnly && tr("仅在 MMC", "Only on MMC"),
          over && tr(`超过上限 ${formatSize(MAX_FORCED_BYTES)}`, `Over the ${formatSize(MAX_FORCED_BYTES)} maximum`)].filter(Boolean).join(" · ")}</span>
        {(forced || !over) && <button type="button" className="quiet-button" disabled={disabled}
          aria-label={project.name + " · " + path + " · " + (forced ? tr("取消强制同步", "Stop forcing") : tr("强制同步", "Force sync"))}
          onClick={() => onForce(path, !forced)}>
          {forced ? tr("取消强制同步", "Stop forcing") : tr("强制同步", "Force sync")}
        </button>}
      </div>
    </li>)}</ul>
  </details>;
}

export function localModeLabel(mode: LocalSettings["mode"]) {
  if (mode === "remote") return tr("远程计算", "Remote compute");
  if (mode === "persistent") return tr("长期副本", "Persistent copy");
  if (mode === "temporary") return tr("临时副本", "Temporary copy");
  return tr("按需访问", "On demand");
}

type FolderHandle = Awaited<ReturnType<typeof pickFolder>>;

/**
 * Links a folder of this computer to a project: to `existing`, or to a new one made with `rules` as its exclusion
 * rules. A new project's folder is chosen first (`picked`) so its rules can be asked for before anything is made:
 * the first sync starts as soon as the project exists.
 */
async function link(view: LocalView, existing?: LocalProject, picked?: FolderHandle, rules?: string[]) {
  const handle = picked ?? await pickFolder();
  // Only a computer on the 执行机 list links folders (the owner's decision, 2026-12-29); the page offers this to no other.
  if (!view.machines?.some((machine) => machine.id === view.thisDevice)) throw new Error("local_machine");
  for (const project of view.projects) {
    const previous = await getBinding(view.owner, project.id);
    if (!previous) continue;
    const folder = previous.handle;
    if (await folder.isSameEntry(handle) || await folder.resolve(handle) || await handle.resolve(folder)) {
      throw new Error("duplicate");
    }
  }
  const project = existing ?? await localApi<LocalProject>(view.owner, "/projects", "POST", { name: handle.name, mode: view.settings.mode, ...(rules && { rules }) });
  try {
    await navigator.locks.request(projectLock(view.owner, project.id), { signal: AbortSignal.timeout(5000) }, async () => {
      if (await getBinding(view.owner, project.id)) throw new Error("duplicate");
      await setBinding(view.owner, project.id, { handle, base: {} });
    });
  } catch (error) {
    if (!existing) {
      await localApi(view.owner, "/projects/" + encodeURIComponent(project.id), "DELETE").catch(() => {});
    }
    throw error;
  }
  return project;
}

const modeOptions = () => [
  { value: "persistent", label: localModeLabel("persistent"), icon: <FolderIcon /> },
  { value: "temporary", label: localModeLabel("temporary"), icon: <ClockIcon /> },
  { value: "ondemand", label: localModeLabel("ondemand"), icon: <ComputerIcon /> },
  { value: "remote", label: localModeLabel("remote"), hint: tr("需 Windows 客户端", "Requires Windows Agent"), icon: <ComputerIcon /> },
];

/**
 * The account's computers (执行机): each with its name, the mode its new projects get, and whether its page is open
 * now. This browser's own row is marked and can be edited; when it is not on the list yet, the last row adds it.
 */
export function Machines({ view, supported, disabled, onSave, onRemove }: {
  view: LocalView;
  /** Whether this browser can hold a folder at all (desktop Chrome or Edge). */
  supported: boolean;
  disabled: boolean;
  onSave: (name: string, mode: LocalSettings["mode"]) => void;
  onRemove: (machine: LocalMachine) => void;
}) {
  const machines = view.machines ?? [];
  const mine = machines.find((machine) => machine.id === view.thisDevice);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<LocalSettings["mode"]>(view.settings.mode);
  const open = () => {
    setName(mine?.name ?? computerName(view.owner));
    setMode(mine?.mode ?? view.settings.mode);
    setEditing(true);
  };
  const form = <form className="local-machine is-editing" onSubmit={(event) => {
    event.preventDefault();
    if (!name.trim()) return;
    onSave(name.trim(), mode);
    setEditing(false);
  }}>
    <input aria-label={tr("本机名称", "This computer's name")} value={name} maxLength={48} autoFocus
      onChange={(event) => setName(event.target.value)} />
    <Select ariaLabel={tr("工作模式", "Mode")} value={mode} disabled={disabled} options={modeOptions()}
      onChange={(next) => setMode(next as LocalSettings["mode"])} />
    <span className="local-machine-actions">
      <button type="submit" className="quiet-button is-primary" disabled={disabled || !name.trim()}>
        {mine ? tr("保存", "Save") : tr("添加本机", "Add this computer")}</button>
      <button type="button" className="quiet-button" onClick={() => setEditing(false)}>{tr("取消", "Cancel")}</button>
    </span>
  </form>;
  return <section className="local-sheet local-machines" aria-label={tr("执行机", "Computers")}>
    <header className="local-machines-head">
      <h4>{tr("执行机", "Computers")}</h4>
      <span>{tr("项目文件所在的电脑。新项目按所在电脑的工作模式创建。", "The computers that hold project files. A new project gets the mode of the computer it is created on.")}</span>
    </header>
    {machines.length === 0 && !editing && <p className="local-machines-empty">{tr("还没有执行机。", "No computers yet.")}</p>}
    <ul>
      {machines.map((machine) => machine === mine && editing ? <li key={machine.id}>{form}</li> : <li key={machine.id} className="local-machine">
        <span className="local-machine-name">
          <ComputerIcon />
          <strong>{machine.name}</strong>
          {machine === mine && <span className="local-machine-self">{tr("本机", "This computer")}</span>}
        </span>
        <span className="local-machine-mode">{localModeLabel(machine.mode)}</span>
        <span className={machine.online ? "local-machine-state is-online" : "local-machine-state"}>
          <span className={machine.online ? "local-dot is-ok" : "local-dot is-muted"} aria-hidden="true" />
          {machine.online ? tr("在线", "Online") : tr("离线", "Offline")}
        </span>
        <span className="local-machine-actions">
          {machine === mine && <button type="button" className="quiet-button" disabled={disabled} onClick={open}>{tr("编辑", "Edit")}</button>}
          <button type="button" className="quiet-button local-machine-remove" disabled={disabled}
            aria-label={tr(`移除 ${machine.name}`, `Remove ${machine.name}`)} onClick={() => onRemove(machine)}>{tr("移除", "Remove")}</button>
        </span>
      </li>)}
      {!mine && supported && view.thisDevice && (editing ? <li>{form}</li> : <li className="local-machine is-add">
        <span className="local-machine-name">
          <ComputerIcon />
          <span>{tr("本机不在列表中", "This computer is not on the list")}</span>
        </span>
        <span className="local-machine-actions">
          <button type="button" className="quiet-button is-primary" disabled={disabled} onClick={open}>{tr("添加本机", "Add this computer")}</button>
        </span>
      </li>)}
    </ul>
  </section>;
}

type Confirmation = { project: LocalProject; action: "remove" } |
  { project: LocalProject; action: "disconnect" } |
  { project: LocalProject; action: "link" } |
  { project: LocalProject; action: "resolve"; choice: Resolution };

/**
 * The exclusion rules being typed: for a project there already (`project`, from the edit button on its card), or
 * for one about to be made from a chosen folder (`handle`) or, for 远程计算, from a name alone.
 */
type RulesDraft = { text: string; name: string; project?: LocalProject; handle?: FolderHandle };

export function Panel({
  view,
  projectId,
  onStartSession,
}: {
  view: LocalView;
  projectId?: string;
  onStartSession?: (project: LocalProject) => void;
}) {
  const { owner, settings, projects, agentProjects } = view;
  const { progress, agents, offline } = useLocalState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<Confirmation>();
  const [agentName, setAgentName] = useState("");
  const [removing, setRemoving] = useState<LocalMachine>();
  const [filter, setFilter] = useState("");
  const [rules, setRules] = useState<RulesDraft>();
  const [hours, setHours] = useState<string>();
  const [agentProjectId, setAgentProjectId] = useState(projectId ?? "");
  // Opened for one project (from its session): straight to the list it is in.
  const [tab, setTab] = useState<"basic" | "projects">(projectId ? "projects" : "basic");
  const agentPanelRef = useRef<HTMLElement | null>(null);
  const focusedRef = useRef<HTMLDivElement | null>(null);
  const supported = browserSupported();
  // Whether this browser is one of the account's computers: only then may it choose or link a local folder.
  const listed = !!view.thisDevice && !!view.machines?.some((machine) => machine.id === view.thisDevice);
  const computers = new Map(projects.flatMap((p) => (p.devices ?? []).map((d) => [d.id, d.name] as const)));
  const activeFilter = computers.size > 1 && computers.has(filter) ? filter : "";
  const syncLabel = tr("同步电脑", "Sync computer");
  const showHours = settings.mode === "temporary" || projects.some((project) => project.mode === "temporary");
  const canAdd = !showHours || hours === undefined;

  useEffect(() => {
    if (projectId) {
      setFilter("");
      setAgentProjectId(projectId);
      setTab("projects");
      focusedRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [projectId]);

  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        const code = (cause as { code?: string })?.code ?? (cause instanceof Error ? cause.message : "");
        setError(localProblemText(code));
      }
    } finally {
      setBusy(false);
      changed();
    }
  };
  // The basics are edited in place and saved together, by the one button beside the tabs.
  const dirty = hours !== undefined;
  const valid = (hours === undefined || (Number.isInteger(Number(hours)) && Number(hours) >= 1 && Number(hours) <= 720));
  const saveAll = () => void perform(async () => {
    const patch: Partial<LocalSettings> = {
      ...(hours !== undefined ? { hours: Number(hours) } : {}),
    };
    if (Object.keys(patch).length) {
      await localApi(owner, "", "PUT", patch);
      setHours(undefined);
    }
  });
  const storage = tr("工作模式", "Working mode");
  const remote = settings.mode === "remote";
  // Opening this page checks every synced copy once, without a word: the one this browser holds compares versions
  // and syncs only if they differ; one another computer holds is asked to sync when it has reported a difference.
  const checked = useRef(new Set<string>());
  useEffect(() => {
    if (offline || !settings.enabled) return;
    for (const project of projects) {
      const { id } = project;
      if (checked.current.has(id) || !usesCopy(project.mode) || agentProjects?.includes(id) || !project.syncDevice) continue;
      if (project.syncDevice === view.thisDevice) {
        const status = progress[id];
        if (status?.phase !== "ready" && status?.phase !== "error") continue;
        checked.current.add(id);
        status.run?.();
      } else {
        const source = project.devices?.find((d) => d.id === project.syncDevice);
        if (source?.phase !== "ready") continue;
        checked.current.add(id);
        if (source.differs) void localApi(owner, "/projects/" + id + "/sync", "POST", { device: source.id }).catch(() => {});
      }
    }
  });
  // Rules belong to each project (the owner's decision, 2026-12-30): a new one is asked for its rules before it is
  // made, starting from the account's old list where there was one, and its card's edit button changes them later.
  const draftRules = rules ? parseRules(rules.text) : [];
  const saveRules = () => {
    if (!rules) return;
    const draft = rules;
    setRules(undefined);
    void perform(async () => {
      if (draft.project) {
        await localApi(owner, "/projects/" + draft.project.id + "/rules", "POST", { rules: draftRules });
      } else if (draft.handle) {
        await link(view, undefined, draft.handle, draftRules);
        setFilter("");
      } else {
        const created = await localApi<LocalProject>(owner, "/projects", "POST", { name: draft.name, mode: settings.mode, rules: draftRules });
        setAgentName("");
        setFilter("");
        focusAgent(created.id);
      }
    });
  };
  const focusAgent = (id: string) => {
    setAgentProjectId(id);
    // The client lives with the basic settings.
    setTab("basic");
    window.setTimeout(() => agentPanelRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 30);
  };
  const runConfirm = () => {
    if (!confirm) return;
    setConfirm(undefined);
    const { project } = confirm;
    if (confirm.action === "resolve") progress[project.id]?.run?.(confirm.choice);
    if (confirm.action === "disconnect") void perform(async () => progress[project.id]?.disconnect?.());
    if (confirm.action === "link") void perform(async () => {
      await link(view, project);
      progress[project.id]?.run?.(undefined, true);
    });
    if (confirm.action === "remove") void perform(async () => {
      await localApi(owner, "/projects/" + encodeURIComponent(project.id), "DELETE");
      if (supported) await forgetBinding(owner, project.id);
    });
  };

  return (
    <div className="local-workspaces">
      {offline && <p className="banner is-warning" role="status">{localProblemText("offline")}</p>}
      {error && <p className="banner is-warning" role="alert">{error}</p>}
      <fieldset disabled={busy || offline}>
        {/* The page above already says 本地工作区, and carries the switch that turns it on (`LocalPower`). */}
        {!settings.enabled && <p className="local-off">{tr("打开标题旁的开关后，可以把自己电脑上的项目文件夹交给这里的 AI 处理。", "Turn on the switch beside the title to let the AI here work on project folders from your own computer.")}</p>}
        {settings.enabled && <>
          <div className="local-toolbar">
            <div className="local-tabs" role="tablist" aria-label={tr("本地工作区", "Local workspaces")}>
              {([["basic", tr("基本配置", "Basics")], ["projects", tr("关联项目", "Linked projects")]] as const).map(([key, text]) =>
                <button type="button" key={key} role="tab" aria-selected={tab === key}
                  className={tab === key ? "local-tab is-active" : "local-tab"} onClick={() => setTab(key)}>
                  {text}{key === "projects" && projects.length > 0 && <span className="local-tab-count">{projects.length}</span>}
                </button>)}
            </div>
            <div className="local-tab-actions">
              {tab === "basic" && showHours && <button type="button" className="quiet-button is-primary" disabled={!dirty || !valid} onClick={saveAll}>
                {tr("保存", "Save")}
              </button>}
              {tab === "projects" && computers.size > 1 && <Select ariaLabel={tr("按电脑筛选", "Filter by computer")} value={activeFilter} onChange={setFilter}
                options={[{ value: "", label: tr("全部电脑", "All computers") },
                  ...Array.from(computers, ([value, label]) => ({ value, label, icon: <ComputerIcon /> }))]} />}
              {/* Reads the list again and has this browser compare each folder it holds with MMC's copy, as opening
                  the page does: for when a card says something that is no longer so. */}
              {tab === "projects" && <button type="button" className="quiet-button local-refresh" disabled={busy || !!offline}
                title={tr("刷新：重新读取列表并检查各项目是否同步", "Refresh: read the list again and check each project")}
                onClick={() => perform(async () => {
                  for (const project of projects) {
                    const status = progress[project.id];
                    if (project.syncDevice === view.thisDevice && (status?.phase === "ready" || status?.phase === "error")) status.run?.();
                  }
                })}>{tr("刷新", "Refresh")}</button>}
              {tab === "projects" && supported && listed && !remote && <button type="button" className="quiet-button is-primary" disabled={!canAdd}
                onClick={() => perform(async () => {
                  // The folder first, while the click still counts as the person's own gesture; then its rules.
                  const handle = await pickFolder();
                  setRules({ handle, name: handle.name, text: settings.exclude.join(", ") });
                })}
                title={tr("添加项目：选择一个本地文件夹", "Add a project: choose a local folder")}>{tr("添加", "Add")}</button>}
            </div>
          </div>
          {tab === "basic" && <Machines view={view} supported={supported} disabled={busy || !!offline}
            onSave={(name, mode) => void perform(async () => {
              // The name also travels with every report this browser makes, so it is kept here too.
              renameComputer(owner, name);
              await localApi(owner, "/machines", "POST", { name, mode });
            })}
            onRemove={setRemoving} />}
          {tab === "basic" && showHours && <form className="local-sheet local-fields" role="tabpanel" onSubmit={(event) => {
            event.preventDefault();
            if (dirty && valid) saveAll();
          }}>
            <label className="local-field">
              <span>{tr("临时副本闲置时限", "Temporary copy idle limit")}</span>
              <span className="local-field-unit">
                <input type="number" min="1" max="720" value={hours ?? settings.hours}
                  onChange={(event) => setHours(event.target.value)} />
                {tr("小时", "hours")}
              </span>
            </label>
            {/* Enter in a field saves, as the button beside the tabs does. */}
            <button type="submit" hidden />
          </form>}
          {tab === "projects" && <>
          <div className="local-list" role="tabpanel">
            {!remote && !supported && !computers.size && <p role="status">{tr("在电脑上用 Chrome 或 Edge 登录同一账号，选择本地文件夹后，即可在这里选择同步电脑。", "Sign in with the same account in Chrome or Edge on a computer and link a folder to select it here.")}</p>}
            {!canAdd && <p role="status">{tr("「基本配置」里有未保存的更改，请先保存后再添加或关联项目。", "Save your changes under Basics before adding or linking a project.")}</p>}
            {(remote || supported) && projects.length === 0 && (
              <p>{remote ? tr("还没有关联项目。在下面新建远程计算项目即可开始。", "No linked projects yet. Create a remote compute project below to start.")
                : listed ? tr("还没有关联项目。点「添加」选择本地文件夹即可开始。", "No linked projects yet. Click Add and choose a local folder to start.")
                : tr("还没有关联项目。先在「基本配置」的执行机列表里添加本机，才能添加项目。", "No linked projects yet. Add this computer under Basics → Computers first, then add a project.")}</p>
            )}
            {projects.filter((p) => !activeFilter || p.devices?.some((d) => d.id === activeFilter)).map((project) => {
              const { id, name, mode } = project;
              const status = progress[id];
              const agent = agentProjects?.includes(id);
              const device = agent ? agents[id] : undefined;
              const selectable = !agent && usesCopy(mode) && !!project.devices?.length;
              const source = selectable ? project.devices?.find((d) => d.id === project.syncDevice) : undefined;
              const here = !!source && source.id === view.thisDevice;
              const syncing = source?.phase === "syncing" || source?.phase === "pending" || status?.phase === "syncing";
              const localControl = mode === "ondemand" || here;
              const transfer = here ? status?.transfer : source?.transfer;
              const remote = source && !here;
              const phase = status?.phase;
              const conflictCount = status?.conflicts?.length ?? 0;
              // How many files the last check found out of step: by this page for its own folder, by the other
              // computer for its. Zero means the two versions agree, and then the card offers nothing to do.
              const differs = remote ? source.differs : differing(status?.diff);
              const waiting = !agent && usesCopy(mode) && !!differs;
              const totals = (files?: number, size?: number) => files === undefined ? "" : ` · ${countOf(files)} · ${formatSize(size ?? 0)}`;
              const dotTone = agent
                ? device?.online ? (device.running ? "is-live" : "is-ok") : "is-warn"
                : syncing ? "is-live"
                : remote ? source.phase === "ready" ? "is-ok" : "is-warn"
                : selectable && !source ? "is-muted"
                : conflictCount > 0 || phase === "error" || phase === "permission" || waiting ? "is-warn"
                : phase === "connected" || (phase === "ready" && differs === 0) ? "is-ok"
                : "is-muted";
              const message = mode === "remote" && !agent
                ? tr("等待配对 Windows 客户端", "Waiting for Windows Agent pairing")
                : agent
                ? device
                  ? device.online
                    ? device.running
                      ? tr(`Windows 客户端执行中 · ${device.folder}`, `Windows Agent running · ${device.folder}`)
                      : device.error
                        ? tr(`Windows 客户端已连接（${device.error}）· ${device.folder}`, `Windows Agent online (${device.error}) · ${device.folder}`)
                        : tr(`Windows 客户端已连接 · ${device.folder}`, `Windows Agent online · ${device.folder}`)
                    : tr(`Windows 客户端离线 · ${device.folder}`, `Windows Agent offline · ${device.folder}`)
                  : tr("由 Windows 客户端管理", "Managed by Windows client")
                : selectable && !source ? tr("已暂停同步", "Sync paused")
                : source && (remote || source.phase === "pending")
                  ? source.phase === "ready" && differs !== undefined
                    ? differs ? tr(`${differs} 个文件待同步`, `${differs} files to sync`)
                      : tr("已同步", "In sync")
                    : computerStatus(source)
                : !supported || phase === "unbound" ? tr("此浏览器尚未关联", "Unlinked in this browser")
                : phase === "permission" ? tr("需要读写权限", "Read and write access needed")
                : phase === "other" ? tr("其他标签页正在处理", "In use in another tab")
                : phase === "connected" ? tr("已连接，等待按需请求", "Connected for on-demand access")
                : phase === "syncing" ? tr("同步中…", "Syncing…")
                : phase === "error" ? localProblemText(status.error)
                : phase === "ready" && mode === "ondemand" ? tr("等待连接", "Ready to connect")
                : differs ? tr(`${differs} 个文件待同步`, `${differs} files to sync`)
                : differs === 0 ? tr("已同步", "In sync")
                : tr("检查中…", "Checking…");
              // The computer the project is on: the one that syncs it, else one linked to it, else where it was made.
              const machineName = (source ?? project.devices?.find((d) => d.id === view.thisDevice) ?? project.devices?.[0])?.name
                ?? view.machines?.find((machine) => machine.id === project.machine)?.name;
              const focused = projectId === id;
              return <div className={focused ? "local-project is-focused" : "local-project"} key={id} ref={focused ? focusedRef : undefined}>
                <div className="local-project-head">
                  <span className="local-status-inline">
                    <span className={`local-dot ${dotTone}`} aria-hidden="true" />
                    {/* Whose computer the project is on comes first: the list reads as computer, then project. */}
                    {machineName && <span className="local-project-machine">{machineName}</span>}
                    <strong>{name}</strong>
                    <span className={mode === "persistent" ? "local-mode-tag is-persistent" : "local-mode-tag"}>{localModeLabel(mode)}</span>
                  </span>
                  {/* The select says what it is by its options and its accessible name; no caption beside it. */}
                  {/* One computer holds the folder: sync is simply on or off (off is 暂停同步). Only a project that
                      several computers were linked to keeps the list to pick one from. */}
                  {selectable && project.devices!.length === 1 && <button type="button" className="switch" role="switch"
                    aria-label={name + " · " + tr("同步", "Sync")} title={project.syncDevice ? tr("同步已开启，点击暂停", "Sync is on. Click to pause") : tr("同步已暂停，点击开启", "Sync is paused. Click to turn on")}
                    aria-checked={!!project.syncDevice} disabled={busy || offline || syncing}
                    onClick={() => perform(() => localApi(owner, "/projects/" + id + "/device", "POST",
                      { device: project.syncDevice ? null : project.devices![0].id }))}><span /></button>}
                  {selectable && project.devices!.length > 1 && <Select ariaLabel={name + " · " + syncLabel} value={project.syncDevice ?? ""}
                    disabled={busy || offline || syncing}
                    options={[...project.devices!.map((d) => ({
                      value: d.id, icon: <ComputerIcon />,
                      label: d.name + (d.id === view.thisDevice ? tr("（本机）", " (this PC)") : ""),
                      hint: d.phase === "offline" ? tr("离线", "Offline") : tr("在线", "Online"),
                    })), { value: "", label: tr("暂停同步", "Pause sync") }]}
                    onChange={(value) => perform(() => localApi(owner, "/projects/" + id + "/device", "POST", { device: value || null }))} />}
                  {/* What can be done with the project follows the computer it syncs with, on the card's first line. */}
                  <div className="local-actions">
                    {!agent && status?.handle && <button type="button" className="quiet-button is-primary" onClick={() => perform(async () => {
                      if (await status.handle!.requestPermission({ mode: "readwrite" }) !== "granted") throw new Error();
                      status.run?.(undefined, true);
                    })}>{tr("重新授权并连接", "Authorize and connect")}</button>}
                    {/* 同步 is offered only where there is something to sync, or a failed pass to try again. */}
                    {remote && (waiting || source.phase === "error") && <button type="button" className="quiet-button is-primary"
                      disabled={syncing || !["ready", "error"].includes(source.phase ?? "")}
                      onClick={() => perform(() => localApi(owner, "/projects/" + id + "/sync", "POST", { device: source.id }))}>
                      {tr("同步", "Sync")}
                    </button>}
                    {!agent && localControl && !syncing && (phase === "error" || (phase === "ready" && (mode === "ondemand" || waiting))) &&
                      <button type="button" className={waiting ? "quiet-button is-primary" : "quiet-button"} onClick={() => status.run?.()}>
                        {mode === "ondemand" ? tr("重连", "Reconnect") : tr("同步", "Sync")}
                      </button>}
                    {/* A copy synced by a browser needs no client. One that has a client, or cannot work without one
                        (远程计算), keeps the way to it. */}
                    {(agent || mode === "remote") && (
                      <button type="button" className="quiet-button" onClick={() => focusAgent(id)}>
                        {agent ? tr("管理客户端", "Manage Agent") : tr("配对客户端", "Pair Agent")}
                      </button>
                    )}
                    <button type="button" className="icon-button local-project-edit" disabled={syncing}
                      aria-label={tr(`编辑 ${name} 的排除规则`, `Edit exclusions of ${name}`)} title={tr("编辑排除规则", "Edit exclusions")}
                      onClick={() => setRules({ project, name, text: (project.rules ?? []).join(", ") })}><EditIcon /></button>
                    <button type="button" className="icon-button local-project-remove" disabled={syncing}
                      aria-label={tr(`移除项目 ${name}`, `Remove project ${name}`)} title={tr("移除项目", "Remove project")}
                      onClick={() => setConfirm({ action: "remove", project })}><TrashIcon /></button>
                  </div>
                </div>
                {/* The bar is there while a pass runs and while the two sides differ; in step, the card is its head
                    and its folders alone. */}
                {!agent && usesCopy(mode)
                  ? (syncing || waiting) && <SyncBar syncing={!!selectable && syncing && source?.phase !== "pending"}
                      synced={false}
                      label={status?.diff && !remote
                        ? [status.diff.upload && tr(`待上传 ${status.diff.upload}`, `${status.diff.upload} to upload`),
                           status.diff.download && tr(`待下载 ${status.diff.download}`, `${status.diff.download} to download`),
                           status.diff.conflicts && tr(`冲突 ${status.diff.conflicts}`, `${status.diff.conflicts} conflicts`)].filter(Boolean).join(" · ")
                        : tr("待同步", "Waiting to sync")}
                      transfer={transfer}
                      files={here || !source ? status?.scan?.files : source.files}
                      size={here || !source ? status?.scan?.bytes : source.size}
                      detail={here && status?.last && !syncing && (status.uploaded || status.downloaded)
                        ? tr(`上次传输 ${formatSize(status.bytes ?? 0)}`, `${formatSize(status.bytes ?? 0)} moved last time`) : ""} />
                  : (agent || mode === "remote") && <p role="status">{device?.computer && device.computer + " · "}{message}</p>}
                {!agent && mode !== "remote" && <SyncFolders project={project} status={status} rules={project.rules ?? []} aside={message}
                  totals={here || !source ? totals(status?.scan?.files, status?.scan?.bytes) : totals(source.files, source.size)}
                  disabled={busy || offline || syncing}
                  onChange={(next) => perform(() => localApi(owner, "/projects/" + id + "/exclude", "POST", { exclude: next }))} />}
                {mode === "remote" && <>
                  <div className="local-row">
                    <span>{tr("与 MMC 主机双向同步", "Two-way sync with MMC")}</span>
                    <button type="button" className="switch" role="switch" aria-checked={!!project.mirror}
                      aria-label={name + " · " + tr("与 MMC 主机双向同步", "Two-way sync with MMC")}
                      onClick={() => perform(() => localApi(owner, "/projects/" + id + "/mirror", "POST", { enabled: !project.mirror }))}>
                      <span />
                    </button>
                  </div>
                  {project.mirror !== undefined && <p>{project.mirror ? tr("主机目录", "Host folder") : tr("已暂停，保留主机目录", "Paused, host folder retained")} · <code>{project.path}</code></p>}
                </>}
                {(project.mirror || (agent && usesCopy(mode) && device?.canSync)) &&
                  <AgentSyncProgress device={device} mirror={project.mirror} />}
                {/* Known where the files are: on the computer that syncs the project, or from its paired client. */}
                {(agent ? usesCopy(mode) || !!project.mirror : here) && <LargeFiles project={project}
                  local={agent ? device?.large : status?.scan?.large} host={agent ? device?.hostLarge : status?.hostLarge}
                  disabled={busy || offline || (agent ? !device?.online : syncing || (phase !== "ready" && phase !== "error"))}
                  onForce={(path, forced) => perform(async () => {
                    if (forced && !agent) syncForced(owner, id, path);
                    try {
                      await localApi(owner, "/projects/" + id + "/force", "POST", { path, forced });
                    } catch (error) {
                      syncForced(owner, id);
                      throw error;
                    }
                  })} />}
                {!agent && localControl && status?.conflicts?.map((conflict) => <div className="local-conflict" key={conflict.path}>
                  <strong>{tr("冲突", "Conflict")} · {conflict.path}</strong>
                  <div className="local-actions">
                    {(["local", "cloud"] as const).map((keep) =>
                      <button type="button" key={keep} className="quiet-button"
                        onClick={() => setConfirm({ action: "resolve", project, choice: { ...conflict, keep } })}>
                        {keep === "local" ? conflict.local ? tr("保留本地版", "Keep local") : tr("删除云端文件", "Delete cloud file")
                          : conflict.cloud ? tr("保留云端版", "Keep cloud") : tr("删除本地文件", "Delete local file")}
                      </button>)}
                  </div>
                </div>)}
              </div>;
            })}
          </div>
          {/* Only 远程计算 is made without a folder: its files stay on the paired PC. A copy starts from a folder chosen
              here, and a client can be paired with it afterwards under "Windows 客户端" below. */}
          {remote && <form className="local-group" onSubmit={(event) => {
            event.preventDefault();
            setRules({ name: agentName.trim(), text: settings.exclude.join(", ") });
          }}>
            <label>{tr("新建远程计算项目", "New remote compute project")}
              <input value={agentName} maxLength={255} placeholder={tr("项目名称", "Project name")}
                onChange={(event) => setAgentName(event.target.value)} />
            </label>
            <button className="quiet-button" disabled={!agentName.trim() || !canAdd}>{tr("创建项目", "Create project")}</button>
          </form>}
          </>}
        </>}
      </fieldset>
      {settings.enabled && tab === "basic" && <div className="local-sheet">
        <LocalAgentPanel view={view} projectId={agentProjectId || projectId} panelRef={agentPanelRef} />
      </div>}
      {removing && (() => {
        const names = (ids: string[]) => ids.map((id) => projects.find((p) => p.id === id)?.name ?? id).join("、");
        return <ConfirmDialog title={tr(`移除执行机「${removing.name}」`, `Remove “${removing.name}”`)} danger
          confirmLabel={removing.removes.length ? tr("移除执行机和项目", "Remove computer and projects") : tr("移除执行机", "Remove computer")}
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => {
            const machine = removing;
            setRemoving(undefined);
            void perform(async () => {
              await localApi(owner, "/machines/" + machine.id, "DELETE");
              // Removing this very browser also forgets the folders it had linked; the files in them stay.
              if (machine.id === view.thisDevice && supported) {
                for (const id of [...machine.removes, ...machine.unlinks]) await forgetBinding(owner, id).catch(() => {});
              }
            });
          }}>
          {removing.removes.length > 0
            ? <p>{tr(`会连同它的 ${removing.removes.length} 个项目一起移除，并删除这些项目在 MMC 上的副本和未同步的更改：${names(removing.removes)}。电脑上的文件不受影响。`,
                `Its ${removing.removes.length} project(s) are removed with it, and their copies on MMC deleted, unsynced changes included: ${names(removing.removes)}. Files on the computer stay.`)}</p>
            : <p>{tr("这台电脑没有只属于它的项目。", "No project belongs to this computer alone.")}</p>}
          {removing.unlinks.length > 0 && <p>{tr(`这些项目还关联着别的电脑，只解除这台电脑的关联：${names(removing.unlinks)}。`,
            `These projects are linked to other computers too; only this computer is unlinked from them: ${names(removing.unlinks)}.`)}</p>}
        </ConfirmDialog>;
      })()}
      {rules && <ConfirmDialog title={rules.project ? tr(`「${rules.name}」的排除规则`, `Exclusions of “${rules.name}”`) : tr(`添加项目「${rules.name}」`, `Add project “${rules.name}”`)}
        confirmLabel={rules.project ? tr("保存", "Save") : tr("添加项目", "Add project")} focusField
        confirmDisabled={!validRules(draftRules)} onCancel={() => setRules(undefined)} onConfirm={saveRules}>
        <label className="local-rules">
          <span>{tr("排除规则", "Exclusions")}</span>
          <textarea rows={4} placeholder="*.log, tmp, data/private" value={rules.text}
            onChange={(event) => setRules({ ...rules, text: event.target.value })} />
        </label>
        <p className="local-rules-hint">{tr("用逗号或换行分隔，可以留空。只对这个项目生效：名称匹配任意层级（tmp），带斜杠的按路径匹配（data/private），*.log 按后缀匹配。.git、node_modules 和密钥文件始终排除。",
          "Separate with commas or new lines; may be left empty. Applies to this project only: a name matches at any depth (tmp), a path with a slash matches from the root (data/private), *.log matches by suffix. .git, node_modules and key files are always excluded.")}</p>
        {!validRules(draftRules) && <p className="local-rules-hint" role="alert">{tr("最多 100 条规则，每条不超过 255 个字符。", "At most 100 rules of up to 255 characters each.")}</p>}
      </ConfirmDialog>}
      {confirm && <ConfirmDialog
        title={confirm.project.name} danger={confirm.action !== "link"}
        confirmLabel={confirm.action === "remove" ? tr("移除项目", "Remove project")
          : confirm.action === "disconnect" ? tr("断开此浏览器", "Unlink browser")
          : confirm.action === "link" ? tr("选择文件夹", "Choose folder") : tr("确认解决", "Resolve conflict")}
        onCancel={() => setConfirm(undefined)} onConfirm={runConfirm}>
        {confirm.action === "remove" && confirm.project.mode === "remote" && confirm.project.mirror !== undefined
          ? tr("移除项目将删除 MMC 主机上的副本和未同步的更改。配对电脑上的文件会保留。", "Remove this project and delete its MMC copy, including unsynced changes? Files on the paired PC will remain.")
          : confirm.action === "remove" && confirm.project.mode === "remote"
          ? tr("解除配对并移除远程项目？电脑上的文件会保留。", "Unpair and remove this remote project? Files on the PC will be kept.")
          : confirm.action === "remove"
          ? tr("删除云端副本及未同步的更改，并断开关联？本地文件不受影响。", "Delete the cloud copy, including unsynced changes, and disconnect? Local files will stay on this device.")
          : confirm.action === "disconnect"
            ? tr("清除此浏览器保存的文件夹关联和同步记录？本地文件和云端副本都会保留。", "Forget this browser’s folder and sync history? Both the local files and cloud copy will remain.")
          : confirm.action === "link"
            ? tr("只选择这个项目对应的文件夹。同步会合并两端文件，按需访问允许 AI 直接修改本地文件。", "Select the matching project folder. Sync merges both sides. On-demand access lets AI edit files directly.")
            : <>
              <strong>{confirm.choice.path}</strong>
              <p>{confirm.choice[confirm.choice.keep] === null
                ? tr("确认删除另一端的文件？", "Delete the file on the other side?")
                : confirm.choice.keep === "local"
                  ? tr("用本地版本替换云端文件？", "Replace the cloud file with the local version?")
                  : tr("用云端版本替换本地文件？", "Replace the local file with the cloud version?")}</p>
            </>}
      </ConfirmDialog>}
    </div>
  );
}

/**
 * The switch that turns 本地工作区 on or off, for the settings page to put right after its title: on or off is
 * what the switch itself shows, so no word stands beside it.
 */
export function LocalPower() {
  const { view, offline } = useLocalState();
  const [busy, setBusy] = useState(false);
  if (!view) return null;
  const { owner, settings } = view;
  return <button type="button" className="switch local-power" role="switch" disabled={busy || !!offline}
    aria-label={tr("启用本地工作区", "Enable local workspaces")} aria-checked={settings.enabled}
    title={settings.enabled ? tr("已启用，点击关闭", "On. Click to turn off") : tr("未启用，点击启用", "Off. Click to turn on")}
    onClick={() => {
      setBusy(true);
      // A failure leaves the switch where it was, which is the answer; the panel below reports why when it can.
      void localApi(owner, "", "PUT", { enabled: !settings.enabled }).catch(() => {}).finally(() => {
        setBusy(false);
        changed();
      });
    }}><span /></button>;
}

export function LocalWorkspaces({
  projectId,
  onStartSession,
}: {
  projectId?: string;
  onStartSession?: (project: LocalProject) => void;
}) {
  const { view, offline, error } = useLocalState();
  if (!view) {
    return (
      <p className={error || offline ? "banner is-warning" : "loading-note"} role="status">
        {error ? localProblemText(error) : offline ? localProblemText("offline") : tr("读取中…", "Loading…")}
      </p>
    );
  }
  return <Panel view={view} projectId={projectId} onStartSession={onStartSession} key={view.owner} />;
}
