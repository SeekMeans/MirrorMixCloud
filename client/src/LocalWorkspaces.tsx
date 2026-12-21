import { useEffect, useRef, useState } from "react";
import type { LocalProject, LocalSettings, LocalView, SyncDevice } from "../../src/shared/local";
import { usesCopy } from "../../src/shared/local";
import { ConfirmDialog } from "./ConfirmDialog";
import { AgentSyncProgress, LocalAgentPanel, TransferProgress } from "./LocalAgentPanel";
import { Select } from "./Select";
import { ClockIcon, ComputerIcon, FolderIcon } from "./icons";
import { useLocalState } from "./LocalSyncHost";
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
    case "local_mode_changed": return tr("新项目工作模式已变更，请核对后重试。", "The project mode changed. Check it and try again.");
    case "sync_busy": return tr("同步请求正在处理，请稍后再试。", "A sync is in progress. Try again shortly.");
    case "sync_offline": return tr("同步电脑离线，请在该电脑上打开 MirrorMixCloud。", "Open MirrorMixCloud on the offline computer.");
    case "sync_device": return tr("同步电脑已变更，请检查项目设置。", "The sync computer changed. Check project settings.");
    case "sync_permission": return tr("请在同步电脑上重新授权文件夹。", "Allow folder access again on the sync computer.");
    case "local_case_conflict": return tr("文件名仅大小写不同，请先统一大小写。", "Resolve filenames that differ only in case.");
    case "local_conflict": return tr("文件在同步时发生变化，请重试。", "A file changed during sync. Try again.");
    case "local_too_large": return tr("超出同步上限，请排除大文件或目录。", "Sync limit exceeded. Exclude large files or folders.");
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

export function localModeLabel(mode: LocalSettings["mode"]) {
  if (mode === "remote") return tr("远程计算", "Remote compute");
  if (mode === "persistent") return tr("长期副本", "Persistent copy");
  if (mode === "temporary") return tr("临时副本", "Temporary copy");
  return tr("按需访问", "On demand");
}

