import { useCallback, useEffect, useRef, useState } from "react";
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
import { PlusIcon, Spinner } from "./icons";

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
    return { tone: "on", text: cmd.pid ? tr(`运行中 · PID ${cmd.pid}`, `Running · PID ${cmd.pid}`) : tr("运行中", "Running") };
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

/** One segment per command, lit while it runs: how much of the service is up, at a glance. */
function ServiceMeter({ commands }: { commands: ServiceCommandItem[] }) {
  const running = commands.filter((cmd) => cmd.status === "running").length;
  return (
    <span
      className="svc-meter"
      role="img"
      aria-label={tr(`${commands.length} 个命令中 ${running} 个在运行`, `${running} of ${commands.length} commands running`)}
    >
      <span className="svc-meter-cells" aria-hidden="true">
        {commands.map((cmd) => (
          <span key={cmd.id} className={`svc-meter-cell is-${commandStatusOf(cmd).tone}`} />
        ))}
      </span>
      <span className="svc-meter-count" aria-hidden="true">
        {running}/{commands.length}
      </span>
    </span>
  );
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
            placeholder={"E:\\project\\api"}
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
              <option value="auto">{tr("自动（文件按扩展名 / 内联用 PowerShell）", "Auto (by extension / PowerShell inline)")}</option>
              <option value="powershell">PowerShell (.ps1)</option>
              <option value="cmd">CMD / Batch (.cmd)</option>
            </select>
          </label>
        )}
        <p className="task-kind-note">
          {tr("仅以异步后台方式执行，自动追踪运行状态与监听端口。", "Runs asynchronously in the background and tracks status and listening ports.")}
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
 * 服务管理 plugin: organize multiple asynchronous background startup commands (CLI or script) under named services,
 * with per-command working directories, live listening ports, status badges, and start/stop/restart controls.
 */
