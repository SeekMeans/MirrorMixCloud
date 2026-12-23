import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import type { AgentStatus } from "../../src/local/agent";
import { tr } from "./i18n";
import { CloseIcon } from "./icons";
import { setLocalAgents } from "./LocalSyncHost";
import { localApi } from "./localSync";

function problemText(code: string) {
  switch (code) {
    case "agent_offline": return tr("配对的电脑当前离线，请确认客户端已运行并连接。", "The paired PC is offline. Make sure its Agent is running and connected.");
    case "agent_busy": return tr("上一条命令还在等待确认或执行中，请等它结束或点停止。", "The last command is still awaiting approval or running. Wait for it or press Stop.");
    case "agent_invalid": return tr("命令无效：不支持换行或控制字符，最长 2000 字。", "Invalid command: no line breaks or control characters, 2000 characters at most.");
    default: return tr("没有发出去，请检查客户端连接后重试。", "Not sent. Check the Agent connection and try again.");
  }
}

/**
 * The screen of the interactive terminal on the paired computer. The server relays it over the client's own
 * connection: what is typed goes up as text, what the shell prints comes back as bytes. A link that drops (a phone
 * asleep, the tunnel blinking) attaches again and is given the tail of what was printed meanwhile.
 */
function LocalTermScreen({ owner, projectId, shell, mobile, onState }: {
  owner: string;
  projectId: string;
  shell: "cmd" | "powershell";
  mobile: boolean;
  /** Whether the screen is attached right now. */
  onState: (attached: boolean) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const stateRef = useRef(onState);
  stateRef.current = onState;
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
      fontSize: mobile ? 12 : 13,
      scrollback: 5000,
      // The far end is always Windows, whatever this browser runs on.
      windowsPty: { backend: "conpty" },
      theme: { background: "#0f1f26", foreground: "#d7e6ec", cursor: "#5cc4b8" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    const fitNow = () => { try { fit.fit(); } catch { /* not laid out yet */ } };
    fitNow();
    let closed = false;
    let retry = 0;
    let socket: WebSocket | null = null;
    let sized = "";
    const sendSize = () => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const next = `${term.cols}x${term.rows}`;
      if (next === sized) return;
      sized = next;
      socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };
    const connect = (attempt: number) => {
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const query = new URLSearchParams({ owner, id: projectId, shell, cols: String(term.cols), rows: String(term.rows) });
      const next = new WebSocket(`${protocol}://${location.host}/api/local/term?${query}`);
      next.binaryType = "arraybuffer";
      socket = next;
      next.onopen = () => {
        attempt = 0;
        // The tail is replayed from its start, so the screen starts clean.
        term.reset();
        sized = "";
        fitNow();
        sendSize();
        stateRef.current(true);
        if (!mobile) term.focus();
      };
      next.onmessage = (event) => term.write(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
      next.onclose = () => {
        if (socket === next) stateRef.current(false);
        if (closed) return;
        retry = window.setTimeout(() => connect(attempt + 1), Math.min(5000, 600 * 2 ** attempt));
      };
    };
    connect(0);
    let resizeTimer = 0;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => { fitNow(); sendSize(); }, 120);
    });
    observer.observe(element);
    const typed = term.onData((data) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(data);
    });
    return () => {
      closed = true;
      window.clearTimeout(retry);
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      typed.dispose();
      socket?.close();
      stateRef.current(false);
      term.dispose();
    };
  }, [owner, projectId, shell, mobile]);
  return <div className="cmd-screen local-term-screen" ref={host} />;
}

/**
 * The command line of a session whose project lives on the person's own computer. A command typed here is not run
 * on the MMC host: it goes to the Windows client paired with the project, which runs it in the project's folder on
 * that computer and sends back what it prints. A client new enough gives a real interactive terminal, allowed once
 * on that computer when it first opens; an older one takes one command at a time, each confirmed there.
 */
