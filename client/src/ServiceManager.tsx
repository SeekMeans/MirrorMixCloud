import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  type ManagedService,
  type ManagedServiceDraft,
  type ScriptShell,
  type ServiceCommandDraft,
  type ServiceCommandItem,
  type ServiceCommandMode,
} from "./api";
import { tr, uiLocale } from "./i18n";
import { useMobile } from "./useMobile";
import { ChevronIcon, EditIcon, FileIcon, PlusIcon, RefreshIcon, Spinner, TrashIcon } from "./icons";
import { byServer, posixServer } from "./platform";

const MODE_LABEL = (): Record<ServiceCommandMode, string> => ({
  command: tr("命令行", "Command"),
  script: tr("脚本", "Script"),
});

const ERRORS = (): Record<string, string> => ({
  service_name: tr("请填写服务名称（80 字以内）。", "Enter a service name (up to 80 characters)."),
  service_description: tr("服务备注不能超过 200 字。", "Description must be 200 characters or fewer."),
  service_cwd: tr("目录不存在，请填写这台电脑上已有文件夹的完整路径。", "That folder does not exist. Enter the full path of an existing folder on this computer."),
  service_limit: tr("最多保存 100 个服务。", "Up to 100 services can be saved."),
  service_missing: tr("该服务已经不存在，列表已刷新。", "This service no longer exists; the list has been refreshed."),
  service_cmd_name: tr("请填写启动命令名称（80 字以内）。", "Enter a command name (up to 80 characters)."),
  service_cmd_command: tr("请填写要执行的命令或脚本内容。", "Enter a command or script."),
  service_cmd_ports: tr("监听端口格式不正确，请填写 1–65535 的端口号（多个端口用逗号或空格分隔）。", "Invalid ports. Enter port numbers between 1 and 65535 separated by commas or spaces."),
  service_cmd_running: tr("该命令正在运行，请先停止再修改。", "This command is running. Stop it before editing."),
  service_cmd_limit: tr("单个服务下最多添加 50 个启动命令。", "Up to 50 startup commands per service."),
  service_cmd_spawn: tr("后台启动失败，请检查命令或脚本路径。", "Failed to start in the background. Check the command or script path."),
  service_cmd_missing: tr("该启动命令已经不存在，列表已刷新。", "This command no longer exists; the list has been refreshed."),
});

function errorText(error: unknown): string {
  if (error instanceof TypeError) {
    return tr("连不上 MirrorMixCloud，可能正在重启。恢复后列表会自动刷新。", "Cannot reach MirrorMixCloud; it may be restarting. The list refreshes once it is back.");
  }
  const code = (error as { code?: string }).code ?? "";
  return ERRORS()[code] ?? tr("操作没有成功，请稍后再试。", "That did not work. Please try again later.");
}

function clock(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(uiLocale(), sameDay ? { hour12: false, timeStyle: "medium" } : { hour12: false, dateStyle: "short", timeStyle: "short" });
}

function commandStatusOf(cmd: ServiceCommandItem): { tone: "on" | "ok" | "bad" | "off"; text: string } {
  if (cmd.status === "running") {
    return { tone: "on", text: tr("运行中", "Running") };
  }
  if (cmd.status === "idle") return { tone: "off", text: tr("未启动", "Not started") };
  const code = cmd.exitCode == null ? "" : tr(`（退出码 ${cmd.exitCode}）`, ` (exit ${cmd.exitCode})`);
  if (cmd.status === "stopped") return { tone: "off", text: tr(`已停止 ${clock(cmd.endedAt)}`, `Stopped ${clock(cmd.endedAt)}`) };
  if (cmd.status === "failed") return { tone: "bad", text: `${tr("启动失败", "Failed")}${code} ${clock(cmd.endedAt)}` };
  return { tone: "ok", text: `${tr("已退出", "Exited")}${code} ${clock(cmd.endedAt)}` };
}

function commandPreview(cmd: ServiceCommandItem): string {
  const firstLine = cmd.command.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const extraLines = cmd.command.split(/\r?\n/).filter((line) => line.trim()).length - 1;
  return extraLines > 0 ? `${firstLine}  (+${extraLines})` : firstLine;
}

/** Ports open from this page only when it is on this computer: from a phone, localhost is the phone itself. */
const onThisComputer = () => ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);

function PortChips({ ports, waiting = false }: { ports: number[]; waiting?: boolean }) {
  const linked = !waiting && onThisComputer();
  return (
    <span className="svc-port-group">
      {ports.map((port) =>
        linked ? (
          <a
            key={port}
            className="svc-ports"
            href={`http://localhost:${port}`}
            target="_blank"
            rel="noreferrer"
            title={tr(`在新标签页打开 localhost:${port}`, `Open localhost:${port} in a new tab`)}
          >
            :{port}
          </a>
        ) : (
          <span key={port} className={waiting ? "svc-ports is-empty" : "svc-ports"}>
            :{port}
          </span>
        ),
      )}
    </span>
  );
}

/** How long something has been up, in the largest unit that fits: a service is read in hours, not seconds. */
function upFor(iso?: string, bare = false): string {
  if (!iso) return "";
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return tr("刚启动", "Just started");
  const hours = Math.floor(minutes / 60);
  const span =
    minutes < 60
      ? tr(`${minutes} 分钟`, `${minutes} min`)
      : hours < 24
        ? tr(`${hours} 小时`, `${hours} h`)
        : tr(`${Math.floor(hours / 24)} 天`, `${Math.floor(hours / 24)} d`);
  return bare ? span : tr(`已运行 ${span}`, `Up ${span}`);
}

