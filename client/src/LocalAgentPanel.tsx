import { useEffect, useState, type RefObject } from "react";
import type { AgentStatus, SyncProgress } from "../../src/local/agent";
import type { LocalView } from "../../src/shared/local";
import { setLocalAgents } from "./LocalSyncHost";
import { localApi } from "./localSync";
import { tr, uiLocale } from "./i18n";
import { Select } from "./Select";
import { CheckIcon, CopyIcon, FolderIcon } from "./icons";

interface Pair { code: string; expiresAt: number }

export function AgentSyncProgress({ device, mirror }: { device?: AgentStatus; mirror?: string | null }) {
  const state = device?.sync;
  if (!device?.online) return <p role="status">{tr("等待客户端连接", "Waiting for the Agent")}</p>;
  if (!device.canSync) return <p role="status">{tr("请下载新版 Windows 客户端并重新连接。", "Download the updated Windows Agent and reconnect.")}</p>;
  if (!state || (mirror && state.mirror !== mirror)) return <p role="status">{tr("等待电脑响应…", "Waiting for computer…")}</p>;
  return <TransferProgress state={state} />;
}

export function TransferProgress({ state }: { state: SyncProgress }) {
  const { phase, total, uploaded, downloaded, conflicts } = state;
  const done = uploaded + downloaded;
  const percent = total ? Math.floor(done * 100 / total) : phase === "done" ? 100 : 0;
  const label = {
    approval: tr("请在配对电脑上确认双向同步", "Approve two-way sync on the paired PC"),
    declined: tr("电脑未授权。重新打开同步开关可再次请求。", "Sync declined. Toggle sync off and on to request again."),
    scanning: tr("正在扫描文件…", "Scanning files…"),
    upload: tr("正在上传到 MMC", "Uploading to MMC"),
    download: tr("正在下载到电脑", "Downloading to PC"),
    done: tr("已同步", "Synced") + " · " + new Date(state.updated).toLocaleTimeString(uiLocale()),
    conflict: tr(`${conflicts} 个冲突，请在电脑上点击「处理冲突」`, `Resolve ${conflicts} conflicts on the PC`),
    error: tr("同步失败", "Sync failed") + (state.error ? " · " + state.error : ""),
  }[phase];
  return <div className="local-transfer" role="status">
    <div className="local-row"><span>{label}</span>{total > 0 && <strong>{done}/{total} · {percent}%</strong>}</div>
    {(!!total || phase === "scanning" || phase === "done") &&
      <progress aria-label={tr("文件同步进度", "File sync progress")} value={phase === "scanning" ? undefined : percent} max={100} />}
    {!!total && <p>{tr(`上传 ${uploaded} · 下载 ${downloaded}`, `${uploaded} uploaded · ${downloaded} downloaded`)}</p>}
  </div>;
}

