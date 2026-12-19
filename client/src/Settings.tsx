import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { tr, uiLocale, useLanguage, type UiLanguage } from "./i18n";
import { ALL_TOOLS, type Catalog, type ToolId, type ToolPrefs, type ToolQuota } from "./api";
import { WorkflowSettings } from "./WorkflowSettings";
import type { LocalProject } from "../../src/shared/local";
import { LocalWorkspaces } from "./LocalWorkspaces";
import {
  BackIcon,
  ChevronIcon,
  CloseIcon,
  ComputerIcon,
  ContrastIcon,
  GlobeIcon,
  LeaveIcon,
  Mark,
  FlowIcon,
  FolderIcon,
  PuzzleIcon,
  RefreshIcon,
  ShieldIcon,
  SlidersIcon,
  Spinner,
  StoreIcon,
  WeChatIcon,
} from "./icons";
import { RemotePanel } from "./Remote";
import { MyWechatRow, MyWechatSetting } from "./MyWechat";
import { ConfirmDialog } from "./ConfirmDialog";
import { ToolIcon } from "./ToolIcon";
import { timeUntil, toolName } from "./text";
import { PLUGINS, PluginMarket, type PluginId } from "./Plugins";
import { THEME_LABEL, useTheme, type Theme } from "./theme";
import { WORKFLOWS_SHOWN } from "./features";
import { deskName, isMember } from "./role";

/**
 * A tool's limit inside its card: the window (usually 5小时), how much of it is used, and how long until it resets.
 * Ticks on its own, so the countdown moves while the page stays open.
 */
