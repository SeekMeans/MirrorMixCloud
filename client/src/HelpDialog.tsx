import { useEffect, useRef, useState } from "react";
import { BackIcon, ChevronIcon, CloseIcon, ConsoleIcon, HelpIcon, Mark, ShieldQuestionIcon } from "./icons";
import { tr } from "./i18n";

type HelpSection = "cli" | "security" | "feedback";

/** How each AI tool is reached, and how to sign its command line in. Nothing works until one of them is ready. */
function CliContent() {
  return (
    <div className="help">
      <section className="help-topic">
        <h3>{tr("怎么接入", "How it connects")}</h3>
        <p>{tr(
          "MirrorMixCloud 只通过命令行和 AI 工具说话。桌面版开着也没关系，它不会去写桌面版的窗口，而是用自己启动的命令行接着这条会话回复——所以手机上、锁屏时、人不在电脑前都照常能用。前提是每个工具的命令行在这台电脑上装好、并且登录过。",
          "MirrorMixCloud talks to every AI tool through its command line. It never types into a desktop app's window: it resumes the conversation in a command line of its own, which is why a phone, a locked screen or being away from the computer all work the same. What it needs is each tool's command line installed on this computer and signed in.",
        )}</p>
        <p>{tr(
          "左栏里灰掉的工具，就是没找到它的命令行。登录跟着这台电脑的 Windows 账号走，登一次就一直有效，MirrorMixCloud 重启也不用重登。",
          "A tool greyed out in the left bar is one whose command line was not found. A sign-in belongs to this computer's Windows account and lasts: restarting MirrorMixCloud does not undo it.",
        )}</p>
      </section>
      <section className="help-topic">
        <h3>{tr("各个工具怎么登录", "Signing each one in")}</h3>
        <ul>
          <li>
            <strong>Claude Code</strong>{tr("：", ": ")}<code>npm install -g @anthropic-ai/claude-code</code>
            {tr(
              "，然后在终端运行 claude auth login（或先运行 claude 再输入 /login），在打开的浏览器里登录。claude auth status 看当前账号。你要是在 Claude 桌面版里登录过，MirrorMixCloud 启动的 Claude 会借用那份登录，但命令行自己登录过更稳。",
              ", then run claude auth login in a terminal (or run claude and type /login) and sign in in the browser it opens. claude auth status shows the account. If you are signed in to the Claude desktop app, the Claude that MirrorMixCloud starts borrows that sign-in, but its own is steadier.",
            )}
          </li>
          <li>
            <strong>Codex</strong>{tr("：", ": ")}<code>npm install -g @openai/codex</code>
            {tr(
              "，然后运行 codex login，在浏览器里用 ChatGPT 账号登录；用 API key 的话 $env:OPENAI_API_KEY | codex login --with-api-key。codex login status 看状态。",
              ", then run codex login and sign in with your ChatGPT account; with an API key, $env:OPENAI_API_KEY | codex login --with-api-key. codex login status shows where it stands.",
            )}
          </li>
          <li>
            <strong>Cursor</strong>{tr("：", ": ")}
            {tr(
              "装上 Cursor 的 cursor-agent 命令行，在终端运行一次 cursor-agent login 登录。MirrorMixCloud 默认在 %LOCALAPPDATA%\\cursor-agent 找它，装在别处就把 AIMISS_CURSOR_AGENT 指过去。",
              "install Cursor's cursor-agent command line and run cursor-agent login once in a terminal. MirrorMixCloud looks in %LOCALAPPDATA%\\cursor-agent; point AIMISS_CURSOR_AGENT elsewhere if it lives somewhere else.",
            )}
          </li>
          <li>
            <strong>DeepSeek Harness</strong>{tr("：", ": ")}
            {tr(
              "在 DSH 里登录一次，密钥存在 ~/.dsh/.credentials.yaml，MirrorMixCloud 每次运行时读它；也可以给 MirrorMixCloud 设环境变量 DEEPSEEK_API_KEY。",
              "sign in once in DSH. The key is kept in ~/.dsh/.credentials.yaml and read on every run; you can also set DEEPSEEK_API_KEY for MirrorMixCloud instead.",
            )}
          </li>
          <li>
            <strong>Antigravity (AGY)</strong>{tr("：", ": ")}<code>irm https://antigravity.google/cli/install.ps1 | iex</code>
            {tr(
              "，装好后在终端运行一次 agy 完成 Google 账号登录。MirrorMixCloud 默认在 PATH 或 %LOCALAPPDATA%\\agy\\bin 找它，装在别处就把 AIMISS_ANTIGRAVITY_CLI 指过去。",
              ", then run agy once in a terminal to sign in with your Google account. MirrorMixCloud looks on PATH or in %LOCALAPPDATA%\\agy\\bin; point AIMISS_ANTIGRAVITY_CLI elsewhere if it lives somewhere else.",
            )}
          </li>
        </ul>
      </section>
      <section className="help-topic">
        <h3>{tr("同一条会话两边都开着", "The same conversation on both sides")}</h3>
        <p>{tr(
          "一条会话在桌面版里也开着时，这里仍然可以接着聊，它们写的是同一份记录。两边同时发容易把记录搅乱，一次只在一边聊比较好；桌面版要重新点开这条会话，才看得到这边新加的内容。",
          "A conversation that is also open in the desktop app can still be carried on here; both write the same record. Sending from both at once muddles it, so keep to one side at a time, and reopen the conversation in the app to see what was added here.",
        )}</p>
        <p>{tr(
          "提示“正在另一个命令行里打开着”，是你自己在某个终端里跑着同一条会话（比如 claude --resume）。在那边退出，这里就能接管。",
          "If it says the conversation is open in another command line, that is one of your own terminals holding it (claude --resume, say). Leave it there and this side takes over.",
        )}</p>
      </section>
    </div>
  );
}

