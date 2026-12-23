import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ALL_TOOLS, api, type Catalog, type ScheduleJob, type ToolId, type ToolPrefs, type WorkspaceGroup } from "./api";
import { CmdBox } from "./CmdBox";
import { LocalCmdBox } from "./LocalCmdBox";
import { isMember } from "./role";
import type { LocalProject } from "../../src/shared/local";
import { usesCopy } from "../../src/shared/local";
import { localApi } from "./localSync";
import { LocalSyncHost, computerStatus, localProblemText } from "./LocalWorkspaces";
import { AgentSyncProgress } from "./LocalAgentPanel";
import { useLocalState } from "./LocalSyncHost";
import { NewSessionDialog } from "./NewSessionDialog";
import { OpenFolderDialog } from "./OpenFolderDialog";
import { RenameSessionDialog } from "./RenameSessionDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { cleanFolderName } from "../../src/shared/sessionFolder";
import { ActionDock } from "./ActionDock";
import { RUN_COMMAND, type RunRequest } from "./runCommand";
import { OPEN_FILE, type OpenFileRequest } from "./openFile";
import { workspaceTerminalKey } from "../../src/shared/terminalScope";

import { ModelChip } from "./ModelChip";
import { formatContextTokens } from "./modelName";
import { PromptCard } from "./PromptCard";
import { TerminalAskCard } from "./TerminalAskCard";
import { FileBrowser } from "./FileBrowser";
import { Composer, MessageList, returnToDraft } from "./Conversation";
import { BackIcon, ChatsIcon, EditIcon, FlowIcon, GearIcon, MenuIcon, PuzzleIcon, PushpinIcon, Spinner, TrashIcon, WorkbenchIcon } from "./icons";
import { PluginsDialog, type PluginId } from "./Plugins";
import { AdminDialog, adminShown } from "./Admin";
import { Workflows } from "./Workflows";
import { WORKFLOWS_SHOWN } from "./features";
import { SettingsDialog, type MenuPage, type Section } from "./Settings";
import { Sidebar, type RailView } from "./Sidebar";
import { TodayStats } from "./TodayStats";
import { HelpDialog } from "./HelpDialog";
import { isWorkbenchQuiet } from "./workbench";
import { errorText, oneLine, toolName } from "./text";
import { useFinished, useLingering } from "./useFinished";
import { useMobile } from "./useMobile";
import { useSession, type SessionState } from "./useSession";
import { browserLanguage, currentLanguage, resolveLanguage, setLanguage, tr, useLanguage } from "./i18n";

/** On a phone one screen shows at a time. The conversation is pushed on top of the list and has no tab bar. */
type Screen = "list" | "chat" | "plugins" | "admin" | "settings" | "workflows" | "help";

type Tone = "busy" | "ready" | "working" | "attention" | "off";

function sameWorkspacePath(left: string, right: string): boolean {
  const norm = (value: string) => value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return Boolean(left && right) && norm(left) === norm(right);
}

/** Whether `folder` is `root` or a folder inside it: a CLI that has `cd`'d deeper is still in the same project. */
function withinWorkspacePath(root: string, folder: string): boolean {
  const norm = (value: string) => value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return Boolean(root && folder) && (norm(folder) === norm(root) || norm(folder).startsWith(norm(root) + "\\"));
}

/** One line that says what the session is doing right now, and how the strip under the header should look. */
function describe(state: SessionState | null): { tone: Tone; text: string } {
  if (!state || state.phase === "loading") return { tone: "busy", text: tr("正在读取会话", "Loading the conversation") };
  if (state.phase === "missing") return { tone: "attention", text: tr("会话不在了", "The conversation is gone") };
  if (state.opening) return { tone: "busy", text: tr("正在接入进程", "Connecting to the process") };
  if (state.link === "reconnecting") return { tone: "busy", text: tr("连接断开，正在重连", "Disconnected, reconnecting") };
  if (state.link === "polling") return { tone: "ready", text: tr("正在通过轮询更新会话", "Updating by polling") };
  const meta = state.meta;
  if (!meta) return { tone: "off", text: "" };
  if (meta.readOnlyReason) return { tone: "off", text: tr("历史记录 · 仅查看", "History · view only") };
  if (meta.status === "running") {
    // Following Claude Code keeps the steady signal. The pulsing control beside the title says it is live.
    if (meta.attached !== "process") return { tone: "ready", text: "" };
    if (turnOpen(state) || !meta.sendEnabled) return { tone: "working", text: "" };
    return { tone: "ready", text: "" };
  }
  if (meta.status === "starting") return { tone: "busy", text: tr("正在创建", "Creating") };
  if (meta.status === "occupied") return { tone: "off", text: tr("未接入", "Not connected") };
  if (meta.status === "exited") return { tone: "off", text: tr("进程已退出", "Process exited") };
  if (meta.status === "failed" || meta.status === "create_failed") return { tone: "attention", text: tr("启动失败", "Failed to start") };
  return { tone: "off", text: tr("未接入", "Not connected") };
}

function turnOpen(state: SessionState | null): boolean {
  return Boolean(state?.messages.some((message) => message.role === "turn" && !message.endedAt));
}

/**
 * The message box's placeholder, for whatever state the session is in. It sits inside the box on a phone, where
 * anything longer than about 15 characters is clipped mid-sentence, so every line here stays within that — it
 * names the state and nothing else. What to do about a state belongs in the banner above the box, not here.
 */
function composerHint(state: SessionState | null): string {
  if (!state || state.phase === "loading") return tr("正在读取会话", "Loading…");
  if (state.opening) return tr("正在接入进程", "Connecting…");
  const meta = state.meta;
  if (meta?.readOnlyReason === "deepseek_app_session") return tr("打开 DSH 才能继续", "Open DSH first");
  if (meta?.readOnlyReason === "antigravity_app_session") return tr("打开 Antigravity 才能继续", "Open Antigravity first");
  if (meta?.readOnlyReason) return tr("这条暂时只能查看", "View only");
  if (!meta || meta.status !== "running") return tr("进程没运行，请接入", "Not running");
  if (meta.takenOver) {
    return turnOpen(state)
      ? tr("已接管，正在回复", "Taken over")
      : meta.tool === "deepseek"
        ? tr("DSH 命令行在回复", "CLI is replying")
        : meta.tool === "antigravity"
          ? tr("AGY 命令行在回复", "CLI is replying")
          : meta.tool === "cursor"
            ? tr("Cursor 命令行在回复", "CLI is replying")
            : tr("桌面版发不出，已接管", "Taken over");
  }
  if (meta.inputPrompt) {
    // Codex hides the terminal-status banner; while a reply is on screen the box still needs a short hint.
    if (meta.tool === "codex" && turnOpen(state)) return tr("消息响应中…", "Replying…");
    return tr("先在上方卡片里选择", "Choose on the card");
  }
  if (meta.attached !== "process" && turnOpen(state)) return tr("消息响应中…", "Replying…");
  if (meta.attached !== "process") return tr(`写到 ${toolName[meta.tool]} 同一会话`, `To ${toolName[meta.tool]} chat`);
  if (meta.sendEnabled && turnOpen(state)) return tr("这一轮还在进行，会排队", "Will be queued");
  if (meta.sendEnabled) return tr("写给这个会话", "Write a message");
  return tr("这一轮结束后才能发送", "Turn not done");
}