function agentErrorText(code: string) {
  switch (code) {
    case "agent_timeout": return tr("客户端响应超时。", "Agent request timed out.");
    case "agent_declined": return tr("配对电脑未批准截图。", "Screenshot not approved on the paired PC.");
    case "agent_capture": return tr("截图失败，请检查开发服务、Chrome 或 Edge。", "Capture failed. Check the development server and Chrome or Edge.");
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
  const [downloading, setDownloading] = useState(false);
  const [downloadProblem, setDownloadProblem] = useState("");
  const label = tr("配对项目", "Agent project");
  return <section className="local-group" ref={panelRef}>
    <div className="local-row">
      <h3>{tr("Windows 客户端", "Windows Agent")}</h3>
      <a href="/api/local/agent/download" download onClick={(event) => {
        // Fetched first, so a host that cannot build the client says so here and no error is saved as a file.
        event.preventDefault();
        if (downloading) return;
        setDownloading(true);
        setDownloadProblem("");
        void fetch("/api/local/agent/download").then(async (response) => {
          if (!response.ok) {
            const code = await response.json().then((body: { error?: string }) => body.error, () => "");
            throw new Error(code || "agent_build_failed");
          }
          const link = document.createElement("a");
          link.href = URL.createObjectURL(await response.blob());
          link.download = "MirrorMixAgent.exe";
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
        }).catch((cause: Error) => setDownloadProblem(cause.message === "agent_no_compiler"
          ? tr("这台主机还不能生成 Windows 客户端：主机不是 Windows 时需要先安装 Mono（brew install mono）。", "This host cannot build the Windows Agent yet: a host that is not Windows needs Mono first (brew install mono).")
          : tr("生成 Windows 客户端失败，请查看主机上 MMC 的日志。", "Building the Windows Agent failed. See MMC's log on the host."))).finally(() => setDownloading(false));
      }}>{downloading ? tr("正在生成…", "Building…") : tr("下载客户端", "Download Agent")}</a>
    </div>
    {downloadProblem && <p className="banner is-warning" role="alert">{downloadProblem}</p>}
    {!project && (
      <p>{tr("创建项目后可在这里配对 Windows 客户端。", "Create a project above to pair a Windows Agent.")}</p>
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
  const remote = view.projects.find((p) => p.id === id)?.mode === "remote";
  const [image, setImage] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [device, setDevice] = useState<AgentStatus>();
  const [pair, setPair] = useState<Pair>();
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState("");
  const [offline, setOffline] = useState(false);
  const [command, setCommand] = useState("");
  const [shell, setShell] = useState("cmd");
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
        if (!next?.online) setImage("");
        setOffline(false);
        setPair((old) => next || (old && old.expiresAt <= Date.now()) ? undefined : old);
        if (!!next !== bound) window.dispatchEvent(new Event("local-workspaces-changed"));
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, remote ? 900 : 2000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [owner, id, bound, busy, remote]);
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
      if (action === "screenshot") { setImage(""); setCapturing(true); }
      const result = await localApi<Pair & { data: string }>(owner, "/projects/" + id + "/" + action, "POST", data);
      if (action === "screenshot") setImage(result.data);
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
      setCapturing(false);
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
        <code>{device.computer && device.computer + " · "}{device.folder}</code>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => act("revoke")}>{tr("解除配对", "Unpair")}</button>
      </div>
      {device.online && !offline && <form onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !device.running && command.trim()) void act("command", { command, shell });
      }}>
        {remote && <div className="local-picker">
          <span>{tr("命令行", "Shell")}</span>
          <Select ariaLabel={tr("命令行", "Shell")} value={shell} onChange={setShell} disabled={device.running || busy}
            options={[{ value: "cmd", label: "CMD" }, { value: "powershell", label: "PowerShell" }]} />
        </div>}
        <label>{tr("配对电脑上的命令", "Command on paired PC")}
          <input value={command} maxLength={2000} onChange={(e) => setCommand(e.target.value)} placeholder="npm test" />
        </label>
        <div className="local-actions">
          {["git status", "npm install", "npm test", "npm run build", "npm run dev"].map((value) => <button type="button" className="quiet-button"
            key={value} onClick={() => setCommand(value)}>{value}</button>)}
          {device.running ? <button type="button" className="quiet-button" disabled={busy} onClick={() => act("stop")}>{tr("停止", "Stop")}</button>
            : <button type="submit" className="quiet-button is-primary" disabled={busy || !command.trim()}>{tr("请求执行", "Request run")}</button>}
        </div>
        <div className="local-actions">
          <label>{tr("端口", "Port")}<input type="number" min="1" max="65535" value={port} onChange={(e) => setPort(e.target.value)} /></label>
          <button className="quiet-button" type="button" disabled={busy || !(+port >= 1 && +port <= 65535)}
            onClick={() => act("preview", { port: Number(port) })}>{tr("在配对电脑上预览", "Preview on paired PC")}</button>
          {remote && <button className="quiet-button" type="button" disabled={busy || !(+port >= 1 && +port <= 65535)}
            onClick={() => act("screenshot", { port: Number(port) })}>{tr("请求网页截图", "Request screenshot")}</button>}
        </div>
        {capturing && <p role="status">{tr("等待配对电脑确认并返回截图…", "Waiting for screenshot approval and capture…")}</p>}
        {remote && image && <img width="100%" alt={tr("配对电脑网页截图", "Paired PC website screenshot")} src={"data:image/png;base64," + image} />}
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