export function LocalCmdBox({ owner, projectId, device, remote, canPair = true, mobile, onClose, onPair }: {
  owner: string;
  projectId: string;
  /** The paired client as last heard from; absent when no client is paired with this project. */
  device?: AgentStatus;
  /** A 远程计算 project, whose client also takes PowerShell. */
  remote: boolean;
  /** False for an on-demand project: its files are served by the browser page, which cannot run a command. */
  canPair?: boolean;
  mobile: boolean;
  onClose: () => void;
  /** Opens 本地工作区 in settings, where a client is paired. */
  onPair: () => void;
}) {
  const [command, setCommand] = useState("");
  const [shell, setShell] = useState<"cmd" | "powershell">("cmd");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  /** What was run from this box, newest last, for the arrow keys. */
  const history = useRef<string[]>([]);
  const at = useRef(-1);
  const [last, setLast] = useState("");
  const screen = useRef<HTMLPreElement>(null);
  const online = Boolean(device?.online);
  const interactive = online && Boolean(device?.term);
  const [attached, setAttached] = useState(false);

  // While the box is open the client is asked often, so what a command prints shows as it comes.
  useEffect(() => {
    if (!device) return;
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      try {
        const list = await localApi<AgentStatus[]>(owner, "/agents", "GET", undefined, controller.signal);
        if (!controller.signal.aborted) setLocalAgents(list);
      } catch {
        /* the last known state stays until the next try */
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 800);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [owner, Boolean(device)]);

  useEffect(() => {
    const node = screen.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [device?.output, device?.running]);

  const act = async (action: "command" | "stop" | "term-close", data?: object) => {
    setBusy(true);
    setProblem("");
    try {
      await localApi(owner, "/projects/" + projectId + "/" + action, "POST", data ?? {});
    } catch (cause) {
      setProblem((cause as { code?: string })?.code ?? (cause instanceof Error ? cause.message : "") ?? "failed");
    } finally {
      setBusy(false);
    }
  };
  const run = () => {
    const text = command.trim();
    if (!text || busy || !online || device?.running) return;
    history.current = [...history.current.filter((item) => item !== text), text].slice(-50);
    at.current = -1;
    setLast(text);
    setCommand("");
    void act("command", { command: text, shell });
  };

  const where = device ? [device.computer, device.folder].filter(Boolean).join(" · ") : "";
  return (
    <section className={mobile ? "cmd-box is-sheet local-cmd" : "cmd-box local-cmd"} data-dock-panel
      aria-label={tr("本地命令行", "Local terminal")}>
      <div className="cmd-keys local-cmd-head">
        <span className={`local-dot ${online ? (device?.running ? "is-live" : "is-ok") : "is-warn"}`} aria-hidden="true" />
        <strong>{tr("本地命令行", "Local terminal")}</strong>
        <span className="local-cmd-where" title={where}>{where || tr("未配对电脑", "No paired PC")}</span>
        {interactive && <>
          <button type="button" className="quiet-button local-cmd-tool"
            title={tr("换一种命令行：会结束当前终端，再开一个新的", "Switch shell: ends this terminal and opens a new one")}
            onClick={() => {
              void act("term-close").then(() => setShell((value) => value === "cmd" ? "powershell" : "cmd"));
            }}>{shell === "cmd" ? "CMD" : "PowerShell"}</button>
          <button type="button" className="quiet-button local-cmd-tool" disabled={busy}
            title={tr("结束终端和其中正在运行的程序；再按任意键会开一个新的", "Ends the terminal and what runs in it; any key opens a new one")}
            onClick={() => void act("term-close")}>{tr("结束", "End")}</button>
        </>}
        <button type="button" className="icon-button" aria-label={tr("收起命令行", "Hide the terminal")} onClick={onClose}><CloseIcon /></button>
      </div>
      {!device ? <div className="local-cmd-body local-cmd-empty">
        <p>{canPair
          ? tr("这个项目在你自己的电脑上。要在那台电脑上执行命令，先为项目配对 Windows 客户端。",
            "This project lives on your own computer. To run commands there, pair the project with the Windows Agent first.")
          : tr("按需访问的项目由浏览器页面读写文件，浏览器不能执行命令。要在本地电脑上执行命令，请用「远程计算」或带客户端的副本模式新建项目。",
            "An on-demand project is read and written by the browser page, which cannot run commands. To run commands on your own PC, create the project in Remote compute or a copy mode with the Agent.")}</p>
        <button type="button" className="quiet-button is-primary" onClick={onPair}>{canPair ? tr("去配对", "Pair a PC") : tr("打开本地工作区", "Open local workspaces")}</button>
      </div> : interactive ? <div className="local-cmd-body">
        <LocalTermScreen key={shell} owner={owner} projectId={projectId} shell={shell} mobile={mobile} onState={setAttached} />
        {!attached && <p className="local-cmd-problem" role="status">{tr("正在连接那台电脑的终端…第一次打开需要在那台电脑上点确认。",
          "Connecting to that PC's terminal… The first time, it has to be allowed on that PC.")}</p>}
        {problem && <p className="local-cmd-problem" role="alert">{problemText(problem)}</p>}
      </div> : <div className="local-cmd-body">
        <pre className="local-cmd-screen" ref={screen} aria-live="polite">
          {last && <span className="local-cmd-prompt">{(shell === "powershell" ? "PS> " : "> ") + last + "\n"}</span>}
          {device.output}
          {device.error && <span className="local-cmd-error">{device.error + "\n"}</span>}
          {device.running
            ? <span className="local-cmd-note">{tr("等待那台电脑确认或执行中…", "Awaiting approval on that PC, or running…")}</span>
            : device.exitCode != null && <span className="local-cmd-note">{tr("退出码 ", "Exit code ") + device.exitCode}</span>}
          {!online && <span className="local-cmd-note">{problemText("agent_offline")}</span>}
        </pre>
        {problem && <p className="local-cmd-problem" role="alert">{problemText(problem)}</p>}
        <form className="local-cmd-line" onSubmit={(event) => { event.preventDefault(); run(); }}>
          {remote && <button type="button" className="quiet-button" disabled={busy || device.running}
            title={tr("切换 CMD / PowerShell", "Switch between CMD and PowerShell")}
            onClick={() => setShell((value) => value === "cmd" ? "powershell" : "cmd")}>{shell === "cmd" ? "CMD" : "PS"}</button>}
          <input value={command} maxLength={2000} autoFocus={!mobile} spellCheck={false} autoCapitalize="off" autoCorrect="off"
            aria-label={tr("在本地电脑上执行的命令", "Command to run on the local PC")}
            placeholder={online ? tr("输入命令，回车在本地电脑上执行", "Type a command; Enter runs it on the local PC") : tr("电脑离线", "PC offline")}
            disabled={!online}
            onChange={(event) => setCommand(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              const list = history.current;
              if (!list.length) return;
              event.preventDefault();
              const next = event.key === "ArrowUp" ? (at.current < 0 ? list.length - 1 : Math.max(0, at.current - 1)) : at.current < 0 ? -1 : at.current + 1;
              at.current = next >= list.length ? -1 : next;
              setCommand(at.current < 0 ? "" : list[at.current]);
            }} />
          {device.running
            ? <button type="button" className="quiet-button" disabled={busy} onClick={() => void act("stop")}>{tr("停止", "Stop")}</button>
            : <button type="submit" className="quiet-button is-primary" disabled={busy || !online || !command.trim()}>{tr("执行", "Run")}</button>}
        </form>
      </div>}
    </section>
  );
}