export function App({ onLogout }: { onLogout?: () => void }) {
  // Everything below shows fixed copy in the chosen language, so a switch renders the page again.
  useLanguage();
  const [tool, setTool] = useState<ToolId>("claude");
  // The list opens on the sessions still replying, across all tools.
  const [railView, setRailView] = useState<RailView>("running");
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState("");
  const [jobs, setJobs] = useState<ScheduleJob[]>([]);
  const [creatingPath, setCreatingPath] = useState<string | null>(null);
  /** A user's new session waiting on its name and folder: the workspace whose button was pressed. */
  const [naming, setNaming] = useState<WorkspaceGroup | null>(null);
  const [namingError, setNamingError] = useState("");
  /** The host is typing the path of a folder to start the first session of a tool in. */
  const [openingFolder, setOpeningFolder] = useState(false);
  /** A session whose row was slid open on a phone and 删除 pressed: asked once more before it goes. */
  const [rowDelete, setRowDelete] = useState<{ tool: ToolId; id: string; title: string } | null>(null);
  const [rowDeleting, setRowDeleting] = useState(false);
  const [rowDeleteError, setRowDeleteError] = useState("");
  /** A session whose row was slid open on a phone and 编辑 pressed: its new name, typed in a dialog. */
  const [rowRename, setRowRename] = useState<{ tool: ToolId; id: string; title: string } | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [prefs, setPrefs] = useState<ToolPrefs | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  // Desktop: 管理员 open beside the bar, in place of the session list and conversation.
  const [adminOpen, setAdminOpen] = useState(false);
  // Desktop: 工作流 open beside the bar, in place of the session list and conversation.
  const [workflowsOpen, setWorkflowsOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [cmdOpen, setCmdOpenState] = useState(false);
  /** Projects whose terminal panel was left open. */
  const cmdShown = useRef(new Set<string>());
  const [cmdMode, setCmdMode] = useState<"cmd" | "terminal">("cmd");
  const [filesOpen, setFilesOpen] = useState(false);
  const mobile = useMobile();
  const [screen, setScreen] = useState<Screen>("list");
  const session = useSession();
  const { state, target, select, clear } = session;
  const meta = state?.meta ?? null;
  const toolRef = useRef(tool);
  toolRef.current = tool;

  const refreshCatalog = useCallback(async () => {
    try {
      setCatalog(await api.catalog());
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  // The list is re-read every two seconds, but only while the tab is on screen.
  useEffect(() => {
    void refreshCatalog();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshCatalog();
    }, 2000);
    const onVisible = () => {
      if (!document.hidden) void refreshCatalog();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("local-workspaces-changed", onVisible);
    return () => {
      window.removeEventListener("local-workspaces-changed", onVisible);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshCatalog]);

  useEffect(() => {
    let stopped = false;
    const load = () =>
      api.schedules().then(
        (next) => !stopped && setJobs(next),
        () => !stopped && setJobs([]),
      );
    void load();
    // Only read again while the 定时任务 plugin can be on screen.
    if (!pluginsOpen && screen !== "plugins") return () => void (stopped = true);
    const timer = window.setInterval(load, 10_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [pluginsOpen, screen]);

  const refreshPrefs = useCallback(async () => {
    try {
      setPrefs(await api.settings());
      setCheckedAt(new Date());
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (!prefs) return;
    // The saved language is this PC's, so a user of 用户管理 follows their own browser instead.
    const next = resolveLanguage(isMember() ? undefined : prefs.language, browserLanguage());
    if (currentLanguage() !== next) void setLanguage(next);
  }, [prefs]);

  const restoreDefaults = useCallback(async () => {
    setPrefs(await api.resetSettings());
    setSettingsError("");
  }, []);

  const changeLanguage = useCallback(async (language: "zh-CN" | "en") => {
    const before = currentLanguage();
    await setLanguage(language);
    try {
      setPrefs(await api.saveSettings({ language }));
      setSettingsError("");
    } catch {
      await setLanguage(before);
      setSettingsError(tr("设置没有保存，请再试一次。", "Settings were not saved. Please try again."));
    }
  }, []);

  // Whether each tool's app is open is checked every five seconds while the tab is on screen.
  useEffect(() => {
    void refreshPrefs();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshPrefs();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshPrefs]);

  const shownTools = prefs?.tools ?? ALL_TOOLS;
  const offlineTools = useMemo(() => (prefs ? ALL_TOOLS.filter((item) => !prefs.status[item].running) : []), [prefs]);
  const usable = shownTools.includes(tool) && !offlineTools.includes(tool);

  // When the tool on screen is switched off or its app is closed, move to one that can be used.
  useEffect(() => {
    if (!prefs || usable) return;
    const next = prefs.tools.find((item) => prefs.status[item].running);
    clear();
    setNotice("");
    if (next) setTool(next);
    else if (prefs.tools.length && !prefs.tools.includes(tool)) setTool(prefs.tools[0]);
  }, [prefs, usable, tool, clear]);

  // Read through a ref so two switches flipped in quick succession both count.
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  /** Pins or unpins a session in MirrorMixCloud (never in the tool itself). Shown at once, undone if it was not saved. */
  const togglePin = useCallback((item: ToolId, id: string) => {
    const before = prefsRef.current;
    if (!before) return;
    const key = `${item}:${id}`;
    const current = before.pinned ?? [];
    const pinned = current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key];
    const next = { ...before, pinned };
    prefsRef.current = next;
    setPrefs(next);
    api.saveSettings({ pinned }).then(
      (saved) => {
        if (prefsRef.current === next) setPrefs(saved);
      },
      () => {
        if (prefsRef.current === next) setPrefs(before);
        setNotice(tr("没有钉住。确认 MirrorMixCloud 进程还在运行，再试一次。", "Not pinned. Check that MirrorMixCloud is still running and try again."));
      },
    );
  }, []);
  const toggleTool = useCallback((item: ToolId, shown: boolean) => {
    const before = prefsRef.current;
    if (!before) return;
    const tools = ALL_TOOLS.filter((candidate) => (candidate === item ? shown : before.tools.includes(candidate)));
    const next = { ...before, tools };
    prefsRef.current = next;
    setSettingsError("");
    setPrefs(next);
    api.saveSettings({ tools }).then(
      (saved) => {
        // An older save answering late must not undo a newer choice.
        if (prefsRef.current === next) setPrefs(saved);
      },
      () => {
        if (prefsRef.current === next) setPrefs(before);
        setSettingsError(tr("设置没有保存。确认 MirrorMixCloud 进程还在运行，再试一次。", "Settings were not saved. Check that MirrorMixCloud is still running and try again."));
      },
    );
  }, []);

  const checkNow = useCallback(async () => {
    setChecking(true);
    setSettingsError("");
    const reached = await refreshPrefs();
    if (!reached) setSettingsError(tr("检测没有完成。确认 MirrorMixCloud 进程还在运行，再试一次。", "The check did not finish. Check that MirrorMixCloud is still running and try again."));
    setChecking(false);
  }, [refreshPrefs]);

  /** Where settings open: usually the first section, the plugin market when 我的插件 sends the person there. */
  const [settingsStart, setSettingsStart] = useState<Section | MenuPage | undefined>(undefined);
  const openSettings = useCallback(() => {
    setSettingsStart(undefined);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  /** 设置 → 工作流 (its key is still "models"), from the workflow page when no root folder is set. */
  const openWorkflowSettings = useCallback(() => {
    setSettingsStart("models");
    if (mobile) setScreen("settings");
    else setSettingsOpen(true);
  }, [mobile]);

  // 我的插件: what was added from the plugin market, kept on the PC so every device sees the same list.
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [pluginBusy, setPluginBusy] = useState(false);
  useEffect(() => {
    api.plugins().then(
      (result) => setInstalled(result.installed),
      () => setInstalled([]),
    );
  }, []);
  const changePlugin = useCallback(
    async (id: PluginId, add: boolean) => {
      if (!installed) return;
      const next = add ? [...installed.filter((item) => item !== id), id] : installed.filter((item) => item !== id);
      setPluginBusy(true);
      try {
        setInstalled((await api.setPlugins(next)).installed);
      } catch (error) {
        setSettingsError(errorText((error as { code?: string }).code));
      } finally {
        setPluginBusy(false);
      }
    },
    [installed],
  );
  const openMarket = useCallback(() => {
    if (mobile) setPluginsOpen(false);
    setAdminOpen(false);
      setWorkflowsOpen(false);
    setSettingsStart("market");
    if (mobile) setScreen("settings");
    else setSettingsOpen(true);
  }, [mobile]);

  const summary = useMemo(() => {
    if (!catalog || !target) return null;
    for (const group of catalog[target.tool]) {
      const found = group.sessions.find((item) => item.id === target.id);
      if (found) return { title: found.title, path: group.path };
    }
    return null;
  }, [catalog, target]);

  // The conversation screen is a history entry of its own, so the phone's back gesture returns to the list.
  const chatEntry = useRef(false);
  const showChat = useCallback(() => {
    setScreen("chat");
    if (!chatEntry.current) {
      try {
        window.history.pushState({ mirrormix: "chat" }, "");
        chatEntry.current = true;
      } catch {
        /* history is not available in this frame: the back button still works */
      }
    }
  }, []);
  const leaveChat = useCallback(() => {
    if (chatEntry.current) window.history.back();
    else setScreen("list");
  }, []);
  useEffect(() => {
    const onPop = () => {
      if (!chatEntry.current) return;
      chatEntry.current = false;
      setScreen("list");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const pluginsEntry = useRef(false);
  // The plugin chosen from a row of 设置.
  const [pluginStart, setPluginStart] = useState<PluginId | undefined>(undefined);
  const showPlugins = useCallback((id?: PluginId) => {
    setPluginStart(id);
    setScreen("plugins");
    if (pluginsEntry.current) return;
    try {
      window.history.pushState({ mirrormix: "plugins" }, "");
      pluginsEntry.current = true;
    } catch {
      /* no history here: the back button on the page still works */
    }
  }, []);
  const leavePlugins = useCallback(() => {
    if (pluginsEntry.current) window.history.back();
    else setScreen("settings");
  }, []);
  useEffect(() => {
    const onPop = () => {
      if (!pluginsEntry.current) return;
      // Closing a plugin inside the page lands back on this entry: still on 插件.
      const state = window.history.state as { mirrormix?: string } | null;
      if (state?.mirrormix === "plugins" || state?.mirrormix === "plugin") return;
      pluginsEntry.current = false;
      setScreen("settings");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const adminEntry = useRef(false);
  const showAdmin = useCallback(() => {
    setScreen("admin");
    if (adminEntry.current) return;
    try {
      window.history.pushState({ mirrormix: "admin" }, "");
      adminEntry.current = true;
    } catch {
      /* no history here: the back button on the page still works */
    }
  }, []);
  const leaveAdmin = useCallback(() => {
    if (adminEntry.current) window.history.back();
    else setScreen("settings");
  }, []);
  useEffect(() => {
    const onPop = () => {
      if (!adminEntry.current) return;
      // Closing a section inside the page lands back on this entry: still on 管理员.
      const state = window.history.state as { mirrormix?: string } | null;
      if (state?.mirrormix === "admin" || state?.mirrormix === "admin-section") return;
      adminEntry.current = false;
      setScreen("settings");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Sessions the person closed by hand stay closed; everything else is joined again without being asked.
  const closedByHand = useRef(new Set<string>());
  const autoJoins = useRef(new Map<string, number>());

  const choose = useCallback(
    (id: string) => {
      setNotice("");
      setRailOpen(false);
      const key = `${toolRef.current}:${id}`;
      closedByHand.current.delete(key);
      autoJoins.current.delete(key);
      select(toolRef.current, id, { open: true });
      showChat();
    },
    [select, showChat],
  );

  // A session on screen whose process is not running is joined automatically. Two tries in a row,
  // so a process that keeps dying does not loop; a spell of running normally resets the count.
  const joinKey = state?.key ?? "";
  const joinStatus = meta?.status;
  const joinable = Boolean(target && state?.phase === "ready" && !state.opening && !state.openError && !meta?.readOnlyReason);
  const settled = joinStatus === "running" && Boolean(meta?.sendEnabled);
  useEffect(() => {
    if (!target || !joinKey) return;
    if (settled) {
      autoJoins.current.delete(joinKey);
      return;
    }
    if (!joinable || (joinStatus !== "idle" && joinStatus !== "exited")) return;
    if (closedByHand.current.has(joinKey)) return;
    const tries = autoJoins.current.get(joinKey) ?? 0;
    if (tries >= 2) return;
    autoJoins.current.set(joinKey, tries + 1);
    select(target.tool, target.id, { open: true });
  }, [target, joinKey, joinStatus, joinable, settled, select]);

  const switchTool = useCallback(
    (next: ToolId) => {
      setPluginsOpen(false);
      setAdminOpen(false);
      setWorkflowsOpen(false);
      setRailView("tool");
      if (next === toolRef.current) return;
      setTool(next);
      clear();
      setNotice("");
    },
    [clear],
  );

  const showRunning = useCallback(() => {
    setPluginsOpen(false);
    setAdminOpen(false);
      setWorkflowsOpen(false);
    setRailView("running");
    clear();
  }, [clear]);

  const showPinned = useCallback(() => {
    setPluginsOpen(false);
    setAdminOpen(false);
      setWorkflowsOpen(false);
    setRailView("pinned");
  }, []);

  // A row in the running list may belong to another tool: switch to it without closing anything, then open the row.
  const chooseIn = useCallback(
    (next: ToolId, id: string) => {
      if (next !== toolRef.current) {
        toolRef.current = next;
        setTool(next);
      }
      choose(id);
    },
    [choose],
  );

  const createSession = useCallback(
    async (group: WorkspaceGroup, extra?: { name?: string; folder?: string; openFolder?: boolean }) => {
      if (prefs?.capabilities?.create[toolRef.current] === false) {
        setNotice(errorText("desktop_create_required"));
        return;
      }
      // A user names the session and picks its folder first; the dialog calls back here with both.
      if (isMember() && !extra && !group.localId) {
        setNamingError("");
        setNaming(group);
        return;
      }
      setCreatingPath(group.path);
      setNotice("");
      try {
        const created = await api.create(toolRef.current, group.path, extra);
        setNaming(null);
        setOpeningFolder(false);
        setRailOpen(false);
        select(created.tool, created.id, { seed: created });
        showChat();
        await refreshCatalog();
      } catch (error) {
        const text = errorText((error as { code?: string }).code);
        // From the dialog, the reason stays in it so the name or folder can be changed and tried again.
        if (extra) setNamingError(text);
        else setNotice(text);
      } finally {
        setCreatingPath(null);
      }
    },
    [select, refreshCatalog, showChat, prefs],
  );

  const dismissRail = useCallback(() => setRailOpen(false), []);

  // A new Codex session goes by a stand-in id until its first message is written; then the page follows the real one.
  const shownId = meta?.id;
  useEffect(() => {
    if (!meta || !target || meta.tool !== target.tool || meta.id === target.id) return;
    select(meta.tool, meta.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId]);

  const [answering, setAnswering] = useState(false);
  async function answerTrust(choice: "trust" | "cancel") {
    if (!meta) return;
    setAnswering(true);
    try {
      await api.answer(meta.tool, meta.id, choice);
      setNotice("");
      // The answer changes what the page may do (the question goes, the message box comes). On a slow link the
      // frame that says so can be lost with a stalled socket, which left the question up until a reload: so the
      // feed is told to make sure a frame arrives, as it is after a message is sent.
      session.checkLive();
    } catch (error) {
      setNotice(errorText((error as { code?: string }).code));
    } finally {
      setAnswering(false);
    }
  }

  async function closeSession() {
    if (state) closedByHand.current.add(state.key);
    try {
      await session.close();
    } catch (error) {
      setNotice(errorText((error as { code?: string }).code));
    }
  }

  /** `/model` sent from the message box, handed to the model chip: it opens its list, or switches to a named model. */
  const [modelCommand, setModelCommand] = useState<{ seq: number; args: string } | null>(null);
  const handleModelCommand = (args: string) => {
    if (!meta?.modelSwitch || !meta.sendEnabled) return false;
    // Claude Code takes `/model <name>` itself; only the bare command (its terminal picker) is answered here.
    if (meta.tool === "claude" && args) return false;
    setModelCommand((current) => ({ seq: (current?.seq ?? 0) + 1, args }));
    return true;
  };

  const [stopping, setStopping] = useState(false);
  async function interrupt() {
    if (!meta || stopping) return;
    setStopping(true);
    try {
      const { returned } = await api.interrupt(meta.tool, meta.id);
      if (returned?.length) returnToDraft(`${meta.tool}:${meta.id}`, returned);
      setNotice("");
    } catch (error) {
      setNotice(errorText((error as { code?: string }).code));
    } finally {
      setStopping(false);
    }
  }

  async function send(text: string, replaceDraft = false): Promise<boolean> {
    if (!meta) return false;
    try {
      await api.send(meta.tool, meta.id, text, replaceDraft);
      // The message shows through the live feed; if that feed has gone quiet, this brings it back.
      session.checkLive();
      setNotice("");
      syncCopyRef.current();
      return true;
    } catch (error) {
      const code = (error as { code?: string }).code;
      // Someone left words in the desktop app's box. From a phone there is no way to clear them by hand, so ask.
      if (code === "desktop_draft" && !replaceDraft) {
        const ok = window.confirm(
          tr(
            "电脑上的输入框里还有没发出去的文字。\n\n用这条消息替换它并发送吗？原来的文字会被清掉。",
            "The input box on the computer still has unsent words.\n\nReplace them with this message and send? The words there will be cleared.",
          ),
        );
        if (ok) return send(text, true);
      }
      if (code === "not_idle" && meta.tool === "codex" && !turnOpen(state)) {
        setNotice(tr("消息未发送。Codex 会话尚未接入，请稍后再试。", "Message not sent. The Codex session is not connected yet. Try again shortly."));
      } else if (code === "not_idle") {
        setNotice(meta.attached === "claude" ? tr("Claude 正在回复，等这一轮结束再发。", "Claude is replying. Send once this turn ends.") : tr("消息没有发出。这一轮还没结束，等它完成再发。", "The message was not sent. This turn has not ended; send once it finishes."));
      } else {
        setNotice(errorText(code));
      }
      return false;
    }
  }

  async function sendNow(text: string): Promise<boolean> {
    if (!meta) return false;
    try {
      await api.sendNow(meta.tool, meta.id, text);
      session.checkLive();
      setNotice("");
      syncCopyRef.current();
      return true;
    } catch (error) {
      setNotice(errorText((error as { code?: string }).code));
      return false;
    }
  }

  function placeOf(job: ScheduleJob): string {
    if (!catalog) return job.location;
    for (const group of [...catalog.claude, ...catalog.codex, ...catalog.cursor, ...(catalog.deepseek ?? []), ...(catalog.antigravity ?? [])]) {
      const found = group.sessions.find((item) => item.id === job.location);
      if (found) return found.title;
    }
    return job.location;
  }

  const status = describe(state);
  const title = meta?.title || summary?.title || tr("会话", "Conversation");
  const workspacePath = meta?.workspacePath || summary?.path || "";
  const localProject = target && workspacePath
    ? catalog?.[target.tool]?.find((group) => group.localId && withinWorkspacePath(group.path, workspacePath))
    : undefined;
  const localModeRef = useRef(localProject?.localMode);
  localModeRef.current = localProject?.localMode;
  const localState = useLocalState();
  const localId = localProject?.localId ?? "";
  const remoteCompute = localProject?.localMode === "remote";
  const hostFiles = !localProject?.localMode || usesCopy(localProject.localMode);
  const localAgentBound = Boolean(localId && localState.view?.agentProjects?.includes(localId));
  const localAgent = localId && localAgentBound ? localState.agents[localId] : undefined;
  const copy = localState.view?.projects.find((project) => project.id === localId);
  const remoteComputer = !localAgentBound && copy?.syncDevice && copy.syncDevice !== localState.view?.thisDevice
    ? copy.devices?.find((item) => item.id === copy.syncDevice) : undefined;
  const paused = !localAgentBound && copy?.syncDevice === null;
  // A local project's command line runs on the person's own computer, through the client paired with it. A synced
  // copy with no client keeps the host's command line, which works on the copy; a project whose files are only on
  // that computer has nowhere else to run, so its box says a client is needed. A user of 用户管理 has no command
  // line on the host at all, so in any local project theirs is the local one, client paired yet or not.
  const localCmd = Boolean(localProject) && (localAgentBound || !hostFiles || isMember());
  const localProgress = localId && !localAgentBound && !remoteComputer && !paused ? localState.progress[localId] : undefined;
  // A synced copy is brought up to date around each turn and at no other time by itself: once the message is sent,
  // so the AI works on what is on the computer now, and once the reply ends, so its edits come back. This page
  // syncs when it holds the folder; otherwise the computer that does is asked, or the paired Windows client.
  const syncCopyRef = useRef(() => {});
  syncCopyRef.current = () => {
    if (!copy || paused) return;
    if (localAgentBound) {
      // A remote-compute project syncs only where its host mirror is on; the server tells which.
      if (usesCopy(copy.mode) || copy.mirror) void localApi(localState.view!.owner, "/projects/" + copy.id + "/resync", "POST", {}).catch(() => {});
      return;
    }
    if (!usesCopy(copy.mode)) return;
    if (remoteComputer) {
      if (remoteComputer.phase === "ready" || remoteComputer.phase === "error") {
        void localApi(localState.view!.owner, "/projects/" + copy.id + "/sync", "POST", { device: remoteComputer.id }).catch(() => {});
      }
    } else if (localProgress?.phase === "ready" || localProgress?.phase === "error") {
      localProgress.run?.();
    }
  };
  // A page that has just loaded knows of no sync yet (that is kept per page). Opening a session of the project
  // brings the copy up to date by itself, once, without a banner or a button for the person to press.
  const firstSync = useRef(new Set<string>());
  const needsFirstSync = Boolean(localId) && localProgress?.phase === "ready" && !localProgress.last;
  useEffect(() => {
    if (!needsFirstSync || firstSync.current.has(localId)) return;
    firstSync.current.add(localId);
    localProgress?.run?.();
  }, [needsFirstSync, localId]);
  // Whether a round is under way, read from the transcript: `meta.status` is "running" for as long as the CLI is
  // attached, replying or not, so it never fell back when a reply ended and the copy was not synced afterwards.
  const replying = turnOpen(state);
  const wasReplying = useRef({ id: meta?.id, replying });
  useEffect(() => {
    const before = wasReplying.current;
    wasReplying.current = { id: meta?.id, replying };
    if (before.id === meta?.id && before.replying && !replying) syncCopyRef.current();
  }, [meta?.id, replying]);
  const localBadge = useMemo(() => {
    if (!localProject) return null;
    if (localProject.localMode === "remote") {
      if (!localAgentBound) return { tone: "is-warn", label: tr("远程计算 · 待配对", "Remote · Pair Agent") };
      if (!localAgent?.online || localState.offline) return { tone: "is-warn", label: tr("远程计算 · 离线", "Remote · Offline") };
      if (localAgent.running) return { tone: "is-live", label: tr("远程计算 · 执行中", "Remote · Running") };
      return { tone: "is-ok", label: tr("远程计算 · 在线", "Remote · Online") };
    }
    if (localProject.localMode === "ondemand") {
      if (localProgress?.phase === "connected") return { tone: "is-ok", label: tr("按需 · 已连接", "On demand · Connected") };
      if (localProgress?.phase === "permission") return { tone: "is-warn", label: tr("按需 · 需授权", "On demand · Authorize") };
      if (localProgress?.phase === "unbound") return { tone: "is-warn", label: tr("按需 · 未关联", "On demand · Unlinked") };
      if (localProgress?.phase === "other") return { tone: "is-muted", label: tr("按需 · 其他标签页", "On demand · Other tab") };
      if (localProgress?.phase === "error" || localState.offline) return { tone: "is-warn", label: tr("按需 · 已断开", "On demand · Offline") };
      return { tone: "is-muted", label: tr("按需访问", "On demand") };
    }
    if (localAgentBound) {
      if (localAgent?.online && localAgent.running) return { tone: "is-live", label: tr("本机 · 运行中", "PC · Running") };
      if (localAgent?.online && localAgent.error) return { tone: "is-warn", label: tr("本机 · 有异常", "PC · Attention") };
      if (localAgent?.online) return { tone: "is-ok", label: tr("本机 · 已连接", "PC · Online") };
      if (localAgent && !localAgent.online) return { tone: "is-warn", label: tr("本机 · 离线", "PC · Offline") };
      return { tone: "is-muted", label: tr("本机客户端", "PC Agent") };
    }
    if (paused) return { tone: "is-muted", label: tr("同步已暂停", "Sync paused") };
    if (remoteComputer) {
      const phase = remoteComputer.phase;
      if (phase === "syncing" || phase === "pending") return { tone: "is-live", label: tr("远程 · 同步中", "Remote · Syncing") };
      if (phase === "ready") return { tone: "is-ok", label: tr("远程 · 在线", "Remote · Online") };
      return { tone: "is-warn", label: phase === "offline" ? tr("远程 · 离线", "Remote · Offline") : tr("远程 · 需处理", "Remote · Check sync") };
    }
    const conflicts = localProgress?.conflicts?.length ?? 0;
    if (localProgress?.phase === "syncing") return { tone: "is-live", label: tr("本地 · 同步中", "Local · Syncing") };
    if (conflicts > 0) return { tone: "is-warn", label: tr(`本地 · ${conflicts} 个冲突`, `Local · ${conflicts} conflicts`) };
    if (localProgress?.phase === "error") return { tone: "is-warn", label: tr("本地 · 同步失败", "Local · Sync failed") };
    if (localProgress?.phase === "permission") return { tone: "is-warn", label: tr("本地 · 需授权", "Local · Authorize") };
    // Not synced since this page loaded: the pass that follows starts by itself, so it already reads as under way.
    if (localProgress?.phase === "ready" && !localProgress.last) return { tone: "is-live", label: tr("本地 · 同步中", "Local · Syncing") };
    if (localProgress?.phase === "ready" && localProgress.last) return { tone: "is-ok", label: tr("本地 · 已同步", "Local · Synced") };
    return { tone: "is-muted", label: tr("本地副本", "Local copy") };
  }, [localProject, localProgress, localAgentBound, localAgent, localState.offline, remoteComputer, paused]);

  const openLocalSettings = useCallback(() => {
    setSettingsStart("local");
    if (mobile) setScreen("settings");
    else setSettingsOpen(true);
  }, [mobile]);

  const startLocalProject = useCallback(
    (project: LocalProject) => {
      const candidates: ToolId[] = usesCopy(project.mode) ? shownTools : ["claude", "codex"];
      const creatable = (candidate: ToolId) =>
        candidates.includes(candidate) &&
        !offlineTools.includes(candidate) &&
        prefs?.capabilities?.create[candidate] !== false;
      const chosen = creatable(toolRef.current) ? toolRef.current : candidates.find(creatable);
      if (!chosen) {
        setNotice(
          !usesCopy(project.mode)
            ? tr("此项目需要可用的 Claude Code 或 Codex 命令行。", "This project requires an available Claude Code or Codex CLI.")
            : tr("当前没有可新建会话的 AI 工具，请先在设置中启用。", "No AI tool available to create a conversation. Enable one in Settings first."),
        );
        return;
      }
      setSettingsOpen(false);
      setPluginsOpen(false);
      setAdminOpen(false);
      setWorkflowsOpen(false);
      if (chosen !== toolRef.current) {
        toolRef.current = chosen;
        setTool(chosen);
      }
      setRailView("tool");
      void createSession({
        path: project.path,
        missing: false,
        sessions: [],
        projectName: project.name,
        localId: project.id,
        localMode: project.mode,
      });
    },
    [shownTools, offlineTools, prefs, createSession],
  );
  const sessionKey = target ? `${target.tool}:${target.id}` : "";
  const terminalPanelKey = workspacePath ? workspaceTerminalKey(workspacePath) : "";

  // Coming back to a session shows its command lines again if they were showing when it was left.
  useEffect(() => {
    setCmdOpenState(cmdShown.current.has(terminalPanelKey));
    setFilesOpen(false);
    setCmdMode("cmd");
  }, [sessionKey, terminalPanelKey]);

  const setCmdOpen = (next: boolean | ((open: boolean) => boolean)) => {
    setCmdOpenState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      if (value) cmdShown.current.add(terminalPanelKey);
      else cmdShown.current.delete(terminalPanelKey);
      return value;
    });
  };
  const setCmdOpenRef = useRef(setCmdOpen);
  setCmdOpenRef.current = setCmdOpen;

  // A file named in a reply: open the file browser at it.
  const [fileRequest, setFileRequest] = useState<OpenFileRequest | null>(null);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenFileRequest>).detail;
      if (!detail?.path) return;
      if (localModeRef.current === "remote") {
        setNotice(tr("项目文件位于配对电脑，请在该电脑上打开。", "Open this file on the paired computer."));
        return;
      }
      if (localModeRef.current === "ondemand") {
        setNotice(tr("按需访问项目的代码在你的浏览器本地目录中，请在本机编辑器打开查看。", "On-demand project files stay on your local computer. Open them in your local editor."));
        return;
      }
      setFileRequest(detail);
      setFilesOpen(true);
    };
    window.addEventListener(OPEN_FILE, onOpen);
    return () => window.removeEventListener(OPEN_FILE, onOpen);
  }, []);
  useEffect(() => setFileRequest(null), [sessionKey]);

  // A reply's "运行" button: open the command line and hand it the command, which it types once connected.
  const [runRequest, setRunRequest] = useState<RunRequest | null>(null);
  useEffect(() => {
    const onRun = (event: Event) => {
      const detail = (event as CustomEvent<RunRequest>).detail;
      if (!detail?.command) return;
      if (localModeRef.current === "remote") {
        if (!localState.view || !localAgent?.online) {
          setNotice(tr("请先连接远程计算客户端。", "Connect the remote compute Agent first."));
          return;
        }
        void localApi(localState.view.owner, "/projects/" + localId + "/command", "POST", { command: detail.command })
          .then(openLocalSettings, () => setNotice(tr("命令未送达，请检查客户端连接和运行状态。", "Command not sent. Check Agent availability and running commands.")));
        return;
      }
      if (localModeRef.current === "ondemand") {
        setNotice(tr("按需访问项目不包含服务端命令终端，请在本机运行命令。", "On-demand projects do not provide a server shell. Run the command on your computer."));
        return;
      }
      setRunRequest(detail);
      setCmdMode("cmd");
      setCmdOpenRef.current(true);
    };
    window.addEventListener(RUN_COMMAND, onRun);
    return () => window.removeEventListener(RUN_COMMAND, onRun);
  }, [localId, localState.view, localAgent?.online, openLocalSettings]);
  // A request belongs to the session it was clicked in.
  useEffect(() => setRunRequest(null), [sessionKey]);

  // A conversation that went away (its tool was switched off or closed) takes its screen with it.
  useEffect(() => {
    if (screen === "chat" && !target) leaveChat();
  }, [screen, target, leaveChat]);

  const conversationShown = !mobile || screen === "chat";
  const listShown = !mobile || screen === "list";
  // On a phone, going back to the list leaves the session even though it stays selected.
  // On a phone the last session stays chosen after going back to the list; it is only seen while its page is showing.
  const finished = useFinished(catalog, conversationShown ? sessionKey : "");
  const { lingering, readAt, remember: rememberWorkbench } = useLingering(finished, conversationShown ? sessionKey : "", catalog);
  // Today's figures only when the workbench is quiet: nothing replying, no unread reply, and no recently viewed reply lingering.
  const workbenchQuiet = useMemo(
    () => isWorkbenchQuiet(catalog, shownTools, offlineTools, finished, lingering),
    [catalog, shownTools, offlineTools, finished, lingering],
  );
  const homeCount = useMemo(() => {
    if (!catalog) return { all: 0, live: 0 };
    let all = 0;
    let live = 0;
    for (const item of shownTools) {
      if (offlineTools.includes(item)) continue;
      const seen = new Set<string>();
      for (const group of catalog[item] ?? []) {
        for (const session of group.sessions) {
          if (seen.has(session.id)) continue;
          if (session.working) {
            seen.add(session.id);
            all += 1;
            live += 1;
          } else if (finished.has(`${item}:${session.id}`)) {
            seen.add(session.id);
            all += 1;
          }
        }
      }
    }
    return { all, live };
  }, [catalog, shownTools, offlineTools, finished]);
  const tabs = mobile && screen !== "chat";
  const loadingId = target && (!state || state.phase === "loading" || state.opening) ? target.id : null;
  const canReopen = Boolean(
    target && state?.phase === "ready" && !state.opening && meta && !meta.readOnlyReason && meta.status !== "running" && meta.status !== "starting",
  );

  return (
    <div className={`shell${railOpen && !mobile ? " rail-shown" : ""}${mobile ? ` is-mobile on-${screen}` : ""}${!mobile && (pluginsOpen || adminOpen || workflowsOpen) ? " on-plugins" : ""}`}>
      <LocalSyncHost />
      {listShown && (
      <Sidebar
        mobile={mobile}
        view={railView}
        tool={tool}
        catalog={catalog}
        finished={finished}
        lingering={lingering}
        readAt={readAt}
        offline={offline}
        selectedId={target?.id ?? null}
        selectedTool={target?.tool ?? null}
        loadingId={loadingId}
        creatingPath={creatingPath}
        canCreate={prefs?.capabilities?.create[tool] ?? true}
        host={prefs?.host ?? ""}
        tools={shownTools}
        offlineTools={offlineTools}
        onSettings={openSettings}
        onHelp={isMember() ? undefined : () => mobile ? setScreen("help") : setHelpOpen(true)}
        onPlugins={
          // A user of 用户管理 gets none of this PC's plugins.
          isMember()
            ? undefined
            : () => {
                setWorkflowsOpen(false);
                setAdminOpen(false);
                setPluginsOpen(true);
              }
        }
        pluginsActive={!mobile && pluginsOpen}
        onAdmin={
          // A user of 用户管理 has nothing in 管理员, so the entry is not there for them.
          adminShown()
            ? () => {
                setPluginsOpen(false);
                setWorkflowsOpen(false);
                setAdminOpen(true);
              }
            : undefined
        }
        adminActive={!mobile && adminOpen}
        onWorkflows={
          WORKFLOWS_SHOWN && !isMember()
            ? () => {
                setPluginsOpen(false);
                setAdminOpen(false);
                setWorkflowsOpen(true);
              }
            : undefined
        }
        workflowsActive={WORKFLOWS_SHOWN && !mobile && workflowsOpen}
        onLogout={onLogout}
        onRunning={showRunning}
        pinned={prefs?.pinned ?? []}
        onPinned={showPinned}
        onTool={switchTool}
        onChoose={choose}
        onChooseIn={(item, id) => {
          if (railView === "running") rememberWorkbench(`${item}:${id}`);
          chooseIn(item, id);
        }}
        today={mobile && workbenchQuiet ? <TodayStats tools={shownTools} onOpen={chooseIn} compact /> : undefined}
        onCreate={createSession}
        onOpenFolder={() => {
          setNamingError("");
          setOpeningFolder(true);
        }}
        onDelete={(item, row) => {
          setRowDeleteError("");
          setRowDelete({ tool: item, id: row.id, title: row.title });
        }}
        onRename={(item, row) => setRowRename({ tool: item, id: row.id, title: row.title })}
        onDismiss={dismissRail}
      />
      )}
      {!mobile && <div className="rail-backdrop" onClick={dismissRail} />}

      {!mobile && pluginsOpen && (
        <main className="conversation plugin-page">
          <PluginsDialog
            variant="desk"
            installed={installed}
            context={{
              jobs,
              placeOf,
              catalog,
              prefs,
              onOpenSession: (nextTool, id) => {
                setPluginsOpen(false);
                chooseIn(nextTool, id);
                void refreshCatalog();
              },
            }}
            onOpenMarket={openMarket}
            onClose={() => setPluginsOpen(false)}
          />
        </main>
      )}

      {!mobile && adminOpen && (
        <main className="conversation plugin-page">
          <AdminDialog variant="desk" onClose={() => setAdminOpen(false)} />
        </main>
      )}

      {WORKFLOWS_SHOWN && !mobile && workflowsOpen && (
        <main className="conversation plugin-page">
          <Workflows
            variant="desk"
            catalog={catalog}
            tools={shownTools}
            onOpenSession={(item, id) => {
              setWorkflowsOpen(false);
              chooseIn(item, id);
            }}
            onOpenSettings={openWorkflowSettings}
          />
        </main>
      )}

      {conversationShown && !(!mobile && (pluginsOpen || adminOpen || workflowsOpen)) && (
      <main className="conversation">
        {!target && (
          <div className="welcome">
            <button type="button" className="quiet-button rail-open" onClick={() => setRailOpen(true)}>
              <MenuIcon />
              {tr("会话列表", "Conversations")}
            </button>
            {workbenchQuiet && <TodayStats tools={shownTools} onOpen={chooseIn} />}
            {railView === "pinned" ? (
              <>
                <h1>{tr("钉住的会话", "Pinned conversations")}</h1>
                <p>{tr("左侧是你在各个 AI 工具里钉住的会话，按工具分组。点开一条就能接着聊。", "On the left are the conversations you pinned in each AI tool, grouped by tool. Open one to carry on.")}</p>
                <p>{tr("要钉住一条会话，打开它，点右上角的钉；再点一次取消。钉只记在 MirrorMixCloud 里，不会改动 AI 工具自己的置顶。", "To pin a conversation, open it and click the pin at the top right; click again to unpin. Pins live only in MirrorMixCloud and do not change the AI tool's own pinning.")}</p>
              </>
            ) : railView === "running" ? null : usable ? (
              <>
                <h1>{tr("选一条会话，接着聊", "Pick a conversation and carry on")}</h1>
                <p>
                  {tr(
                    `左侧按工作区列出了这台机器上 ${toolName[tool]} 的会话。打开其中一条，MirrorMixCloud 会在它的工作区里接入进程，你在这里写的话会直接送进去。`,
                    `The list on the left shows this computer's ${toolName[tool]} conversations by workspace. Open one and MirrorMixCloud connects to it in its workspace, so what you write here goes straight in.`,
                  )}
                </p>
                <p>{tr("想从头开始，点工作区名字右边的加号。", "To start fresh, click the plus next to a workspace's name.")}</p>
              </>
            ) : shownTools.length === 0 ? (
              <>
                <h1>{tr("先选择要用的 AI 工具", "Choose the AI tools to use first")}</h1>
                <p>{tr("设置里一个工具都没有打开。选中的工具会显示在左侧。", "No tool is switched on in Settings. The tools you choose show on the left.")}</p>
                <button type="button" className="quiet-button" onClick={openSettings}>
                  {tr("打开设置", "Open settings")}
                </button>
              </>
            ) : (
              <>
                <h1>{tr("没有找到可用的 AI 工具", "No AI tool is ready")}</h1>
                <p>
                  {tr(
                    `这台电脑上没找到 ${shownTools.map((item) => toolName[item]).join("、")} 的命令行。按帮助里的说明装好并登录其中一个，这里会在几秒内自动恢复。`,
                    `No command line was found for ${shownTools.map((item) => toolName[item]).join(", ")} on this computer. Install and sign in to one as Help describes, and this page recovers within a few seconds.`,
                  )}
                </p>
                <button type="button" className="quiet-button" disabled={checking} onClick={() => void checkNow()}>
                  {checking && <Spinner />}
                  {checking ? tr("正在检测", "Checking") : tr("重新检测", "Check again")}
                </button>
              </>
            )}
            {notice && <p className="banner is-warning">{notice}</p>}
          </div>
        )}

        {target && (
          <>
            <header className="session-head">
              {mobile ? (
                <button type="button" className="icon-button back-button" aria-label={tr("返回会话列表", "Back to conversations")} onClick={leaveChat}>
                  <BackIcon />
                </button>
              ) : (
                <button type="button" className="icon-button rail-open" aria-label={tr("打开会话列表", "Open conversations")} onClick={() => setRailOpen(true)}>
                  <MenuIcon />
                </button>
              )}
              <div className="session-actions">
                {status.text && (
                  <span className={`status is-${status.tone}`} role="status" aria-live="polite">
                    {status.tone === "busy" ? <Spinner /> : <span className="dot" />}
                    {status.text}
                  </span>
                )}
                {canReopen && (
                  <button type="button" className="quiet-button" onClick={() => choose(target.id)}>
                    {tr("重新接入", "Reconnect")}
                  </button>
                )}
                {meta?.status === "running" && (
                  <button
                    type="button"
                    className="follow-button"
                    aria-label={meta.attached !== "process" ? tr("停止跟随", "Stop following") : tr("关闭进程", "Close the process")}
                    title={meta.attached !== "process" ? tr("正在跟随桌面端里的这条会话。点击停止跟随", "Following this conversation in the desktop app. Click to stop following") : tr("运行中。放上去后点击，关闭进程", "Running. Hover, then click to close the process")}
                    onClick={() => void closeSession()}
                  >
                    <span className="follow-ring" aria-hidden="true" />
                    <span className="follow-ring late" aria-hidden="true" />
                    <span className="follow-core" aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className={localProject && localBadge ? "session-name has-local" : "session-name"}>
                <h1 title={title}>{oneLine(title)}</h1>
                {localProject && localBadge && (
                  <button
                    type="button"
                    className="quiet-button local-shortcut"
                    title={tr("管理同步和配对电脑", "Manage sync and paired PC")}
                    onClick={openLocalSettings}
                  >
                    <span className={`local-dot ${localBadge.tone}`} aria-hidden="true" />
                    {localBadge.label}
                  </button>
                )}
              </div>
              {(() => {
                const isPinned = Boolean(prefs?.pinned?.includes(`${target.tool}:${target.id}`));
                return (
                  <button
                    type="button"
                    className={isPinned ? "icon-button session-pin is-on" : "icon-button session-pin"}
                    aria-pressed={isPinned}
                    aria-label={isPinned ? tr("取消钉住", "Unpin") : tr("钉住这条会话", "Pin this conversation")}
                    title={isPinned ? tr("取消钉住", "Unpin") : tr("钉住：放到左侧“钉住”里，随时打开", "Pin: keep it under Pinned on the left, to open any time")}
                    disabled={!prefs}
                    onClick={() => togglePin(target.tool, target.id)}
                  >
                    <PushpinIcon size={18} filled={isPinned} />
                  </button>
                );
              })()}
              {!mobile && meta && meta.status !== "starting" && (
                <div className="session-manage">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={tr("改名", "Rename")}
                    title={tr("改名", "Rename")}
                    onClick={() => setRowRename({ tool: meta.tool, id: meta.id, title })}
                  >
                    <EditIcon />
                  </button>
                  {meta.deletable && (
                    <button
                      type="button"
                      className="icon-button session-delete"
                      aria-label={tr("删除会话", "Delete conversation")}
                      title={tr("删除会话", "Delete conversation")}
                      onClick={() => {
                        setRowDeleteError("");
                        setRowDelete({ tool: meta.tool, id: meta.id, title });
                      }}
                    >
                      <TrashIcon />
                    </button>
                  )}
                </div>
              )}
            </header>
            <div className={`signal is-${status.tone}`} aria-hidden="true" />

            <div className="thread-stage">
              {notice && <p className="banner is-warning">{notice}</p>}
              {meta?.question === "trust" && (
                <div className="banner is-question" role="alertdialog" aria-label={tr("是否信任这个文件夹", "Trust this folder?")}>
                  <p>
                    {tr(`${meta.tool === "codex" ? "Codex" : "Claude"} 第一次在这个文件夹里以命令行运行，先确认是否信任`, `${meta.tool === "codex" ? "Codex" : "Claude"} is running from the command line in this folder for the first time. Do you trust `)}
                    <code>{workspacePath}</code>
                    {tr("。信任后它可以读写、执行这个文件夹里的文件，以后不会再问。", "? Once trusted it can read, write and run the files in this folder, and it will not ask again.")}
                  </p>
                  <div className="banner-actions">
                    <button type="button" className="quiet-button is-primary" disabled={answering} onClick={() => void answerTrust("trust")}>
                      {tr("信任并继续", "Trust and continue")}
                    </button>
                    <button type="button" className="quiet-button" disabled={answering} onClick={() => void answerTrust("cancel")}>
                      {tr("不信任", "Don't trust")}
                    </button>
                  </div>
                </div>
              )}
              {state?.openError && <p className="banner is-warning">{errorText(state.openError)}</p>}
              {meta?.readOnlyReason && <p className="banner">{errorText(meta.readOnlyReason)}</p>}
              {meta?.queueError && (
                <p className="banner is-warning">{tr("队列发送暂停。", "Queued delivery paused.")} {errorText(meta.queueError)}</p>
              )}
              {meta?.exitNote && meta.status !== "running" && !state?.opening && (
                <p className="banner is-warning">{tr("进程启动后就退出了，它最后输出的是：", "The process exited right after starting. Its last output was: ")}{meta.exitNote}</p>
              )}
              {localProject && (() => {
                const conflicts = localProgress?.conflicts?.length ?? 0;
                const requestAccess = () => {
                  if (!localProgress?.handle) return;
                  void localProgress.handle.requestPermission({ mode: "readwrite" }).then((perm) => {
                    if (perm === "granted") localProgress.run?.(undefined, localProject.localMode === "ondemand");
                  });
                };
                if (localProject.localMode === "ondemand") {
                  if (localProgress?.phase === "permission" && localProgress.handle) {
                    return (
                      <div className="banner is-warning local-banner" role="status">
                        <span>{tr("按需访问需要浏览器读写权限，授权后 AI 才能读写本地文件。", "On-demand access needs browser folder permission before AI can read or edit local files.")}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button is-primary" onClick={requestAccess}>{tr("重新授权并连接", "Authorize and connect")}</button>
                        </div>
                      </div>
                    );
                  }
                  if (localProgress?.phase === "error" || localProgress?.phase === "ready") {
                    return (
                      <div className="banner is-warning local-banner" role="status">
                        <span>{tr("按需访问连接已断开，重连后 AI 才能访问本地文件。", "On-demand bridge is disconnected. Reconnect so AI can access local files.")}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button is-primary" onClick={() => localProgress.run?.()}>{tr("重连", "Reconnect")}</button>
                          <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("设置", "Settings")}</button>
                        </div>
                      </div>
                    );
                  }
                  if (localProgress?.phase === "unbound") {
                    return (
                      <div className="banner is-warning local-banner" role="status">
                        <span>{tr("此浏览器尚未关联该按需工作区的本地文件夹。", "This browser has not linked the folder for this on-demand workspace yet.")}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button is-primary" onClick={openLocalSettings}>{tr("前往关联", "Link folder")}</button>
                        </div>
                      </div>
                    );
                  }
                  if (localProgress?.phase === "other") {
                    return (
                      <div className="banner local-banner" role="status">
                        <span>{tr("该按需工作区正由另一个标签页提供本地文件访问。", "Another tab is currently serving local files for this on-demand workspace.")}</span>
                      </div>
                    );
                  }
                  return null;
                }
                if (remoteCompute && !localAgent?.online) {
                  return <div className="banner is-warning local-banner" role="status">
                    <span>{tr("请连接远程计算客户端，文件和命令由配对电脑处理。", "Connect the Windows Agent to access files and run commands on the paired PC.")}</span>
                    <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("管理客户端", "Manage Agent")}</button>
                  </div>;
                }
                if (localAgentBound) {
                  if (localAgent && !localAgent.online) {
                    return (
                      <div className="banner is-warning local-banner" role="status">
                        <span>{tr("配对的 Windows 客户端当前离线，文件同步和本机命令已暂停。", "The paired Windows Agent is offline. Sync and local commands are paused.")}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("查看客户端", "Check Agent")}</button>
                        </div>
                      </div>
                    );
                  }
                  if (localAgent?.online && localAgent.running) {
                    return (
                      <div className="banner local-banner" role="status">
                        <span>{tr("配对电脑正在等待本机确认或执行命令…", "Paired PC is awaiting approval or running a command…")}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("查看输出", "View output")}</button>
                        </div>
                      </div>
                    );
                  }
                  if (localAgent?.online && localAgent.error) {
                    return (
                      <div className="banner is-warning local-banner" role="status">
                        <span>{tr("Windows 客户端提示：", "Windows Agent: ")}{localAgent.error}</span>
                        <div className="banner-actions">
                          <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("查看详情", "View details")}</button>
                        </div>
                      </div>
                    );
                  }
                  return null;
                }
                if (remoteComputer && remoteComputer.phase !== "ready") {
                  return <div className="banner local-banner" role="status">
                    <span>{remoteComputer.name} · {computerStatus(remoteComputer)}</span>
                    <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("同步设置", "Sync settings")}</button>
                  </div>;
                }
                if (conflicts > 0) {
                  return (
                    <div className="banner is-warning local-banner" role="status">
                      <span>{tr(`本地工作区有 ${conflicts} 个文件冲突，请先处理。`, `This local workspace has ${conflicts} file conflicts to resolve.`)}</span>
                      <div className="banner-actions">
                        <button type="button" className="quiet-button is-primary" onClick={openLocalSettings}>{tr("处理冲突", "Resolve conflicts")}</button>
                      </div>
                    </div>
                  );
                }
                if (localProgress?.phase === "permission" && localProgress.handle) {
                  return (
                    <div className="banner is-warning local-banner" role="status">
                      <span>{tr("本地工作区需要重新授权读写权限才能继续同步。", "Local workspace needs folder permission again to keep syncing.")}</span>
                      <div className="banner-actions">
                        <button type="button" className="quiet-button is-primary" onClick={requestAccess}>{tr("重新授权并同步", "Authorize and sync")}</button>
                      </div>
                    </div>
                  );
                }
                if (localProgress?.phase === "error") {
                  return (
                    <div className="banner is-warning local-banner" role="status">
                      <span>{localProblemText(localProgress.error)}</span>
                      <div className="banner-actions">
                        <button type="button" className="quiet-button is-primary" onClick={() => localProgress.run?.()}>{tr("重试同步", "Retry sync")}</button>
                        <button type="button" className="quiet-button" onClick={openLocalSettings}>{tr("设置", "Settings")}</button>
                      </div>
                    </div>
                  );
                }
                return null;
              })()}

              <MessageList session={session} state={state ?? PLACEHOLDER} />

              {meta?.prompt && meta.prompt.id !== "codex-session-lock" && <PromptCard key={meta.prompt.id} tool={target.tool} sessionId={target.id} prompt={meta.prompt} />}
              {/* What the terminal asks in a form the page cannot read as a menu: answered with keys, just above the box. */}
              {meta?.inputPrompt && meta.tool !== "codex" && !meta.prompt && (
                <TerminalAskCard
                  key={`${target.tool}:${target.id}`}
                  tool={target.tool}
                  sessionId={target.id}
                  screen={meta.inputPrompt}
                  mobile={mobile}
                  onOpenTerminal={() => { setCmdMode("terminal"); setCmdOpen(true); }}
                />
              )}

              {(hostFiles || localCmd) && <ActionDock
                tool={target.tool}
                id={target.id}
                workspacePath={workspacePath}
                cmdOpen={cmdOpen && cmdMode === "cmd"}
                filesOpen={filesOpen}
                // The host's command line is the PC owner's alone; a person's own computer is theirs to run on.
                onCmd={isMember() && !localCmd ? undefined : () => { setCmdMode("cmd"); setCmdOpen((open) => cmdMode === "cmd" ? !open : true); }}
                onFiles={hostFiles ? () => setFilesOpen((open) => !open) : undefined}
                mobile={mobile}
              />}

              {remoteCompute && copy?.mirror && <div className="banner local-banner">
                <AgentSyncProgress device={localAgent} mirror={copy.mirror} />
                <button type="button" className="quiet-button" onClick={() => {
                  setFileRequest(null);
                  setFilesOpen((open) => !open);
                }}>{tr("主机文件", "Host files")}</button>
              </div>}
              {filesOpen && target && workspacePath && (hostFiles || copy?.mirror) && (
                <FileBrowser tool={target.tool} id={target.id} cwd={workspacePath} mobile={mobile} reveal={fileRequest} onClose={() => setFilesOpen(false)} />
              )}

              {cmdOpen && cmdMode === "cmd" && localCmd && localState.view && (
                <LocalCmdBox
                  owner={localState.view.owner}
                  projectId={localId}
                  // Paired, but not heard from yet on this page: shown as offline until the first answer.
                  device={localAgent ?? (localAgentBound ? { id: localId, folder: "", online: false, running: false, exitCode: null, output: "", error: "" } : undefined)}
                  remote={remoteCompute}
                  canPair={localProject?.localMode !== "ondemand"}
                  mobile={mobile}
                  onClose={() => setCmdOpen(false)}
                  onPair={openLocalSettings}
                />
              )}
              {cmdOpen && target && workspacePath && !(localCmd && cmdMode === "cmd") && (hostFiles || (remoteCompute && cmdMode === "terminal")) && (
                <CmdBox
                  tool={target.tool}
                  id={target.id}
                  cwd={workspacePath}
                  mobile={mobile}
                  mode={cmdMode}
                  runRequest={runRequest}
                  onRan={(seq) => setRunRequest((current) => (current?.seq === seq ? null : current))}
                  onClose={() => setCmdOpen(false)}
                />
              )}

              <Composer
              key={`${target.tool}:${target.id}`}
              sessionKey={`${target.tool}:${target.id}`}
              uploadTo={{ tool: target.tool, id: target.id }}
              enabled={state?.phase === "ready" && (target.tool === "codex"
                || Boolean(!state.opening && (meta?.sendEnabled ||
                  (target.tool === "claude" && meta?.status === "running" && !meta.inputPrompt && turnOpen(state)))))}
              canEditDraft={target.tool === "codex" ? state?.phase === "ready" : undefined}
              placeholder={composerHint(state)}
              mobile={mobile}
              clearOnSend={target.tool === "cursor"}
              respondingPlaceholder={target.tool === "cursor" || target.tool === "codex" ? tr("消息响应中", "Replying") : undefined}
              queue={
                target.tool === "cursor"
                  ? state?.messages.filter((message) => message.id.startsWith("queued-")).map((message) => message.text)
                  : undefined
              }
              onSend={send}
              busy={meta?.status === "running" && turnOpen(state)}
              stopping={stopping}
              onStop={() => void interrupt()}
              onSendNow={target.tool === "cursor" ? sendNow : undefined}
              loadCommands={() => api.slashCommands(target.tool, target.id).then((result) => result.commands)}
              onModelCommand={handleModelCommand}
              tools={
                meta && (
                  <>
                    <ModelChip
                      key={`${meta.tool}:${meta.id}`}
                      tool={meta.tool}
                      sessionId={meta.id}
                      command={modelCommand}
                      model={meta.model}
                      effort={meta.effort}
                      canSwitch={Boolean(meta.modelSwitch && meta.sendEnabled)}
                      busy={turnOpen(state)}
                      onSwitch={send}
                    />
                    {meta.contextTokens && meta.contextTokens > 0 ? (
                      <span
                        className="context-chip"
                        title={tr(
                          `当前上下文约 ${meta.contextTokens.toLocaleString("en-US")} tokens`,
                          `Current context: ~${meta.contextTokens.toLocaleString("en-US")} tokens`,
                        )}
                      >
                        {formatContextTokens(meta.contextTokens)}
                      </span>
                    ) : null}
                  </>
                )
              }
            />
            </div>
          </>
        )}
      </main>
      )}

      {mobile && screen === "plugins" && (
        <PluginsDialog
          key={pluginStart ?? "list"}
          variant="page"
          startWith={pluginStart}
          installed={installed}
          context={{
            jobs,
            placeOf,
            mobile: true,
            catalog,
            prefs,
            onOpenSession: (nextTool, id) => {
              chooseIn(nextTool, id);
              void refreshCatalog();
            },
          }}
          onOpenMarket={openMarket}
          onClose={leavePlugins}
        />
      )}

      {mobile && screen === "admin" && <AdminDialog variant="page" onClose={leaveAdmin} />}

      {!isMember() && mobile && screen === "help" && <HelpDialog variant="page" onClose={() => setScreen("list")} />}

      {WORKFLOWS_SHOWN && mobile && screen === "workflows" && <Workflows variant="page" catalog={catalog} tools={shownTools} onOpenSession={chooseIn} onOpenSettings={openWorkflowSettings} />}

      {mobile && screen === "settings" && (
        <SettingsDialog
          key={settingsStart ?? "settings"}
          variant="page"
          host={prefs?.host ?? ""}
          onLogout={onLogout}
          onPlugins={showPlugins}
          onAdmin={adminShown() ? showAdmin : undefined}
          pluginCount={installed?.length ?? null}
          prefs={prefs}
          quotas={catalog?.quotas}
          checking={checking}
          checkedAt={checkedAt}
          error={settingsError}
          installed={installed}
          pluginBusy={pluginBusy}
          onPlugin={(id, add) => void changePlugin(id, add)}
          startAt={settingsStart}
          localProjectId={localProject?.localId}
          onStartLocalProject={startLocalProject}
          onToggle={toggleTool}
          onLanguageChange={(language) => void changeLanguage(language)}
          onRestoreDefaults={restoreDefaults}
          onCheck={() => void checkNow()}
          onClose={() => setScreen("list")}
        />
      )}


      {tabs && (
        <nav className="tabbar" aria-label={tr("主导航", "Main navigation")}>
          {TABS.filter((item) => WORKFLOWS_SHOWN || item.key !== "workflows").map(({ key, label, Icon }) => {
            const on = screen === "list" ? key === LIST_TAB[railView] : screen === key || (key === "settings" && (screen === "plugins" || screen === "admin"));
            return (
              <button
                key={key}
                type="button"
                className={on ? "tab is-on" : "tab"}
                aria-current={on ? "page" : undefined}
                aria-label={key === "home" && homeCount.all ? tr(`${label()}，${homeCount.all} 个会话正在回复或有新回复`, `${label()}, ${homeCount.all} conversations replying or with new replies`) : label()}
                onClick={() => {
                  if (key === "home") {
                    showRunning();
                    setScreen("list");
                  } else if (key === "sessions") {
                    // 会话 always opens on its first tab, 钉住, instead of coming back to whichever tool was
                    // last open inside it: the pins are the short list kept by hand, so that is where a tap
                    // on 会话 should land every time.
                    showPinned();
                    setScreen("list");
                  } else {
                    pluginsEntry.current = false;
                    adminEntry.current = false;
                    // The 设置 tab always opens on its first page, not on 插件市场 where the market icon last sent it.
                    if (key === "settings") setSettingsStart(undefined);
                    setScreen(key);
                  }
                }}
              >
                <span className="tab-icon">
                  <Icon />
                  {key === "home" && homeCount.all > 0 && (
                    <span className={homeCount.live ? "tab-badge is-live" : "tab-badge"}>{homeCount.all > 99 ? "99+" : homeCount.all}</span>
                  )}
                </span>
                <span className="tab-label">{label()}</span>
              </button>
            );
          })}
        </nav>
      )}

      {!mobile && settingsOpen && (
        <SettingsDialog
          prefs={prefs}
          quotas={catalog?.quotas}
          checking={checking}
          checkedAt={checkedAt}
          error={settingsError}
          installed={installed}
          pluginBusy={pluginBusy}
          onPlugin={(id, add) => void changePlugin(id, add)}
          startAt={settingsStart}
          localProjectId={localProject?.localId}
          onStartLocalProject={startLocalProject}
          onToggle={toggleTool}
          onLanguageChange={(language) => void changeLanguage(language)}
          onRestoreDefaults={restoreDefaults}
          onCheck={() => void checkNow()}
          onClose={closeSettings}
        />
      )}

      {!isMember() && !mobile && helpOpen && <HelpDialog onClose={() => setHelpOpen(false)} />}

      {rowDelete && (
        <ConfirmDialog
          title={tr(`删除“${oneLine(rowDelete.title)}”？`, `Delete "${oneLine(rowDelete.title)}"?`)}
          confirmLabel={tr("删除", "Delete")}
          busyLabel={tr("正在删除", "Deleting")}
          danger
          centered
          busy={rowDeleting}
          error={rowDeleteError}
          onCancel={() => setRowDelete(null)}
          onConfirm={() => {
            const doomed = rowDelete;
            setRowDeleting(true);
            api.deleteSession(doomed.tool, doomed.id).then(
              async ({ removed }) => {
                setRowDeleting(false);
                setRowDelete(null);
                if (target?.tool === doomed.tool && (target.id === doomed.id || meta?.id === doomed.id)) clear();
                await refreshCatalog();
                setNotice(removed === "trash" ? tr("会话已删除，文件放进了回收站。", "Conversation deleted. Its file is in the Recycle Bin.") : tr("会话已从列表移除。", "Conversation removed from the list."));
              },
              (error) => {
                setRowDeleting(false);
                setRowDeleteError(errorText((error as { code?: string }).code));
              },
            );
          }}
        >
          <p>
            {rowDelete.tool === "cursor" || rowDelete.tool === "deepseek" || rowDelete.tool === "antigravity"
              ? tr(`${toolName[rowDelete.tool]} 的会话只会从这里的列表移除，${toolName[rowDelete.tool]} 里还在。`, `A ${toolName[rowDelete.tool]} conversation is only removed from this list; it stays in ${toolName[rowDelete.tool]}.`)
              : tr("会话会从列表移除。已有的命令行记录文件会移到回收站。", "The conversation will be removed from the list. Existing command-line records go to the Recycle Bin.")}
          </p>
        </ConfirmDialog>
      )}

      {rowRename && (
        <RenameSessionDialog
          title={rowRename.title}
          onCancel={() => setRowRename(null)}
          onSave={async (name) => {
            await api.renameSession(rowRename.tool, rowRename.id, name);
            setRowRename(null);
            await refreshCatalog();
          }}
        />
      )}

      {naming && (
        <NewSessionDialog
          // The + of one of the user's folders starts there; 新建会话 starts with the folder left to fill in.
          folder={cleanFolderName(naming.memberPath) ?? ""}
          busy={creatingPath !== null}
          error={namingError}
          onCancel={() => setNaming(null)}
          onConfirm={(name, folder) => void createSession(naming, { name, folder })}
        />
      )}

      {openingFolder && (
        <OpenFolderDialog
          busy={creatingPath !== null}
          error={namingError}
          onCancel={() => setOpeningFolder(false)}
          onConfirm={(name, folder) => void createSession({ path: folder, missing: false, sessions: [] }, { name, openFolder: true })}
        />
      )}

    </div>
  );
}

/** The phone's tab bar, in the desktop bar's order: what spans every tool first, then the tools, then the rest. */
const TABS = [
  { key: "home", label: () => tr("工作台", "Home"), Icon: () => <WorkbenchIcon /> },
  { key: "sessions", label: () => tr("会话", "Chats"), Icon: ChatsIcon },
  { key: "workflows", label: () => tr("工作流", "Workflows"), Icon: () => <FlowIcon size={22} /> },
  { key: "settings", label: () => tr("设置", "Settings"), Icon: GearIcon },
] as const;

/** Which tab the list screen belongs to, by what it is showing. */
const LIST_TAB: Record<RailView, (typeof TABS)[number]["key"]> = { running: "home", tool: "sessions", pinned: "sessions" };

const PLACEHOLDER: SessionState = {
  key: "",
  phase: "loading",
  meta: null,
  messages: [],
  offset: 0,
  total: 0,
  link: "connecting",
  opening: false,
  openError: null,
  older: "idle",
};
