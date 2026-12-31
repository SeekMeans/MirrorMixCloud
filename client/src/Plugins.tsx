import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Catalog, ScheduleJob, ToolId, ToolPrefs } from "./api";
import { CommandTasks } from "./CommandTasks";
import { GitManager } from "./GitManager";
import { BackIcon, ChevronIcon, ClockIcon, CloseIcon, ConsoleIcon, GitIcon, PuzzleIcon, ServerIcon, ServicesIcon, SkillIcon, StoreIcon } from "./icons";
import { ServiceManager } from "./ServiceManager";
import { SkillManager } from "./SkillManager";
import { SshPlugin } from "./SshPlugin";
import { jobStatus, oneLine, toolName } from "./text";

import { tr } from "./i18n";
export type PluginId = "commands" | "services" | "schedules" | "ssh" | "git" | "skills";

const LAST_PLUGIN = "mirrormix.plugin";

/** What a plugin needs from the page around it. */
export interface PluginContext {
  jobs: ScheduleJob[];
  placeOf: (job: ScheduleJob) => string;
  /** Laid out for a phone. */
  mobile?: boolean;
  /** Phone: the right end of the bar with the plugin's name, where it may put its main button. */
  headerSlot?: HTMLElement | null;
  catalog?: Catalog | null;
  prefs?: ToolPrefs | null;
  onOpenSession?: (tool: ToolId, id: string) => void;
}

interface PluginInfo {
  id: PluginId;
  name: string;
  /** One line on the market card and in the plugin's header. */
  lead: string;
  Icon: () => ReactNode;
  render: (context: PluginContext) => ReactNode;
  /** Needs the room of a whole window (terminals): the dialog grows and the page has no padding. */
  wide?: boolean;
}

/** Scheduled tasks Claude and Codex created, read from their own files. */
function JobList({ jobs, placeOf }: PluginContext) {
  if (jobs.length === 0) return <p className="blank">{tr("Claude 和 Codex 都还没有定时任务。在它们各自的界面里创建后，会列在这里。", "Neither Claude nor Codex has scheduled tasks yet. Once you create them in their own apps, they are listed here.")}</p>;
  return (
    <>
      {jobs.map((job) => (
        <details className="job" key={`${job.tool}:${job.id}`}>
          <summary className="job-summary">
            <span className="job-head">
              <strong title={job.name}>{job.name}</strong>
              <span className="job-indicators">
                <span className={job.status.toUpperCase() === "ACTIVE" ? "job-state on" : "job-state"}>{jobStatus(job.status)}</span>
                <span className="job-chevron" aria-hidden="true">
                  <ChevronIcon />
                </span>
              </span>
            </span>
            <span className="job-meta">
              {toolName[job.tool]}{tr("，", ", ")}{job.cadence || tr("没有排期", "No schedule")}
            </span>
            <span className="job-toggle">
              <span className="job-expand">{tr("展开详情", "Show details")}</span>
              <span className="job-collapse">{tr("收起详情", "Hide details")}</span>
            </span>
          </summary>
          <div className="job-details">
            <h3>{tr("任务内容", "Task")}</h3>
            <p className="job-prompt">{job.prompt.trim() ? job.prompt : tr("没有任务说明", "No description")}</p>
            {job.location && (
              <>
                <h3>{tr("运行位置", "Runs in")}</h3>
                <p className="job-location" title={job.location}>
                  {placeOf(job)}
                </p>
              </>
            )}
          </div>
        </details>
      ))}
    </>
  );
}

