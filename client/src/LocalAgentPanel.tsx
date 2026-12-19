import { useEffect, useState, type RefObject } from "react";
import type { AgentStatus } from "../../src/local/agent";
import type { LocalView } from "../../src/shared/local";
import { setLocalAgents } from "./LocalSyncHost";
import { localApi } from "./localSync";
import { tr, uiLocale } from "./i18n";
import { Select } from "./Select";
import { CheckIcon, CopyIcon, FolderIcon } from "./icons";

interface Pair { code: string; expiresAt: number }

function agentErrorText(code: string) {
  switch (code) {
    case "agent_offline": return tr("配对的 Windows 客户端当前离线，请确认客户端已运行并连接。", "The paired Windows Agent is offline. Make sure it is running and connected.");
    case "agent_busy": return tr("配对电脑上已有命令正在等待确认或执行中，请先等待完成或点击停止。", "Another command is already awaiting approval or running on the paired PC.");
    case "agent_invalid": return tr("命令或端口无效，请检查输入（命令不支持换行或控制字符）。", "Invalid command or port. Check your input.");
    case "agent_bound": return tr("该项目已配对 Windows 客户端。", "This project is already paired with a Windows Agent.");
    case "local_disabled": return tr("本地工作区已关闭，请先启用。", "Local workspaces are disabled.");
    default: return tr("操作失败，请检查客户端连接后重试。", "Check the Agent connection and retry.");
  }
}

export function LocalAgentPanel({
  view,
  projectId,
  panelRef,
}: {
  view: LocalView;
  projectId?: string;
  panelRef?: RefObject<HTMLElement | null>;
}) {
  const projects = view.projects.filter((p) => p.mode !== "ondemand");
  const [id, select] = useState(projectId ?? "");
  useEffect(() => {
    if (projectId) select(projectId);
  }, [projectId]);
  const project = projects.find((p) => p.id === id) ?? projects[0];
  const label = tr("配对项目", "Agent project");
  return <section className="local-group" ref={panelRef}>
    <div className="local-row">
      <h3>{tr("Windows 客户端", "Windows Agent")}</h3>
      <a href="/api/local/agent/download" download>{tr("下载客户端", "Download Agent")}</a>
    </div>
    {!project && (
      <p>{tr("创建或关联一个长期副本 / 临时副本项目后，可在这里配对 Windows 客户端。", "Create or link a persistent or temporary project above to pair a Windows Agent.")}</p>
    )}
    {project && <>
      <div className="local-picker">
        <span>{label}</span>
        <Select ariaLabel={label} value={project.id} onChange={select}
          searchHint={tr("搜索项目", "Search projects")}
          options={projects.map((p) => ({ value: p.id, label: p.name, icon: <FolderIcon /> }))} />
      </div>
      <Device key={project.id} view={view} id={project.id} />
    </>}
  </section>;
}