function SecurityContent() {
  return (
    <div className="help">
      <section className="help-topic">
        <h3>{tr("本机数据", "Local data")}</h3>
        <p>{tr(
          "MirrorMixCloud 只监听本机 127.0.0.1，正式环境默认端口为 3789，开发环境为 4789。可在 mirrormix.config.json 中修改。它不调用模型 API，会读取和写入本机 AI 工具的会话记录，并通过这些工具的命令行接着会话回复。",
          "MirrorMixCloud listens on 127.0.0.1 only. The default port is 3789 for production and 4789 for development. You can change these in mirrormix.config.json. It does not call model APIs. It reads and writes local AI tool session records and carries conversations on through those tools' own command lines.",
        )}</p>
      </section>
      <section className="help-topic">
        <h3>{tr("外网访问", "Remote access")}</h3>
        <p>{tr(
          "外网访问会让你通过隧道或反向代理连接本机。MirrorMixCloud 可以向 AI 应用发送内容，也可以在项目文件夹中打开终端，因此暴露到公网相当于把这台电脑的操作权限交给访问者。",
          "Remote access connects to this computer through a tunnel or reverse proxy. MirrorMixCloud can send content to AI apps and open terminals in project folders, so exposing it publicly can give visitors control over actions on this computer.",
        )}</p>
        <ul>
          <li>{tr("只通过可信网络或额外的访问控制开放。", "Use a trusted network or add an access control gate.")}</li>
          <li>{tr("外部连接使用 HTTPS，并保留登录保护。", "Use HTTPS for outside connections and keep login protection enabled.")}</li>
          <li>{tr("不要把隧道的原始端口直接暴露到公网。", "Do not expose the raw tunnel port directly to the public internet.")}</li>
        </ul>
      </section>
    </div>
  );
}

