import { deskName, isMember } from "./role";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  Catalog,
  SessionSummary,
  ToolId,
  ToolQuota,
  WorkspaceGroup,
} from "./api";
import {
  BoltIcon,
  BusyIcon,
  ChevronIcon,
  CloseIcon,
  ComputerIcon,
  GearIcon,
  HelpIcon,
  HomeIcon,
  LeaveIcon,
  PushpinIcon,
  ShieldIcon,
  Mark,
  MenuIcon,
  PlusIcon,
  PuzzleIcon,
  FlowIcon,
  Spinner,
} from "./icons";
import { ToolIcon } from "./ToolIcon";
import { byOwner, groupName, pinnedFolders, sessionTime, workspaceName } from "./sidebarGroups";
import { Select } from "./Select";
import { SwipeDelete } from "./SwipeDelete";
import { tr, useLanguage } from "./i18n";
import {
  oneLine,
  relativeTime,
  splitPath,
  statusText,
  timeUntil,
  toolName,
} from "./text";

/**
 * The limit beside 置顶: how long until it resets, then how much is used. Ticks on its own, since the list only
 * re-renders when the sessions change. Without a known reset time it names the window instead ("5小时 63%").
 */
function PinnedQuota({ quota }: { quota: ToolQuota }) {
  const [now, setNow] = useState(() => Date.now());
  const resetsAt = quota.resetsAt ?? null;
  useEffect(() => {
    if (resetsAt == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [resetsAt]);
  const percent = Math.round(quota.percent ?? 0);
  const ahead = resetsAt != null && resetsAt > now;
  const window_ = quota.label.replace(/\s*(\d+%|已满)$/, "") || "5小时";
  return (
    <span
      className={`pinned-quota is-${quota.level ?? "ok"}`}
      title={quota.title}
    >
      {ahead
        ? tr(`${timeUntil(resetsAt!, now)}后重置 · ${percent}%`, `Resets in ${timeUntil(resetsAt!, now)} · ${percent}%`)
        : quota.resetLabel
          ? `${quota.resetLabel} · ${percent}%`
          : `${quotaWords(window_)} ${percent}%`}
    </span>
  );
}

/** Sessions shown per workspace before the rest are folded away. Keeps the list short when a folder has hundreds. */
const FOLD_AFTER = 6;
const COLLAPSED_KEY = "mirrormix.collapsed";

function readCollapsed(): Set<string> {
  try {
    return new Set(
      JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[],
    );
  } catch {
    return new Set();
  }
}

const SessionRow = memo(function SessionRow({
  session,
  place,
  toolMark,
  done = false,
  current,
  loading,
  onChoose,
  onEdit,
  onDelete,
}: {
  session: SessionSummary;
  /** The AI tool the session belongs to, shown before its title where tools are mixed. */
  toolMark?: ToolId;
  /** Finished while nobody looked: marked like a new reply even if the tool does not flag it. */
  done?: boolean;
  /** Workspace shown beside the title where the row does not sit inside its group. */
  place?: string;
  current: boolean;
  loading: boolean;
  onChoose: (id: string) => void;
  /** On a phone, the row slides left to show its actions. */
  onEdit?: (session: SessionSummary) => void;
  onDelete?: (session: SessionSummary) => void;
}) {
  useLanguage();
  const label =
    session.status === "starting" ||
    session.status === "failed" ||
    session.status === "create_failed"
      ? statusText[session.status]
      : "";
  const button = (
    <button
      type="button"
      title={place ? `${session.title} · ${place}` : session.title}
      className={current ? "session current" : "session"}
      aria-current={current ? "true" : undefined}
      disabled={session.status === "starting"}
      onClick={() => onChoose(session.id)}
    >
      {toolMark && (
        <span
          className="session-tool"
          data-tool={toolMark}
          title={toolName[toolMark]}
        >
          <ToolIcon tool={toolMark} size={15} />
        </span>
      )}
      <span className="session-label">
        <span className="session-title">{oneLine(session.title)}</span>
        {place && <span className="session-place">{place}</span>}
      </span>
      {loading ? (
        <Spinner />
      ) : label ? (
        <span className={`session-state is-${session.status}`}>{label}</span>
      ) : session.asking ? (
        <span className="session-state is-asking" title={tr("它在等你确认或选择", "It is waiting for you to confirm or choose")}>
          {tr("等你确认", "Needs you")}
        </span>
      ) : session.working ? (
        <span className="session-state is-running">
          <BusyIcon />
        </span>
      ) : session.unseen || done ? (
        <BoltIcon />
      ) : (
        <time className="session-time">
          {relativeTime(sessionTime(session))}
        </time>
      )}
    </button>
  );
  return (
    <div className="session-wrap">
      {onEdit || onDelete ? (
        <SwipeDelete
          id={`${session.tool}:${session.id}`}
          onEdit={onEdit && (() => onEdit(session))}
          onDelete={onDelete && (() => onDelete(session))}
        >
          {button}
        </SwipeDelete>
      ) : (
        button
      )}
    </div>
  );
});

/**
 * 工作台: one card per session that is replying, waiting on the person, or finished and not yet out of the list. The
 * tool and how many rounds it had today sit on top, the project and title get the room, and the foot says what the
 * session is doing and since when. The state also colours the card's left edge, so a column of cards reads at a glance before any word does.
 * `compact` is the computer's sidebar, where the cards are narrower and the type a step smaller.
 */
const SessionCard = memo(function SessionCard({
  tool,
  session,
  place,
  folder,
  done,
  readAt,
  current,
  loading,
  compact = false,
  onChoose,
}: {
  tool: ToolId;
  session: SessionSummary;
  place: string;
  /** The workspace's full path, shown on hover. */
  folder?: string;
  done: boolean;
  /** When a read reply was read (ms), for its card to say so. */
  readAt?: number;
  current: boolean;
  loading: boolean;
  compact?: boolean;
  onChoose: (id: string) => void;
}) {
  useLanguage();
  const live = session.working;
  const failed = session.status === "failed" || session.status === "create_failed";
  const starting = session.status === "starting";
  // Finished and already looked at: it stays a few minutes (see useLingering) before leaving the list.
  // `session.unseen` reflects the native desktop app's unread flag, which viewing in MirrorMixCloud does not clear.
  const read = !live && !session.asking && !done;
  const tone = failed ? "is-failed" : session.asking ? "is-asking" : live || starting ? "is-live" : read ? "is-read" : "is-waiting";
  const since = relativeTime(live || session.asking ? session.updatedAt : sessionTime(session));
  const title = oneLine(session.title) || tr("新会话", "New conversation");
  return (
    <button
      type="button"
      className={`home-card ${tone}${compact ? " is-compact" : ""}${current ? " is-current" : ""}`}
      aria-current={current ? "true" : undefined}
      title={folder ? `${title}
${folder}` : title}
      disabled={starting}
      onClick={() => onChoose(session.id)}
    >
      <span className="home-card-top">
        <span className="home-card-tool" data-tool={tool}>
          <ToolIcon tool={tool} size={compact ? 14 : 15} />
          {toolName[tool]}
        </span>
        {session.todayTurns ? (
          <span className="home-card-count" title={tr("今天在这个会话里对话的次数", "Rounds of conversation in this session today")}>
            {tr(`今日 ${session.todayTurns} 次`, `${session.todayTurns} today`)}
          </span>
        ) : null}
      </span>
      <span className="home-card-title">
        {place && (
          <>
            <span className="home-card-place">{place}</span>
            <span className="home-card-sep" aria-hidden="true">·</span>
          </>
        )}
        {title}
      </span>
      <span className="home-card-foot">
        <span className="home-card-state">
          {loading ? (
            <Spinner />
          ) : failed || starting ? (
            statusText[session.status]
          ) : session.asking ? (
            <>
              <span className="asking-dot" aria-hidden="true" />
              {tr("等你确认，点开回答", "Needs you; open to answer")}
            </>
          ) : live ? (
            <>
              <BusyIcon label={tr("正在回复", "Replying")} />
              {tr("正在回复", "Replying")}
            </>
          ) : read ? (
            tr("已查看", "Seen")
          ) : (
            <>
              <BoltIcon />
              {tr("回复完了，等你查看", "Replied; waiting for you")}
            </>
          )}
        </span>
        <time className="home-card-time" dateTime={live || session.asking ? session.updatedAt : sessionTime(session)}>
          {live
            ? tr(`${since}有动静`, `active ${since}`)
            : session.asking
              ? tr(`${since}开始等`, `waiting since ${since}`)
              : read && readAt
                ? tr(`${relativeTime(new Date(readAt).toISOString())}看过`, `read ${relativeTime(new Date(readAt).toISOString())}`)
                : since}
        </time>
      </span>
    </button>
  );
});

/** What the list shows: the sessions still replying in every tool, the ones pinned here, or one tool's workspaces. */
export type RailView = "running" | "pinned" | "tool";

export interface SidebarProps {
  /** Laid out as a phone's list screen: full width, no drawer, the machine menu lives in the Settings tab. */
  mobile?: boolean;
  view: RailView;
  tool: ToolId;
  /** Tools chosen in settings, in display order. */
  tools: ToolId[];
  /** Tools whose app is not open on this machine; they are listed but cannot be entered. */
  offlineTools: ToolId[];
  onSettings: () => void;
  onHelp?: () => void;
  /** 我的插件, from the left bar just above the menu. */
  onPlugins?: () => void;
  /** Desktop: opens 工作流, the page beside the bar. */
  onWorkflows?: () => void;
  workflowsActive?: boolean;
  /** The plugin page is on screen: 插件 is the lit entry in the bar instead of 首页 or a tool. */
  pluginsActive?: boolean;
  /** Desktop: opens 管理员, the page above 插件 with Dashboard and 用户管理. */
  onAdmin?: () => void;
  adminActive?: boolean;
  /** Ends this login and returns to the sign-in page. Absent when the desk has no gate. */
  onLogout?: () => void;
  /** This computer's name, shown at the foot of the list. Empty until the server has answered. */
  host: string;
  catalog: Catalog | null;
  /** Sessions (`tool:id`) whose reply finished unseen; they stay in the running list until opened and left. */
  finished: Set<string>;
  /** Replies already read, kept listed in 工作台 for a few minutes after the person left them (see useLingering). */
  lingering?: Set<string>;
  /** When each of `lingering` was read (ms), shown on its card. */
  readAt?: ReadonlyMap<string, number>;
  offline: boolean;
  selectedId: string | null;
  /** The tool of the open session, so the running list marks the right row. */
  selectedTool: ToolId | null;
  loadingId: string | null;
  creatingPath: string | null;
  canCreate?: boolean;
  onRunning: () => void;
  /** Sessions pinned in MirrorMixCloud (`tool:id`), from any AI tool. */
  pinned: string[];
  onPinned: () => void;
  onTool: (tool: ToolId) => void;
  onChoose: (id: string) => void;
  /** Opens a session from the running list, which may belong to another tool than the one on screen. */
  onChooseIn: (tool: ToolId, id: string) => void;
  onCreate: (group: WorkspaceGroup) => void;
  /** Asks the host for a folder path: the only way to start a tool's first session, when it has no workspace yet. */
  onOpenFolder?: () => void;
  /** Deletes a session started from this page; on a phone its row slides left to offer it. */
  onDelete?: (tool: ToolId, session: SessionSummary) => void;
  /** Renames a session on this page; on a phone its row slides left to offer it. */
  onRename?: (tool: ToolId, session: SessionSummary) => void;
  onDismiss: () => void;
  /** The phone's 工作台 shows today's conversations above the live sessions. */
  today?: ReactNode;
}

export const Sidebar = memo(function Sidebar(props: SidebarProps) {
  useLanguage();
  const { tool, catalog, offline, selectedId, loadingId, creatingPath } = props;
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());

  const running = props.view === "running";
  const pinnedView = props.view === "pinned";
  const unchosen = props.tools.length === 0;
  const down =
    !unchosen && !running && !pinnedView && props.offlineTools.includes(tool);
  const blocked = unchosen || down || running || pinnedView;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAt, setMenuAt] = useState<{ left: number; bottom: number } | null>(
    null,
  );
  const foot = useRef<HTMLDivElement>(null);

  // The menu closes on Escape or a click anywhere outside it.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!foot.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const groups = blocked ? [] : (catalog?.[tool] ?? []).filter((group) => !group.missing);

  // Sessions still replying, under the tool they belong to. Only tools that are chosen and open can be entered.
  const usableTools = useMemo(
    () => props.tools.filter((item) => !props.offlineTools.includes(item)),
    [props.tools, props.offlineTools],
  );
  const { finished } = props;
  const lingering = props.lingering;
  const busy = useMemo(() => {
    if (!catalog) return [];
    return usableTools.map((item) => {
      const rows: { session: SessionSummary; place: string; done: boolean; owner?: { slug: string; name: string } }[] =
        [];
      const seen = new Set<string>();
      for (const group of catalog[item]) {
        if (group.missing) continue;
        const place = groupName(group);
        for (const session of group.sessions) {
          const done =
            !session.working && finished.has(`${item}:${session.id}`);
          const read = !session.working && !done && Boolean(lingering?.has(`${item}:${session.id}`));
          if ((!session.working && !done && !read) || seen.has(session.id)) continue;
          seen.add(session.id);
          rows.push({ session, place, done, owner: group.owner });
        }
      }
      rows.sort((a, b) => (sessionTime(a.session) < sessionTime(b.session) ? 1 : -1));
      return { tool: item, rows };
    });
  }, [catalog, usableTools, finished, lingering]);
  const busyCount = busy.reduce((total, group) => total + group.rows.length, 0);

  // Pinned here, grouped by the folder each session works in, newest first (see pinnedFolders).
  const { pinned } = props;
  const myPins = useMemo(() => pinnedFolders(catalog, usableTools, pinned), [catalog, usableTools, pinned]);

  const liveCount = busy.reduce(
    (total, group) => total + group.rows.filter((entry) => entry.session.working).length,
    0,
  );

  // 工作台 and 钉住 reach across every folder, so with 用户管理 in use they are split by user first. Without users
  // nothing owns anything and both lists stay exactly as they were: by tool, and by folder.
  const runningOwners = useMemo(
    () => byOwner(busy.flatMap(({ tool: item, rows }) => rows.map((row) => ({ ...row, tool: item }))), (row) => row.owner),
    [busy],
  );
  const runningSplit = runningOwners.some((group) => group.key);
  const pinnedOwners = useMemo(() => byOwner(myPins, (folder) => folder.owner), [myPins]);
  const pinnedSplit = pinnedOwners.some((group) => group.key);

  const pinnedQuota = props.offlineTools.includes(tool)
    ? null
    : (catalog?.quotas?.[tool] ?? null);

  // Sessions pinned in the tool itself are listed once, in 置顶 above the projects, and not again in their project.
  // Projects keep the tool's own order. MirrorMixCloud only reads these pins; they are changed in the tool.
  const pinnedRows = useMemo(() => {
    const found = new Map<string, { session: SessionSummary; place: string }>();
    for (const group of groups) {
      const place = groupName(group);
      for (const session of group.sessions) {
        if (session.pinned && !found.has(session.id))
          found.set(session.id, { session, place });
      }
    }
    return [...found.values()];
  }, [groups]);
  // A project left with nothing once its pinned sessions move up is hidden, as an empty one is (Codex lists its
  // projects even when empty, so those stay).
  const shown = useMemo(
    () =>
      groups
        .map((group) =>
          group.sessions.some((session) => session.pinned)
            ? {
                ...group,
                sessions: group.sessions.filter((session) => !session.pinned),
              }
            : group,
        )
        // A user of 用户管理 always sees their own folder, empty or not, to start a session in it.
        .filter((group) => group.localId || tool === "codex" || isMember() || group.path === creatingPath || group.sessions.length > 0),
    [groups, tool, creatingPath],
  );
  // A user with nothing to list yet: only their own (headerless) folder, empty, and nothing pinned.
  const memberEmpty =
    isMember() &&
    pinnedRows.length === 0 &&
    shown.every((group) => group.memberPath === "" && group.sessions.length === 0);
  const canStartCreate = !offline && !blocked && catalog !== null && props.canCreate !== false;
  const memberHome = groups.find((group) => group.memberPath === "") ?? { path: "", memberPath: "", missing: false, sessions: [] };
  const createTargets = !props.mobile && canStartCreate
    ? isMember() ? [memberHome, ...groups.filter((group) => group.localId)] : groups.filter((group) => group.path && !group.label && !group.missing)
    : [];

  // With no workspace to pick, the host types a folder instead; a 用户管理 user always has their own folder.
  const canOpenFolder = !isMember() && Boolean(props.onOpenFolder);

  function toggleCollapsed(path: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        /* private mode: the choice just lasts for this visit */
      }
      return next;
    });
  }

  function createIn(group: WorkspaceGroup) {
    if (collapsed.has(group.path)) toggleCollapsed(group.path);
    props.onCreate(group);
  }

  /** 工作台 on a phone: the cards, whatever is waiting on the person first. */
  const homeCards = (rows: Array<{ tool: ToolId; session: SessionSummary; place: string; done: boolean }>) => (
    <ul className="home-cards">
      {[...rows]
        // Waiting on the person first: nothing moves until they answer.
        .sort((a, b) =>
          Boolean(a.session.asking) !== Boolean(b.session.asking)
            ? a.session.asking
              ? -1
              : 1
            : a.session.working !== b.session.working
              ? a.session.working
                ? -1
                : 1
              : sessionTime(a.session) < sessionTime(b.session)
                ? 1
                : -1,
        )
        .map(({ tool: item, session, place, done }) => (
          <li key={`${item}:${session.id}`}>
            <SessionCard
              tool={item}
              session={session}
              place={place}
              done={done}
              readAt={props.readAt?.get(`${item}:${session.id}`)}
              current={item === props.selectedTool && session.id === selectedId}
              loading={item === props.selectedTool && session.id === loadingId}
              onChoose={(id) => props.onChooseIn(item, id)}
            />
          </li>
        ))}
    </ul>
  );

  /**
   * The running sessions as one flat column of cards, whichever tool each is in: each card names its tool.
   * Waiting on the person first, then what is replying, then the most recent.
   */
  const runningList = (rows: Array<{ tool: ToolId; session: SessionSummary; place: string; done: boolean }>, key: string) =>
    rows.length ? (
      <ul className="running-list home-cards is-compact" key={key}>
        {[...rows]
          .sort((a, b) =>
            Boolean(a.session.asking) !== Boolean(b.session.asking)
              ? a.session.asking
                ? -1
                : 1
              : a.session.working !== b.session.working
                ? a.session.working
                  ? -1
                  : 1
                : sessionTime(a.session) < sessionTime(b.session)
                  ? 1
                  : -1,
          )
          .map(({ tool: item, session, place, done }) => (
            <li key={`${item}:${session.id}`}>
              <SessionCard
                compact
                tool={item}
                session={session}
                place={place}
                done={done}
                readAt={props.readAt?.get(`${item}:${session.id}`)}
                current={item === props.selectedTool && session.id === selectedId}
                loading={item === props.selectedTool && session.id === loadingId}
                onChoose={(id) => props.onChooseIn(item, id)}
              />
            </li>
          ))}
      </ul>
    ) : (
      <p className="workspace-count" key={key}>{tr("没有运行中的任务", "Nothing running")}</p>
    );

  /** One folder's pinned sessions. Folded apart from the same folder in a tool's own list. */
  const pinnedSection = (folder: {
    path: string;
    label?: string;
    rows: Array<{ tool: ToolId; session: SessionSummary }>;
  }) => {
    const foldKey = `pinned:${folder.path}`;
    const closed = collapsed.has(foldKey);
    return (
      <section className="workspace pinned-folder" key={folder.path}>
        <div className="workspace-head">
          <button
            type="button"
            className={closed ? "workspace-toggle" : "workspace-toggle open"}
            aria-expanded={!closed}
            title={isMember() ? undefined : folder.path}
            onClick={() => toggleCollapsed(foldKey)}
          >
            <ChevronIcon />
            <span className="workspace-text">
              <span className="workspace-name">{folder.label ?? (splitPath(folder.path).name || folder.path)}</span>
            </span>
          </button>
        </div>
        {!closed && (
          <ul>
            {folder.rows.map(({ tool: item, session }) => (
              <li key={`${item}:${session.id}`}>
                <SessionRow
                  session={session}
                  toolMark={item}
                  current={item === props.selectedTool && session.id === selectedId}
                  loading={item === props.selectedTool && session.id === loadingId}
                  onChoose={(id) => props.onChooseIn(item, id)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  };

  const deleteRow = (session: SessionSummary) =>
    props.mobile && props.onDelete && session.deletable && session.status !== "starting"
      ? (row: SessionSummary) => props.onDelete!(tool, row)
      : undefined;
  // Any session can be renamed: the name lives on this page, not in the tool.
  const editRow = (session: SessionSummary) =>
    props.mobile && props.onRename && session.status !== "starting" ? (item: SessionSummary) => props.onRename!(tool, item) : undefined;

  const row = (session: SessionSummary) => (
    <li key={session.id}>
      <SessionRow
        session={session}
        current={session.id === selectedId}
        loading={session.id === loadingId}
        onChoose={props.onChoose}
        onEdit={editRow(session)}
        onDelete={deleteRow(session)}
      />
    </li>
  );

  return (
    <aside
      className={props.mobile ? "rail is-screen" : "rail has-bar"}
      aria-label={tr("会话列表", "Conversations")}
    >
      {!props.mobile && (
        // The narrow bar on the far left: 工作台 (what every tool is doing now), then one entry per AI tool.
        <nav className="tool-bar" aria-label={tr("导航", "Navigation")}>
          <button
            type="button"
            className={
              running && !(props.pluginsActive || props.workflowsActive || props.adminActive) ? "bar-item active" : "bar-item"
            }
            aria-current={running && !(props.pluginsActive || props.workflowsActive || props.adminActive) ? "page" : undefined}
            aria-label={tr(`工作台，${busyCount} 个运行中或有新回复的会话`, `Home, ${busyCount} conversations running or with new replies`)}
            title={tr("工作台：各个 AI 工具里正在回复和回复完还没看的会话", "Home: conversations replying in each AI tool, and replies you have not seen")}
            onClick={props.onRunning}
          >
            <span className="bar-icon">
              <HomeIcon />
              {busyCount > 0 && (
                <span
                  className={liveCount > 0 ? "bar-badge is-live" : "bar-badge"}
                >
                  {busyCount}
                </span>
              )}
            </span>
            <span className="bar-label">{tr("工作台", "Home")}</span>
          </button>
          <button
            type="button"
            className={
              pinnedView && !(props.pluginsActive || props.workflowsActive || props.adminActive)
                ? "bar-item active"
                : "bar-item"
            }
            aria-current={
              pinnedView && !(props.pluginsActive || props.workflowsActive || props.adminActive) ? "page" : undefined
            }
            aria-label={tr("钉住", "Pinned")}
            title={tr("钉住：在各个 AI 工具里钉住的会话", "Pinned: conversations you pinned in each AI tool")}
            onClick={props.onPinned}
          >
            <span className="bar-icon">
              <PushpinIcon filled={pinnedView && !(props.pluginsActive || props.workflowsActive || props.adminActive)} />
            </span>
            <span className="bar-label">{tr("钉住", "Pinned")}</span>
          </button>
          {/* 工作台 and 钉住 span every tool; the AI tools themselves follow below the line. */}
          {props.tools.length > 0 && (
            <hr className="bar-divider" aria-hidden="true" />
          )}
          {props.tools.map((item) => {
            const off = props.offlineTools.includes(item);
            const active =
              !running &&
              !pinnedView &&
              item === tool &&
              !off &&
              !(props.pluginsActive || props.workflowsActive || props.adminActive);
            const quota = off ? null : (props.catalog?.quotas?.[item] ?? null);
            const used = quota?.percent ?? null;
            return (
              <button
                key={item}
                type="button"
                className={active ? "bar-item active" : "bar-item"}
                data-tool={item}
                aria-current={active ? "page" : undefined}
                disabled={off}
                title={
                  off
                    ? tr(`没找到 ${toolName[item]} 的命令行`, `${toolName[item]}'s command line was not found`)
                    : used != null
                      ? quota?.title
                      : toolName[item]
                }
                onClick={() => props.onTool(item)}
              >
                <span className="bar-icon">
                  <ToolIcon tool={item} size={22} />
                </span>
                <span className="bar-label">{toolName[item]}</span>
                {used != null && (
                  <span
                    className={`tool-quota is-${quota?.level ?? "ok"}`}
                    role="meter"
                    aria-label={tr("限额已用", "Limit used")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={used}
                  >
                    <span style={{ width: `${Math.max(used, 2)}%` }} />
                  </span>
                )}
              </button>
            );
          })}
          {props.onWorkflows && (
            <button
              type="button"
              className={props.workflowsActive ? "bar-item bar-flows active" : "bar-item bar-flows"}
              aria-current={props.workflowsActive ? "page" : undefined}
              title={tr("工作流", "Workflows")}
              onClick={props.onWorkflows}
            >
              <span className="bar-icon">
                <FlowIcon size={22} />
              </span>
              <span className="bar-label">{tr("工作流", "Workflows")}</span>
            </button>
          )}
          {props.onAdmin && (
            <button
              type="button"
              className={props.adminActive ? "bar-item bar-admin active" : "bar-item bar-admin"}
              aria-current={props.adminActive ? "page" : undefined}
              title={tr("管理员：用量统计和用户管理", "Admin: usage and users")}
              onClick={props.onAdmin}
            >
              <span className="bar-icon">
                <ShieldIcon />
              </span>
              <span className="bar-label">{tr("管理员", "Admin")}</span>
            </button>
          )}
          {props.onPlugins && (
            <button
              type="button"
              className={
                props.pluginsActive
                  ? "bar-item bar-plugins active"
                  : "bar-item bar-plugins"
              }
              aria-current={props.pluginsActive ? "page" : undefined}
              title={tr("我的插件", "My plugins")}
              onClick={props.onPlugins}
            >
              <span className="bar-icon">
                <PuzzleIcon />
              </span>
              <span className="bar-label">{tr("插件", "Plugins")}</span>
            </button>
          )}
          <div className="bar-more" ref={foot}>
            <button
              type="button"
              className={
                menuOpen
                  ? "bar-item bar-more-button active"
                  : "bar-item bar-more-button"
              }
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={tr("更多", "More")}
              title={props.host ? tr(`更多 · ${props.host}`, `More · ${props.host}`) : tr("更多", "More")}
              onClick={(event) => {
                // The bar scrolls, so the menu is placed on the page beside the button rather than inside the bar.
                const box = event.currentTarget.getBoundingClientRect();
                setMenuAt({
                  left: box.right + 8,
                  bottom: Math.max(8, window.innerHeight - box.bottom),
                });
                setMenuOpen((open) => !open);
              }}
            >
              <span className="bar-icon">
                <MenuIcon />
              </span>
            </button>
            {menuOpen && (
              <div
                className="foot-menu bar-menu"
                role="menu"
                aria-label={tr("本机", "This computer")}
                style={menuAt ?? undefined}
              >
                <div
                  className="bar-menu-host"
                  title={props.host ? tr(`这台计算机：${props.host}`, `This computer: ${props.host}`) : undefined}
                >
                  <ComputerIcon />
                  <span className="host-name">{deskName(props.host) || tr("本机", "This computer")}</span>
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className="foot-button"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onSettings();
                  }}
                >
                  <GearIcon />
                  <span>{tr("设置", "Settings")}</span>
                </button>
                {!isMember() && props.onHelp && (
                  <button
                    type="button"
                    role="menuitem"
                    className="foot-button"
                    onClick={() => {
                      setMenuOpen(false);
                      props.onHelp?.();
                    }}
                  >
                    <HelpIcon />
                    <span>{tr("帮助", "Help")}</span>
                  </button>
                )}
                {props.onLogout && (
                  <button
                    type="button"
                    role="menuitem"
                    className="foot-button"
                    onClick={() => {
                      setMenuOpen(false);
                      props.onLogout?.();
                    }}
                  >
                    <LeaveIcon />
                    <span>{tr("退出登录", "Sign out")}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </nav>
      )}
      <div className="rail-main">
        <div className="rail-top">
          {props.mobile ? (
            // The tab bar says which screen this is; the name stays for screen readers only.
            <h1 className="visually-hidden">
              {running ? tr("工作台", "Home") : pinnedView ? tr("钉住", "Pinned") : tr("会话", "Chats")}
            </h1>
          ) : running || pinnedView ? (
            <div className="brand">
              <Mark />
              <span className="brand-workspace" title={workspaceName(props.host)}>{workspaceName(props.host)}</span>
              <button
                type="button"
                className="icon-button rail-dismiss"
                aria-label={tr("收起会话列表", "Collapse the list")}
                onClick={props.onDismiss}
              >
                <CloseIcon />
              </button>
            </div>
          ) : (
            <div className="rail-tools-head">
              {canStartCreate && (createTargets.length > 1 ? (
                <Select
                  key={tool}
                  className="rail-create-select"
                  value=""
                  placeholder={tr("新建会话", "New conversation")}
                  ariaLabel={tr("新建会话，选择工作区", "New conversation, choose a workspace")}
                  searchHint={tr("搜索工作区", "Search workspaces")}
                  disabled={creatingPath !== null}
                  icon={creatingPath !== null ? <Spinner /> : <PlusIcon />}
                  options={createTargets.map((group) => ({
                    value: group.path,
                    label: groupName(group),
                    hint: group.localId
                      ? group.localMode === "remote" ? tr("远程计算", "Remote compute") : group.localMode === "ondemand"
                        ? tr("按需访问", "On demand")
                        : group.localMode === "temporary"
                          ? tr("临时副本", "Temporary copy")
                          : tr("长期副本", "Persistent copy")
                      : group.memberPath !== undefined
                        ? undefined
                        : group.path,
                  }))}
                  onChange={(path) => {
                    const group = createTargets.find((item) => item.path === path);
                    if (group) createIn(group);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="rail-create-button"
                  disabled={creatingPath !== null || (createTargets.length === 0 && !canOpenFolder)}
                  title={createTargets.length > 0 ? undefined : canOpenFolder ? tr("输入一个文件夹路径来新建会话", "Type a folder path to start a conversation") : tr("没有可用的工作区", "No available workspaces")}
                  onClick={() => {
                    const group = createTargets[0];
                    if (group) createIn(group);
                    else if (canOpenFolder) props.onOpenFolder?.();
                  }}
                >
                  {creatingPath !== null ? <Spinner /> : <PlusIcon />}
                  {tr("新建会话", "New conversation")}
                </button>
              ))}
              <button
                type="button"
                className="icon-button rail-dismiss"
                aria-label={tr("收起会话列表", "Collapse the list")}
                onClick={props.onDismiss}
              >
                <CloseIcon />
              </button>
            </div>
          )}
          {props.mobile &&
            !running &&
            (props.tools.length > 0 || pinnedView) && (
              // One chip per AI tool, scrolled sideways when they do not fit; the chosen one is filled in.
              <div className="tool-tabs" role="tablist" aria-label={tr("会话", "Chats")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pinnedView}
                  className={pinnedView ? "tool-tab is-on" : "tool-tab"}
                  data-tool="pinned"
                  onClick={props.onPinned}
                >
                  <PushpinIcon size={16} filled={pinnedView} />
                  <span>{tr("钉住", "Pinned")}</span>
                </button>
                {props.tools.map((item) => {
                  const off = props.offlineTools.includes(item);
                  const active = !pinnedView && item === tool && !off;
                  const quota = off
                    ? null
                    : (props.catalog?.quotas?.[item] ?? null);
                  const used = quota?.percent ?? null;
                  return (
                    <button
                      key={item}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-tool={item}
                      className={active ? "tool-tab is-on" : "tool-tab"}
                      disabled={off}
                      title={
                        off
                          ? tr(`没找到 ${toolName[item]} 的命令行`, `${toolName[item]}'s command line was not found`)
                          : used != null
                            ? quota?.title
                            : toolName[item]
                      }
                      onClick={() => props.onTool(item)}
                    >
                      <ToolIcon tool={item} size={16} />
                      <span>{toolName[item]}</span>
                    </button>
                  );
                })}
              </div>
            )}
        </div>

        <div className="rail-list">
          {offline && (
            <p className="rail-note is-warning">
              {tr("连不上本机服务。确认 MirrorMixCloud 进程还在运行，列表会自动恢复。", "Cannot reach the local service. Check that MirrorMixCloud is still running; the list recovers by itself.")}
            </p>
          )}
          {!offline && !blocked && catalog === null && (
            <div className="rail-loading" role="status">
              <span className="visually-hidden">{tr("正在读取会话列表", "Loading conversations")}</span>
              {[72, 54, 86, 61, 78].map((width, index) => (
                <span
                  className="bone"
                  key={index}
                  style={{ width: `${width}%` }}
                />
              ))}
            </div>
          )}
          {unchosen && (
            <p className="rail-note">
              {tr("还没有选择要显示的 AI 工具。", "No AI tool is chosen to show yet. ")}
              <button
                type="button"
                className="link-button"
                onClick={props.onSettings}
              >
                {tr("到设置里选择", "Choose in Settings")}
              </button>
            </p>
          )}
          {down && (
            <p className="rail-note is-warning">
              {tr(`这台电脑上没找到 ${toolName[tool]} 的命令行。装好并登录后（见帮助），这里会自动恢复。`, `${toolName[tool]}'s command line was not found on this computer. Install and sign in to it (see Help) and this recovers by itself.`)}
            </p>
          )}
          {running && !offline && !unchosen && catalog === null && (
            <div className="rail-loading" role="status">
              <span className="visually-hidden">{tr("正在读取运行中的任务", "Loading running tasks")}</span>
              {[72, 54, 86].map((width, index) => (
                <span
                  className="bone"
                  key={index}
                  style={{ width: `${width}%` }}
                />
              ))}
            </div>
          )}
          {running &&
            !offline &&
            !unchosen &&
            catalog &&
            usableTools.length === 0 && (
              <p className="rail-note is-warning">
                {tr("选中的 AI 工具都没找到命令行。按帮助里的说明装好并登录，这里会自动恢复。", "No command line was found for any of the chosen AI tools. Install and sign in to one as Help describes, and this recovers by itself.")}
              </p>
            )}
          {running && props.mobile && !offline && props.today}
          {running &&
            props.mobile &&
            !offline &&
            catalog &&
            usableTools.length > 0 &&
            // Nothing replying: today's figures above already fill the screen, so no note under them.
            (busyCount === 0
              ? null
              : runningSplit
                ? runningOwners.map((group) => (
                    <section className="home-owner" key={`home-owner:${group.key}`}>
                      <h2 className="home-owner-name">{group.name}</h2>
                      {homeCards(group.items)}
                    </section>
                  ))
                : homeCards(busy.flatMap(({ tool: item, rows }) => rows.map((row) => ({ ...row, tool: item })))))}
          {running && !props.mobile && !offline && !runningSplit && runningList(busy.flatMap(({ tool: item, rows }) => rows.map((row) => ({ ...row, tool: item }))), "running")}
          {running &&
            !props.mobile &&
            !offline &&
            runningSplit &&
            runningOwners.map((group) => (
              <div className="owner-group" key={`running-owner:${group.key}`}>
                <div className="workspace-head owner-head">
                  <h2 className="workspace-name plain">{group.name}</h2>
                  <span className={group.items.length ? "running-count is-busy" : "running-count"}>{group.items.length}</span>
                </div>
                {runningList(group.items, `running:${group.key}`)}
              </div>
            ))}
          {pinnedView && !offline && !unchosen && catalog === null && (
            <div className="rail-loading" role="status">
              <span className="visually-hidden">{tr("正在读取钉住的会话", "Loading pinned conversations")}</span>
              {[72, 54, 86].map((width, index) => (
                <span
                  className="bone"
                  key={index}
                  style={{ width: `${width}%` }}
                />
              ))}
            </div>
          )}
          {pinnedView && !offline && catalog && myPins.length === 0 && (
            <p className="rail-note">
              {tr("还没有钉住的会话。打开一条会话，点右上角的钉，它就会出现在这里。", "No pinned conversations yet. Open one and click the pin at the top right, and it shows up here.")}
            </p>
          )}
          {pinnedView && !offline && myPins.length > 0 && (
            <div className="pinned-list">
              {!pinnedSplit && myPins.map((folder) => pinnedSection(folder))}
              {pinnedSplit &&
                pinnedOwners.map((group) => (
                  <div className="owner-group" key={`pinned-owner:${group.key}`}>
                    <div className="workspace-head owner-head">
                      <h2 className="workspace-name plain">{group.name}</h2>
                    </div>
                    {group.items.map((folder) => pinnedSection(folder))}
                  </div>
                ))}
            </div>
          )}
          {!offline && !blocked && catalog && groups.length === 0 && (
            <p className="rail-note">
              {tr(`${toolName[tool]} 还没有会话。先在终端里用它开一条，这里就会出现它的工作区。`, `${toolName[tool]} has no conversations yet. Start one in a terminal and its workspace shows up here.`)}
            </p>
          )}
          {!offline && !blocked && pinnedRows.length > 0 && (
            <section className="workspace pinned-group">
              <div className="workspace-head project-section-head">
                <h2 className="workspace-name plain">{tr("置顶", "Pinned")}</h2>
                {pinnedQuota?.percent != null && (
                  <PinnedQuota quota={pinnedQuota} />
                )}
              </div>
              <ul>
                {pinnedRows.map(({ session, place }) => (
                  <li key={session.id}>
                    <SessionRow
                      session={session}
                      place={place}
                      current={session.id === selectedId}
                      loading={session.id === loadingId}
                      onChoose={props.onChoose}
                      onEdit={editRow(session)}
                      onDelete={deleteRow(session)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {shown.map((group) => {
            const split = splitPath(group.path);
            const name = groupName(group);
            // A user's folders are named from inside their own folder: no parent path, which would name them.
            const scoped = group.memberPath !== undefined;
            const parent = group.label || scoped || group.localId ? "" : split.parent;
            const closed = collapsed.has(group.path);
            const holdsSelected = group.sessions.some(
              (session, index) =>
                index >= FOLD_AFTER && session.id === selectedId,
            );
            const showAll = unfolded.has(group.path) || holdsSelected;
            const visible = showAll
              ? group.sessions
              : group.sessions.slice(0, FOLD_AFTER);
            const hidden = group.sessions.length - visible.length;
            const creating = creatingPath === group.path;
            const showCreatingRow = creating && (!isMember() || Boolean(group.localId)) && !group.sessions.some((session) => session.status === "starting");
            // A user's own folder itself is not a project to them: its sessions are listed without a heading.
            if (group.memberPath === "") {
              if (!group.sessions.length) return null;
              return (
                <section className="workspace member-home" key={group.path}>
                  <ul>{visible.map(row)}</ul>
                  {hidden > 0 && (
                    <button
                      type="button"
                      className="fold"
                      onClick={() => setUnfolded((current) => new Set(current).add(group.path))}
                    >
                      {tr(`显示其余 ${hidden} 条`, `Show ${hidden} more`)}
                    </button>
                  )}
                </section>
              );
            }
            return (
              <section className="workspace" key={group.label ? `${group.path}:${group.label}` : group.path}>
                <div className="workspace-head">
                  <button
                    type="button"
                    className={
                      closed ? "workspace-toggle" : "workspace-toggle open"
                    }
                    aria-expanded={!closed}
                    title={scoped || group.localId ? name : group.path}
                    onClick={() => toggleCollapsed(group.path)}
                  >
                    <ChevronIcon />
                    <span className="workspace-text">
                      <span className="workspace-name">{name}</span>
                      {parent && (
                        <span className="workspace-parent">{parent}</span>
                      )}
                    </span>
                  </button>
                  {group.label ? null : group.missing ? (
                    <span
                      className="workspace-flag"
                      title={tr("这个目录已经不在磁盘上，里面的会话只能查看", "This folder is no longer on disk, so its conversations are view only")}
                    >
                      {tr("目录不在", "Folder gone")}
                    </span>
                  ) : props.canCreate === false ? null : (
                    <button
                      type="button"
                      className="icon-button new-session"
                      aria-label={tr(`在 ${name} 里新建会话`, `New conversation in ${name}`)}
                      title={tr("在这个工作区新建会话", "New conversation in this workspace")}
                      disabled={creatingPath !== null}
                      onClick={() => createIn(group)}
                    >
                      {creating ? <Spinner /> : <PlusIcon />}
                    </button>
                  )}
                </div>
                {!closed && (
                  <>
                    <ul>
                      {showCreatingRow && (
                        <li className="session" role="status">
                          <span className="session-label">{tr("新会话", "New conversation")}</span>
                          <Spinner />
                        </li>
                      )}
                      {visible.map(row)}
                    </ul>
                    {group.sessions.length === 0 && !showCreatingRow && (
                      <p className="workspace-count">{tr("无任务", "No tasks")}</p>
                    )}
                    {hidden > 0 && (
                      <button
                        type="button"
                        className="fold"
                        onClick={() =>
                          setUnfolded((current) =>
                            new Set(current).add(group.path),
                          )
                        }
                      >
                        {tr(`显示其余 ${hidden} 条`, `Show ${hidden} more`)}
                      </button>
                    )}
                  </>
                )}
                {closed && (
                  <p className="workspace-count">
                    {tr(`${group.sessions.length} 条会话`, `${group.sessions.length} conversations`)}
                  </p>
                )}
              </section>
            );
          })}

          {props.mobile && canStartCreate && isMember() && (
            <>
              {memberEmpty && <p className="member-create-hint">{tr("还没有会话。点右下角的 + 新建一个。", "No conversations yet. Tap + at the bottom right to start one.")}</p>}
              <button
                type="button"
                className="create-fab"
                aria-label={tr("新建会话", "New conversation")}
                title={tr("新建会话", "New conversation")}
                disabled={creatingPath !== null}
                onClick={() => props.onCreate(memberHome)}
              >
                {creatingPath !== null ? <Spinner /> : <PlusIcon />}
              </button>
            </>
          )}
        </div>
      </div>
    </aside>
  );
});

/** A quota window's name as the server writes it ("5小时", "本周"), in the interface language. */
function quotaWords(window: string): string {
  return tr(window, window.replace("5小时", "5h").replace("本周", "Week").replace("已满", "full"));
}