function Device({ view, id }: { view: LocalView; id: string }) {
  const { owner } = view;
  const [device, setDevice] = useState<AgentStatus>();
  const [pair, setPair] = useState<Pair>();
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState("");
  const [offline, setOffline] = useState(false);
  const [command, setCommand] = useState("");
  const [port, setPort] = useState("5173");
  const [copied, setCopied] = useState<"origin" | "code" | "">("");
  const bound = view.agentProjects?.includes(id) ?? false;
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      try {
        const list = await localApi<AgentStatus[]>(owner, "/agents", "GET", undefined, controller.signal);
        if (controller.signal.aborted) return;
        setLocalAgents(list);
        const next = list.find((d) => d.id === id);
        setDevice(next);
        setOffline(false);
        setPair((old) => next || (old && old.expiresAt <= Date.now()) ? undefined : old);
        if (!!next !== bound) window.dispatchEvent(new Event("local-workspaces-changed"));
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [owner, id, bound, busy]);
  const copy = (field: "origin" | "code", value: string) => {
    navigator.clipboard?.writeText(value).then(() => {
      setCopied(field);
      window.setTimeout(() => setCopied((current) => (current === field ? "" : current)), 1800);
    }, () => {});
  };
  const act = async (action: string, data = {}) => {
    setBusy(true);
    setErrorCode("");
    try {
      const result = await localApi<Pair>(owner, "/projects/" + id + "/" + action, "POST", data);
      if (action === "pair") setPair(result);
      if (action === "revoke") {
        setPair(undefined);
        window.dispatchEvent(new Event("local-workspaces-changed"));
      }
    } catch (cause) {
      const code = (cause as { code?: string })?.code ?? (cause instanceof Error ? cause.message : "");
      setErrorCode(code || "failed");
    } finally {
      setBusy(false);
    }
  };
  return <>
    {(errorCode || offline) && <p className="banner is-warning" role="alert">{offline ? agentErrorText("agent_offline") : agentErrorText(errorCode)}</p>}
    {device ? <>
      <div className="local-row">
        <span className="local-status-inline">
          <span className={`local-dot ${device.online && !offline ? (device.running ? "is-live" : "is-ok") : "is-warn"}`} aria-hidden="true" />
          <strong>{device.online && !offline ? (device.running ? tr("执行中", "Running") : tr("已连接", "Online")) : tr("离线", "Offline")}</strong>
        </span>
        <code>{device.folder}</code>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => act("revoke")}>{tr("解除配对", "Unpair")}</button>
      </div>
      {device.online && !offline && <form onSubmit={(e) => {
        e.preventDefault();
        if (!device.running && command.trim()) void act("command", { command });
      }}>
        <label>{tr("配对电脑上的 CMD 命令", "CMD on paired PC")}
          <input value={command} maxLength={2000} onChange={(e) => setCommand(e.target.value)} placeholder="npm test" />
        </label>
        <div className="local-actions">
          {["git status", "npm test", "npm run dev"].map((value) => <button type="button" className="quiet-button"
            key={value} onClick={() => setCommand(value)}>{value}</button>)}
          {device.running ? <button type="button" className="quiet-button" disabled={busy} onClick={() => act("stop")}>{tr("停止", "Stop")}</button>
            : <button type="submit" className="quiet-button is-primary" disabled={busy || !command.trim()}>{tr("请求执行", "Request run")}</button>}
        </div>
        <div className="local-actions">
          <label>{tr("端口", "Port")}<input type="number" min="1" max="65535" value={port} onChange={(e) => setPort(e.target.value)} /></label>
          <button className="quiet-button" type="button" disabled={busy || !(+port >= 1 && +port <= 65535)}
            onClick={() => act("preview", { port: Number(port) })}>{tr("在配对电脑上预览", "Preview on paired PC")}</button>
        </div>
      </form>}
      {device.running && <p role="status">{tr("等待本机确认或执行中…", "Awaiting approval or running…")}</p>}
      {device.error && <p className="banner is-warning" role="alert">{device.error}</p>}
      {device.output && <pre className="local-agent-output">{device.output}</pre>}
      {device.exitCode != null && <p>{tr("退出码", "Exit code")} {device.exitCode}</p>}
    </> : pair ? <div className="local-pair-box">
      <div className="local-pair-row">
        <span className="local-pair-label">{tr("网站地址", "URL")}</span>
        <code>{location.origin}</code>
        <button type="button" className="quiet-button" onClick={() => copy("origin", location.origin)}>
          {copied === "origin" ? <><CheckIcon />{tr("已复制", "Copied")}</> : <><CopyIcon />{tr("复制", "Copy")}</>}
        </button>
      </div>
      <div className="local-pair-row">
        <span className="local-pair-label">{tr("配对码", "Pair code")}</span>
        <strong className="local-pair-code">{pair.code}</strong>
        <button type="button" className="quiet-button" onClick={() => copy("code", pair.code)}>
          {copied === "code" ? <><CheckIcon />{tr("已复制", "Copied")}</> : <><CopyIcon />{tr("复制", "Copy")}</>}
        </button>
      </div>
      <div className="local-actions">
        <p role="status">{tr("在 Windows 客户端填入以上地址和配对码，有效期至", "Enter the URL and code in Windows Agent. Expires at")} {new Date(pair.expiresAt).toLocaleTimeString(uiLocale())}</p>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => act("revoke")}>{tr("取消配对", "Cancel pairing")}</button>
      </div>
    </div> : <div className="local-actions">
      <button type="button" className="quiet-button is-primary" disabled={busy || offline || bound} onClick={() => act("pair")}>{tr("生成配对码", "Generate code")}</button>
    </div>}
  </>;
}