function FeedbackContent() {
  return (
    <div className="help">
      <section className="help-topic">
        <h3>{tr("提交问题", "Report an issue")}</h3>
        <p>{tr("请通过 GitHub 提交问题反馈。描述问题时，附上 MirrorMixCloud 版本、系统版本、复现步骤和预期结果，有助于尽快定位。", "Please submit feedback on GitHub. Include the MirrorMixCloud version, operating system, steps to reproduce, and expected result so the issue can be investigated.")}</p>
        <p><a href="https://github.com/SeekMeans/MirrorMixCloud/issues" target="_blank" rel="noreferrer">{tr("打开 GitHub 问题反馈", "Open GitHub issue tracker")}</a></p>
        <p>{tr("分享日志或截图前，请先移除密码、连接口令和其他隐私信息。", "Remove passwords, connection tokens, and other private information before sharing logs or screenshots.")}</p>
      </section>
    </div>
  );
}

export function HelpDialog({ variant = "dialog", onClose }: { variant?: "dialog" | "page"; onClose: () => void }) {
  const [section, setSection] = useState<HelpSection | null>(variant === "page" ? null : "cli");
  const closeButton = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const page = variant === "page";
  const title =
    section === "feedback" ? tr("问题反馈", "Problem feedback") : section === "security" ? tr("安全说明", "Security information") : tr("命令行登录", "Command-line sign-in");

  useEffect(() => {
    if (page) return;
    closeButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page]);

  if (page) {
    return (
      <section className={section ? "settings-page is-sub" : "settings-page"} aria-labelledby="help-title">
        <header className={`settings-head${section ? " settings-subhead" : ""}`}>
          {section && <button type="button" className="icon-button settings-back" aria-label={tr("返回帮助", "Back to help")} onClick={() => setSection(null)}><BackIcon /></button>}
          <div><h2 id="help-title">{section ? title : tr("帮助与产品支持", "Help and product support")}</h2></div>
          {!section && <button type="button" className="quiet-button" onClick={onClose}>{tr("返回", "Back")}</button>}
        </header>
        {!section ? (
          <div className="settings-body">
            <button type="button" className="pref-row" onClick={() => setSection("cli")}><span className="pref-icon"><ConsoleIcon /></span><span className="pref-title">{tr("命令行登录", "Command-line sign-in")}</span><span className="pref-caret"><ChevronIcon /></span></button>
            <button type="button" className="pref-row" onClick={() => setSection("security")}><span className="pref-icon"><ShieldQuestionIcon /></span><span className="pref-title">{tr("安全说明", "Security information")}</span><span className="pref-caret"><ChevronIcon /></span></button>
            <button type="button" className="pref-row" onClick={() => setSection("feedback")}><span className="pref-icon"><HelpIcon /></span><span className="pref-title">{tr("问题反馈", "Problem feedback")}</span><span className="pref-caret"><ChevronIcon /></span></button>
          </div>
        ) : <div className="settings-body"><HelpSectionContent section={section} /></div>}
      </section>
    );
  }

  const navItem = (key: HelpSection, Icon: typeof ShieldQuestionIcon, label: string) => (
    <button type="button" className={section === key ? "settings-tab active" : "settings-tab"} aria-current={section === key ? "page" : undefined} onClick={() => setSection(key)}>
      <Icon />{label}
    </button>
  );

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="settings" role="dialog" aria-modal="true" aria-labelledby="help-title">
        <nav className="settings-nav" aria-label={tr("帮助菜单", "Help menu")}>
          <div className="brand"><Mark /><span>MirrorMixCloud</span></div>
          {navItem("cli", ConsoleIcon, tr("命令行登录", "Command-line sign-in"))}
          {navItem("security", ShieldQuestionIcon, tr("安全说明", "Security information"))}
          {navItem("feedback", HelpIcon, tr("问题反馈", "Problem feedback"))}
        </nav>
        <div className="settings-main">
          <header className="settings-head">
            <div><h2 id="help-title">{title}</h2></div>
            <button type="button" className="icon-button" ref={closeButton} onClick={onClose} aria-label={tr("关闭", "Close")}><CloseIcon /></button>
          </header>
          <div className="settings-body"><HelpSectionContent section={section ?? "cli"} /></div>
        </div>
      </section>
    </div>
  );
}

function HelpSectionContent({ section }: { section: HelpSection }) {
  if (section === "cli") return <CliContent />;
  return section === "security" ? <SecurityContent /> : <FeedbackContent />;
}