/**
 * Dev servers (npm run dev, vite, tsx watch, nodemon…) reload code changes by themselves: they need no restart, and
 * while they rebuild their port can drop out for a moment without anything being wrong.
 */
export function reloadsItself(cmd: Pick<ServiceCommandItem, "mode" | "command">): boolean {
  if (cmd.mode !== "command") return false;
  return /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start:dev|watch|serve)\b|\bvite(?!\s+(?:build|preview))\b|\b(?:tsx|node)\s+(?:--)?watch\b|--watch\b|\bnodemon\b|\b(?:next|nuxt|astro)\s+dev\b/i.test(
    cmd.command,
  );
}

type Tone = "on" | "partial" | "bad" | "off";

/**
 * The power switch: the one control a service needs most. Its look is the service's state, so it reads as a status
 * light first and a button second. A partly running service sits with the knob half-way.
 */
function PowerSwitch({
  tone,
  text,
  label,
  busy,
  small = false,
  onToggle,
}: {
  tone: Tone;
  text: string;
  label: string;
  busy: boolean;
  small?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={tone === "on" ? true : tone === "partial" ? "mixed" : false}
      aria-label={label}
      title={small ? text : undefined}
      className={`svc-switch is-${tone}${small ? " is-small" : ""}`}
      disabled={busy}
      onClick={onToggle}
    >
      <span className="svc-switch-track" aria-hidden="true">
        <span className="svc-switch-knob">{busy && <Spinner />}</span>
      </span>
      {/* A small switch is the track alone: its position says on or off, and the label names it for a screen reader. */}
      {!small && <span className="svc-switch-text">{text}</span>}
    </button>
  );
}

const EXPANDED_KEY = "mirrormix.services.open";

function readExpanded(): Set<string> | null {
  try {
    const raw = window.localStorage.getItem(EXPANDED_KEY);
    return raw ? new Set(JSON.parse(raw) as string[]) : null;
  } catch {
    return null;
  }
}

function ServiceForm({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: ManagedServiceDraft;
  busy: boolean;
  onSave: (draft: ManagedServiceDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<ManagedServiceDraft>({
    name: initial.name,
    description: initial.description ?? "",
  });
  const set = (change: Partial<ManagedServiceDraft>) => setDraft((current) => ({ ...current, ...change }));
  return (
    <form
      className="task-form svc-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          name: draft.name,
          ...(draft.description?.trim() ? { description: draft.description.trim() } : {}),
        });
      }}
    >
      <div className="remote-fields">
        <label>
          {tr("服务名称", "Service name")}
          <input
            value={draft.name}
            maxLength={80}
            placeholder={tr("例如：后端微服务 / 前端项目", "e.g. Backend services / Web app")}
            onChange={(e) => set({ name: e.target.value })}
            autoFocus
          />
        </label>
        <label className="task-span2">
          {tr("备注（可选）", "Description (optional)")}
          <input
            value={draft.description ?? ""}
            maxLength={200}
            placeholder={tr("说明该服务包含的组件或用途", "Short note about what this service runs")}
            onChange={(e) => set({ description: e.target.value })}
          />
        </label>
      </div>
      <div className="task-form-foot">
        <div className="task-form-actions">
          <button type="button" className="quiet-button" onClick={onCancel}>
            {tr("取消", "Cancel")}
          </button>
          <button type="submit" className="quiet-button primary" disabled={busy}>
            {busy && <Spinner />}
            {tr("保存服务", "Save service")}
          </button>
        </div>
      </div>
    </form>
  );
}