/** One window of a tool's limit: how much is used, when it comes back, and a bar. */
function QuotaRow({ quota }: { quota: ToolQuota }) {
  const [now, setNow] = useState(() => Date.now());
  const resetsAt = quota.resetsAt ?? null;
  useEffect(() => {
    if (resetsAt == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [resetsAt]);
  const windowName = quota.label.replace(/\s*(\d+%|已满)$/, "") || "5小时";
  const percent = quota.percent == null ? null : Math.max(0, Math.min(100, Math.round(quota.percent)));
  const reset =
    resetsAt != null && resetsAt > now
      ? tr(`${timeUntil(resetsAt, now)}后重置`, `Resets in ${timeUntil(resetsAt, now)}`)
      : quota.resetLabel || tr("重置时间未知", "Reset time not known");
  return (
    <div className={`card-quota is-${quota.level ?? "ok"}`} title={quota.title}>
      <div className="card-quota-line">
        {/* The window and when it comes back read as one label, so the card needs no separate reset row. */}
        <span className="card-quota-head">
          <span className="card-quota-name">{tr(`${windowName}限额`, `${windowName.replace("5小时", "5h").replace("本周", "Weekly").replace("本月", "Monthly")} limit`)}</span>
          <span className="card-quota-sep" aria-hidden="true">/</span>
          <span className="card-quota-reset">{reset}</span>
        </span>
        <span className="card-quota-value">{percent == null ? (quota.level === "full" ? tr("已满", "Full") : tr("暂无数据", "Not known yet")) : tr(`已用 ${percent}%`, `${percent}% used`)}</span>
      </div>
      {percent != null && (
        <span className="card-quota-bar" aria-hidden="true">
          <span style={{ width: `${percent}%` }} />
        </span>
      )}
    </div>
  );
}

/**
 * A tool's limit in its settings card: the 5-hour window, and under it the wider window the same plan counts
 * (Claude's and Codex's weekly), written the same way.
 */
export function CardQuota({ quota }: { quota: ToolQuota | null | undefined }) {
  if (!quota) {
    return (
      <div className="card-quota is-empty">
        <span className="card-quota-name">{tr("5小时限额", "5h limit")}</span>
        <span className="card-quota-reset">{tr("暂无数据", "Not known yet")}</span>
      </div>
    );
  }
  const windowName = quota.label.replace(/\s*(\d+%|已满)$/, "") || "5小时";
  // Some tools have no limit to read and name the current model instead (Cursor: "Grok 4.7").
  if (quota.percent == null && !/^(5小时|本周|本月)/.test(windowName)) {
    return (
      <div className="card-quota is-empty" title={quota.title}>
        <span className="card-quota-name">{tr("当前模型", "Current model")}</span>
        <span className="card-quota-value">{quota.label}</span>
      </div>
    );
  }
  return (
    <>
      <QuotaRow quota={quota} />
      {quota.weekly && <QuotaRow quota={quota.weekly} />}
    </>
  );
}

export type Section = "general" | "tools" | "remote" | "models" | "market" | "wechat" | "local";

const HEADINGS = (): Record<Section, { title: string; lead: string }> => ({
  general: {
    title: tr("通用设置", "General settings"),
    lead: "",
  },
  tools: { title: tr("AI 工具", "AI tools"), lead: "" },
  remote: { title: tr("外网访问", "Remote access"), lead: "" },
  // Kept as "models" (other pages open it by that key): the workflow root and 模型管理 together.
  models: { title: tr("工作流", "Workflows"), lead: "" },
  market: { title: tr("插件市场", "Plugin market"), lead: tr("把需要的插件添加到“我的插件”，从左下角的菜单打开使用。", "Add the plugins you need to My plugins, then open them from the menu at the bottom left.") },
  wechat: { title: tr("绑定微信", "Bind WeChat"), lead: "" },
  local: { title: tr("本地工作区", "Local workspaces"), lead: "" },
});

/** On a phone, settings open as a menu; each entry is a page of its own. */
export type MenuPage = "tools" | "appearance" | "remote" | "models" | "market" | "local";

const PAGES = (): Record<MenuPage, { title: string; lead: string; Icon: () => ReactNode }> => {
  const headings = HEADINGS();
  return {
    tools: { title: tr("AI 工具", "AI tools"), lead: "", Icon: SlidersIcon },
    appearance: {
      title: tr("外观", "Appearance"),
      lead: tr("选择浅色或深色。只影响这个浏览器，手机和电脑可以各选各的。", "Choose light or dark. It only affects this browser, so a phone and a computer can each have their own."),
      Icon: ContrastIcon,
    },
    remote: { title: tr("外网访问", "Remote access"), lead: "", Icon: GlobeIcon },
    local: { ...headings.local, Icon: FolderIcon },
    models: { title: headings.models.title, lead: headings.models.lead, Icon: () => <FlowIcon /> },
    market: { title: headings.market.title, lead: tr("把需要的插件添加到“我的插件”，在底部的“插件”页打开使用。", "Add the plugins you need to My plugins, then open them from the Plugins tab at the bottom."), Icon: StoreIcon },
  };
};

const MENU_PAGES: MenuPage[] = ["tools", "appearance", "remote", "models", "market", "local"];

/** Each language is named in its own words, so it can be found whichever language the page is in. */
const LANGUAGES: { id: UiLanguage; label: string }[] = [
  { id: "zh-CN", label: "中文" },
  { id: "en", label: "English" },
];

export function SettingsDialog({
  variant = "dialog",
  host = "",
  onLogout,
  onPlugins,
  onAdmin,
  pluginCount = null,
  prefs,
  quotas,
  checking,
  checkedAt,
  error,
  installed,
  pluginBusy,
  onPlugin,
  startAt,
  localProjectId,
  onStartLocalProject,
  onToggle,
  onLanguageChange,
  onRestoreDefaults,
  onCheck,
  onClose,
}: {
  /** `page` is the phone's settings tab: a menu of sections instead of a dialog with a side list. */
  variant?: "dialog" | "page";
  /** This computer's name and the way out, which a phone has nowhere else to put. */
  host?: string;
  onLogout?: () => void;
  /** Phone: opens one added plugin, listed as a row of 设置 there. */
  onPlugins?: (id: PluginId) => void;
  /** Phone: opens 管理员 (Dashboard 和 用户管理), which has no left bar to be reached from here. */
  onAdmin?: () => void;
  /** How many plugins are added, shown on that row; null while unknown. */
  pluginCount?: number | null;
  prefs: ToolPrefs | null;
  /** Each tool's current limit, as the sidebar shows it; absent while unknown. */
  quotas?: Catalog["quotas"];
  checking: boolean;
  checkedAt: Date | null;
  error: string;
  /** Plugins added to 我的插件; null while they are read. */
  installed: string[] | null;
  pluginBusy: boolean;
  onPlugin: (id: PluginId, add: boolean) => void;
  /** Opened straight at this section (a computer) or page (a phone), e.g. the plugin market from 我的插件. */
  startAt?: Section | MenuPage;
  localProjectId?: string;
  onStartLocalProject?: (project: LocalProject) => void;
  onToggle: (tool: ToolId, shown: boolean) => void;
  onLanguageChange: (language: "zh-CN" | "en") => void;
  /** Clears remote access on this computer and the saved language. Appearance is reset here, in this browser. */
  onRestoreDefaults?: () => Promise<void>;
  onCheck: () => void;
  onClose: () => void;
}) {
  const language = useLanguage();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [theme, setTheme] = useTheme();
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  /** The restore-defaults confirmation is open. */
  const [confirmRestore, setConfirmRestore] = useState(false);
  const member = isMember();
  const [section, setSection] = useState<Section>(startAt && ["tools", "remote", "models", "market", "local"].includes(startAt) ? startAt as Section : "general");
  const activeSection = member && section !== "local" ? "wechat" : section;
  const page = variant === "page";

  // A phone page opened from the menu is a history entry, so the back gesture returns to the menu.
  const [sub, setSub] = useState<MenuPage | null>(page && (!member || startAt === "local") && startAt && MENU_PAGES.includes(startAt as MenuPage) ? (startAt as MenuPage) : null);
  const subEntry = useRef(false);
  const openSub = useCallback((next: MenuPage) => {
    setSub(next);
    if (subEntry.current) return;
    try {
      window.history.pushState({ mirrormix: "settings" }, "");
      subEntry.current = true;
    } catch {
      /* no history in this frame: the back button still works */
    }
  }, []);
  const closeSub = useCallback(() => {
    if (subEntry.current) window.history.back();
    else setSub(null);
  }, []);
  useEffect(() => {
    if (!page) return;
    const onPop = () => {
      if (!subEntry.current) return;
      subEntry.current = false;
      setSub(null);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      // Leaving settings by the tab bar takes the page's history entry with it.
      if (subEntry.current) {
        subEntry.current = false;
        window.history.back();
      }
    };
  }, [page]);

  // Focus the close button once on open; on every render it would pull focus out of a field being typed in.
  useEffect(() => {
    if (!page) closeButton.current?.focus();
  }, [page]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (page) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page]);

  const tools = (
    <>
      <div className="setting is-stacked">
        {!page && (
          <div className="setting-label">
            <h3>{tr("AI 工具", "AI tools")}</h3>
          </div>
        )}
        <ul className="tool-cards">
          {/* The tools that are on come first, the ones turned off after them; each keeps its usual order. */}
          {(prefs ? [...ALL_TOOLS].sort((a, b) => Number(!prefs.tools.includes(a)) - Number(!prefs.tools.includes(b))) : ALL_TOOLS).map((tool) => {
            const shown = prefs ? prefs.tools.includes(tool) : true;
            const running = prefs?.status[tool].running;
            return (
              <li key={tool} className={shown ? "tool-card is-shown" : "tool-card"}>
                <div className="tool-card-head">
                  <div className="tool-text">
                    <strong>{toolName[tool]}</strong>
                    {/* MirrorMixCloud only talks through the command line, so whether it found one is the
                        tool's whole state: it reads as part of the name instead of a line of its own. */}
                    {prefs ? (
                      <span className={running ? "link-state on" : "link-state"}>
                        <span className="dot" />
                        {running ? tr("命令行已就绪", "Command line ready") : tr("没找到命令行", "Command line not found")}
                      </span>
                    ) : (
                      <span className="link-state">
                        <Spinner />
                        {tr("检测中", "Checking")}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={shown}
                    aria-label={tr(`显示 ${toolName[tool]}`, `Show ${toolName[tool]}`)}
                    className="switch"
                    disabled={!prefs}
                    onClick={() => onToggle(tool, !shown)}
                  >
                    <span />
                  </button>
                </div>
                <CardQuota quota={quotas?.[tool]} />
              </li>
            );
          })}
        </ul>
      </div>

      <div className="setting is-inline-control">
        <div className="setting-label">
          <h3>{tr("连通性检测", "Connection check")}</h3>
          <p>
            {tr("每 5 秒自动检测一次各工具的客户端是否开启。", "Checks every 5 seconds whether each tool's app is open.")}
            {checkedAt &&
              tr(
                ` 上次检测 ${checkedAt.toLocaleTimeString(uiLocale(), { hour12: false })}。`,
                ` Last checked ${checkedAt.toLocaleTimeString(uiLocale(), { hour12: false })}.`,
              )}
          </p>
        </div>
        <div className="setting-control">
          <button type="button" className="quiet-button" disabled={checking} onClick={onCheck}>
            {checking && <Spinner />}
            {checking ? tr("正在检测", "Checking") : tr("重新检测", "Check again")}
          </button>
        </div>
      </div>
    </>
  );

  /** Opens the in-page confirmation; the restore itself runs from there. */
  const restoreDefaults = () => {
    setRestoreError("");
    setConfirmRestore(true);
  };

  const doRestore = async () => {
    setRestoring(true);
    setRestoreError("");
    try {
      await onRestoreDefaults?.();
      setTheme("system");
      setConfirmRestore(false);
    } catch {
      setRestoreError(tr("没有恢复成默认，请再试一次。", "Could not restore the defaults. Please try again."));
    } finally {
      setRestoring(false);
    }
  };

  const restoreDialog = confirmRestore && (
    <ConfirmDialog
      title={tr("恢复默认设置？", "Restore the defaults?")}
      confirmLabel={tr("恢复默认", "Restore defaults")}
      busyLabel={tr("正在恢复", "Restoring")}
      danger
      busy={restoring}
      error={restoreError}
      onConfirm={() => void doRestore()}
      onCancel={() => {
        setConfirmRestore(false);
        setRestoreError("");
      }}
    >
      <p>{tr("外网访问开着的话会立即断开，从外网打开这台电脑要重新设置。", "If remote access is on, it disconnects at once; reaching this computer from outside has to be set up again.")}</p>
      <dl className="confirm-list">
        <dt>{tr("会清掉", "Cleared")}</dt>
        <dd>{tr("外网访问：绑定的地址、连接口令、访问密码和申请记录", "Remote access: the bound address, connection token, access password and applications")}</dd>
        <dd>{tr("语言改回跟随浏览器，外观改回跟随系统", "Language follows the browser again, appearance follows the system")}</dd>
        <dt>{tr("保持不变", "Kept")}</dt>
        <dd>{tr("已选择的 AI 工具和插件", "The AI tools and plugins you chose")}</dd>
      </dl>
      <p className="confirm-hint">{tr("连接口令清掉后，要从申请记录或管理员那里重新拿到才能绑定。", "Once the connection token is cleared, you need it again (from your records or the administrator) to bind.")}</p>
    </ConfirmDialog>
  );

  const languageLabel = tr("语言", "Language");
  /** The language buttons; `on` is the selected class of the container they sit in. */
  const languageButtons = (on: string) =>
    LANGUAGES.map(({ id, label }) => (
      <button key={id} type="button" role="radio" lang={id} aria-checked={language === id} className={language === id ? on : ""} onClick={() => onLanguageChange(id)}>
        {label}
      </button>
    ));

  const appearance = (
    <>
    <div className="setting">
      <div className="setting-label">
        <h3>{languageLabel}</h3>
      </div>
      <div className="setting-control">
        <div className="theme-choice" role="radiogroup" aria-label={languageLabel}>
          {languageButtons("active")}
        </div>
      </div>
    </div>
    <div className="setting">
      <div className="setting-label">
        <h3>{tr("外观", "Appearance")}</h3>
      </div>
      <div className="setting-control">
        <div className="theme-choice" role="radiogroup" aria-label={tr("外观", "Appearance")}>
          {(["system", "light", "dark"] as Theme[]).map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={theme === option}
              className={theme === option ? "active" : ""}
              onClick={() => setTheme(option)}
            >
              {THEME_LABEL()[option]}
            </button>
          ))}
        </div>
      </div>
    </div>
    {/* It clears this PC's remote access: the owner's to do, not a user's. */}
    {!isMember() && <div className="setting is-inline-control">
      <div className="setting-label">
        <h3>{tr("恢复默认", "Restore defaults")}</h3>
        <p>{tr("清掉这台电脑上保存的外网访问配置，语言改回跟随浏览器，外观改回跟随系统。", "Clears the remote access saved on this computer. Language follows the browser again, and appearance follows the system.")}</p>
      </div>
      <div className="setting-control">
        <button type="button" className="quiet-button" disabled={restoring} onClick={restoreDefaults}>
          {restoring && <Spinner />}
          {restoring ? tr("正在恢复", "Restoring") : tr("恢复默认", "Restore defaults")}
        </button>
      </div>
    </div>}
    </>
  );

  const remote = (
    <div className="setting is-stacked">
      <RemotePanel />
    </div>
  );

  const market = <PluginMarket installed={installed} busy={pluginBusy} onChange={onPlugin} />;

  if (page) {
    /** What each menu entry says about its page before it is opened. */
    const summary: Record<MenuPage, string> = {
      tools: prefs
        ? prefs.tools.length
          ? tr(`显示 ${prefs.tools.map((tool) => toolName[tool]).join("、")}`, `Shows ${prefs.tools.map((tool) => toolName[tool]).join(", ")}`)
          : tr("没有显示任何工具", "No tools shown")
        : tr("正在读取", "Loading"),
      appearance: THEME_LABEL()[theme],
      remote: tr("从手机或别的电脑打开", "Open from a phone or another computer"),
      local: tr("文件夹与同步", "Folders and sync"),
      models: tr("根目录和模型管理", "Root folder and models"),
      market: installed ? tr(`已添加 ${installed.length} / ${PLUGINS.length} 个插件`, `${installed.length} of ${PLUGINS.length} plugins added`) : tr("正在读取", "Loading"),
    };

    const online = prefs ? prefs.tools.filter((tool) => prefs.status[tool]?.running).length : 0;

    if (sub) {
      const info = PAGES()[sub];
      return (
        <section className={`settings-page is-sub${sub === "models" ? " is-flows" : ""}`} aria-labelledby="settings-title">
          <header className="settings-head settings-subhead">
            <button type="button" className="icon-button settings-back" aria-label={tr("返回设置", "Back to settings")} onClick={closeSub}>
              <BackIcon />
            </button>
            <div>
              <h2 id="settings-title">{info.title}</h2>
              {/* The market's cards say what each plugin does; a line above them adds nothing. */}
              {sub !== "market" && info.lead && <p>{info.lead}</p>}
            </div>
          </header>
          <div className="settings-body">
            {error && sub === "tools" && <p className="banner is-warning">{error}</p>}
            {sub === "local" ? <LocalWorkspaces projectId={localProjectId} onStartSession={onStartLocalProject} /> : sub === "tools"
              ? tools
              : sub === "appearance"
                ? appearance
                : sub === "remote"
                  ? remote
                  : sub === "market"
                    ? market
                    : sub === "models"
                      ? <WorkflowSettings />
                      : null}
          </div>
        </section>
      );
    }

    return (
      <section className="settings-page" aria-labelledby="settings-title">
        <header className="settings-head">
          <div>
            <h2 id="settings-title">{tr("设置", "Settings")}</h2>
          </div>
        </header>
        <div className="settings-body">
          {error && <p className="banner is-warning">{error}</p>}
          {restoreDialog}

          {/* This computer first: what the phone is driving, whether its AI tools are up, and the way out. */}
          <section className="me-card" aria-label={tr("这台电脑", "This computer")}>
            <span className="me-card-icon">
              <ComputerIcon />
            </span>
            <span className="me-card-text">
              <strong title={host && host !== deskName(host) ? tr(`这台计算机：${host}`, `This computer: ${host}`) : undefined}>
                {deskName(host) || tr("正在读取计算机名", "Reading the computer's name")}
              </strong>
              <span className={online ? "me-card-state is-on" : "me-card-state"}>
                {prefs
                  ? online
                    ? tr(`${online} 个 AI 工具可用`, `${online} AI ${online === 1 ? "tool" : "tools"} ready`)
                    : tr("没有可用的 AI 工具", "No AI tools ready")
                  : tr("正在检测", "Checking")}
              </span>
            </span>
            {onLogout && (
              <button type="button" className="me-card-leave" onClick={onLogout}>
                {tr("退出登录", "Sign out")}
              </button>
            )}
          </section>

          <div className="pref-group">
            {/* Three choices fit in the row: switched here, no page to open. */}
            <div className="pref-row is-static">
              <span className="pref-icon"><ContrastIcon /></span>
              <span className="pref-title">{tr("外观", "Appearance")}</span>
              <span className="pref-segment" role="radiogroup" aria-label={tr("外观", "Appearance")}>
                {(["system", "light", "dark"] as Theme[]).map((option) => (
                  <button key={option} type="button" role="radio" aria-checked={theme === option} className={theme === option ? "is-on" : ""} onClick={() => setTheme(option)}>
                    {THEME_LABEL()[option]}
                  </button>
                ))}
              </span>
            </div>
            {isMember() && <MyWechatRow />}
            <button type="button" className="pref-row" onClick={() => openSub("local")}>
              <span className="pref-icon"><FolderIcon /></span>
              <span className="pref-title">{PAGES().local.title}</span>
              <span className="pref-value">{summary.local}</span>
              <span className="pref-caret"><ChevronIcon /></span>
            </button>
            {/* The language sits under 外观 and is switched the same way, in the row itself. It is saved on this PC,
                so a user of 用户管理 does not get to change it; their browser decides. */}
            {!isMember() && (
            <div className="pref-row is-static">
              <span className="pref-icon"><SlidersIcon /></span>
              <span className="pref-title">{languageLabel}</span>
              <span className="pref-segment" role="radiogroup" aria-label={languageLabel}>
                {languageButtons("is-on")}
              </span>
            </div>
            )}
            {/* AI tools and remote access sit under the language row on a phone. Which tools are shown is this PC's
                own choice too, so it is not offered to a user of 用户管理 either. */}
            {!isMember() && (
            <button type="button" className="pref-row" onClick={() => openSub("tools")}>
              <span className="pref-icon"><ComputerIcon /></span>
              <span className="pref-title">{tr("AI 工具", "AI tools")}</span>
              <span className="pref-marks" aria-label={summary.tools}>
                {(prefs?.tools ?? []).map((tool) => (
                  <span key={tool} className={prefs?.status[tool]?.running ? "pref-mark" : "pref-mark is-off"} data-tool={tool} title={toolName[tool]}>
                    <ToolIcon tool={tool} size={18} />
                  </span>
                ))}
              </span>
              <span className="pref-caret">
                <ChevronIcon />
              </span>
            </button>
            )}
            {!isMember() && (
              <button type="button" className="pref-row" onClick={() => openSub("remote")}>
                <span className="pref-icon"><GlobeIcon /></span>
                <span className="pref-title">{PAGES().remote.title}</span>
                <span className="pref-value">{summary.remote}</span>
                <span className="pref-caret"><ChevronIcon /></span>
              </button>
            )}
            {!isMember() && (
              <button type="button" className="pref-row" disabled={restoring} onClick={restoreDefaults}>
                <span className="pref-icon"><RefreshIcon /></span>
                <span className="pref-title">{tr("恢复默认", "Restore defaults")}</span>
                <span className="pref-value">{restoring ? tr("正在恢复", "Restoring") : ""}</span>
              </button>
            )}
          </div>

          {/* Each added plugin is a row of its own, opened straight from here; the market adds more. */}
          {onPlugins && !isMember() && (
            <div className="pref-group">
              {PLUGINS.filter((plugin) => installed?.includes(plugin.id)).map(({ id, name, Icon }) => (
                <button key={id} type="button" className="pref-row" onClick={() => onPlugins(id)}>
                  <span className="pref-icon">
                    <Icon />
                  </span>
                  <span className="pref-title">{name}</span>
                  <span className="pref-value" />
                  <span className="pref-caret">
                    <ChevronIcon />
                  </span>
                </button>
              ))}
              <button type="button" className="pref-row" onClick={() => openSub("market")}>
                <span className="pref-icon">
                  <StoreIcon />
                </span>
                <span className="pref-title">{tr("插件市场", "Plugin market")}</span>
                <span className="pref-value">{pluginCount == null ? "" : tr(`已添加 ${pluginCount} 个`, `${pluginCount} added`)}</span>
                <span className="pref-caret">
                  <ChevronIcon />
                </span>
              </button>
            </div>
          )}

          {/* 管理员 opens as a page of its own: on a phone there is no left bar to put it in. */}
          {((WORKFLOWS_SHOWN && !isMember()) || onAdmin) && (
            <div className="pref-group">
              {(isMember() || !WORKFLOWS_SHOWN ? [] : ["models"] as MenuPage[]).map((key) => {
                const { title, Icon } = PAGES()[key];
                return (
                  <button key={key} type="button" className="pref-row" onClick={() => openSub(key)}>
                    <span className="pref-icon">
                      <Icon />
                    </span>
                    <span className="pref-title">{title}</span>
                    <span className="pref-value" />
                    <span className="pref-caret">
                      <ChevronIcon />
                    </span>
                  </button>
                );
              })}
              {onAdmin && (
                <button type="button" className="pref-row" onClick={onAdmin}>
                  <span className="pref-icon">
                    <ShieldIcon />
                  </span>
                  <span className="pref-title">{tr("管理员", "Admin")}</span>
                  <span className="pref-value" />
                  <span className="pref-caret">
                    <ChevronIcon />
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    );
  }

  const body = (
    <div className="settings-body">
      {activeSection === "local" ? (
        <LocalWorkspaces projectId={localProjectId} onStartSession={onStartLocalProject} />
      ) : activeSection === "wechat" ? (
        <MyWechatSetting />
      ) : activeSection === "tools" ? (
        <>
          {error && <p className="banner is-warning">{error}</p>}
          {tools}
        </>
      ) : activeSection === "remote" ? (
        remote
      ) : activeSection === "models" && WORKFLOWS_SHOWN ? (
        <WorkflowSettings />
      ) : activeSection === "market" ? (
        market
      ) : (
        appearance
      )}
    </div>
  );

  const tab = (key: Section, Icon: () => ReactNode, label: string) => (
    <button
      type="button"
      className={activeSection === key ? "settings-tab active" : "settings-tab"}
      aria-current={activeSection === key ? "page" : undefined}
      onClick={() => setSection(key)}
    >
      <Icon />
      {label}
    </button>
  );

  const marketOnly = activeSection === "market";

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {restoreDialog}
      <section className={marketOnly ? "settings is-market" : "settings"} role="dialog" aria-modal="true" aria-labelledby="settings-title">
        {!marketOnly && (
          <nav className="settings-nav" aria-label={tr("设置分类", "Settings sections")}>
            <div className="brand">
              <Mark />
              <span>MirrorMixCloud</span>
            </div>
            {member ? tab("wechat", () => <WeChatIcon />, HEADINGS().wechat.title) : (
              <>
                {tab("general", SlidersIcon, tr("通用设置", "General"))}
                {tab("tools", ComputerIcon, tr("AI 工具", "AI tools"))}
                {tab("remote", GlobeIcon, tr("外网访问", "Remote access"))}
                {WORKFLOWS_SHOWN && tab("models", () => <FlowIcon />, tr("工作流", "Workflows"))}
              </>
            )}
            {tab("local", FolderIcon, HEADINGS().local.title)}
          </nav>
        )}

        <div className="settings-main">
          <header className="settings-head">
            <div>
              <h2 id="settings-title">{HEADINGS()[activeSection].title}</h2>
              {HEADINGS()[activeSection].lead && <p>{HEADINGS()[activeSection].lead}</p>}
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label={marketOnly ? tr("关闭插件市场", "Close plugin market") : tr("关闭设置", "Close settings")}
              ref={closeButton}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </header>
          {body}
        </div>
      </section>
    </div>
  );
}