/** Everything the plugin market offers. */
export const PLUGINS: PluginInfo[] = [
  {
    id: "commands",
    get name() {
      return tr("命令任务", "Command tasks");
    },
    get lead() {
      return tr("在指定目录里执行命令：一次性的跑完就结束，持续运行的（如 npm run dev）会显示进程号和状态。", "Run commands in a folder: one-off ones end when done; long-running ones (like npm run dev) show their process ID and state.");
    },
    Icon: ConsoleIcon,
    render: () => <CommandTasks />,
  },
  {
    id: "services",
    get name() {
      return tr("服务管理", "Service manager");
    },
    get lead() {
      return tr("一键启停常驻的服务（如 npm run dev），看它们的状态、端口和运行时长。服务独立运行，退出 MirrorMixCloud 也不会停。", "Start and stop the programs you keep running (like npm run dev) and see their state, ports and uptime. They run on their own and keep running after MirrorMixCloud quits.");
    },
    Icon: ServicesIcon,
    render: (context) => <ServiceManager headerSlot={context.mobile ? context.headerSlot : null} />,
  },
  {
    id: "schedules",
    get name() {
      return tr("定时任务", "Scheduled tasks");
    },
    get lead() {
      return tr("Claude 和 Codex 里创建的定时任务会列在这里。", "Scheduled tasks created in Claude and Codex are listed here.");
    },
    Icon: ClockIcon,
    render: (context) => <JobList {...context} />,
  },
  {
    id: "ssh",
    get name() {
      return tr("SSH 连接", "SSH");
    },
    get lead() {
      return tr("连接服务器：多标签终端、SFTP 文件、密钥和代码片段。密码和私钥加密保存在这台电脑上。", "Connect to servers: tabbed terminals, SFTP files, keys and snippets. Passwords and private keys are stored encrypted on this computer.");
    },
    Icon: ServerIcon,
    render: (context) => <SshPlugin mobile={context.mobile} headerSlot={context.headerSlot} />,
    wide: true,
  },
  {
    id: "git",
    get name() {
      return tr("仓库管理", "Repo manager");
    },
    get lead() {
      return tr(
        "多仓库状态看板、一键提交推送、拉取提醒、Diff 预览与分支切换，冲突可一键移交 AI 处理。桌面端和手机小程序都好用。",
        "Multi-repo board, one-click commit & push, pull reminders, diff preview, branches, and AI conflict handoff for desktop and mobile.",
      );
    },
    Icon: GitIcon,
    render: (context) => (
      <GitManager
        mobile={context.mobile}
        headerSlot={context.headerSlot}
        catalog={context.catalog}
        prefs={context.prefs}
        onOpenSession={context.onOpenSession}
      />
    ),
    wide: true,
  },
  {
    id: "skills",
    get name() {
      return tr("Skill 管理", "Skills");
    },
    get lead() {
      return tr("给 Claude、Codex、Cursor 等装上开源 skill：写计划、查 bug、做界面、改文章。也能查看、删除已有的，或从 GitHub 安装。", "Give Claude, Codex, Cursor and others open-source skills: planning, debugging, interface design, editing. See and delete the ones you have, or install from GitHub.");
    },
    Icon: SkillIcon,
    render: () => <SkillManager />,
  },
];

const byId = (id: string) => PLUGINS.find((plugin) => plugin.id === id);