function CommandForm({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: ServiceCommandDraft;
  busy: boolean;
  onSave: (draft: ServiceCommandDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<ServiceCommandDraft>({
    name: initial.name,
    mode: initial.mode,
    command: initial.command,
    scriptShell: initial.scriptShell ?? "auto",
    watchPorts: initial.watchPorts,
    cwd: initial.cwd,
  });
  const [portsInput, setPortsInput] = useState(() => (initial.watchPorts?.length ? initial.watchPorts.join(", ") : ""));
  const [portError, setPortError] = useState("");
  const set = (change: Partial<ServiceCommandDraft>) => setDraft((current) => ({ ...current, ...change }));
  return (
    <form
      className="task-form svc-form"
      onSubmit={(event) => {
        event.preventDefault();
        const raw = portsInput.trim();
        let watchPorts: number[] | undefined;
        if (raw) {
          const parsed: number[] = [];
          for (const token of raw.split(/[\s,，;；]+/).filter(Boolean)) {
            if (!/^\d+$/.test(token)) {
              setPortError(ERRORS().service_cmd_ports);
              return;
            }
            const port = Number(token);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
              setPortError(ERRORS().service_cmd_ports);
              return;
            }
            if (!parsed.includes(port)) parsed.push(port);
          }
          watchPorts = parsed.sort((a, b) => a - b);
        }
        setPortError("");
        onSave({ ...draft, watchPorts });
      }}
    >
      {portError && <p className="banner is-warning">{portError}</p>}
      <div className="remote-fields">
        <label>
          {tr("命令名称", "Command name")}
          <input
            value={draft.name}
            maxLength={80}
            placeholder={tr("例如：API 服务 / 启动脚本", "e.g. API server / Startup script")}
            onChange={(e) => set({ name: e.target.value })}
            autoFocus
          />
        </label>
        <label className="task-span2">
          {tr("执行目录（必填）", "Working directory (required)")}
          <input
            value={draft.cwd}
            placeholder={byServer("E:\\project\\api", "/Users/me/project/api")}
            spellCheck={false}
            required
            onChange={(e) => set({ cwd: e.target.value })}
          />
        </label>
        <label className="wide">
          {tr("监听端口（可选，多个用逗号分隔）", "Listening ports (optional, comma-separated)")}
          <input
            className="mono"
            value={portsInput}
            placeholder="3000, 8080"
            spellCheck={false}
            onChange={(e) => {
              setPortsInput(e.target.value);
              if (portError) setPortError("");
            }}
          />
        </label>
        <label className="wide">
          {draft.mode === "script" ? tr("脚本路径或脚本内容", "Script path or script content") : tr("启动命令", "Startup command")}
          {draft.mode === "script" ? (
            <textarea
              className="mono"
              value={draft.command}
              placeholder={tr("填写脚本路径（如 .\\scripts\\start.ps1 / start.bat）或直接粘贴多行脚本", "Enter a script path (e.g. .\\scripts\\start.ps1 / start.bat) or paste multi-line script content")}
              spellCheck={false}
              onChange={(e) => set({ command: e.target.value })}
            />
          ) : (
            <input
              className="mono"
              value={draft.command}
              placeholder="npm run dev"
              spellCheck={false}
              onChange={(e) => set({ command: e.target.value })}
            />
          )}
        </label>
      </div>
      <div className="task-form-foot">
        <div className="task-kind" role="radiogroup" aria-label={tr("启动方式", "Execution mode")}>
          {(["command", "script"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={draft.mode === mode}
              className={draft.mode === mode ? "active" : ""}
              onClick={() => set({ mode })}
            >
              {MODE_LABEL()[mode]}
            </button>
          ))}
        </div>
        {draft.mode === "script" && (
          <label className="svc-shell-pick">
            {tr("脚本解释器", "Interpreter")}
            <select
              value={draft.scriptShell ?? "auto"}
              onChange={(e) => set({ scriptShell: e.target.value as ScriptShell })}
            >
              {/* A Mac runs an inline script as a shell script; PowerShell there means pwsh, if it is installed. */}
              <option value="auto">{byServer(tr("自动（文件按扩展名 / 内联用 PowerShell）", "Auto (by extension / PowerShell inline)"), tr("自动（文件按扩展名 / 内联用 shell 脚本）", "Auto (by extension / shell script inline)"))}</option>
              <option value="powershell">{byServer("PowerShell (.ps1)", "PowerShell (pwsh, .ps1)")}</option>
              {!posixServer() && <option value="cmd">CMD / Batch (.cmd)</option>}
            </select>
          </label>
        )}
        <p className="task-kind-note">
          {tr("在后台独立运行，退出 MirrorMixCloud 也不会停；填了端口就按端口判断它是否在线。", "Runs on its own in the background and keeps running after MirrorMixCloud quits; ports, if given, tell whether it is up.")}
        </p>
        <div className="task-form-actions">
          <button type="button" className="quiet-button" onClick={onCancel}>
            {tr("取消", "Cancel")}
          </button>
          <button type="submit" className="quiet-button primary" disabled={busy}>
            {busy && <Spinner />}
            {tr("保存命令", "Save command")}
          </button>
        </div>
      </div>
    </form>
  );
}

function ServiceCommandLog({ serviceId, cmd }: { serviceId: string; cmd: ServiceCommandItem }) {
  const [log, setLog] = useState<{ text: string; truncated: boolean } | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    let stopped = false;
    const load = () =>
      api
        .serviceCommandLog(serviceId, cmd.id)
        .then((next) => !stopped && setLog(next))
        .catch(() => undefined);
    void load();
    const timer = cmd.status === "running" ? window.setInterval(load, 1500) : undefined;
    return () => {
      stopped = true;
      if (timer) window.clearInterval(timer);
    };
  }, [serviceId, cmd.id, cmd.status]);
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);
  if (!log) return <div className="task-log is-loading"><Spinner /></div>;
  return (
    <pre
      className="task-log"
      ref={box}
      onScroll={(event) => {
        const el = event.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {log.truncated && <span className="task-log-cut">{tr("…只显示最后 64 KB\n", "…showing only the last 64 KB\n")}</span>}
      {log.text.trim() ? log.text : tr("还没有输出。", "No output yet.")}
    </pre>
  );
}

/**
 * 服务管理 plugin. On a computer each service is a tab and the chosen one fills the page; on a phone, where tabs
 * would not fit, every service sits on one switchboard, each with its state, its live ports, how long it has been up and
 * one switch to start or stop it. The commands a service is made of, their logs and their settings fold out under it.
 * Services run outside MirrorMixCloud's own process tree, so quitting MirrorMixCloud leaves them running.
 */
export function ServiceManager({ headerSlot = null }: { headerSlot?: HTMLElement | null } = {}) {
  const [services, setServices] = useState<ManagedService[] | null>(null);
  const [expanded, setExpanded] = useState<Set<string> | null>(readExpanded);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [editingService, setEditingService] = useState<string | "new" | null>(null);
  const [editingCommand, setEditingCommand] = useState<{ serviceId: string; commandId: string | "new" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [openLog, setOpenLog] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const mobile = useMobile();
  const [activeId, setActiveId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setServices((await api.managedServices()).services);
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  // Until the person folds something themselves, a short list opens whole and a long one stays folded.
  // A tab shows its service whole; folding is for the phone's list.
  const isOpen = (id: string) => !mobile || (expanded ? expanded.has(id) : (services?.length ?? 0) <= 2);
  const toggleOpen = (id: string) => {
    const next = new Set(expanded ?? (services ?? []).filter((item) => isOpen(item.id)).map((item) => item.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpanded(next);
    try {
      window.localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next]));
    } catch {
      /* private mode: folding just is not remembered */
    }
  };
  const openService = (id: string) => {
    if (!isOpen(id)) toggleOpen(id);
  };

  const replaceService = (next: ManagedService) =>
    setServices((list) => (list ?? []).map((item) => (item.id === next.id ? next : item)));

  const replaceCommand = (serviceId: string, next: ServiceCommandItem) =>
    setServices((list) =>
      (list ?? []).map((service) =>
        service.id === serviceId
          ? { ...service, commands: service.commands.map((cmd) => (cmd.id === next.id ? next : cmd)) }
          : service,
      ),
    );

  const failed = (problem: unknown) => {
    if (problem instanceof TypeError) setOffline(true);
    else setError(errorText(problem));
  };

  const saveService = async (draft: ManagedServiceDraft) => {
    setSaving(true);
    setError("");
    try {
      if (editingService === "new") {
        const created = await api.createManagedService(draft);
        setServices((list) => [...(list ?? []), created]);
        openService(created.id);
        setActiveId(created.id);
        // A new service has nothing to run yet: go straight to its first command.
        setEditingCommand({ serviceId: created.id, commandId: "new" });
      } else if (editingService) {
        replaceService(await api.updateManagedService(editingService, draft));
      }
      setEditingService(null);
    } catch (problem) {
      failed(problem);
    } finally {
      setSaving(false);
    }
  };

  const saveCommand = async (serviceId: string, draft: ServiceCommandDraft) => {
    setSaving(true);
    setError("");
    try {
      if (editingCommand?.commandId === "new") {
        const added = await api.addServiceCommand(serviceId, draft);
        setServices((list) =>
          (list ?? []).map((service) => (service.id === serviceId ? { ...service, commands: [...service.commands, added] } : service)),
        );
      } else if (editingCommand) {
        replaceCommand(serviceId, await api.updateServiceCommand(serviceId, editingCommand.commandId, draft));
      }
      setEditingCommand(null);
    } catch (problem) {
      failed(problem);
    } finally {
      setSaving(false);
    }
  };

  const actService = async (service: ManagedService, action: "start" | "stop" | "restart" | "delete") => {
    setActing(`svc:${service.id}`);
    setError("");
    setConfirming(null);
    try {
      if (action === "delete") {
        await api.deleteManagedService(service.id);
        setServices((list) => (list ?? []).filter((item) => item.id !== service.id));
        return;
      }
      if (action === "start") replaceService(await api.startManagedService(service.id));
      if (action === "stop") replaceService(await api.stopManagedService(service.id));
      if (action === "restart") replaceService(await api.restartManagedService(service.id));
      void refresh();
    } catch (problem) {
      failed(problem);
      void refresh();
    } finally {
      setActing(null);
    }
  };

  const actCommand = async (serviceId: string, cmd: ServiceCommandItem, action: "start" | "stop" | "restart" | "delete") => {
    setActing(`cmd:${cmd.id}`);
    setError("");
    setConfirming(null);
    try {
      if (action === "delete") {
        await api.deleteServiceCommand(serviceId, cmd.id);
        setServices((list) =>
          (list ?? []).map((service) =>
            service.id === serviceId ? { ...service, commands: service.commands.filter((item) => item.id !== cmd.id) } : service,
          ),
        );
        return;
      }
      if (action === "start") replaceCommand(serviceId, await api.startServiceCommand(serviceId, cmd.id));
      else if (action === "stop") replaceCommand(serviceId, await api.stopServiceCommand(serviceId, cmd.id));
      else if (action === "restart") replaceCommand(serviceId, await api.restartServiceCommand(serviceId, cmd.id));
      void refresh();
    } catch (problem) {
      failed(problem);
      void refresh();
    } finally {
      setActing(null);
    }
  };

  if (!services) {
    return (
      <div className="remote-loading">
        {offline ? <p className="banner is-warning">{tr("暂时连不上 MirrorMixCloud，正在重试。", "Cannot reach MirrorMixCloud right now; retrying.")}</p> : <Spinner />}
      </div>
    );
  }

  // Tabs on every screen; only where "add service" lives differs: a tab on a computer, a floating button on a phone.
  const tabbed = true;
  const active = services.find((item) => item.id === activeId) ?? services[0];
  const shown = tabbed ? (active ? [active] : []) : services;
  const toneOf = (service: ManagedService): Tone => {
    const total = service.commands.length;
    const up = service.commands.filter((cmd) => cmd.status === "running").length;
    if (total === 0) return "off";
    if (up === total) return "on";
    if (up > 0) return "partial";
    return service.commands.some((cmd) => cmd.status === "failed") ? "bad" : "off";
  };
  const startNewService = () => {
    setEditingService("new");
    setEditingCommand(null);
    setConfirming(null);
    // The form opens at the top of the page; the page's scroller is the plugin body, not the window.
    document.querySelector(".settings-body:has(.svc-manager)")?.scrollTo({ top: 0 });
  };
  const tabBar = (
        <div className="svc-tabs" role="tablist" aria-label={tr("服务", "Services")}>
          {services.map((item) => {
            const up = item.commands.filter((cmd) => cmd.status === "running").length;
            const selected = item.id === active?.id && editingService !== "new";
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`svc-tab is-${toneOf(item)}${selected ? " is-active" : ""}`}
                onClick={() => {
                  setActiveId(item.id);
                  setEditingService(null);
                  setEditingCommand(null);
                  setConfirming(null);
                }}
              >
                <span className="svc-tab-dot" aria-hidden="true" />
                <span className="svc-tab-name" title={item.name}>
                  {item.name}
                </span>
                {item.commands.length > 0 && (
                  <span className="svc-tab-count">
                    {up}/{item.commands.length}
                  </span>
                )}
              </button>
            );
          })}
{!mobile && (
          <button
            type="button"
            className={editingService === "new" ? "svc-tab svc-tab-add is-active" : "svc-tab svc-tab-add"}
            onClick={() => {
              setEditingService("new");
              setEditingCommand(null);
              setConfirming(null);
            }}
          >
            <PlusIcon />
            {tr("添加服务", "Add service")}
          </button>
          )}
        </div>
  );
  const upServices = services.filter((item) => item.commands.some((cmd) => cmd.status === "running")).length;
  const addingFor = (serviceId: string) => editingCommand?.serviceId === serviceId && editingCommand.commandId === "new";

  return (
    <div className={mobile ? "svc-manager is-phone" : "svc-manager"}>
      {/* Phone: the floating button adds a command to the service on screen; adding a service sits in the bar. */}
      {mobile && active && editingService === null && !addingFor(active.id) && (
        <button
          type="button"
          className="create-fab"
          aria-label={tr(`给 ${active.name} 添加命令`, `Add a command to ${active.name}`)}
          title={tr("添加命令", "Add command")}
          onClick={() => {
            setEditingCommand({ serviceId: active.id, commandId: "new" });
            setConfirming(null);
            // The form opens after the last card; bring it into view once it is there.
            window.setTimeout(() => document.querySelector(".svc-manager .svc-cmd-edit:last-child")?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
          }}
        >
          <PlusIcon />
        </button>
      )}
      {/* On a phone the tabs take the title's place in the bar, and the page opens straight on the service. */}
      {!headerSlot && (
      <header className="svc-board-head">
        <div className="svc-board-sum">
          <p className="svc-board-count">
            {services.length === 0
              ? tr("还没有服务", "No services yet")
              : upServices === 0
                ? tr(`${services.length} 个服务，都没有运行`, `${services.length} services, none running`)
                : tr(`${upServices} 个服务在运行，共 ${services.length} 个`, `${upServices} of ${services.length} services running`)}
          </p>
          <p className="svc-board-note">
            {tr("服务在 MirrorMixCloud 之外独立运行：退出或重启 MirrorMixCloud，它们照常运行。", "Services run on their own: quitting or restarting MirrorMixCloud leaves them running.")}
          </p>
        </div>
        {editingService !== "new" && !mobile && services.length === 0 && (
          <button
            type="button"
            className="quiet-button primary"
            onClick={() => {
              setEditingService("new");
              setEditingCommand(null);
              setConfirming(null);
            }}
          >
            <PlusIcon />
            {tr("添加服务", "Add service")}
          </button>
        )}
      </header>
      )}

      {offline && (
        <p className="task-offline" role="status">
          <Spinner />
          {tr("暂时连不上 MirrorMixCloud，可能正在重启，恢复后自动刷新。服务本身不受影响。", "Cannot reach MirrorMixCloud right now; it may be restarting and refreshes once it is back. Your services are not affected.")}
        </p>
      )}
      {error && !offline && <p className="banner is-warning">{error}</p>}

      {headerSlot
        ? createPortal(
            <>
              {editingService !== "new" && (
                <button type="button" className="svc-head-add" onClick={startNewService}>
                  <PlusIcon />
                  {tr("添加服务", "Add service")}
                </button>
              )}
              {services.length > 0 && tabBar}
            </>,
            headerSlot,
          )
        : tabbed && services.length > 0 && tabBar}

      {editingService === "new" && (
        <div className="svc-card">
          <ServiceForm
            initial={{ name: "", description: "" }}
            busy={saving}
            onSave={(draft) => void saveService(draft)}
            onCancel={() => setEditingService(null)}
          />
        </div>
      )}

      {services.length === 0 ? (
        editingService !== "new" && (
          <p className="svc-empty-state">
            {tr(
              "把常驻的程序登记成服务，比如前端的 npm run dev 和后端的 API。之后在这里一键启停，看端口和运行时长，在手机上也一样。",
              "Register the programs you keep running as services, such as a web app's npm run dev and its API. Then start and stop them here and see their ports and uptime, from your phone too.",
            )}
          </p>
        )
      ) : (
        !(tabbed && editingService === "new") && (
        <ul className={tabbed ? "svc-board is-tabbed" : "svc-board"} role={tabbed ? "tabpanel" : undefined} aria-label={tabbed ? active?.name : undefined}>
          {shown.map((service) => {
            const total = service.commands.length;
            const up = service.commands.filter((cmd) => cmd.status === "running").length;
            const tone = toneOf(service);
            const ports = [...new Set(service.commands.flatMap((cmd) => (cmd.status === "running" ? cmd.ports ?? [] : [])))].sort((a, b) => a - b);
            const since = service.commands
              .filter((cmd) => cmd.status === "running" && cmd.startedAt)
              .map((cmd) => cmd.startedAt!)
              .sort()[0];
            const holdsSelf = service.commands.some((cmd) => cmd.status === "running" && cmd.self);
            const busy = acting === `svc:${service.id}`;
            const open = isOpen(service.id);
            const switchText =
              tone === "on"
                ? tr("运行中", "Running")
                : tone === "partial"
                  ? tr(`${up}/${total} 运行`, `${up}/${total} up`)
                  : tone === "bad"
                    ? tr("已出错", "Failed")
                    : tr("已停止", "Stopped");
            const toggle = () => {
              if (total === 0) {
                openService(service.id);
                setEditingCommand({ serviceId: service.id, commandId: "new" });
                return;
              }
              if (up === 0) return void actService(service, "start");
              if (holdsSelf) return setConfirming(`stop-svc:${service.id}`);
              void actService(service, "stop");
            };
            if (editingService === service.id) {
              return (
                <li key={service.id} className="svc-card">
                  <ServiceForm initial={service} busy={saving} onSave={(draft) => void saveService(draft)} onCancel={() => setEditingService(null)} />
                </li>
              );
            }
            const serviceTools = (
              <span className="svc-tools">
                <button
                  type="button"
                  className="svc-icon-button is-small"
                  aria-label={tr(`编辑服务 ${service.name}`, `Edit service ${service.name}`)}
                  title={tr("编辑服务", "Edit service")}
                  onClick={() => setEditingService(service.id)}
                >
                  <EditIcon />
                </button>
                {confirming === `del-svc:${service.id}` ? (
                  <>
                    <button type="button" className="link-button danger" disabled={busy} onClick={() => void actService(service, "delete")}>
                      {up > 0 ? tr("停止并删除", "Stop & delete") : tr("确认删除", "Confirm delete")}
                    </button>
                    <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                      {tr("取消", "Cancel")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="svc-icon-button is-small is-danger"
                    aria-label={tr(`删除服务 ${service.name}`, `Delete service ${service.name}`)}
                    title={tr("删除服务", "Delete service")}
                    onClick={() => setConfirming(`del-svc:${service.id}`)}
                  >
                    <TrashIcon />
                  </button>
                )}
              </span>
            );
            const addCommand = () => setEditingCommand({ serviceId: service.id, commandId: "new" });
            const commandCards = (
              <ul className="svc-cmds">
                {service.commands.map((cmd) => {
                  if (editingCommand?.serviceId === service.id && editingCommand.commandId === cmd.id) {
                    return (
                      <li key={cmd.id} className="svc-cmd-edit">
                        <CommandForm initial={cmd} busy={saving} onSave={(draft) => void saveCommand(service.id, draft)} onCancel={() => setEditingCommand(null)} />
                      </li>
                    );
                  }
                  const status = commandStatusOf(cmd);
                  const running = cmd.status === "running";
                  const cmdBusy = acting === `cmd:${cmd.id}` || busy;
                  const logKey = `${service.id}:${cmd.id}`;
                  const logOpen = openLog === logKey;
                  const live = reloadsItself(cmd);
                  const waiting = running ? (cmd.watchPorts ?? []).filter((port) => !cmd.ports?.includes(port)) : [];
                  return (
                    <li key={cmd.id} className={`svc-cmd is-${status.tone}${logOpen ? " is-wide" : ""}`}>
                      <div className="svc-cmd-head">
                        <span className="svc-cmd-name" title={cmd.name}>
                          {cmd.name}
                        </span>
                        {live && (
                          <span className="svc-tag" title={tr("改代码后它自己热更新，不用重启", "Reloads code changes by itself; no restart needed")}>
                            {tr("热更新", "Live reload")}
                          </span>
                        )}
                        {cmd.mode === "script" && <span className="svc-tag">{MODE_LABEL().script}</span>}
                        {running && cmd.self && (
                          <span className="svc-tag is-self" title={tr("该命令运行的就是当前 MirrorMixCloud 服务", "This command runs the current MirrorMixCloud server")}>
                            {tr("MirrorMixCloud 本身", "MirrorMixCloud itself")}
                          </span>
                        )}
                        <span className="svc-cmd-switch">
                          <PowerSwitch
                            small
                            tone={running ? "on" : status.tone === "bad" ? "bad" : "off"}
                            text={running ? tr("运行中", "Running") : tr("已停止", "Stopped")}
                            label={running ? tr(`停止 ${cmd.name}`, `Stop ${cmd.name}`) : tr(`启动 ${cmd.name}`, `Start ${cmd.name}`)}
                            busy={cmdBusy}
                            onToggle={() =>
                              running
                                ? cmd.self
                                  ? setConfirming(`stop-cmd:${cmd.id}`)
                                  : void actCommand(service.id, cmd, "stop")
                                : void actCommand(service.id, cmd, "start")
                            }
                          />
                        </span>
                      </div>
                      {/* Three lines a card, whatever it holds: name, the command with its folder, then state and actions. */}
                      <p className="svc-cmd-line" title={`${cmd.command}
${cmd.cwd}`}>
                        <span className="svc-prompt" aria-hidden="true">
                          &gt;
                        </span>
                        <span className="svc-cmd-text">{commandPreview(cmd)}</span>
                        <span className="svc-cmd-cwd">{cmd.cwd}</span>
                      </p>
                      <div className="svc-cmd-foot">
                        <div className="svc-cmd-state">
                          {running ? (
                            <>
                              {cmd.ports?.length ? <PortChips ports={cmd.ports} /> : null}
                              {waiting.length > 0 && (
                                <span className="svc-port-wait" title={tr("已配置但还没在监听的端口", "Configured ports not listening yet")}>
                                  {live ? tr("编译中或等待", "Building or waiting") : tr("等待", "Waiting")}
                                  <PortChips ports={waiting} waiting />
                                </span>
                              )}
                              <span className="svc-uptime" title={cmd.pid ? `PID ${cmd.pid}` : undefined}>
                                {upFor(cmd.startedAt)}
                              </span>
                            </>
                          ) : (
                            <span className={`svc-cmd-status is-${status.tone}`}>{status.text}</span>
                          )}
                        </div>
                        <div className="svc-cmd-ops">
                          {running && (
                            <button
                              type="button"
                              className="svc-icon-button is-small"
                              disabled={cmdBusy}
                              title={live ? tr("重启（改代码不用重启，它会自己热更新）", "Restart (code changes reload without it)") : tr("重启", "Restart")}
                              aria-label={tr(`重启 ${cmd.name}`, `Restart ${cmd.name}`)}
                              onClick={() => void actCommand(service.id, cmd, "restart")}
                            >
                              <RefreshIcon />
                            </button>
                          )}
                          <button
                            type="button"
                            className={logOpen ? "svc-icon-button is-small is-on" : "svc-icon-button is-small"}
                            aria-expanded={logOpen}
                            aria-label={logOpen ? tr(`收起 ${cmd.name} 的日志`, `Hide the log of ${cmd.name}`) : tr(`看 ${cmd.name} 的日志`, `Show the log of ${cmd.name}`)}
                            title={logOpen ? tr("收起日志", "Hide log") : tr("日志", "Log")}
                            onClick={() => setOpenLog(logOpen ? null : logKey)}
                          >
                            <FileIcon />
                          </button>
                          <button
                            type="button"
                            className="svc-icon-button is-small"
                            disabled={running}
                            aria-label={tr(`修改 ${cmd.name}`, `Edit ${cmd.name}`)}
                            title={running ? tr("先停止再修改", "Stop before editing") : tr("修改", "Edit")}
                            onClick={() => setEditingCommand({ serviceId: service.id, commandId: cmd.id })}
                          >
                            <EditIcon />
                          </button>
                          {confirming === `del-cmd:${cmd.id}` ? (
                            <>
                              <button type="button" className="link-button danger" disabled={cmdBusy} onClick={() => void actCommand(service.id, cmd, "delete")}>
                                {running ? tr("停止并删除", "Stop & delete") : tr("确认删除", "Confirm delete")}
                              </button>
                              <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                                {tr("取消", "Cancel")}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="svc-icon-button is-small is-danger"
                              aria-label={tr(`删除 ${cmd.name}`, `Delete ${cmd.name}`)}
                              title={tr("删除", "Delete")}
                              onClick={() => setConfirming(`del-cmd:${cmd.id}`)}
                            >
                              <TrashIcon />
                            </button>
                          )}
                        </div>
                      </div>
                      {confirming === `stop-cmd:${cmd.id}` && (
                        <p className="svc-row-hint is-warn" role="alert">
                          {tr("停止后网页会断开，需在电脑上重新启动 MirrorMixCloud。", "Stopping disconnects this page; restart MirrorMixCloud on the computer.")}
                          <button type="button" className="link-button danger" onClick={() => void actCommand(service.id, cmd, "stop")}>
                            {tr("仍然停止", "Stop anyway")}
                          </button>
                          <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                            {tr("取消", "Cancel")}
                          </button>
                        </p>
                      )}
                      {logOpen && <ServiceCommandLog serviceId={service.id} cmd={cmd} />}
                    </li>
                  );
                })}
                {addingFor(service.id) ? (
                  <li className="svc-cmd-edit">
                    <CommandForm
                      initial={{ name: "", mode: "command", command: "", scriptShell: "auto", cwd: service.cwd ?? "" }}
                      busy={saving}
                      onSave={(draft) => void saveCommand(service.id, draft)}
                      onCancel={() => setEditingCommand(null)}
                    />
                  </li>
                ) : (
                  !mobile && <li className="svc-cmd-add-wrap">
                    <button type="button" className="svc-cmd-add" onClick={addCommand}>
                      <PlusIcon />
                      {tr("添加命令", "Add command")}
                    </button>
                  </li>
                )}
              </ul>
            );
            const hints = (
              <>
                {tone === "partial" && (
                  <p className="svc-row-hint">
                    {tr(`还有 ${total - up} 个命令没在运行。`, `${total - up} commands are not running.`)}
                    <button type="button" className="link-button" disabled={busy} onClick={() => void actService(service, "start")}>
                      {tr("启动其余的", "Start the rest")}
                    </button>
                  </p>
                )}
                {confirming === `stop-svc:${service.id}` && (
                  <p className="svc-row-hint is-warn" role="alert">
                    {tr("这个服务里运行着 MirrorMixCloud 本身，停止后这个页面会断开，需要在电脑上重新启动它。", "This service runs MirrorMixCloud itself. Stopping it disconnects this page until you start it again on the computer.")}
                    <button type="button" className="link-button danger" onClick={() => void actService(service, "stop")}>
                      {tr("仍然停止", "Stop anyway")}
                    </button>
                    <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                      {tr("取消", "Cancel")}
                    </button>
                  </p>
                )}
              </>
            );
            const power = (
              <div className="svc-row-power">
                {up > 0 && (
                  <button
                    type="button"
                    className="svc-icon-button"
                    disabled={busy}
                    title={tr("重启整个服务", "Restart the whole service")}
                    aria-label={tr(`重启 ${service.name}`, `Restart ${service.name}`)}
                    onClick={() => void actService(service, "restart")}
                  >
                    <RefreshIcon />
                  </button>
                )}
                <PowerSwitch
                  tone={tone}
                  text={switchText}
                  label={up > 0 ? tr(`停止 ${service.name}`, `Stop ${service.name}`) : tr(`启动 ${service.name}`, `Start ${service.name}`)}
                  busy={busy}
                  onToggle={toggle}
                />
              </div>
            );

            // Computer: the service's facts on top, its commands as cards under them.
            if (tabbed) {
              return (
                <li key={service.id} className="svc-detail">
                  <section className={`svc-info is-${tone}`} aria-label={tr("基本信息", "Overview")}>
                    {/* The tab already names the service: the facts open the page; its note and tools follow. */}
                    <dl className="svc-facts">
                      <div>
                        <dt>{tr("命令", "Commands")}</dt>
                        <dd>
                          {total === 0 ? (
                            <span className="svc-fact-none">{tr("还没有", "None yet")}</span>
                          ) : (
                            <span className={`svc-figure is-${tone}`} aria-label={tr(`${total} 个中 ${up} 个在运行`, `${up} of ${total} running`)}>
                              <b>{up}</b>
                              <span className="svc-figure-of">/{total}</span>
                              <span className="svc-figure-unit">{tr("在运行", "running")}</span>
                            </span>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>{tr("端口", "Ports")}</dt>
                        <dd>{ports.length ? <PortChips ports={ports} /> : <span className="svc-fact-none">{tr("没有在监听", "None listening")}</span>}</dd>
                      </div>
                      <div>
                        <dt>{tr("运行时长", "Uptime")}</dt>
                        <dd>
                          {since ? (
                            (() => {
                              // The number carries the weight, its unit rides small beside it ("2 小时").
                              const span = upFor(since, true);
                              const match = /^(\d+)\s*(.*)$/.exec(span);
                              return match ? (
                                <span className="svc-figure">
                                  <b>{match[1]}</b>
                                  <span className="svc-figure-unit">{match[2]}</span>
                                </span>
                              ) : (
                                <span className="svc-figure">{span}</span>
                              );
                            })()
                          ) : (
                            <span className="svc-fact-none">{tr("未运行", "Not running")}</span>
                          )}
                        </dd>
                      </div>
                    </dl>
                    <div className="svc-info-head">
                      <p className="svc-info-desc">{service.description}</p>
                      {serviceTools}
                    </div>
                  </section>
                  <section className="svc-cmd-section" aria-label={tr("命令", "Commands")}>
                    <h3 className="svc-section-title">
                      {tr("命令", "Commands")}
                      <span className="svc-tab-count">{total}</span>
                    </h3>
                    {commandCards}
                  </section>
                </li>
              );
            }

            return (
              <li key={service.id} className={`svc-row is-${tone}${open ? " is-open" : ""}`}>
                <div className="svc-row-head">
                  <button type="button" className="svc-row-title" aria-expanded={open} onClick={() => toggleOpen(service.id)}>
                    <span className="svc-row-chevron" aria-hidden="true">
                      <ChevronIcon />
                    </span>
                    <span className="svc-row-name" title={service.name}>
                      {service.name}
                    </span>
                    <span className="svc-row-sub">
                      {service.description || (total === 0 ? tr("还没有命令", "No commands yet") : tr(`${total} 个命令`, `${total} commands`))}
                    </span>
                  </button>
                  <div className="svc-row-live">
                    {ports.length > 0 && <PortChips ports={ports} />}
                    {since && <span className="svc-uptime">{upFor(since)}</span>}
                  </div>
                  {power}
                </div>
                {hints}
                {open && (
                  <div className="svc-row-body">
                    {commandCards}
                    <div className="svc-row-foot">{serviceTools}</div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        )
      )}
    </div>
  );
}