export function ServiceManager() {
  const [services, setServices] = useState<ManagedService[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [editingService, setEditingService] = useState<string | "new" | null>(null);
  const [editingCommand, setEditingCommand] = useState<{ serviceId: string; commandId: string | "new" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [openLog, setOpenLog] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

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

  const activeService = services?.find((item) => item.id === activeId) ?? services?.[0] ?? null;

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

  const saveService = async (draft: ManagedServiceDraft) => {
    setSaving(true);
    setError("");
    try {
      if (editingService === "new") {
        const created = await api.createManagedService(draft);
        setServices((list) => [...(list ?? []), created]);
        setActiveId(created.id);
      } else if (editingService) {
        replaceService(await api.updateManagedService(editingService, draft));
      }
      setEditingService(null);
    } catch (problem) {
      if (problem instanceof TypeError) setOffline(true);
      else setError(errorText(problem));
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
      if (problem instanceof TypeError) setOffline(true);
      else setError(errorText(problem));
    } finally {
      setSaving(false);
    }
  };

  const actService = async (service: ManagedService, action: "start" | "stop" | "restart" | "delete") => {
    setActing(`svc:${service.id}`);
    setError("");
    try {
      setConfirming(null);
      if (action === "delete") {
        await api.deleteManagedService(service.id);
        setServices((list) => {
          const next = (list ?? []).filter((item) => item.id !== service.id);
          if (activeId === service.id) setActiveId(next[0]?.id ?? null);
          return next;
        });
        return;
      }
      if (action === "start") replaceService(await api.startManagedService(service.id));
      if (action === "stop") replaceService(await api.stopManagedService(service.id));
      if (action === "restart") replaceService(await api.restartManagedService(service.id));
      void refresh();
    } catch (problem) {
      if (problem instanceof TypeError) setOffline(true);
      else setError(errorText(problem));
      void refresh();
    } finally {
      setActing(null);
    }
  };

  const actCommand = async (serviceId: string, cmd: ServiceCommandItem, action: "start" | "stop" | "restart" | "delete") => {
    setActing(`cmd:${cmd.id}`);
    setError("");
    try {
      setConfirming(null);
      if (action === "delete") {
        await api.deleteServiceCommand(serviceId, cmd.id);
        setServices((list) =>
          (list ?? []).map((service) =>
            service.id === serviceId ? { ...service, commands: service.commands.filter((item) => item.id !== cmd.id) } : service,
          ),
        );
        return;
      }
      if (action === "start") {
        replaceCommand(serviceId, await api.startServiceCommand(serviceId, cmd.id));
      } else if (action === "stop") {
        replaceCommand(serviceId, await api.stopServiceCommand(serviceId, cmd.id));
      } else if (action === "restart") {
        replaceCommand(serviceId, await api.restartServiceCommand(serviceId, cmd.id));
      }
      void refresh();
    } catch (problem) {
      if (problem instanceof TypeError) setOffline(true);
      else setError(errorText(problem));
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

  const service = activeService;
  const runningCount = service ? service.commands.filter((cmd) => cmd.status === "running").length : 0;
  const totalCount = service ? service.commands.length : 0;
  const allPorts = service
    ? [...new Set(service.commands.flatMap((cmd) => (cmd.status === "running" ? cmd.ports ?? [] : [])))].sort((a, b) => a - b)
    : [];
  const serviceBusy = service ? acting === `svc:${service.id}` : false;
  const addingCommand = Boolean(service && editingCommand?.serviceId === service.id && editingCommand.commandId === "new");

  return (
    <div className="svc-manager">
      {offline && (
        <p className="task-offline" role="status">
          <Spinner />
          {tr("暂时连不上 MirrorMixCloud，可能正在重启，恢复后自动刷新。", "Cannot reach MirrorMixCloud right now; it may be restarting and refreshes once it is back.")}
        </p>
      )}
      {error && !offline && <p className="banner is-warning">{error}</p>}

      <div className="svc-tabs-bar">
        <div className="svc-tabs" role="tablist" aria-label={tr("服务列表", "Services")}>
          {services.map((item) => {
            const up = item.commands.filter((cmd) => cmd.status === "running").length;
            const total = item.commands.length;
            const selected = service?.id === item.id && editingService !== "new";
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={selected ? "svc-tab active" : "svc-tab"}
                onClick={() => {
                  setActiveId(item.id);
                  setEditingService(null);
                  setEditingCommand(null);
                  setConfirming(null);
                }}
              >
                <span className={up > 0 ? "svc-tab-dot is-on" : "svc-tab-dot"} aria-hidden="true" />
                <span className="svc-tab-name" title={item.name}>{item.name}</span>
                {total > 0 && <span className="svc-tab-count">{up}/{total}</span>}
              </button>
            );
          })}
          <button
            type="button"
            className={editingService === "new" ? "svc-tab svc-tab-add active" : "svc-tab svc-tab-add"}
            onClick={() => {
              setEditingService("new");
              setEditingCommand(null);
              setConfirming(null);
            }}
          >
            <PlusIcon />
            {tr("添加服务", "Add service")}
          </button>
        </div>
      </div>

      {editingService === "new" ? (
        <div className="svc-card">
          <ServiceForm
            initial={{ name: "", description: "" }}
            busy={saving}
            onSave={(draft) => void saveService(draft)}
            onCancel={() => setEditingService(null)}
          />
        </div>
      ) : !service ? (
        <div className="svc-empty-state">
          <p className="blank">
            {tr("还没有服务。先添加一个服务标签，再在服务下以卡片形式添加多个后台启动命令或脚本。", "No services yet. Add a service tab, then add background startup commands or scripts as cards inside it.")}
          </p>
          <button type="button" className="quiet-button primary" onClick={() => setEditingService("new")}>
            {tr("+ 添加服务", "+ Add service")}
          </button>
        </div>
      ) : editingService === service.id ? (
        <div className="svc-card">
          <ServiceForm
            initial={service}
            busy={saving}
            onSave={(draft) => void saveService(draft)}
            onCancel={() => setEditingService(null)}
          />
        </div>
      ) : (
        <section className="svc-panel" role="tabpanel" aria-label={service.name}>
          <div className="svc-panel-head">
            <div className="svc-card-title">
              <div className="svc-card-title-row">
                <strong title={service.name}>{service.name}</strong>
                {totalCount > 0 ? (
                  <ServiceMeter commands={service.commands} />
                ) : (
                  <span className="task-kind-tag">{tr("暂无命令", "No commands")}</span>
                )}
                {allPorts.length > 0 && <PortChips ports={allPorts} />}
              </div>
              {service.description && <p className="svc-desc">{service.description}</p>}
            </div>
            <div className="svc-card-actions">
              {totalCount > 0 && (
                <>
                  {runningCount < totalCount && (
                    <button type="button" className="quiet-button primary" disabled={serviceBusy} onClick={() => void actService(service, "start")}>
                      {serviceBusy && <Spinner />}
                      {tr("全部启动", "Start all")}
                    </button>
                  )}
                  {runningCount > 0 && (
                    <>
                      <button type="button" className="quiet-button" disabled={serviceBusy} onClick={() => void actService(service, "stop")}>
                        {tr("全部停止", "Stop all")}
                      </button>
                      <button type="button" className="quiet-button" disabled={serviceBusy} onClick={() => void actService(service, "restart")}>
                        {tr("全部重启", "Restart all")}
                      </button>
                    </>
                  )}
                </>
              )}
              <span className="svc-card-tools">
                <button type="button" className="link-button" onClick={() => setEditingService(service.id)}>
                  {tr("编辑", "Edit")}
                </button>
                {confirming === `del-svc:${service.id}` ? (
                  <>
                    <button type="button" className="link-button danger" disabled={serviceBusy} onClick={() => void actService(service, "delete")}>
                      {runningCount > 0 ? tr("停止并删除", "Stop & delete") : tr("确认删除", "Confirm delete")}
                    </button>
                    <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                      {tr("取消", "Cancel")}
                    </button>
                  </>
                ) : (
                  <button type="button" className="link-button" onClick={() => setConfirming(`del-svc:${service.id}`)}>
                    {tr("删除", "Delete")}
                  </button>
                )}
              </span>
            </div>
          </div>

          <ul className="svc-cmd-grid">
            {service.commands.map((cmd) => {
              if (editingCommand?.serviceId === service.id && editingCommand.commandId === cmd.id) {
                return (
                  <li key={cmd.id} className="svc-cmd-row is-wide">
                    <CommandForm
                      initial={cmd}
                      busy={saving}
                      onSave={(draft) => void saveCommand(service.id, draft)}
                      onCancel={() => setEditingCommand(null)}
                    />
                  </li>
                );
              }
              const status = commandStatusOf(cmd);
              const running = cmd.status === "running";
              const cmdBusy = acting === `cmd:${cmd.id}` || serviceBusy;
              const logKey = `${service.id}:${cmd.id}`;
              const logOpen = openLog === logKey;
              return (
                <li key={cmd.id} className={`svc-cmd-row is-${status.tone}${logOpen ? " is-wide" : ""}`}>
                  <div className="svc-cmd-top">
                    <span className="svc-cmd-name" title={cmd.name}>{cmd.name}</span>
                    <span className={cmd.mode === "script" ? "task-kind-tag is-service" : "task-kind-tag"}>
                      {MODE_LABEL()[cmd.mode]}
                    </span>
                    {running && cmd.self && (
                      <span className="task-kind-tag is-self" title={tr("该命令运行的就是当前 MirrorMixCloud 服务", "This command runs the current MirrorMixCloud server")}>
                        {tr("MirrorMixCloud 本身", "MirrorMixCloud itself")}
                      </span>
                    )}
                    <div className="svc-cmd-meta">
                      {running && cmd.ports !== undefined ? (
                        <>
                          {cmd.ports.length ? (
                            <PortChips ports={cmd.ports} />
                          ) : (
                            <span className="svc-ports is-empty">{tr("无监听端口", "No port")}</span>
                          )}
                          {(() => {
                            const waiting = (cmd.watchPorts ?? []).filter((port) => !cmd.ports?.includes(port));
                            return waiting.length ? (
                              <span className="svc-port-wait" title={tr("已配置监听但尚未就绪的端口", "Configured ports not listening yet")}>
                                {tr("等待", "Waiting")}
                                <PortChips ports={waiting} waiting />
                              </span>
                            ) : null;
                          })()}
                        </>
                      ) : cmd.watchPorts?.length ? (
                        <span title={tr("已配置的监听端口", "Configured listening ports")}>
                          <PortChips ports={cmd.watchPorts} waiting />
                        </span>
                      ) : null}
                      <span className={`task-status is-${status.tone}`} role="status">
                        {running ? <span className="dot pulse" /> : <span className="dot" />}
                        {status.text}
                      </span>
                    </div>
                  </div>
                  <div className="svc-cmd-line">
                    <p className="svc-cmd-text" title={cmd.command}>
                      <span className="svc-prompt" aria-hidden="true">&gt;</span>
                      {commandPreview(cmd)}
                    </p>
                    <p className="svc-cmd-cwd" title={cmd.cwd}>{cmd.cwd}</p>
                  </div>
                  <div className="svc-cmd-ops">
                    {running ? (
                      <>
                        {confirming === `stop-cmd:${cmd.id}` ? (
                          <>
                            <button type="button" className="quiet-button danger" disabled={cmdBusy} onClick={() => void actCommand(service.id, cmd, "stop")}>
                              {cmdBusy && <Spinner />}
                              {tr("确认停止", "Confirm stop")}
                            </button>
                            <button type="button" className="link-button" onClick={() => setConfirming(null)}>
                              {tr("取消", "Cancel")}
                            </button>
                            <span className="task-warn">
                              {tr("停止后网页会断开，需在电脑上重新启动 MirrorMixCloud。", "Stopping disconnects this page; restart MirrorMixCloud on the computer.")}
                            </span>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="quiet-button"
                            disabled={cmdBusy}
                            onClick={() => (cmd.self ? setConfirming(`stop-cmd:${cmd.id}`) : void actCommand(service.id, cmd, "stop"))}
                          >
                            {cmdBusy && <Spinner />}
                            {tr("停止", "Stop")}
                          </button>
                        )}
                        <button type="button" className="quiet-button" disabled={cmdBusy} onClick={() => void actCommand(service.id, cmd, "restart")}>
                          {tr("重启", "Restart")}
                        </button>
                      </>
                    ) : (
                      <button type="button" className="quiet-button primary" disabled={cmdBusy} onClick={() => void actCommand(service.id, cmd, "start")}>
                        {cmdBusy && <Spinner />}
                        {tr("启动", "Start")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="quiet-button"
                      aria-expanded={logOpen}
                      onClick={() => setOpenLog(logOpen ? null : logKey)}
                    >
                      {logOpen ? tr("收起日志", "Hide log") : tr("日志", "Log")}
                    </button>
                    <span className="task-actions-gap" />
                    <button
                      type="button"
                      className="link-button"
                      disabled={running}
                      title={running ? tr("先停止再修改", "Stop before editing") : undefined}
                      onClick={() => setEditingCommand({ serviceId: service.id, commandId: cmd.id })}
                    >
                      {tr("修改", "Edit")}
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
                      <button type="button" className="link-button" onClick={() => setConfirming(`del-cmd:${cmd.id}`)}>
                        {tr("删除", "Delete")}
                      </button>
                    )}
                  </div>
                  {logOpen && <ServiceCommandLog serviceId={service.id} cmd={cmd} />}
                </li>
              );
            })}
            {addingCommand ? (
              <li className="svc-cmd-row is-wide">
                <CommandForm
                  initial={{ name: "", mode: "command", command: "", scriptShell: "auto", cwd: "" }}
                  busy={saving}
                  onSave={(draft) => void saveCommand(service.id, draft)}
                  onCancel={() => setEditingCommand(null)}
                />
              </li>
            ) : (
              <li className="svc-add-card-wrap">
                <button
                  type="button"
                  className="svc-add-card"
                  onClick={() => setEditingCommand({ serviceId: service.id, commandId: "new" })}
                >
                  <span className="svc-add-card-icon" aria-hidden="true">
                    <PlusIcon />
                  </span>
                  <strong>{tr("添加命令", "Add command")}</strong>
                  <span>{tr("指定执行目录，支持命令行与脚本后台异步运行", "Set a working directory for a background CLI command or script")}</span>
                </button>
              </li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}