/** The plugin market in settings: one card per plugin, added to or removed from 我的插件. */
export function PluginMarket({
  installed,
  busy,
  onChange,
}: {
  installed: string[] | null;
  busy: boolean;
  onChange: (id: PluginId, add: boolean) => void;
}) {
  return (
    <ul className="plugin-cards">
      {PLUGINS.map(({ id, name, lead, Icon }) => {
        const added = installed?.includes(id) ?? false;
        return (
          <li key={id} className={added ? "plugin-card is-added" : "plugin-card"}>
            <div className="plugin-card-head">
              <span className="plugin-card-icon">
                <Icon />
              </span>
              <strong>{name}</strong>
              {added && <span className="plugin-badge">{tr("已添加", "Added")}</span>}
            </div>
            <p>{lead}</p>
            <div className="plugin-card-foot">
              <button
                type="button"
                className={added ? "quiet-button" : "quiet-button is-primary"}
                disabled={busy || installed === null}
                onClick={() => onChange(id, !added)}
              >
                {added ? tr("从我的插件移除", "Remove from My plugins") : tr("添加到我的插件", "Add to My plugins")}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 我的插件. On a computer a dialog laid out like settings, but turned around: the plugin's page on the left, the
 * list of added plugins on the right. On a phone a page with the list, each plugin opening as a page of its own.
 */
export function PluginsDialog({
  variant = "dialog",
  installed,
  context,
  onOpenMarket,
  onClose,
  startWith,
}: {
  /** Phone: the plugin to open at once (chosen from 设置); going back from it leaves the page. */
  startWith?: PluginId;
  /** "desk": a computer's page beside the left bar (list in the middle column, plugin on the right). */
  variant?: "dialog" | "page" | "desk";
  installed: string[] | null;
  context: PluginContext;
  /** Goes to the plugin market in settings, for when nothing has been added yet. */
  onOpenMarket: () => void;
  onClose: () => void;
}) {
  const page = variant === "page";
  /** The phone bar's right end, handed to the plugin open below it. */
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const list = (installed ?? []).map(byId).filter((plugin): plugin is PluginInfo => Boolean(plugin));
  // The page reopens on the plugin used last (per browser); the dialog and the phone start from their list.
  const [chosen, setChosen] = useState<PluginId | null>(() => {
    if (startWith) return startWith;
    if (variant !== "desk") return null;
    try {
      return (localStorage.getItem(LAST_PLUGIN) as PluginId | null) ?? null;
    } catch {
      return null;
    }
  });
  const pickOnDesk = (id: PluginId) => {
    setChosen(id);
    try {
      localStorage.setItem(LAST_PLUGIN, id);
    } catch {
      /* private mode: remembered for this visit only */
    }
  };
  const current = list.find((plugin) => plugin.id === chosen) ?? (page ? null : list[0] ?? null);
  const closeButton = useRef<HTMLButtonElement>(null);

  // A phone page opened from the list is a history entry, so the back gesture returns to the list.
  const subEntry = useRef(false);
  const openPlugin = useCallback(
    (id: PluginId) => {
      setChosen(id);
      if (!page || subEntry.current) return;
      try {
        window.history.pushState({ mirrormix: "plugin" }, "");
        subEntry.current = true;
      } catch {
        /* no history here: the back button still works */
      }
    },
    [page],
  );
  const closePlugin = useCallback(() => {
    if (startWith) onClose();
    else if (subEntry.current) window.history.back();
    else setChosen(null);
  }, [startWith, onClose]);
  useEffect(() => {
    if (!page) return;
    const onPop = () => {
      if (!subEntry.current) return;
      subEntry.current = false;
      setChosen(null);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (subEntry.current) {
        subEntry.current = false;
        window.history.back();
      }
    };
  }, [page]);

  // Focus goes to the close button once, when the dialog opens. Doing it on every render would pull it out of a
  // terminal or a form each time the page around it refreshes (and Enter would then close the dialog).
  useEffect(() => {
    if (variant === "dialog") closeButton.current?.focus();
  }, [variant]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (variant !== "dialog") return;
    const onKey = (event: KeyboardEvent) => {
      // Esc typed into a terminal (vim, less…) belongs to the terminal, not the dialog.
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".xterm, .ssh-modal")) return;
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [variant]);

  const empty = (
    <div className="plugins-empty">
      <span className="plugins-empty-icon">
        <PuzzleIcon />
      </span>
      <p>{tr("还没有添加插件。到设置里的“插件市场”挑选需要的插件。", "No plugins added yet. Pick the ones you need in Settings → Plugin market.")}</p>
      <button type="button" className="quiet-button is-primary" onClick={onOpenMarket}>
        {tr("打开插件市场", "Open the plugin market")}
      </button>
    </div>
  );

  if (variant === "desk") {
    const shown = list.find((plugin) => plugin.id === chosen) ?? list[0] ?? null;
    return (
      <div className="plugin-desk">
        <nav className="plugin-desk-nav" aria-label={tr("我的插件", "My plugins")}>
          <header className="plugin-desk-head">
            <h2>{tr("我的插件", "My plugins")}</h2>
            <span>{list.length ? tr(`${list.length} 个`, `${list.length}`) : ""}</span>
          </header>
          <ul className="plugin-desk-list">
            {list.map(({ id, name, lead, Icon }) => (
              <li key={id}>
                <button
                  type="button"
                  className={shown?.id === id ? "plugin-desk-item active" : "plugin-desk-item"}
                  aria-current={shown?.id === id ? "page" : undefined}
                  onClick={() => pickOnDesk(id)}
                >
                  <span className="plugin-desk-icon">
                    <Icon />
                  </span>
                  <span className="plugin-desk-text">
                    <strong>{name}</strong>
                    <span>{lead}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="plugin-desk-market" onClick={onOpenMarket}>
            <PuzzleIcon />
            {tr("插件市场", "Plugin market")}
            <ChevronIcon />
          </button>
        </nav>
        <section className="plugin-desk-main" aria-labelledby="plugin-title">
          {installed === null ? (
            <p className="blank loading-note">{tr("正在读取…", "Loading…")}</p>
          ) : shown ? (
            <>
              {/* The plugin starts right at its own content: the list beside it already names it and says what it does.
                  The name stays for screen readers. */}
              <h2 id="plugin-title" className="visually-hidden">
                {shown.name}
              </h2>
              <div className={shown.wide ? "plugin-desk-body is-flush" : "plugin-desk-body"}>{shown.render(context)}</div>
            </>
          ) : (
            empty
          )}
        </section>
      </div>
    );
  }

  if (page) {
    if (current) {
      return (
        <section className="settings-page is-sub" aria-labelledby="plugin-title">
          <header className="settings-head settings-subhead">
            <button type="button" className="icon-button settings-back" aria-label={startWith ? tr("返回设置", "Back to settings") : tr("返回我的插件", "Back to My plugins")} onClick={closePlugin}>
              <BackIcon />
            </button>
            {/* A phone's bar: back and the name. What the plugin does was on the row that opened it. */}
            <div>
              <h2 id="plugin-title">{current.name}</h2>
            </div>
            <div className="plugin-head-actions" ref={setHeaderSlot} />
          </header>
          <div className={current.wide ? "settings-body is-flush" : "settings-body"}>{current.render({ ...context, headerSlot })}</div>
        </section>
      );
    }
    return (
      <section className="settings-page is-sub" aria-labelledby="plugin-title">
        <header className="settings-head settings-subhead">
          <button type="button" className="icon-button settings-back" aria-label={tr("返回设置", "Back to settings")} onClick={onClose}>
            <BackIcon />
          </button>
          <div>
            <h2 id="plugin-title">{tr("插件", "Plugins")}</h2>
          </div>
          {/* The market sits opposite the title: one tap from the list to more plugins. */}
          <button type="button" className="icon-button plugins-market" aria-label={tr("插件市场", "Plugin market")} title={tr("插件市场", "Plugin market")} onClick={onOpenMarket}>
            <StoreIcon />
          </button>
        </header>
        <div className="settings-body">
          {installed === null ? (
            <p className="blank loading-note">{tr("正在读取…", "Loading…")}</p>
          ) : list.length === 0 ? (
            empty
          ) : (
            <ul className="mine-cards">
              {list.map(({ id, name, lead, Icon }) => {
                const active = context.jobs.filter((job) => job.status.toUpperCase() === "ACTIVE").length;
                const fact =
                  id === "schedules"
                    ? context.jobs.length
                      ? tr(`${context.jobs.length} 个定时任务${active ? `，${active} 个已启用` : ""}`, `${context.jobs.length} scheduled tasks${active ? `, ${active} active` : ""}`)
                      : tr("还没有定时任务", "No scheduled tasks yet")
                    : "";
                return (
                  <li key={id}>
                    <button type="button" className="mine-card" onClick={() => openPlugin(id)}>
                      <span className="mine-card-head">
                        <span className="mine-card-icon">
                          <Icon />
                        </span>
                        <strong>{name}</strong>
                        <span className="mine-card-caret">
                          <ChevronIcon />
                        </span>
                      </span>
                      <span className="mine-card-lead">{lead}</span>
                      {fact && <span className={active ? "mine-card-fact is-on" : "mine-card-fact"}>{fact}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    );
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className={current?.wide ? "settings is-plugins is-wide" : "settings is-plugins"} role="dialog" aria-modal="true" aria-labelledby="plugin-title">
        <div className="settings-main">
          <header className="settings-head">
            <div>
              <h2 id="plugin-title">{current ? current.name : tr("我的插件", "My plugins")}</h2>
              <p>{current ? current.lead : tr("从插件市场添加的插件会列在右侧。", "Plugins added from the market are listed on the right.")}</p>
            </div>
            <button type="button" className="icon-button" aria-label={tr("关闭我的插件", "Close My plugins")} ref={closeButton} onClick={onClose}>
              <CloseIcon />
            </button>
          </header>
          <div className={current?.wide ? "settings-body is-flush" : "settings-body"}>
            {installed === null ? <p className="blank loading-note">{tr("正在读取…", "Loading…")}</p> : current ? current.render(context) : empty}
          </div>
        </div>

        <nav className="settings-nav" aria-label={tr("我的插件", "My plugins")}>
          <div className="brand plugins-brand">
            <PuzzleIcon />
            <span>{tr("我的插件", "My plugins")}</span>
          </div>
          {list.map(({ id, name, Icon }) => (
            <button
              key={id}
              type="button"
              className={current?.id === id ? "settings-tab active" : "settings-tab"}
              aria-current={current?.id === id ? "page" : undefined}
              onClick={() => setChosen(id)}
            >
              <Icon />
              {name}
            </button>
          ))}
          <button type="button" className="settings-tab plugins-market-link" onClick={onOpenMarket}>
            <ChevronIcon />
            {tr("插件市场", "Plugin market")}
          </button>
        </nav>
      </section>
    </div>
  );
}