async function link(view: LocalView, existing?: LocalProject) {
  const handle = await pickFolder();
  for (const project of view.projects) {
    const previous = await getBinding(view.owner, project.id);
    if (!previous) continue;
    const folder = previous.handle;
    if (await folder.isSameEntry(handle) || await folder.resolve(handle) || await handle.resolve(folder)) {
      throw new Error("duplicate");
    }
  }
  const project = existing ?? await localApi<LocalProject>(view.owner, "/projects", "POST", { name: handle.name, mode: view.settings.mode });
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

type Confirmation = { project: LocalProject; action: "remove" } |
  { project: LocalProject; action: "disconnect" } |
  { project: LocalProject; action: "link" } |
  { project: LocalProject; action: "resolve"; choice: Resolution };

function Panel({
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
  const [deviceName, setDeviceName] = useState<string>();
  const [filter, setFilter] = useState("");
  const [exclude, setExclude] = useState<string>();
  const [hours, setHours] = useState<string>();
  const [agentProjectId, setAgentProjectId] = useState(projectId ?? "");
  const agentPanelRef = useRef<HTMLElement | null>(null);
  const focusedRef = useRef<HTMLDivElement | null>(null);
  const supported = browserSupported();
  const computers = new Map(projects.flatMap((p) => (p.devices ?? []).map((d) => [d.id, d.name] as const)));
  const activeFilter = computers.size > 1 && computers.has(filter) ? filter : "";
  const syncLabel = tr("同步电脑", "Sync computer");
  const showHours = settings.mode === "temporary" || projects.some((project) => project.mode === "temporary");
  const canAdd = exclude === undefined && (!showHours || hours === undefined);

  useEffect(() => {
    if (projectId) {
      setFilter("");
      setAgentProjectId(projectId);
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
  const save = (patch: Partial<LocalSettings>) => perform(async () => {
    await localApi(owner, "", "PUT", patch);
    if (patch.exclude) setExclude(undefined);
    if (patch.hours) setHours(undefined);
  });
  const toggle = (label: string, key: "auto" | "enabled") => (
    <button type="button" className="switch" role="switch" aria-label={label} aria-checked={settings[key]}
      onClick={() => save({ [key]: !settings[key] })}><span /></button>
  );
  const enable = tr("启用本地工作区", "Enable local workspaces");
  const auto = tr("自动双向同步", "Automatic two-way sync");
  const storage = tr("新项目工作模式", "Mode for new projects");
  const remote = settings.mode === "remote";
  const focusAgent = (id: string) => {
    setAgentProjectId(id);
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
        <div className="local-row">
          <h3>{enable}</h3>
          {toggle(enable, "enabled")}
        </div>
        {settings.enabled && <>
          {supported && !remote && <form className="local-group local-name" onSubmit={(event) => {
            event.preventDefault();
            void perform(async () => {
              renameComputer(owner, deviceName ?? "");
              setDeviceName(undefined);
            });
          }}>
            <label>{tr("本机名称", "This computer")}
              <input value={deviceName ?? computerName(owner)} maxLength={48} required
                onChange={(event) => setDeviceName(event.target.value)} />
            </label>
            <button className="quiet-button" disabled={!deviceName?.trim()}>{tr("保存", "Save")}</button>
          </form>}
          <div className="local-group">
            <div className="local-picker">
              <span>{storage}</span>
              <Select ariaLabel={storage} value={settings.mode} disabled={busy || offline}
                options={[
                  { value: "persistent", label: localModeLabel("persistent"), icon: <FolderIcon /> },
                  { value: "temporary", label: localModeLabel("temporary"), icon: <ClockIcon /> },
                  { value: "ondemand", label: localModeLabel("ondemand"), icon: <ComputerIcon /> },
                  { value: "remote", label: localModeLabel("remote"), hint: tr("需 Windows 客户端", "Requires Windows Agent"), icon: <ComputerIcon /> },
                ]}
                onChange={(mode) => save({ mode: mode as LocalSettings["mode"] })} />
            </div>
            {showHours &&
              <form className="local-row" onSubmit={(event) => {
                event.preventDefault();
                void save({ hours: Number(hours) });
              }}>
                <label>{tr("临时副本闲置时限（小时）", "Temporary copy idle limit in hours")}
                  <input type="number" min="1" max="720" required value={hours ?? settings.hours}
                    onChange={(event) => setHours(event.target.value)} />
                </label>
                <button className="quiet-button" disabled={hours === undefined}>{tr("保存", "Save")}</button>
              </form>}
            {(usesCopy(settings.mode) || projects.some((p) => usesCopy(p.mode))) && <div className="local-row">
              <span>{auto}</span>{toggle(auto, "auto")}
            </div>}
            <form onSubmit={(event) => {
              event.preventDefault();
              void save({ exclude: (exclude ?? "").split(/[,，\n]/).map((s) => s.trim()).filter(Boolean) });
            }}>
              <label>{tr("排除规则", "Exclusions")}
                <textarea rows={2} placeholder="*.log, tmp, data/private" value={exclude ?? settings.exclude.join(", ")}
                  onChange={(event) => setExclude(event.target.value)} />
              </label>
              <button className="quiet-button" disabled={exclude === undefined}>{tr("保存规则", "Save rules")}</button>
            </form>
          </div>
          <div className="local-group">
            <div className="local-row">
              <h3>{tr("关联项目", "Linked projects")}</h3>
              {supported && !remote && <button type="button" className="quiet-button is-primary" disabled={!canAdd}
                onClick={() => perform(async () => { await link(view); setFilter(""); })}>{tr("选择本地文件夹", "Choose local folder")}</button>}
            </div>
            {computers.size > 1 && <div className="local-picker">
              <span>{tr("按电脑筛选", "Filter by computer")}</span>
              <Select ariaLabel={tr("按电脑筛选", "Filter by computer")} value={activeFilter} onChange={setFilter}
                options={[{ value: "", label: tr("全部电脑", "All computers") },
                  ...Array.from(computers, ([value, label]) => ({ value, label, icon: <ComputerIcon /> }))]} />
            </div>}
            {!remote && !supported && !computers.size && <p role="status">{tr("在电脑上用 Chrome 或 Edge 登录同一账号，选择本地文件夹后，即可在这里选择同步电脑。", "Sign in with the same account in Chrome or Edge on a computer and link a folder to select it here.")}</p>}
            {!canAdd && <p role="status">{tr("有未保存的更改，请先保存后再添加或关联项目。", "Save your changes above before adding or linking a project.")}</p>}
            {!remote && supported && projects.length === 0 && (
              <p>{tr("还没有关联项目。选择本地文件夹或为 Windows 客户端新建项目即可开始。", "No linked projects yet. Choose a local folder or create one for Windows Agent.")}</p>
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
              const needsInitialSync = !agent && mode !== "ondemand" && phase === "ready" && !status?.last;
              const dotTone = agent
                ? device?.online ? (device.running ? "is-live" : "is-ok") : "is-warn"
                : syncing ? "is-live"
                : remote ? source.phase === "ready" ? "is-ok" : "is-warn"
                : selectable && !source ? "is-muted"
                : conflictCount > 0 || phase === "error" || phase === "permission" || needsInitialSync ? "is-warn"
                : phase === "connected" || (phase === "ready" && status?.last) ? "is-ok"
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
                : source && (remote || source.phase === "pending") ? computerStatus(source)
                : !supported || phase === "unbound" ? tr("此浏览器尚未关联", "Unlinked in this browser")
                : phase === "permission" ? tr("需要读写权限", "Read and write access needed")
                : phase === "other" ? tr("其他标签页正在处理", "In use in another tab")
                : phase === "connected" ? tr("已连接，等待按需请求", "Connected for on-demand access")
                : phase === "syncing" ? tr("同步中…", "Syncing…")
                : phase === "error" ? localProblemText(status.error)
                : status?.last ? tr(`上次同步 ${new Date(status.last).toLocaleTimeString(uiLocale())} · 上传 ${status.uploaded}，下载 ${status.downloaded}`,
                  `Last sync ${new Date(status.last).toLocaleTimeString(uiLocale())} · ${status.uploaded} uploaded, ${status.downloaded} downloaded`)
                : phase === "ready" ? (mode === "ondemand" ? tr("等待连接", "Ready to connect") : tr("尚未同步，点击「立即同步」上传本地文件", "Not synced yet. Click Sync now to upload files"))
                : tr("检查中…", "Checking…");
              const focused = projectId === id;
              return <div className={focused ? "local-project is-focused" : "local-project"} key={id} ref={focused ? focusedRef : undefined}>
                <div className="local-row">
                  <span className="local-status-inline">
                    <span className={`local-dot ${dotTone}`} aria-hidden="true" />
                    <strong>{name}</strong>
                  </span>
                  <span>{localModeLabel(mode)}</span>
                </div>
                {selectable && <div className="local-picker">
                  <span>{syncLabel}</span>
                  <Select ariaLabel={name + " · " + syncLabel} value={project.syncDevice ?? ""}
                    disabled={busy || offline || syncing}
                    options={[...project.devices!.map((d) => ({
                      value: d.id, icon: <ComputerIcon />,
                      label: d.name + (d.id === view.thisDevice ? tr("（本机）", " (this PC)") : ""),
                      hint: d.phase === "offline" ? tr("离线", "Offline") : tr("在线", "Online"),
                    })), { value: "", label: tr("暂停同步", "Pause sync") }]}
                    onChange={(value) => perform(() => localApi(owner, "/projects/" + id + "/device", "POST", { device: value || null }))} />
                </div>}
                {selectable && syncing && source?.phase !== "pending"
                  ? <TransferProgress state={{ phase: "scanning", total: 0, downloaded: 0, uploaded: 0, updated: 0, conflicts: 0, ...transfer }} />
                  : <p role="status">{device?.computer && device.computer + " · "}{message}</p>}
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
                <div className="local-actions">
                  {onStartSession && (mode !== "remote" || device?.online) && (
                    <button type="button" className="quiet-button" onClick={() => onStartSession(project)}>
                      {tr("新建会话", "New conversation")}
                    </button>
                  )}
                  {supported && !agent && mode !== "remote" && phase === "unbound" &&
                    <button type="button" className="quiet-button" disabled={!canAdd} onClick={() => setConfirm({ action: "link", project })}>
                      {tr("关联已有文件夹", "Link existing folder")}
                    </button>}
                  {!agent && status?.handle && <button type="button" className="quiet-button is-primary" onClick={() => perform(async () => {
                    if (await status.handle!.requestPermission({ mode: "readwrite" }) !== "granted") throw new Error();
                    status.run?.(undefined, true);
                  })}>{tr("重新授权并连接", "Authorize and connect")}</button>}
                  {remote && <button type="button" className="quiet-button is-primary"
                    disabled={syncing || !["ready", "error"].includes(source.phase ?? "")}
                    onClick={() => perform(() => localApi(owner, "/projects/" + id + "/sync", "POST", { device: source.id }))}>
                    {tr("立即同步", "Sync now")}
                  </button>}
                  {!agent && localControl && !syncing && (phase === "ready" || phase === "error") &&
                    <button type="button" className={needsInitialSync ? "quiet-button is-primary" : "quiet-button"} onClick={() => status.run?.()}>
                      {mode === "ondemand" ? tr("重连", "Reconnect") : tr("立即同步", "Sync now")}
                    </button>}
                  {mode !== "ondemand" && (
                    <button type="button" className="quiet-button" onClick={() => focusAgent(id)}>
                      {agent ? tr("管理客户端", "Manage Agent") : tr("配对客户端", "Pair Agent")}
                    </button>
                  )}
                  {!agent && status?.disconnect && !["unbound", "other"].includes(status.phase) &&
                    <button type="button" className="quiet-button" disabled={syncing} onClick={() => setConfirm({ action: "disconnect", project })}>
                      {tr("断开此浏览器", "Unlink browser")}
                    </button>}
                  <button type="button" className="quiet-button" disabled={syncing}
                    onClick={() => setConfirm({ action: "remove", project })}>{tr("移除项目", "Remove project")}</button>
                </div>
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
          {settings.mode !== "ondemand" && <form className="local-group" onSubmit={(event) => {
            event.preventDefault();
            void perform(async () => {
              const created = await localApi<LocalProject>(owner, "/projects", "POST", { name: agentName.trim(), mode: settings.mode });
              setAgentName("");
              setFilter("");
              focusAgent(created.id);
            });
          }}>
            <label>{remote ? tr("新建远程计算项目", "New remote compute project") : tr("为 Windows 客户端新建项目", "New project for Windows client")}
              <input value={agentName} maxLength={255} placeholder={tr("项目名称", "Project name")}
                onChange={(event) => setAgentName(event.target.value)} />
            </label>
            <button className="quiet-button" disabled={!agentName.trim() || !canAdd}>{tr("创建项目", "Create project")}</button>
          </form>}
        </>}
      </fieldset>
      {settings.enabled && <LocalAgentPanel view={view} projectId={agentProjectId || projectId} panelRef={agentPanelRef} />}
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
      <p className={error || offline ? "banner is-warning" : undefined} role="status">
        {error ? localProblemText(error) : offline ? localProblemText("offline") : tr("读取中…", "Loading…")}
      </p>
    );
  }
  return <Panel view={view} projectId={projectId} onStartSession={onStartSession} key={view.owner} />;
}
