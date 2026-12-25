import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ALL_TOOLS,
  api,
  type Catalog,
  type GitActionResult,
  type GitBranchInfo,
  type GitCommitDetail,
  type GitCommitSummary,
  type GitDiffResult,
  type GitDiscoveredRepo,
  type GitRepoDetail,
  type GitRepoSummary,
  type GitStashItem,
  type SessionSummary,
  type ToolId,
  type ToolPrefs,
} from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { currentLanguage, tr, uiLocale } from "./i18n";
import {
  BackIcon,
  ChevronIcon,
  CloseIcon,
  DownIcon,
  GitIcon,
  PlusIcon,
  PushpinIcon,
  RefreshIcon,
  SendIcon,
  Spinner,
  TrashIcon,
} from "./icons";
import { byServer } from "./platform";
import { toolName } from "./text";
import { useMobile } from "./useMobile";

export interface GitManagerProps {
  mobile?: boolean;
  headerSlot?: HTMLElement | null;
  catalog?: Catalog | null;
  prefs?: ToolPrefs | null;
  onOpenSession?: (tool: ToolId, id: string) => void;
}

type RepoFilter = "all" | "dirty" | "sync";
type RightTab = "history" | "branches" | "stashes";
type MobileTab = "workspace" | "history" | "branches" | "stashes";

interface PendingPromptModal {
  kind: "needs_pull" | "dirty_pull";
  repoId: string;
  repoName: string;
  changedCount?: number;
  message?: string;
  output?: string;
}

interface NoticeBanner {
  tone: "ok" | "warn" | "bad";
  text: string;
  output?: string;
}

interface DiffModalState {
  title: string;
  filePath?: string;
  staged?: boolean;
  canManageFile?: boolean;
}

function normPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function shortPath(fullPath: string): string {
  const parts = fullPath.replaceAll("\\", "/").split("/").filter(Boolean);
  if (parts.length <= 3) return fullPath;
  return `…/${parts.slice(-3).join("/")}`;
}

function relativeTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return tr(`${mins} 分钟前`, `${mins}m ago`);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tr(`${hours} 小时前`, `${hours}h ago`);
  const days = Math.floor(hours / 24);
  if (days < 30) return tr(`${days} 天前`, `${days}d ago`);
  return new Date(ms).toLocaleDateString(uiLocale(), { month: "2-digit", day: "2-digit" });
}

function errorMessage(error: unknown): string {
  if (error instanceof TypeError) {
    return tr("连不上 MirrorMixCloud，请稍后再试。", "Cannot reach MirrorMixCloud. Please try again.");
  }
  const err = error as { code?: string; detail?: string; message?: string };
  switch (err.code) {
    case "git_not_installed":
      return tr("这台电脑上没有找到 git 命令，请先安装 Git。", "Git was not found on this computer. Install Git first.");
    case "git_not_repo":
      return tr("该目录不是有效的 Git 仓库，请检查路径。", "That folder is not a valid Git repository.");
    case "git_path_required":
      return tr("请填写或选择至少一个仓库目录。", "Enter or select at least one repository folder.");
    case "git_repo_missing":
      return tr("该仓库已不在托管列表中，已为你刷新。", "This repository is no longer in your list.");
    case "git_busy":
      return tr("该仓库正在执行另一个 Git 操作，请稍候。", "Another Git operation is already running in this repository.");
    case "git_no_remote":
      return tr("这个仓库还没有配置远端地址（remote），只能本地提交。", "This repository has no remote configured yet.");
    case "git_detached_head":
      return tr("当前处于游离 HEAD 状态，请先切换到某个分支再推送。", "HEAD is detached. Switch to a branch before pushing.");
    case "git_bad_branch":
      return tr("分支名称不合法，请换一个名称。", "Invalid branch name.");
    case "git_branch_exists":
      return tr("这个分支名已经存在了，请换一个新的分支名。", "A branch with that name already exists. Choose another name.");
    case "git_instruction_required":
      return tr("请填写想让 AI 处理的具体要求。", "Please enter what you want AI to do.");
    case "git_bad_stash":
      return tr("暂存记录已失效，请刷新后再试。", "That stash entry is no longer valid.");
    case "git_cannot_undo":
      return tr("当前状态不支持撤销上次提交（可能已推送或没有前置提交）。", "Cannot undo the last commit in the current state.");
    case "git_no_conflict":
      return tr("当前仓库没有待处理的冲突。", "There are no unresolved conflicts in this repository.");
    case "git_limit":
      return tr("最多托管 200 个 Git 仓库。", "Up to 200 Git repositories can be tracked.");
    case "tool_disabled":
    case "tool_not_running":
      return tr("所选 AI 工具当前不可用，请换一个工具或在设置中开启。", "The selected AI tool is not available right now.");
    default:
      return err.detail || tr("操作未能完成，请展开详细信息查看原因。", "Operation failed. Check details below.");
  }
}

function sortRepos(repos: GitRepoSummary[]): GitRepoSummary[] {
  const rank = (repo: GitRepoSummary): number => {
    if (repo.pinned) return 0;
    if (repo.conflictCount > 0 || repo.state !== "none") return 1;
    if (repo.changedCount > 0 || repo.ahead > 0) return 2;
    if (repo.behind > 0) return 3;
    if (repo.missing) return 5;
    return 4;
  };
  return [...repos].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const ta = a.lastCommit?.date ? Date.parse(a.lastCommit.date) : 0;
    const tb = b.lastCommit?.date ? Date.parse(b.lastCommit.date) : 0;
    if (ta !== tb) return tb - ta;
    return a.name.localeCompare(b.name);
  });
}

function fileStatusTag(kind: string): { code: string; tone: string } {
  switch (kind) {
    case "added":
    case "A":
      return { code: "A", tone: "add" };
    case "untracked":
      return { code: "?", tone: "add" };
    case "deleted":
    case "D":
      return { code: "D", tone: "del" };
    case "renamed":
    case "R":
      return { code: "R", tone: "mod" };
    case "conflicted":
      return { code: "!", tone: "conflict" };
    default:
      return { code: "M", tone: "mod" };
  }
}

function splitFilePath(filePath: string): { name: string; dir: string } {
  const normalized = filePath.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { name: normalized, dir: "" };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

function DiffModal({
  title,
  diff,
  loading,
  wrap,
  onToggleWrap,
  onClose,
  mobile,
  extraActions,
}: {
  title: string;
  diff: GitDiffResult | null;
  loading: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  onClose: () => void;
  mobile: boolean;
  extraActions?: React.ReactNode;
}) {
  const lines = useMemo(() => (diff?.diff ? diff.diff.split(/\r?\n/) : []), [diff]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className={mobile ? "git-diff-modal-backdrop is-mobile" : "git-diff-modal-backdrop"}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className={mobile ? "git-diff-modal is-mobile" : "git-diff-modal"} role="dialog" aria-modal="true" aria-label={title}>
        <header className="git-diff-head">
          <div className="git-diff-title-wrap">
            {mobile && (
              <button type="button" className="icon-button" aria-label={tr("返回", "Back")} onClick={onClose}>
                <BackIcon />
              </button>
            )}
            <strong className="git-diff-title mono" title={title}>
              {title}
            </strong>
          </div>
          <div className="git-diff-tools">
            {extraActions}
            <button
              type="button"
              className={wrap ? "quiet-button is-small is-active" : "quiet-button is-small"}
              onClick={onToggleWrap}
            >
              {tr("换行", "Wrap")}
            </button>
            {!mobile && (
              <button type="button" className="icon-button is-tiny" aria-label={tr("关闭差异预览", "Close diff")} onClick={onClose}>
                <CloseIcon />
              </button>
            )}
          </div>
        </header>
        <div className={wrap ? "git-diff-body is-wrap" : "git-diff-body"}>
          {loading ? (
            <p className="git-empty-note">
              <Spinner /> {tr("正在加载差异…", "Loading diff…")}
            </p>
          ) : !diff ? (
            <p className="git-empty-note">{tr("没有可显示的差异内容。", "No diff available.")}</p>
          ) : diff.binary ? (
            <p className="git-empty-note">{tr("这是二进制文件，暂不支持文本差异预览。", "Binary file: text diff preview is unavailable.")}</p>
          ) : lines.length === 0 ? (
            <p className="git-empty-note">{tr("没有可显示的文本差异。", "No text changes to display.")}</p>
          ) : (
            <>
              {diff.truncated && (
                <p className="git-diff-note">{tr("改动内容较大，仅展示前 200 KB。", "Diff is large; showing the first 200 KB.")}</p>
              )}
              <pre className="git-diff-code">
                {lines.map((line, idx) => {
                  let cls = "git-diff-line";
                  if (line.startsWith("<<<<<<<") || line.startsWith("=======") || line.startsWith(">>>>>>>")) {
                    cls += " is-marker";
                  } else if (line.startsWith("@@")) {
                    cls += " is-hunk";
                  } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
                    cls += " is-meta";
                  } else if (line.startsWith("+")) {
                    cls += " is-add";
                  } else if (line.startsWith("-")) {
                    cls += " is-del";
                  }
                  return (
                    <div key={idx} className={cls}>
                      {line || " "}
                    </div>
                  );
                })}
              </pre>
            </>
          )}
        </div>
      </section>
    </div>
  );
}

function ImportRepoModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (repos: GitRepoSummary[]) => void;
}) {
  const [tab, setTab] = useState<"discover" | "manual">("discover");
  const [discovered, setDiscovered] = useState<GitDiscoveredRepo[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [manualPath, setManualPath] = useState("");
  const [manualName, setManualName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api
      .gitDiscover()
      .then((res) => {
        if (!alive) return;
        setDiscovered(res.repos);
      })
      .catch((err) => {
        if (!alive) return;
        setDiscovered([]);
        setError(errorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, []);

  const available = useMemo(() => (discovered ?? []).filter((item) => !item.alreadyAdded), [discovered]);

  const togglePath = (repoPath: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(repoPath)) next.delete(repoPath);
      else next.add(repoPath);
      return next;
    });
  };

  const selectAllAvailable = () => {
    if (selected.size === available.length) setSelected(new Set());
    else setSelected(new Set(available.map((item) => item.path)));
  };

  const selectDirtyAvailable = () => {
    setSelected(new Set(available.filter((item) => item.changedCount > 0).map((item) => item.path)));
  };

  const submit = async () => {
    setError("");
    const locale = currentLanguage();
    if (tab === "discover") {
      if (selected.size === 0) {
        setError(tr("请至少勾选一个要托管的仓库。", "Select at least one repository to import."));
        return;
      }
      setBusy(true);
      try {
        const res = await api.gitAddRepos([...selected], { locale });
        onImported(res.repos);
        onClose();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }

    const trimmed = manualPath.trim();
    if (!trimmed) {
      setError(tr("请输入本机 Git 仓库文件夹的完整路径。", "Enter the full folder path of a local Git repository."));
      return;
    }
    setBusy(true);
    try {
      const res = await api.gitAddRepos([trimmed], { name: manualName.trim() || undefined, locale });
      onImported(res.repos);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={tr("添加 Git 仓库", "Add Git repositories")}
      confirmLabel={
        tab === "discover"
          ? selected.size > 0
            ? tr(`导入已选 (${selected.size})`, `Import selected (${selected.size})`)
            : tr("导入所选", "Import selected")
          : tr("添加仓库", "Add repository")
      }
      busyLabel={tr("正在添加", "Adding")}
      busy={busy}
      error={error}
      confirmDisabled={tab === "discover" ? selected.size === 0 : !manualPath.trim()}
      centered
      onConfirm={() => void submit()}
      onCancel={onClose}
    >
      <div className="git-modal-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "discover"}
          className={tab === "discover" ? "is-active" : ""}
          onClick={() => {
            setTab("discover");
            setError("");
          }}
        >
          {tr("从现有项目勾选", "Pick from projects")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "manual"}
          className={tab === "manual" ? "is-active" : ""}
          onClick={() => {
            setTab("manual");
            setError("");
          }}
        >
          {tr("手动输入路径", "Enter path")}
        </button>
      </div>

      {tab === "discover" ? (
        <div className="git-discover-box">
          {discovered === null ? (
            <p className="git-empty-note">
              <Spinner /> {tr("正在扫描现有工作区里的 Git 仓库…", "Scanning workspaces for Git repositories…")}
            </p>
          ) : discovered.length === 0 ? (
            <p className="git-empty-note">
              {tr("没有在现有 AI 会话目录里找到 Git 仓库，可以切换到「手动输入路径」添加。", "No Git repositories found in existing workspaces. Switch to Enter path to add one manually.")}
            </p>
          ) : (
            <>
              {available.length > 0 && (
                <div className="git-discover-actions">
                  <button type="button" className="quiet-button is-small" onClick={selectAllAvailable}>
                    {selected.size === available.length ? tr("取消全选", "Clear all") : tr(`全选未添加 (${available.length})`, `Select all (${available.length})`)}
                  </button>
                  {available.some((item) => item.changedCount > 0) && (
                    <button type="button" className="quiet-button is-small" onClick={selectDirtyAvailable}>
                      {tr("仅选有改动的", "Select dirty only")}
                    </button>
                  )}
                </div>
              )}
              <ul className="git-discover-list">
                {discovered.map((item) => {
                  const checked = item.alreadyAdded || selected.has(item.path);
                  return (
                    <li key={item.path} className={item.alreadyAdded ? "git-discover-item is-added" : "git-discover-item"}>
                      <label>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={item.alreadyAdded}
                          onChange={() => togglePath(item.path)}
                        />
                        <span className="git-discover-info">
                          <span className="git-discover-head">
                            <strong>{item.name}</strong>
                            <span className="git-pill is-branch">{item.branch || "HEAD"}</span>
                            {item.changedCount > 0 && (
                              <span className="git-pill is-dirty">{tr(`${item.changedCount} 改动`, `${item.changedCount} changed`)}</span>
                            )}
                            {item.alreadyAdded && <span className="git-pill is-muted">{tr("已托管", "Added")}</span>}
                          </span>
                          <span className="git-discover-meta">
                            <span className="mono">{shortPath(item.path)}</span>
                            {item.lastCommitAt && <span>{relativeTime(item.lastCommitAt)}</span>}
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      ) : (
        <div className="git-manual-form">
          <label>
            {tr("仓库目录路径", "Repository folder path")}
            <input
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder={byServer("E:\\project\\my-app", "/Users/me/project/my-app")}
              spellCheck={false}
              autoFocus
            />
          </label>
          <label>
            {tr("显示名称（可选）", "Display name (optional)")}
            <input
              value={manualName}
              maxLength={80}
              onChange={(e) => setManualName(e.target.value)}
              placeholder={tr("留空默认使用文件夹名", "Defaults to the folder name")}
            />
          </label>
        </div>
      )}
    </ConfirmDialog>
  );
}

function defaultFeatureBranchName(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `feat/${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
}

function CommitToBranchModal({
  repo,
  initialMessage,
  onClose,
  onDone,
}: {
  repo: GitRepoSummary;
  initialMessage: string;
  onClose: () => void;
  onDone: (result: GitActionResult, branchName: string) => void;
}) {
  const [branchName, setBranchName] = useState(() => defaultFeatureBranchName());
  const [message, setMessage] = useState(initialMessage);
  const canSyncRemote = repo.hasRemote && !repo.detached;
  const [syncBase, setSyncBase] = useState(canSyncRemote);
  const [mergeBase, setMergeBase] = useState(canSyncRemote);
  const [pushNewBranch, setPushNewBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    const trimmed = branchName.trim();
    if (!trimmed) {
      setError(tr("请填写新分支名称。", "Enter a new branch name."));
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await api.gitCommitToBranch(repo.id, {
        branchName: trimmed,
        message: message.trim() || undefined,
        syncBase: canSyncRemote && syncBase,
        mergeBase: canSyncRemote && syncBase && mergeBase,
        pushNewBranch: canSyncRemote && pushNewBranch,
        locale: currentLanguage(),
      });
      onDone(res, trimmed);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={tr("提交到新分支（保护当前分支）", "Commit to new branch")}
      confirmLabel={
        canSyncRemote && syncBase
          ? tr("存到新分支并同步远端", "Save to branch & sync")
          : tr("创建分支并提交", "Create branch & commit")
      }
      busyLabel={tr("正在执行", "Working")}
      busy={busy}
      error={error}
      confirmDisabled={!branchName.trim()}
      centered
      onConfirm={() => void submit()}
      onCancel={onClose}
    >
      <p className="git-handoff-lead">
        {tr(
          `将把本地 ${repo.changedCount} 个改动安全提交到新分支，不污染原分支「${repo.branch}」。`,
          `Commits your ${repo.changedCount} local change(s) onto a new branch without polluting "${repo.branch}".`,
        )}
      </p>
      <div className="git-manual-form">
        <label>
          {tr("新分支名称", "New branch name")}
          <input
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="feat/my-feature"
            spellCheck={false}
            autoFocus
          />
        </label>
        <label>
          {tr("提交说明（留空自动生成）", "Commit message (auto-filled if blank)")}
          <input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={repo.autoMessage || tr("留空自动生成改动摘要", "Auto summary if blank")}
          />
        </label>
      </div>
      {canSyncRemote && (
        <div className="git-branch-options">
          <label className="git-check-row">
            <input
              type="checkbox"
              checked={syncBase}
              onChange={(e) => {
                const next = e.target.checked;
                setSyncBase(next);
                if (!next) setMergeBase(false);
              }}
            />
            <span>
              {tr(`同时将原分支「${repo.branch}」拉取到远端最新`, `Also fast-forward "${repo.branch}" to remote latest`)}
            </span>
          </label>
          <label className={syncBase ? "git-check-row" : "git-check-row is-disabled"}>
            <input
              type="checkbox"
              checked={syncBase && mergeBase}
              disabled={!syncBase}
              onChange={(e) => setMergeBase(e.target.checked)}
            />
            <span>
              {tr("顺便把远端最新更新合并进这个新分支（如有冲突可一键移交 AI）", "Also merge those remote updates into the new branch")}
            </span>
          </label>
          <label className="git-check-row">
            <input type="checkbox" checked={pushNewBranch} onChange={(e) => setPushNewBranch(e.target.checked)} />
            <span>{tr("完成后顺便推送新分支到远端（默认不推送）", "Also push the new branch to remote (off by default)")}</span>
          </label>
        </div>
      )}
    </ConfirmDialog>
  );
}

function AiHandoffModal({
  mode: handoffMode = "conflict",
  detail,
  catalog,
  prefs,
  onClose,
  onHandedOff,
}: {
  mode?: "conflict" | "assist";
  detail: GitRepoDetail;
  catalog?: Catalog | null;
  prefs?: ToolPrefs | null;
  onClose: () => void;
  onHandedOff: (tool: ToolId, sessionId: string) => void;
}) {
  const isAssist = handoffMode === "assist";
  const repoNorm = normPath(detail.repo.path);

  const usableTools = useMemo(() => {
    const enabled = prefs?.tools?.length ? prefs.tools : ALL_TOOLS;
    return enabled.filter((tool) => prefs?.status?.[tool]?.running !== false);
  }, [prefs]);

  const creatableTools = useMemo(
    () => usableTools.filter((tool) => prefs?.capabilities?.create?.[tool] !== false),
    [usableTools, prefs],
  );

  const existingSessions = useMemo(() => {
    const found: Array<{ tool: ToolId; session: SessionSummary }> = [];
    if (!catalog) return found;
    for (const tool of usableTools) {
      for (const group of catalog[tool] ?? []) {
        if (!group.path || normPath(group.path) !== repoNorm) continue;
        for (const session of group.sessions ?? []) {
          found.push({ tool, session });
        }
      }
    }
    found.sort((a, b) => Date.parse(b.session.updatedAt) - Date.parse(a.session.updatedAt));
    return found.slice(0, 15);
  }, [catalog, usableTools, repoNorm]);

  const [mode, setMode] = useState<"new" | "existing">(() =>
    creatableTools.length > 0 ? "new" : existingSessions.length > 0 ? "existing" : "new",
  );
  const [selectedTool, setSelectedTool] = useState<ToolId>(() => creatableTools[0] ?? usableTools[0] ?? "claude");
  const [selectedSessionKey, setSelectedSessionKey] = useState<string>(() =>
    existingSessions[0] ? `${existingSessions[0].tool}:${existingSessions[0].session.id}` : "",
  );
  const [autoPush, setAutoPush] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const templates = useMemo(
    () => [
      {
        label: tr("存新分支 + 拉远端并合并", "New branch + pull & merge"),
        text: tr(
          "先把我本地的改动提交到一个新分支（结合改动内容起个清晰的分支名和提交说明），再把远端更新拉下来更新原分支，并合并进这个新分支，先不要推送远端。",
          "Commit my local changes to a new feature branch with a clear branch name and commit message, update the base branch from remote, and merge those updates into the new branch without pushing.",
        ),
      },
      {
        label: tr("结合业务写说明并提交推送", "Smart commit & push"),
        text: tr(
          "请查看我当前工作区的改动，结合业务含义写一条清晰的提交说明，提交并推送到远端。",
          "Review my working tree changes, write a clear meaningful commit message, and commit & push.",
        ),
      },
      {
        label: tr("对比我和远端的差异", "Inspect remote diff"),
        text: tr(
          "先 fetch 远端更新，对比我当前本地改动和远端新提交的差异，告诉我合并是否有风险，先不要改动代码。",
          "Fetch remote updates and compare them with my local changes. Summarize any overlap or risks without modifying files.",
        ),
      },
    ],
    [],
  );

  const canSubmit = (mode === "new" ? creatableTools.length > 0 : Boolean(selectedSessionKey)) && (!isAssist || Boolean(instruction.trim()));

  const fallbackPrompt = useMemo(() => {
    if (isAssist) {
      return tr(
        `当前仓库 ${detail.repo.path}（分支 ${detail.repo.branch}，${detail.files.length} 个变动文件）：\n${instruction.trim()}`,
        `Repository ${detail.repo.path} (branch ${detail.repo.branch}, ${detail.files.length} changed files):\n${instruction.trim()}`,
      );
    }
    const files = detail.conflicts.map((f) => `- ${f}`).join("\n");
    return tr(
      `当前仓库 ${detail.repo.path}（分支 ${detail.repo.branch}）在合并时发生冲突，冲突文件：\n${files}\n请帮我检查冲突标记并保留双方有效改动完成合并。`,
      `Repository ${detail.repo.path} (branch ${detail.repo.branch}) has Git merge conflicts in:\n${files}\nPlease inspect the conflict markers and merge both sides cleanly.`,
    );
  }, [isAssist, detail, instruction]);

  const submit = async () => {
    setError("");
    setBusy(true);
    try {
      const locale = currentLanguage();
      let tool = selectedTool;
      let sessionId: string | undefined;
      if (mode === "existing" && selectedSessionKey) {
        const sep = selectedSessionKey.indexOf(":");
        tool = selectedSessionKey.slice(0, sep) as ToolId;
        sessionId = selectedSessionKey.slice(sep + 1);
      }
      const res = await api.gitHandoffAi(detail.repo.id, {
        tool,
        sessionId,
        mode: isAssist ? "assist" : "conflict",
        ...(isAssist ? { instruction: instruction.trim() } : { autoPush }),
        locale,
      });
      onHandedOff(res.tool, res.sessionId);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copyFallback = async () => {
    try {
      await navigator.clipboard.writeText(fallbackPrompt);
      setCopied(true);
    } catch {
      setError(tr("复制失败，请手动复制。", "Copy failed."));
    }
  };

  return (
    <ConfirmDialog
      title={isAssist ? tr("让 AI 处理 Git 操作", "Ask AI to handle Git") : tr("移交 AI 处理冲突", "Hand off conflict to AI")}
      confirmLabel={tr("发送并打开会话", "Send & open chat")}
      busyLabel={tr("正在移交 AI", "Handing off")}
      busy={busy}
      error={error}
      confirmDisabled={!canSubmit}
      centered
      onConfirm={() => void submit()}
      onCancel={onClose}
    >
      <p className="git-handoff-lead">
        {isAssist
          ? tr(
              `自动附带仓库路径、当前分支（${detail.repo.branch}）、改动清单和同步状态发给 AI，并直接跳转到对话页面。`,
              `Sends repo path, branch (${detail.repo.branch}), changed files, and sync state to AI, then opens the chat.`,
            )
          : tr(
              `将把 ${detail.conflicts.length} 个冲突文件及仓库上下文发给 AI，并直接跳转到对话页面查看处理进度。`,
              `Sends ${detail.conflicts.length} conflicted file(s) and repo context to AI, then opens the conversation.`,
            )}
      </p>

      {isAssist && (
        <div className="git-assist-input-box">
          <div className="git-chip-row">
            {templates.map((item) => (
              <button key={item.label} type="button" className="git-chip is-template" onClick={() => setInstruction(item.text)}>
                {item.label}
              </button>
            ))}
          </div>
          <textarea
            className="git-assist-textarea"
            rows={3}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={tr("例如：先把我本地的提交到新分支，远端有更新先拉下来，最好给新分支也拉下来…", "e.g. Commit my local changes to a new branch, pull remote updates, and merge them into the new branch…")}
            autoFocus
          />
        </div>
      )}

      {creatableTools.length === 0 && existingSessions.length === 0 ? (
        <div className="git-handoff-fallback">
          <p>{tr("当前没有检测到可用的 AI 工具会话，你可以先复制提示词自行粘贴给 AI：", "No ready AI tool is currently available. Copy the prompt below instead:")}</p>
          <button type="button" className="quiet-button" onClick={() => void copyFallback()}>
            {copied ? tr("已复制提示词", "Copied prompt") : tr("一键复制提示词", "Copy prompt")}
          </button>
        </div>
      ) : (
        <div className="git-handoff-fields">
          <div className="git-modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "new"}
              className={mode === "new" ? "is-active" : ""}
              disabled={creatableTools.length === 0}
              onClick={() => setMode("new")}
            >
              {isAssist ? tr("新建 Git 助手会话", "New assistant session") : tr("新建冲突会话（推荐）", "New session (recommended)")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "existing"}
              className={mode === "existing" ? "is-active" : ""}
              disabled={existingSessions.length === 0}
              onClick={() => setMode("existing")}
            >
              {tr(`已有会话 (${existingSessions.length})`, `Existing (${existingSessions.length})`)}
            </button>
          </div>

          {mode === "new" ? (
            <label className="git-field">
              <span>{tr("选择 AI 工具", "AI tool")}</span>
              <div className="git-chip-row">
                {creatableTools.map((tool) => (
                  <button
                    key={tool}
                    type="button"
                    className={selectedTool === tool ? "git-chip is-active" : "git-chip"}
                    onClick={() => setSelectedTool(tool)}
                  >
                    {toolName[tool]}
                  </button>
                ))}
              </div>
            </label>
          ) : (
            <label className="git-field">
              <span>{tr("选择该仓库的会话", "Conversation in this repo")}</span>
              <select
                className="git-select"
                value={selectedSessionKey}
                onChange={(e) => setSelectedSessionKey(e.target.value)}
              >
                {existingSessions.map(({ tool, session }) => {
                  const key = `${tool}:${session.id}`;
                  return (
                    <option key={key} value={key}>
                      [{toolName[tool]}] {session.title || session.id}
                    </option>
                  );
                })}
              </select>
            </label>
          )}

          {!isAssist && (
            <label className="git-check-row">
              <input type="checkbox" checked={autoPush} onChange={(e) => setAutoPush(e.target.checked)} />
              <span>
                {tr("解决冲突并合并后，顺便自动 git push（默认关闭，更稳妥）", "Also run git push after resolving (off by default)")}
              </span>
            </label>
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}

export function GitManager({ mobile: mobileProp, headerSlot, catalog, prefs, onOpenSession }: GitManagerProps) {
  const detectedMobile = useMobile();
  const mobile = mobileProp ?? detectedMobile;

  const [repos, setRepos] = useState<GitRepoSummary[] | null>(null);
  const [filter, setFilter] = useState<RepoFilter>("all");
  const [loadingList, setLoadingList] = useState(false);
  const [fetchingAll, setFetchingAll] = useState(false);
  const [busyRepoIds, setBusyRepoIds] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<NoticeBanner | null>(null);
  const [showOutput, setShowOutput] = useState(false);

  // Onboarding discovery when list is empty
  const [onboardDiscovered, setOnboardDiscovered] = useState<GitDiscoveredRepo[] | null>(null);
  const [onboardSelected, setOnboardSelected] = useState<Set<string>>(new Set());
  const [onboardBusy, setOnboardBusy] = useState(false);

  // Modals & confirmations
  const [importOpen, setImportOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<GitRepoSummary | null>(null);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  const [discardAllConfirm, setDiscardAllConfirm] = useState(false);
  const [abortConfirm, setAbortConfirm] = useState(false);
  const [undoConfirm, setUndoConfirm] = useState(false);
  const [revertTarget, setRevertTarget] = useState<GitCommitSummary | null>(null);
  const [branchFromCommit, setBranchFromCommit] = useState<{ commit: GitCommitSummary; name: string } | null>(null);
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const [syncMergeTarget, setSyncMergeTarget] = useState<string | null>(null);
  const [commitToBranchRepo, setCommitToBranchRepo] = useState<GitRepoSummary | null>(null);
  const [dropStashTarget, setDropStashTarget] = useState<GitStashItem | null>(null);
  const [handoffMode, setHandoffMode] = useState<"conflict" | "assist" | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PendingPromptModal | null>(null);
  const [promptBusy, setPromptBusy] = useState(false);

  // L2 Cockpit state
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<GitRepoDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [rightTab, setRightTab] = useState<RightTab>("history");
  const [mobileTab, setMobileTab] = useState<MobileTab>("workspace");
  const [commitMessage, setCommitMessage] = useState("");
  const [actionBusy, setActionBusy] = useState(false);

  // On-demand Diff modal state
  const [diffModal, setDiffModal] = useState<DiffModalState | null>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [wrapDiff, setWrapDiff] = useState(true);

  // History state
  const [commits, setCommits] = useState<GitCommitSummary[] | null>(null);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [commitDetail, setCommitDetail] = useState<GitCommitDetail | null>(null);

  // Branches state
  const [branches, setBranches] = useState<GitBranchInfo[] | null>(null);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [creatingBranch, setCreatingBranch] = useState(false);

  // Stash state
  const [stashes, setStashes] = useState<GitStashItem[] | null>(null);
  const [loadingStashes, setLoadingStashes] = useState(false);

  const locale = currentLanguage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const flash = useCallback((tone: NoticeBanner["tone"], text: string, output?: string) => {
    setNotice({ tone, text, output });
    setShowOutput(false);
  }, []);

  const loadRepos = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingList(true);
      try {
        const res = await api.gitRepos(locale);
        if (!mounted.current) return;
        setRepos(res.repos);
      } catch (err) {
        if (!mounted.current) return;
        setRepos((prev) => prev ?? []);
        flash("bad", errorMessage(err));
      } finally {
        if (mounted.current && !silent) setLoadingList(false);
      }
    },
    [locale, flash],
  );

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  useEffect(() => {
    if (repos === null || repos.length > 0 || onboardDiscovered !== null) return;
    let alive = true;
    api
      .gitDiscover()
      .then((res) => {
        if (!alive) return;
        setOnboardDiscovered(res.repos);
      })
      .catch(() => {
        if (!alive) return;
        setOnboardDiscovered([]);
      });
    return () => {
      alive = false;
    };
  }, [repos, onboardDiscovered]);

  const syncSummaryInList = useCallback((summary: GitRepoSummary) => {
    setRepos((prev) => (prev ? prev.map((item) => (item.id === summary.id ? summary : item)) : prev));
  }, []);

  const loadDetail = useCallback(
    async (repoId: string, silent = false) => {
      if (!silent) setLoadingDetail(true);
      try {
        const next = await api.gitDetail(repoId, locale);
        if (!mounted.current) return;
        setDetail(next);
        syncSummaryInList(next.repo);
      } catch (err) {
        if (!mounted.current) return;
        flash("bad", errorMessage(err));
      } finally {
        if (mounted.current && !silent) setLoadingDetail(false);
      }
    },
    [locale, syncSummaryInList, flash],
  );

  const openRepo = useCallback(
    (repoId: string) => {
      setActiveId(repoId);
      setDetail(null);
      setRightTab("history");
      setMobileTab("workspace");
      setCommitMessage("");
      setDiffModal(null);
      setDiffResult(null);
      setCommits(null);
      setSelectedCommitHash(null);
      setCommitDetail(null);
      setBranches(null);
      setStashes(null);
      setNotice(null);
      void loadDetail(repoId);
    },
    [loadDetail],
  );

  const backToBoard = useCallback(() => {
    setActiveId(null);
    setDetail(null);
    setDiffModal(null);
    setDiffResult(null);
    void loadRepos(true);
  }, [loadRepos]);

  // Preload history + branches (for quick header branch switcher & default history panel)
  useEffect(() => {
    if (!activeId) return;
    const needHistory = commits === null && (!mobile || mobileTab === "history");
    const needBranches = branches === null;
    const needStashes = stashes === null && ((mobile && mobileTab === "stashes") || (!mobile && rightTab === "stashes"));

    if (needHistory) {
      setLoadingCommits(true);
      api
        .gitLog(activeId, 30)
        .then((res) => {
          if (mounted.current) setCommits(res.commits);
        })
        .catch((err) => {
          if (mounted.current) flash("bad", errorMessage(err));
        })
        .finally(() => {
          if (mounted.current) setLoadingCommits(false);
        });
    }
    if (needBranches) {
      setLoadingBranches(true);
      api
        .gitBranches(activeId)
        .then((res) => {
          if (mounted.current) setBranches(res.branches);
        })
        .catch(() => {
          if (mounted.current) setBranches([]);
        })
        .finally(() => {
          if (mounted.current) setLoadingBranches(false);
        });
    }
    if (needStashes) {
      setLoadingStashes(true);
      api
        .gitStashes(activeId)
        .then((res) => {
          if (mounted.current) setStashes(res.stashes);
        })
        .catch((err) => {
          if (mounted.current) flash("bad", errorMessage(err));
        })
        .finally(() => {
          if (mounted.current) setLoadingStashes(false);
        });
    }
  }, [activeId, mobile, mobileTab, rightTab, commits, branches, stashes, flash]);

  const openFileDiffModal = useCallback(
    async (repoId: string, filePath: string, staged: boolean, canManageFile = true) => {
      setDiffModal({ title: filePath, filePath, staged, canManageFile });
      setDiffResult(null);
      setLoadingDiff(true);
      try {
        const res = await api.gitDiff(repoId, filePath, staged);
        if (mounted.current) setDiffResult(res);
      } catch (err) {
        if (mounted.current) flash("bad", errorMessage(err));
      } finally {
        if (mounted.current) setLoadingDiff(false);
      }
    },
    [flash],
  );

  const openCommitFileDiffModal = useCallback(
    async (repoId: string, hash: string, filePath: string) => {
      setDiffModal({ title: `${hash.slice(0, 7)} · ${filePath}`, canManageFile: false });
      setDiffResult(null);
      setLoadingDiff(true);
      try {
        const res = await api.gitCommitFileDiff(repoId, hash, filePath);
        if (mounted.current) setDiffResult(res);
      } catch (err) {
        if (mounted.current) flash("bad", errorMessage(err));
      } finally {
        if (mounted.current) setLoadingDiff(false);
      }
    },
    [flash],
  );

  const markRepoBusy = (id: string, busy: boolean) => {
    setBusyRepoIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const applyActionResult = useCallback(
    (
      repoId: string,
      repoName: string,
      result: GitActionResult,
      kind: "commit-push" | "pull" | "push" | "fetch" | "merge" | "revert" | "stash" | "discard-all",
    ) => {
      if (result.detail) {
        if (activeId === repoId) setDetail(result.detail);
        syncSummaryInList(result.detail.repo);
      } else if (result.repo) {
        syncSummaryInList(result.repo);
      }

      if (result.outcome === "needs_pull") {
        setPendingPrompt({
          kind: "needs_pull",
          repoId,
          repoName,
          message: result.message,
          output: result.output,
        });
        return;
      }

      if (result.outcome === "dirty_pull") {
        if (kind === "merge" || kind === "revert") {
          flash(
            "warn",
            tr(
              "当前工作区还有未提交的改动，请先「提交」或「暂存收起 (Stash)」后再执行此操作。",
              "You have uncommitted changes. Commit or stash them before running this action.",
            ),
          );
          return;
        }
        setPendingPrompt({
          kind: "dirty_pull",
          repoId,
          repoName,
          changedCount: result.repo?.changedCount ?? result.detail?.files.length ?? 0,
        });
        return;
      }

      if (result.outcome === "conflict") {
        flash(
          "warn",
          tr(
            `「${repoName}」发生冲突（${result.conflicts?.length ?? 0} 个文件），已暂停并保护你的改动，可一键移交 AI 处理。`,
            `"${repoName}" hit conflicts (${result.conflicts?.length ?? 0} files). You can hand off to AI.`,
          ),
          result.output,
        );
        if (activeId !== repoId) openRepo(repoId);
        if (mobile) setMobileTab("workspace");
        return;
      }

      if (result.outcome === "no_changes") {
        flash("warn", tr("当前没有未提交的改动。", "There are no uncommitted changes."));
        return;
      }

      if (!result.ok) {
        flash("bad", tr(`「${repoName}」操作失败，请查看详细输出。`, `"${repoName}" failed. Check details.`), result.output);
        return;
      }

      if (kind === "commit-push") {
        flash(
          "ok",
          result.pushed
            ? tr(`已提交并推送：${result.message ?? repoName}`, `Committed and pushed: ${result.message ?? repoName}`)
            : tr(`已在本地提交：${result.message ?? repoName}（未推送远端）`, `Committed locally: ${result.message ?? repoName}`),
        );
        setCommitMessage("");
        setCommits(null);
      } else if (kind === "pull") {
        flash(
          "ok",
          result.pushed
            ? tr(`「${repoName}」已拉取合并并推送完成。`, `"${repoName}" pulled, merged, and pushed.`)
            : tr(`「${repoName}」已拉取最新代码。`, `"${repoName}" pulled latest changes.`),
        );
        setCommits(null);
      } else if (kind === "push") {
        flash("ok", tr(`「${repoName}」已推送到远端。`, `"${repoName}" pushed to remote.`));
        setCommits(null);
      } else if (kind === "fetch") {
        const behind = result.repo?.behind ?? 0;
        flash(
          behind > 0 ? "warn" : "ok",
          behind > 0
            ? tr(`「${repoName}」远端有 ${behind} 条新提交，可按需手动拉取。`, `"${repoName}" has ${behind} new remote commit(s).`)
            : tr(`「${repoName}」远端已是最新。`, `"${repoName}" is up to date with remote.`),
        );
      } else if (kind === "merge") {
        flash(
          "ok",
          result.pushed
            ? tr("已完成合并并推送到远端。", "Merge completed and pushed.")
            : tr("已完成分支合并（如有需要可点击推送）。", "Branch merged cleanly."),
        );
        setCommits(null);
        setBranches(null);
      } else if (kind === "revert") {
        flash("ok", tr("已生成回滚提交，撤销了选定版本的改动。", "Created a revert commit for that version."));
        setCommits(null);
      } else if (kind === "stash") {
        flash("ok", tr("已更新暂存箱。", "Stash updated."));
        setStashes(null);
      } else if (kind === "discard-all") {
        flash("ok", tr("已还原工作区到上次提交的干净状态。", "Workspace restored to last commit."));
      }
    },
    [activeId, mobile, syncSummaryInList, flash, openRepo],
  );

  const runCommitPush = async (repo: GitRepoSummary, customMsg?: string, commitOnly = false) => {
    markRepoBusy(repo.id, true);
    setActionBusy(true);
    try {
      const res = await api.gitCommitPush(repo.id, { message: customMsg, locale, commitOnly });
      if (mounted.current) applyActionResult(repo.id, repo.name, res, "commit-push");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) {
        markRepoBusy(repo.id, false);
        setActionBusy(false);
      }
    }
  };

  const runPull = async (repo: GitRepoSummary, mode: "normal" | "commit_then_pull" | "autostash" = "normal", pushAfter = false) => {
    markRepoBusy(repo.id, true);
    setActionBusy(true);
    try {
      const res = await api.gitPull(repo.id, { mode, message: commitMessage || undefined, locale, pushAfter });
      if (mounted.current) applyActionResult(repo.id, repo.name, res, "pull");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) {
        markRepoBusy(repo.id, false);
        setActionBusy(false);
      }
    }
  };

  const runPush = async (repo: GitRepoSummary) => {
    markRepoBusy(repo.id, true);
    setActionBusy(true);
    try {
      const res = await api.gitPush(repo.id, locale);
      if (mounted.current) applyActionResult(repo.id, repo.name, res, "push");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) {
        markRepoBusy(repo.id, false);
        setActionBusy(false);
      }
    }
  };

  const runFetchOne = async (repo: GitRepoSummary) => {
    markRepoBusy(repo.id, true);
    setActionBusy(true);
    try {
      const res = await api.gitFetch(repo.id, locale);
      if (mounted.current) applyActionResult(repo.id, repo.name, res, "fetch");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) {
        markRepoBusy(repo.id, false);
        setActionBusy(false);
      }
    }
  };

  const runFetchAll = async () => {
    setFetchingAll(true);
    try {
      const res = await api.gitFetchAll(locale);
      if (!mounted.current) return;
      setRepos(res.repos);
      const behindRepos = res.repos.filter((r) => r.behind > 0);
      if (res.errors.length > 0) {
        flash(
          "warn",
          tr(
            `已检查远端：${behindRepos.length} 个仓库有远端更新，${res.errors.length} 个检查失败。`,
            `Checked remotes: ${behindRepos.length} with updates, ${res.errors.length} failed.`,
          ),
          res.errors.map((e) => `${e.name}: ${e.error}`).join("\n\n"),
        );
      } else if (behindRepos.length > 0) {
        flash(
          "warn",
          tr(
            `已检查远端：${behindRepos.length} 个仓库有新更新（未自动拉取，请按需手动拉取）。`,
            `Checked remotes: ${behindRepos.length} repo(s) have updates (not auto-pulled).`,
          ),
        );
      } else {
        flash("ok", tr("已检查所有仓库，远端均无新更新。", "Checked all repos; no remote updates."));
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setFetchingAll(false);
    }
  };

  const runStashSave = async (repo: GitRepoSummary) => {
    setActionBusy(true);
    try {
      const res = await api.gitStashSave(repo.id, commitMessage || undefined, locale);
      if (mounted.current) {
        applyActionResult(repo.id, repo.name, res, "stash");
        if (res.ok) setCommitMessage("");
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const runStashPop = async (repo: GitRepoSummary, ref: string) => {
    setActionBusy(true);
    try {
      const res = await api.gitStashApply(repo.id, ref, true, locale);
      if (mounted.current) applyActionResult(repo.id, repo.name, res, "stash");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmDropStash = async () => {
    if (!activeId || !dropStashTarget) return;
    setActionBusy(true);
    try {
      const res = await api.gitStashDrop(activeId, dropStashTarget.ref, locale);
      if (mounted.current) {
        if (res.detail) {
          setDetail(res.detail);
          syncSummaryInList(res.detail.repo);
        }
        setStashes(null);
        setDropStashTarget(null);
        flash("ok", tr("已删除该条暂存记录。", "Stash entry deleted."));
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmDiscardAll = async () => {
    if (!activeId || !detail) return;
    setActionBusy(true);
    try {
      const res = await api.gitDiscardAll(activeId, locale);
      if (mounted.current) {
        setDiscardAllConfirm(false);
        applyActionResult(activeId, detail.repo.name, res, "discard-all");
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmRevertCommit = async () => {
    if (!activeId || !detail || !revertTarget) return;
    setActionBusy(true);
    try {
      const res = await api.gitRevertCommit(activeId, revertTarget.hash, locale);
      if (mounted.current) {
        setRevertTarget(null);
        applyActionResult(activeId, detail.repo.name, res, "revert");
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmMergeBranch = async () => {
    if (!activeId || !detail || !mergeTarget) return;
    setActionBusy(true);
    try {
      const res = await api.gitMerge(activeId, mergeTarget, locale);
      if (mounted.current) {
        setMergeTarget(null);
        applyActionResult(activeId, detail.repo.name, res, "merge");
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmSyncMergeBranch = async () => {
    if (!activeId || !detail || !syncMergeTarget) return;
    setActionBusy(true);
    try {
      const res = await api.gitSyncMerge(activeId, syncMergeTarget, locale);
      if (mounted.current) {
        setSyncMergeTarget(null);
        applyActionResult(activeId, detail.repo.name, res, "merge");
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const togglePin = async (repo: GitRepoSummary) => {
    try {
      await api.gitUpdateRepo(repo.id, { pinned: !repo.pinned });
      syncSummaryInList({ ...repo, pinned: !repo.pinned });
    } catch (err) {
      flash("bad", errorMessage(err));
    }
  };

  const confirmRemoveRepo = async () => {
    if (!removeTarget) return;
    try {
      await api.gitRemoveRepo(removeTarget.id);
      setRepos((prev) => (prev ? prev.filter((item) => item.id !== removeTarget.id) : prev));
      if (activeId === removeTarget.id) backToBoard();
      setRemoveTarget(null);
    } catch (err) {
      flash("bad", errorMessage(err));
    }
  };

  const toggleFileStage = async (filePath: string, currentlyStaged: boolean) => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const next = currentlyStaged
        ? await api.gitUnstage(activeId, [filePath], locale)
        : await api.gitStage(activeId, [filePath], locale);
      if (!mounted.current) return;
      setDetail(next);
      syncSummaryInList(next.repo);
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const stageOrUnstageAll = async (stageAll: boolean) => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const next = stageAll ? await api.gitStage(activeId, undefined, locale) : await api.gitUnstage(activeId, undefined, locale);
      if (!mounted.current) return;
      setDetail(next);
      syncSummaryInList(next.repo);
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmDiscardFile = async () => {
    if (!activeId || !discardTarget) return;
    setActionBusy(true);
    try {
      const next = await api.gitDiscard(activeId, discardTarget, locale);
      if (!mounted.current) return;
      setDetail(next);
      syncSummaryInList(next.repo);
      if (diffModal?.filePath === discardTarget) {
        setDiffModal(null);
        setDiffResult(null);
      }
      setDiscardTarget(null);
      flash("ok", tr(`已还原 ${discardTarget} 的本地改动。`, `Restored ${discardTarget}.`));
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const resolveFile = async (filePath: string, side: "ours" | "theirs") => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const next = await api.gitResolve(activeId, filePath, side, locale);
      if (!mounted.current) return;
      setDetail(next);
      syncSummaryInList(next.repo);
      flash(
        "ok",
        side === "ours"
          ? tr(`已为 ${filePath} 选择「保留本机版」。`, `Kept local version for ${filePath}.`)
          : tr(`已为 ${filePath} 选择「采用远端版」。`, `Used remote version for ${filePath}.`),
      );
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const finishMerge = async (pushAfter: boolean) => {
    if (!activeId || !detail) return;
    setActionBusy(true);
    try {
      const res = await api.gitCompleteMerge(activeId, { pushAfter, locale });
      if (mounted.current) applyActionResult(activeId, detail.repo.name, res, "merge");
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmAbort = async () => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const res = await api.gitAbort(activeId, locale);
      if (!mounted.current) return;
      if (res.detail) {
        setDetail(res.detail);
        syncSummaryInList(res.detail.repo);
      }
      setAbortConfirm(false);
      flash(
        res.ok ? "ok" : "bad",
        res.ok
          ? tr("已撤销本次合并/回滚，仓库已恢复到操作前的安全状态。", "Operation aborted. Your repository is back to its previous clean state.")
          : tr("撤销失败，请查看详情。", "Failed to abort."),
        res.output,
      );
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const confirmUndoCommit = async () => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const res = await api.gitUndoCommit(activeId, locale);
      if (!mounted.current) return;
      if (res.detail) {
        setDetail(res.detail);
        syncSummaryInList(res.detail.repo);
      }
      setCommits(null);
      setUndoConfirm(false);
      flash(
        res.ok ? "ok" : "bad",
        res.ok
          ? tr("已撤销最近一次提交，代码改动已安全放回工作区。", "Last commit undone; changes are back in your working tree.")
          : tr("撤销提交失败，请查看详情。", "Failed to undo commit."),
        res.output,
      );
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const switchBranch = async (branchName: string, create = false, startPoint?: string) => {
    if (!activeId) return;
    setActionBusy(true);
    try {
      const res = await api.gitCheckout(activeId, { name: branchName, create, startPoint, locale });
      if (!mounted.current) return;
      if (res.detail) {
        setDetail(res.detail);
        syncSummaryInList(res.detail.repo);
      }
      if (res.ok) {
        setBranches(null);
        setCommits(null);
        setNewBranchName("");
        setCreatingBranch(false);
        setBranchFromCommit(null);
        flash("ok", tr(`已切换到分支 ${branchName}。`, `Switched to branch ${branchName}.`));
      } else {
        flash(
          "bad",
          tr("切换分支失败（若有未提交改动，请先提交或暂存收起后再切）。", "Failed to switch branch (commit or stash local changes first)."),
          res.output,
        );
      }
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  };

  const inspectCommit = async (hash: string) => {
    if (!activeId) return;
    setSelectedCommitHash(hash);
    setCommitDetail(null);
    try {
      const res = await api.gitCommitDetail(activeId, hash);
      if (mounted.current) setCommitDetail(res);
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    }
  };

  const submitOnboard = async () => {
    if (onboardSelected.size === 0) return;
    setOnboardBusy(true);
    try {
      const res = await api.gitAddRepos([...onboardSelected], { locale });
      if (!mounted.current) return;
      setRepos(res.repos);
      setOnboardSelected(new Set());
      flash("ok", tr(`已导入 ${res.repos.length} 个 Git 仓库。`, `Imported ${res.repos.length} Git repositories.`));
    } catch (err) {
      if (mounted.current) flash("bad", errorMessage(err));
    } finally {
      if (mounted.current) setOnboardBusy(false);
    }
  };

  const sortedRepos = useMemo(() => sortRepos(repos ?? []), [repos]);
  const counts = useMemo(() => {
    const list = repos ?? [];
    return {
      all: list.length,
      dirty: list.filter((r) => r.changedCount > 0 || r.conflictCount > 0 || r.state !== "none").length,
      sync: list.filter((r) => r.ahead > 0 || r.behind > 0 || r.conflictCount > 0).length,
    };
  }, [repos]);

  const visibleRepos = useMemo(() => {
    if (filter === "dirty") return sortedRepos.filter((r) => r.changedCount > 0 || r.conflictCount > 0 || r.state !== "none");
    if (filter === "sync") return sortedRepos.filter((r) => r.ahead > 0 || r.behind > 0 || r.conflictCount > 0);
    return sortedRepos;
  }, [sortedRepos, filter]);

  const changeStats = useMemo(() => {
    const files = detail?.files ?? [];
    let added = 0;
    let modified = 0;
    let deleted = 0;
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      additions += f.additions ?? 0;
      deletions += f.deletions ?? 0;
      if (f.kind === "added" || f.kind === "untracked") added += 1;
      else if (f.kind === "deleted") deleted += 1;
      else modified += 1;
    }
    return { added, modified, deleted, additions, deletions };
  }, [detail]);

  // Mobile header slot actions (top-right of plugin page bar)
  const slotActions = mobile && headerSlot && !activeId ? (
    createPortal(
      <div className="git-slot-actions">
        <button
          type="button"
          className="icon-button"
          title={tr("检查远端更新", "Check remote updates")}
          aria-label={tr("检查远端更新", "Check remote updates")}
          disabled={fetchingAll}
          onClick={() => void runFetchAll()}
        >
          {fetchingAll ? <Spinner /> : <RefreshIcon />}
        </button>
        <button
          type="button"
          className="icon-button"
          title={tr("添加仓库", "Add repository")}
          aria-label={tr("添加仓库", "Add repository")}
          onClick={() => setImportOpen(true)}
        >
          <PlusIcon />
        </button>
      </div>,
      headerSlot,
    )
  ) : null;

  const noticeEl = notice && (
    <div className={`git-notice is-${notice.tone}`} role="status">
      <div className="git-notice-row">
        <span>{notice.text}</span>
        <div className="git-notice-actions">
          {notice.output && (
            <button type="button" className="git-link-btn" onClick={() => setShowOutput((v) => !v)}>
              {showOutput ? tr("收起详情", "Hide output") : tr("查看详情", "Details")}
            </button>
          )}
          <button type="button" className="icon-button is-tiny" aria-label={tr("关闭提示", "Dismiss")} onClick={() => setNotice(null)}>
            <CloseIcon />
          </button>
        </div>
      </div>
      {showOutput && notice.output && <pre className="git-notice-output mono">{notice.output}</pre>}
    </div>
  );

  const activeModalFile = diffModal?.filePath ? detail?.files.find((f) => f.path === diffModal.filePath) : null;

  const modals = (
    <>
      {diffModal && (
        <DiffModal
          title={diffModal.title}
          diff={diffResult}
          loading={loadingDiff}
          wrap={wrapDiff}
          onToggleWrap={() => setWrapDiff((v) => !v)}
          onClose={() => setDiffModal(null)}
          mobile={mobile}
          extraActions={
            diffModal.canManageFile && activeModalFile && !activeModalFile.conflicted ? (
              <>
                <button
                  type="button"
                  className="quiet-button is-small"
                  disabled={actionBusy}
                  onClick={() => void toggleFileStage(activeModalFile.path, activeModalFile.staged)}
                >
                  {activeModalFile.staged ? tr("取消暂存", "Unstage") : tr("暂存", "Stage")}
                </button>
                <button
                  type="button"
                  className="quiet-button is-small is-danger"
                  disabled={actionBusy}
                  onClick={() => setDiscardTarget(activeModalFile.path)}
                >
                  {tr("还原此文件", "Discard")}
                </button>
              </>
            ) : null
          }
        />
      )}

      {importOpen && (
        <ImportRepoModal
          onClose={() => setImportOpen(false)}
          onImported={(nextRepos) => {
            setRepos(nextRepos);
            flash("ok", tr("已更新托管仓库列表。", "Repository list updated."));
          }}
        />
      )}

      {removeTarget && (
        <ConfirmDialog
          title={tr(`移除「${removeTarget.name}」？`, `Remove "${removeTarget.name}"?`)}
          confirmLabel={tr("移出列表", "Remove")}
          danger
          centered
          onConfirm={() => void confirmRemoveRepo()}
          onCancel={() => setRemoveTarget(null)}
        >
          <p>{tr("仅从「Git 管理」列表中移除托管，不会删除你电脑上的任何代码文件。", "This only removes it from Git Manager and never deletes files on disk.")}</p>
        </ConfirmDialog>
      )}

      {discardTarget && (
        <ConfirmDialog
          title={tr("还原此文件改动？", "Discard file changes?")}
          confirmLabel={tr("确认还原", "Discard")}
          danger
          busy={actionBusy}
          centered
          onConfirm={() => void confirmDiscardFile()}
          onCancel={() => setDiscardTarget(null)}
        >
          <p>
            {tr(
              `将还原 ${discardTarget} 中未提交的改动（新增的未跟踪文件会被删除），此操作无法恢复。`,
              `Uncommitted changes in ${discardTarget} will be lost (untracked files will be deleted). This cannot be undone.`,
            )}
          </p>
        </ConfirmDialog>
      )}

      {discardAllConfirm && detail && (
        <ConfirmDialog
          title={tr("一键还原全部未提交改动？", "Discard all uncommitted changes?")}
          confirmLabel={tr("确认全部还原", "Discard all")}
          danger
          busy={actionBusy}
          centered
          onConfirm={() => void confirmDiscardAll()}
          onCancel={() => setDiscardAllConfirm(false)}
        >
          <p>
            {tr(
              `将清空当前工作区的全部 ${detail.files.length} 个未提交改动（包括未跟踪的新文件），恢复到上一次提交状态。如果不确定，建议先点「暂存收起 (Stash)」。`,
              `All ${detail.files.length} uncommitted change(s) (including untracked files) will be permanently discarded. Consider using Stash if you might want them later.`,
            )}
          </p>
        </ConfirmDialog>
      )}

      {abortConfirm && (
        <ConfirmDialog
          title={tr("撤销本次合并 / 回滚？", "Abort current operation?")}
          confirmLabel={tr("确认撤销", "Abort")}
          busy={actionBusy}
          centered
          onConfirm={() => void confirmAbort()}
          onCancel={() => setAbortConfirm(false)}
        >
          <p>{tr("仓库将退回到操作前的干净状态，你本地已经提交的改动一字不丢。", "Restores your repository to its state right before this operation. Your committed changes stay safe.")}</p>
        </ConfirmDialog>
      )}

      {undoConfirm && (
        <ConfirmDialog
          title={tr("撤销最近一次提交？", "Undo last commit?")}
          confirmLabel={tr("撤销提交", "Undo commit")}
          busy={actionBusy}
          centered
          onConfirm={() => void confirmUndoCommit()}
          onCancel={() => setUndoConfirm(false)}
        >
          <p>{tr("仅撤回最近一条本地提交记录，代码改动会完整保留在工作区中。", "Undoes the latest local commit while keeping all your file changes intact.")}</p>
        </ConfirmDialog>
      )}

      {revertTarget && (
        <ConfirmDialog
          title={tr(`回滚提交 ${revertTarget.shortHash}？`, `Revert commit ${revertTarget.shortHash}?`)}
          confirmLabel={tr("安全回滚 (Revert)", "Revert commit")}
          busy={actionBusy}
          centered
          onConfirm={() => void confirmRevertCommit()}
          onCancel={() => setRevertTarget(null)}
        >
          <p>
            {tr(
              `会新建一条“反向回滚”提交来抵消「${revertTarget.subject}」的改动，不会改写历史记录，最安全；如果和后续提交撞车，会自动进入冲突引导（可移交 AI 处理）。`,
              `Creates a new revert commit undoing "${revertTarget.subject}" without rewriting history. Any conflicts can be handed off to AI.`,
            )}
          </p>
        </ConfirmDialog>
      )}

      {branchFromCommit && (
        <ConfirmDialog
          title={tr(`从 ${branchFromCommit.commit.shortHash} 新建分支`, `New branch from ${branchFromCommit.commit.shortHash}`)}
          confirmLabel={tr("创建并切换", "Create & switch")}
          busy={actionBusy}
          confirmDisabled={!branchFromCommit.name.trim()}
          centered
          onConfirm={() => void switchBranch(branchFromCommit.name.trim(), true, branchFromCommit.commit.hash)}
          onCancel={() => setBranchFromCommit(null)}
        >
          <p className="git-modal-sub">
            {tr(`基于历史存档「${branchFromCommit.commit.subject}」开启一条新分支，原分支内容不受影响。`, `Starts a new branch at "${branchFromCommit.commit.subject}" without touching your current branch.`)}
          </p>
          <div className="git-manual-form">
            <label>
              {tr("新分支名称", "New branch name")}
              <input
                value={branchFromCommit.name}
                onChange={(e) => setBranchFromCommit({ ...branchFromCommit, name: e.target.value })}
                placeholder={`restore-${branchFromCommit.commit.shortHash}`}
                spellCheck={false}
                autoFocus
              />
            </label>
          </div>
        </ConfirmDialog>
      )}

      {mergeTarget && detail && (
        <ConfirmDialog
          title={tr(`合并分支到 ${detail.repo.branch}？`, `Merge into ${detail.repo.branch}?`)}
          confirmLabel={tr("开始合并", "Merge branch")}
          busy={actionBusy}
          centered
          onConfirm={() => void confirmMergeBranch()}
          onCancel={() => setMergeTarget(null)}
        >
          <p>
            {tr(
              `将把分支「${mergeTarget}」的提交合并到当前分支「${detail.repo.branch}」。如发生冲突，可以一键移交 AI 处理或随时撤销合并。`,
              `Merges "${mergeTarget}" into "${detail.repo.branch}". If conflicts occur, you can hand off to AI or abort safely.`,
            )}
          </p>
        </ConfirmDialog>
      )}

      {syncMergeTarget && detail && (
        <ConfirmDialog
          title={tr(`拉取 ${syncMergeTarget} 并合并到 ${detail.repo.branch}？`, `Pull ${syncMergeTarget} & merge into ${detail.repo.branch}?`)}
          confirmLabel={tr("拉取并合并", "Pull & merge")}
          busy={actionBusy}
          centered
          onConfirm={() => void confirmSyncMergeBranch()}
          onCancel={() => setSyncMergeTarget(null)}
        >
          <p>
            {tr(
              `会先从远端拉取「${syncMergeTarget}」的最新代码更新本地「${syncMergeTarget}」，再把更新合并进你当前的分支「${detail.repo.branch}」。如果发生冲突，可一键移交 AI 处理。`,
              `Fetches and fast-forwards "${syncMergeTarget}" from remote, then merges it into "${detail.repo.branch}". Conflicts can be handed off to AI.`,
            )}
          </p>
        </ConfirmDialog>
      )}

      {commitToBranchRepo && (
        <CommitToBranchModal
          repo={commitToBranchRepo}
          initialMessage={activeId === commitToBranchRepo.id ? commitMessage : ""}
          onClose={() => setCommitToBranchRepo(null)}
          onDone={(res, branchName) => {
            if (res.detail) {
              if (activeId === commitToBranchRepo.id) setDetail(res.detail);
              syncSummaryInList(res.detail.repo);
            } else if (res.repo) {
              syncSummaryInList(res.repo);
            }
            setBranches(null);
            setCommits(null);
            if (res.outcome === "conflict") {
              flash(
                "warn",
                tr(
                  `已提交到新分支「${branchName}」并拉取远端更新，合并时有 ${res.conflicts?.length ?? 0} 个冲突文件，可一键移交 AI 处理。`,
                  `Committed to "${branchName}" and fetched remote, with ${res.conflicts?.length ?? 0} conflict(s) to resolve.`,
                ),
                res.output,
              );
              if (activeId !== commitToBranchRepo.id) openRepo(commitToBranchRepo.id);
              if (mobile) setMobileTab("workspace");
              return;
            }
            if (!res.ok) {
              flash("bad", tr("操作未能全部完成，请查看详情。", "Operation partially failed. Check details."), res.output);
              return;
            }
            setCommitMessage("");
            flash(
              "ok",
              res.pulled
                ? tr(
                    `已将改动提交到新分支「${branchName}」，原分支已更新到远端最新并已合并进新分支${res.pushed ? "（已推送）" : "（未推送远端）"}。`,
                    `Committed to "${branchName}", updated base branch from remote, and merged${res.pushed ? " (pushed)" : " (not pushed)"}.`,
                  )
                : tr(`已将改动提交到新分支「${branchName}」${res.pushed ? "并推送" : ""}。`, `Committed to new branch "${branchName}"${res.pushed ? " and pushed" : ""}.`),
            );
          }}
        />
      )}

      {dropStashTarget && (
        <ConfirmDialog
          title={tr("删除这条暂存记录？", "Delete this stash?")}
          confirmLabel={tr("确认删除", "Delete")}
          danger
          busy={actionBusy}
          centered
          onConfirm={() => void confirmDropStash()}
          onCancel={() => setDropStashTarget(null)}
        >
          <p>{tr(`将永久删除暂存「${dropStashTarget.message}」，无法恢复。`, `Permanently deletes stash "${dropStashTarget.message}".`)}</p>
        </ConfirmDialog>
      )}

      {handoffMode && detail && (
        <AiHandoffModal
          mode={handoffMode}
          detail={detail}
          catalog={catalog}
          prefs={prefs}
          onClose={() => setHandoffMode(null)}
          onHandedOff={(tool, sessionId) => {
            flash("ok", tr("已移交 AI 处理，正在打开会话…", "Handed off to AI. Opening conversation…"));
            onOpenSession?.(tool, sessionId);
          }}
        />
      )}

      {pendingPrompt && pendingPrompt.kind === "needs_pull" && (
        <ConfirmDialog
          title={tr("远端有新更新，暂未推送", "Remote has new commits")}
          confirmLabel={tr("拉取合并并推送", "Pull, merge & push")}
          busy={promptBusy}
          centered
          onConfirm={async () => {
            setPromptBusy(true);
            try {
              const target = repos?.find((r) => r.id === pendingPrompt.repoId);
              if (target) {
                const res = await api.gitPull(target.id, { mode: "normal", locale, pushAfter: true });
                if (mounted.current) {
                  setPendingPrompt(null);
                  applyActionResult(target.id, target.name, res, "pull");
                }
              }
            } catch (err) {
              if (mounted.current) {
                setPendingPrompt(null);
                flash("bad", errorMessage(err));
              }
            } finally {
              if (mounted.current) setPromptBusy(false);
            }
          }}
          onCancel={() => setPendingPrompt(null)}
        >
          <p>
            {tr(
              `「${pendingPrompt.repoName}」的本地改动已经安全提交保存，但远端有其他提交（可能来自另一台设备），所以推送被拦截了。`,
              `Local changes in "${pendingPrompt.repoName}" are safely committed, but the remote has newer commits.`,
            )}
          </p>
          <p className="git-modal-sub">
            {tr(
              "点「拉取合并并推送」会执行 git pull 合并后自动推送；如果万一撞在同一行代码发生冲突，也不会弄丢你的改动，会进入冲突引导界面。",
              "Click Pull, merge & push to run git pull and push. If a conflict happens, you will get guided options including AI handoff.",
            )}
          </p>
        </ConfirmDialog>
      )}

      {pendingPrompt && pendingPrompt.kind === "dirty_pull" && (
        <div
          className="confirm-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !promptBusy) setPendingPrompt(null);
          }}
        >
          <section className="confirm-card is-centered" role="dialog" aria-modal="true">
            <h3>{tr("本地有未提交的改动", "Uncommitted local changes")}</h3>
            <p>
              {tr(
                `「${pendingPrompt.repoName}」当前有 ${pendingPrompt.changedCount ?? 0} 个文件尚未提交，直接拉取容易被拦截。请选择怎么处理：`,
                `"${pendingPrompt.repoName}" has ${pendingPrompt.changedCount ?? 0} uncommitted file(s). Choose how to pull safely:`,
              )}
            </p>
            <div className="git-choice-stack">
              <button
                type="button"
                className="quiet-button is-primary"
                disabled={promptBusy}
                onClick={() => {
                  const target = repos?.find((r) => r.id === pendingPrompt.repoId);
                  setPendingPrompt(null);
                  if (target) setCommitToBranchRepo(target);
                }}
              >
                {tr("存到新分支，拉取并合并进新分支（不污染主分支）", "Save to new branch, pull & merge (keeps base branch clean)")}
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={promptBusy}
                onClick={async () => {
                  setPromptBusy(true);
                  const target = repos?.find((r) => r.id === pendingPrompt.repoId);
                  setPendingPrompt(null);
                  setPromptBusy(false);
                  if (target) await runPull(target, "commit_then_pull");
                }}
              >
                {tr("先提交到当前分支，再拉取", "Commit to current branch, then pull")}
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={promptBusy}
                onClick={async () => {
                  setPromptBusy(true);
                  const target = repos?.find((r) => r.id === pendingPrompt.repoId);
                  setPendingPrompt(null);
                  setPromptBusy(false);
                  if (target) await runPull(target, "autostash");
                }}
              >
                {tr("临时暂存改动 → 拉取 → 自动恢复", "Stash changes → pull → restore")}
              </button>
              <button type="button" className="quiet-button" disabled={promptBusy} onClick={() => setPendingPrompt(null)}>
                {tr("取消", "Cancel")}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );

  // ----------------------------- L2 Repository Cockpit -----------------------------
  if (activeId) {
    const repo = detail?.repo ?? repos?.find((r) => r.id === activeId);
    const inConflict = Boolean(detail && (detail.conflicts.length > 0 || detail.repo.state !== "none"));
    const stagedCount = detail?.repo.stagedCount ?? 0;
    const changedCount = detail?.files.length ?? 0;
    const stashCount = detail?.repo.stashCount ?? repo?.stashCount ?? 0;
    const autoHint = detail?.repo.autoMessage || "";
    const localBranches = (branches ?? []).filter((b) => !b.remote);

    const workspacePanel = (
      <div className="git-cockpit-workspace">
        {inConflict && detail && (
          <section className="git-conflict-card" aria-label={tr("冲突处理", "Resolve conflicts")}>
            <div className="git-conflict-head">
              <strong>
                {detail.conflicts.length > 0
                  ? tr(`冲突待处理：${detail.conflicts.length} 个文件`, `Conflicts: ${detail.conflicts.length} file(s)`)
                  : tr("冲突已全部标记解决，请完成合并", "All conflicts resolved — finish merge")}
              </strong>
              <p>
                {tr(
                  "你的本地改动没有丢失。可以直接移交 AI 自动分析合并、逐文件二选一，或一键撤销回到操作前状态。",
                  "Your local changes are safe. Hand off to AI, pick a side per file, or abort.",
                )}
              </p>
            </div>

            <div className="git-conflict-actions">
              {detail.conflicts.length > 0 ? (
                <button type="button" className="quiet-button is-primary" disabled={actionBusy} onClick={() => setHandoffMode("conflict")}>
                  {tr("移交 AI 处理冲突", "Hand off to AI")}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="quiet-button is-primary"
                    disabled={actionBusy}
                    onClick={() => void finishMerge(true)}
                  >
                    {actionBusy && <Spinner />}
                    {tr("完成合并并推送", "Finish merge & push")}
                  </button>
                  <button
                    type="button"
                    className="quiet-button"
                    disabled={actionBusy}
                    onClick={() => void finishMerge(false)}
                  >
                    {tr("仅完成本地合并", "Finish locally")}
                  </button>
                </>
              )}
              <button type="button" className="quiet-button" disabled={actionBusy} onClick={() => setAbortConfirm(true)}>
                {tr("撤销本次操作", "Abort")}
              </button>
            </div>

            {detail.conflicts.length > 0 && (
              <ul className="git-conflict-list">
                {detail.conflicts.map((filePath) => (
                  <li key={filePath} className="git-conflict-row">
                    <button
                      type="button"
                      className="git-conflict-file mono"
                      title={tr("点击查看冲突差异", "Click to inspect conflict diff")}
                      onClick={() => void openFileDiffModal(activeId, filePath, false, false)}
                    >
                      {filePath}
                    </button>
                    <div className="git-conflict-pick">
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        onClick={() => void resolveFile(filePath, "ours")}
                      >
                        {tr("留本机", "Keep local")}
                      </button>
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        onClick={() => void resolveFile(filePath, "theirs")}
                      >
                        {tr("用远端", "Use remote")}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Archive & Rescue Card */}
        {!inConflict && repo && (
          <section className="git-archive-card">
            {loadingDetail && !detail ? (
              <p className="git-empty-note">
                <Spinner /> {tr("正在读取仓库状态…", "Reading repository…")}
              </p>
            ) : changedCount > 0 ? (
              <>
                <div className="git-archive-head">
                  <div>
                    <h3>{tr(`当前有 ${changedCount} 个改动待存档`, `${changedCount} uncommitted change(s)`)}</h3>
                    <div className="git-archive-stats">
                      {changeStats.added > 0 && <span className="git-pill is-dirty">{tr(`新增 ${changeStats.added}`, `${changeStats.added} added`)}</span>}
                      {changeStats.modified > 0 && <span className="git-pill is-branch">{tr(`修改 ${changeStats.modified}`, `${changeStats.modified} modified`)}</span>}
                      {changeStats.deleted > 0 && <span className="git-pill is-conflict">{tr(`删除 ${changeStats.deleted}`, `${changeStats.deleted} deleted`)}</span>}
                      {(changeStats.additions > 0 || changeStats.deletions > 0) && (
                        <span className="git-file-stat mono">
                          {changeStats.additions > 0 && <span className="is-add">+{changeStats.additions}</span>}
                          {changeStats.deletions > 0 && <span className="is-del">-{changeStats.deletions}</span>}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <form
                  className="git-archive-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runCommitPush(repo, commitMessage, false);
                  }}
                >
                  <input
                    className="git-commit-input"
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder={
                      autoHint
                        ? tr(`留空自动生成：${autoHint}`, `Auto if blank: ${autoHint}`)
                        : tr("填写提交说明（留空自动生成）", "Commit message (auto-filled if blank)")
                    }
                  />
                  <div className="git-archive-primary">
                    <button type="submit" className="quiet-button is-primary" disabled={actionBusy}>
                      {actionBusy ? <Spinner /> : <SendIcon />}
                      {repo.hasRemote
                        ? stagedCount > 0
                          ? tr(`提交已选 (${stagedCount}) 并推送`, `Commit (${stagedCount}) & push`)
                          : tr("一键提交并推送", "Commit & push")
                        : tr("本地提交", "Commit")}
                    </button>
                    {repo.hasRemote && (
                      <button
                        type="button"
                        className="quiet-button"
                        disabled={actionBusy}
                        onClick={() => void runCommitPush(repo, commitMessage, true)}
                      >
                        {tr("仅本地提交", "Commit only")}
                      </button>
                    )}
                  </div>
                </form>

                <div className="git-rescue-row">
                  <button
                    type="button"
                    className="quiet-button is-small"
                    disabled={actionBusy}
                    title={tr("将当前改动隔离提交到新分支，可选同步远端更新到原分支并合入新分支", "Commit local changes to a new branch and optionally sync remote")}
                    onClick={() => setCommitToBranchRepo(repo)}
                  >
                    {tr("存到新分支", "Commit to branch")}
                  </button>
                  <button
                    type="button"
                    className="quiet-button is-small"
                    disabled={actionBusy}
                    title={tr("临时收起当前改动，切分支或拉代码后可一键恢复", "Save changes temporarily to stash")}
                    onClick={() => void runStashSave(repo)}
                  >
                    {tr("暂存收起 (Stash)", "Stash changes")}
                  </button>
                  <button
                    type="button"
                    className="quiet-button is-small is-danger"
                    disabled={actionBusy}
                    title={tr("AI 改崩了？一键恢复到上次提交状态", "Discard all uncommitted changes")}
                    onClick={() => setDiscardAllConfirm(true)}
                  >
                    {tr("一键还原全部改动", "Discard all")}
                  </button>
                </div>
              </>
            ) : (
              <div className="git-clean-hero">
                <strong>{tr("工作区干净", "Working tree is clean")}</strong>
                <p>
                  {repo.ahead > 0 && repo.hasRemote
                    ? tr(`有 ${repo.ahead} 条本地存档尚未推送到远端。`, `${repo.ahead} local commit(s) waiting to be pushed.`)
                    : repo.behind > 0
                      ? tr(`远端有 ${repo.behind} 条新更新可供拉取。`, `${repo.behind} remote update(s) available to pull.`)
                      : tr("所有改动已存档，可以随时让 AI 继续干活。", "Everything is saved and ready for your next AI session.")}
                </p>
                <div className="git-clean-actions">
                  {repo.ahead > 0 && repo.hasRemote && (
                    <button type="button" className="quiet-button is-primary" disabled={actionBusy} onClick={() => void runPush(repo)}>
                      <SendIcon />
                      {tr(`推送到远端 (↑${repo.ahead})`, `Push (↑${repo.ahead})`)}
                    </button>
                  )}
                  {repo.hasRemote && (
                    <button
                      type="button"
                      className={repo.behind > 0 ? "quiet-button is-behind-btn" : "quiet-button"}
                      disabled={actionBusy}
                      onClick={() => void runPull(repo)}
                    >
                      <DownIcon />
                      {repo.behind > 0 ? tr(`拉取最新 (↓${repo.behind})`, `Pull (↓${repo.behind})`) : tr("拉取最新代码", "Pull latest")}
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Lightweight Changed Files List (Diff opens on demand in modal) */}
        {detail && detail.files.length > 0 && (
          <section className="git-files-card">
            <div className="git-list-bar">
              <span className="git-list-meta">
                {stagedCount > 0
                  ? tr(`变动清单 · 已勾选 ${stagedCount}/${detail.files.length}（点击文件可按需看差异）`, `Files · ${stagedCount}/${detail.files.length} staged (click for diff)`)
                  : tr(`变动清单（${detail.files.length}，点击文件可按需看差异）`, `Changed files (${detail.files.length}, click for diff)`)}
              </span>
              <div className="git-list-bar-btns">
                {stagedCount < detail.files.length && (
                  <button type="button" className="git-link-btn" disabled={actionBusy} onClick={() => void stageOrUnstageAll(true)}>
                    {tr("全选", "Stage all")}
                  </button>
                )}
                {stagedCount > 0 && (
                  <button type="button" className="git-link-btn" disabled={actionBusy} onClick={() => void stageOrUnstageAll(false)}>
                    {tr("取消勾选", "Unstage")}
                  </button>
                )}
              </div>
            </div>
            <ul className="git-file-list">
              {detail.files.map((file) => {
                const tag = fileStatusTag(file.kind);
                const { name, dir } = splitFilePath(file.path);
                return (
                  <li key={file.path} className="git-file-row">
                    {!file.conflicted && (
                      <input
                        type="checkbox"
                        className="git-file-check"
                        checked={file.staged}
                        disabled={actionBusy}
                        aria-label={tr(`暂存 ${file.path}`, `Stage ${file.path}`)}
                        onChange={() => void toggleFileStage(file.path, file.staged)}
                      />
                    )}
                    <button
                      type="button"
                      className="git-file-btn"
                      onClick={() => void openFileDiffModal(activeId, file.path, file.staged && !file.unstaged, true)}
                    >
                      <span className={`git-status-tag is-${tag.tone}`}>{tag.code}</span>
                      <span className="git-file-text">
                        <strong>{name}</strong>
                        {dir && <span className="git-file-dir mono">{dir}</span>}
                      </span>
                      {(file.additions || file.deletions) && (
                        <span className="git-file-stat mono">
                          {file.additions ? <span className="is-add">+{file.additions}</span> : null}
                          {file.deletions ? <span className="is-del">-{file.deletions}</span> : null}
                        </span>
                      )}
                    </button>
                    {!file.conflicted && (
                      <button
                        type="button"
                        className="icon-button is-tiny git-file-discard"
                        title={tr("还原此文件", "Discard file")}
                        aria-label={tr(`还原 ${file.path}`, `Discard ${file.path}`)}
                        disabled={actionBusy}
                        onClick={() => setDiscardTarget(file.path)}
                      >
                        <TrashIcon />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    );

    const historyPanel = (
      <div className="git-history-box">
        {detail?.repo.canUndoCommit && (
          <div className="git-undo-bar">
            <span>{tr("最近一条本地提交尚未推送，可以安全撤回工作区", "Latest local commit is unpushed and can be undone")}</span>
            <button type="button" className="quiet-button is-small" disabled={actionBusy} onClick={() => setUndoConfirm(true)}>
              {tr("撤销上次提交", "Undo last commit")}
            </button>
          </div>
        )}
        {loadingCommits ? (
          <p className="git-empty-note">
            <Spinner /> {tr("正在读取存档历史…", "Loading commits…")}
          </p>
        ) : !commits || commits.length === 0 ? (
          <p className="git-empty-note">{tr("还没有提交记录。", "No commits yet.")}</p>
        ) : (
          <ul className="git-commit-list">
            {commits.map((commit) => {
              const expanded = selectedCommitHash === commit.hash;
              return (
                <li key={commit.hash} className={expanded ? "git-commit-item is-open" : "git-commit-item"}>
                  <div className="git-commit-top">
                    <button
                      type="button"
                      className="git-commit-btn"
                      onClick={() => {
                        if (expanded) {
                          setSelectedCommitHash(null);
                          setCommitDetail(null);
                        } else {
                          void inspectCommit(commit.hash);
                        }
                      }}
                    >
                      <span className="git-commit-subject">{commit.subject}</span>
                      <span className="git-commit-meta">
                        <span className="mono">{commit.shortHash}</span>
                        <span>{commit.author}</span>
                        <span>{relativeTime(commit.date)}</span>
                        {commit.unpushed && <span className="git-pill is-ahead">{tr("未推送", "Unpushed")}</span>}
                      </span>
                    </button>
                    <div className="git-commit-ops">
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        title={tr("生成一条反向提交来回滚这次改动", "Create a safe revert commit")}
                        onClick={() => setRevertTarget(commit)}
                      >
                        {tr("回滚", "Revert")}
                      </button>
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        title={tr("从这个历史版本开启新分支", "Create a new branch from this commit")}
                        onClick={() => setBranchFromCommit({ commit, name: `from-${commit.shortHash}` })}
                      >
                        {tr("建分支", "Branch")}
                      </button>
                    </div>
                  </div>
                  {expanded && (
                    <div className="git-commit-files">
                      {!commitDetail ? (
                        <p className="git-empty-note">
                          <Spinner /> {tr("读取改动文件…", "Loading files…")}
                        </p>
                      ) : (
                        <>
                          {commitDetail.body && <pre className="git-commit-body">{commitDetail.body}</pre>}
                          <p className="git-commit-files-hint">
                            {tr(`共涉及 ${commitDetail.files.length} 个文件（点击可按需看代码差异）`, `${commitDetail.files.length} file(s) changed (click to view diff)`)}
                          </p>
                          <ul>
                            {commitDetail.files.map((f) => {
                              const tag = fileStatusTag(f.status);
                              return (
                                <li key={f.path}>
                                  <button
                                    type="button"
                                    className="git-commit-file-btn"
                                    onClick={() => void openCommitFileDiffModal(activeId, commit.hash, f.path)}
                                  >
                                    <span className={`git-status-tag is-${tag.tone}`}>{tag.code}</span>
                                    <span className="mono">{f.path}</span>
                                    {(f.additions || f.deletions) && (
                                      <span className="git-file-stat mono">
                                        {f.additions ? <span className="is-add">+{f.additions}</span> : null}
                                        {f.deletions ? <span className="is-del">-{f.deletions}</span> : null}
                                      </span>
                                    )}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );

    const branchesPanel = (
      <div className="git-branches-box">
        <div className="git-branch-create">
          {creatingBranch ? (
            <form
              className="git-branch-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (newBranchName.trim()) void switchBranch(newBranchName.trim(), true);
              }}
            >
              <input
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder={tr("输入新分支名，例如 feat/new-ui", "New branch name, e.g. feat/new-ui")}
                spellCheck={false}
                autoFocus
              />
              <button type="submit" className="quiet-button is-primary is-small" disabled={actionBusy || !newBranchName.trim()}>
                {tr("创建并切换", "Create")}
              </button>
              <button type="button" className="quiet-button is-small" onClick={() => setCreatingBranch(false)}>
                {tr("取消", "Cancel")}
              </button>
            </form>
          ) : (
            <button type="button" className="quiet-button is-small is-primary" onClick={() => setCreatingBranch(true)}>
              <PlusIcon />
              {tr("基于当前分支新建分支", "New branch")}
            </button>
          )}
        </div>

        {loadingBranches ? (
          <p className="git-empty-note">
            <Spinner /> {tr("正在读取分支列表…", "Loading branches…")}
          </p>
        ) : !branches || branches.length === 0 ? (
          <p className="git-empty-note">{tr("暂无分支信息。", "No branches found.")}</p>
        ) : (
          <>
            <h4 className="git-sub-title">{tr("本地分支", "Local branches")}</h4>
            <ul className="git-branch-list">
              {localBranches.map((branch) => (
                <li key={branch.name} className={branch.current ? "git-branch-row is-current" : "git-branch-row"}>
                  <div className="git-branch-info">
                    <span className="git-branch-name mono">
                      {branch.name}
                      {branch.current && <span className="git-pill is-sync">{tr("当前", "Current")}</span>}
                    </span>
                    {branch.lastCommit && <span className="git-branch-commit">{branch.lastCommit}</span>}
                  </div>
                  {!branch.current && (
                    <div className="git-branch-ops">
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        onClick={() => void switchBranch(branch.name, false)}
                      >
                        {tr("切换", "Switch")}
                      </button>
                      {repo?.hasRemote && (branch.upstream || branch.name === "master" || branch.name === "main") && (
                        <button
                          type="button"
                          className="quiet-button is-small is-active"
                          disabled={actionBusy}
                          title={tr(`从远端拉取 ${branch.name} 最新提交并合并到当前分支`, `Fetch & fast-forward ${branch.name}, then merge into current branch`)}
                          onClick={() => setSyncMergeTarget(branch.name)}
                        >
                          {tr("拉取并合并", "Pull & merge")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="quiet-button is-small"
                        disabled={actionBusy}
                        title={tr(`将本地 ${branch.name} 合并到当前分支`, `Merge local ${branch.name} into current branch`)}
                        onClick={() => setMergeTarget(branch.name)}
                      >
                        {tr("合并到当前", "Merge")}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {branches.some((b) => b.remote) && (
              <details className="git-remote-branches">
                <summary>
                  {tr("远端分支", "Remote branches")} ({branches.filter((b) => b.remote).length})
                </summary>
                <ul className="git-branch-list">
                  {branches
                    .filter((b) => b.remote)
                    .map((branch) => (
                      <li key={branch.name} className="git-branch-row">
                        <div className="git-branch-info">
                          <span className="git-branch-name mono">{branch.name}</span>
                          {branch.lastCommit && <span className="git-branch-commit">{branch.lastCommit}</span>}
                        </div>
                        <button
                          type="button"
                          className="quiet-button is-small"
                          disabled={actionBusy}
                          onClick={() => void switchBranch(branch.name, false)}
                        >
                          {tr("检出", "Checkout")}
                        </button>
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    );

    const stashesPanel = (
      <div className="git-stashes-box">
        <div className="git-stash-head">
          <p>{tr("临时收起的代码改动会保存在这里，切分支或拉代码后可以随时恢复。", "Temporarily saved changes live here so you can switch branches or pull safely.")}</p>
          {repo && changedCount > 0 && !inConflict && (
            <button type="button" className="quiet-button is-small is-primary" disabled={actionBusy} onClick={() => void runStashSave(repo)}>
              {tr("收起当前改动", "Stash current")}
            </button>
          )}
        </div>
        {loadingStashes ? (
          <p className="git-empty-note">
            <Spinner /> {tr("正在读取暂存箱…", "Loading stashes…")}
          </p>
        ) : !stashes || stashes.length === 0 ? (
          <p className="git-empty-note">{tr("暂存箱为空。", "No stashed changes.")}</p>
        ) : (
          <ul className="git-branch-list">
            {stashes.map((item) => (
              <li key={item.ref} className="git-branch-row">
                <div className="git-branch-info">
                  <span className="git-branch-name">{item.message}</span>
                  <span className="git-branch-commit">
                    <span className="mono">{item.ref}</span>
                    {item.date ? ` · ${relativeTime(item.date)}` : ""}
                  </span>
                </div>
                <div className="git-branch-ops">
                  <button
                    type="button"
                    className="quiet-button is-small is-primary"
                    disabled={actionBusy}
                    onClick={() => repo && void runStashPop(repo, item.ref)}
                  >
                    {tr("恢复", "Restore")}
                  </button>
                  <button
                    type="button"
                    className="icon-button is-tiny"
                    title={tr("删除暂存", "Drop stash")}
                    aria-label={tr("删除暂存", "Drop stash")}
                    disabled={actionBusy}
                    onClick={() => setDropStashTarget(item)}
                  >
                    <TrashIcon />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    );

    return (
      <div className={mobile ? "git-root is-mobile" : "git-root"}>
        <header className="git-detail-bar">
          <div className="git-detail-bar-left">
            <button type="button" className="icon-button" aria-label={tr("返回仓库看板", "Back to board")} onClick={backToBoard}>
              <BackIcon />
            </button>
            <div className="git-detail-title">
              <strong>{repo?.name ?? ""}</strong>
              <span className="git-detail-sub">
                {localBranches.length > 1 && repo && !repo.detached ? (
                  <select
                    className="git-branch-quick-select mono"
                    aria-label={tr("快速切换分支", "Quick branch switch")}
                    value={repo.branch}
                    disabled={actionBusy}
                    onChange={(e) => {
                      if (e.target.value && e.target.value !== repo.branch) {
                        void switchBranch(e.target.value, false);
                      }
                    }}
                  >
                    {localBranches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="git-pill is-branch">{repo?.branch || "HEAD"}</span>
                )}
                {repo && repo.ahead > 0 && <span className="git-pill is-ahead">↑{repo.ahead}</span>}
                {repo && repo.behind > 0 && (
                  <span className="git-pill is-behind">
                    ↓{repo.behind} {tr("有更新", "behind")}
                  </span>
                )}
              </span>
            </div>
          </div>

          {repo && !repo.missing && (
            <div className="git-detail-bar-actions">
              {repo.hasRemote && (
                <button
                  type="button"
                  className={repo.behind > 0 ? "quiet-button is-small is-behind-btn" : "quiet-button is-small"}
                  disabled={actionBusy}
                  onClick={() => void runPull(repo)}
                >
                  <DownIcon />
                  {repo.behind > 0 ? tr(`拉取 ↓${repo.behind}`, `Pull ↓${repo.behind}`) : tr("拉取", "Pull")}
                </button>
              )}
              {repo.hasRemote && (repo.ahead > 0 || !repo.upstream) && (
                <button type="button" className="quiet-button is-small is-primary" disabled={actionBusy} onClick={() => void runPush(repo)}>
                  <SendIcon />
                  {repo.ahead > 0 ? tr(`推送 ↑${repo.ahead}`, `Push ↑${repo.ahead}`) : tr("推送", "Push")}
                </button>
              )}
              {repo.hasRemote && (
                <button
                  type="button"
                  className="quiet-button is-small"
                  disabled={actionBusy}
                  title={tr("仅检查远端更新，不自动拉取", "Check remote without pulling")}
                  onClick={() => void runFetchOne(repo)}
                >
                  {tr("检查远端", "Fetch")}
                </button>
              )}
              <button
                type="button"
                className="quiet-button is-small"
                disabled={actionBusy || !detail}
                title={tr("用自然语言让 AI 处理复杂 Git 操作", "Ask AI to handle complex Git tasks")}
                onClick={() => setHandoffMode("assist")}
              >
                {tr("AI 处理", "AI assist")}
              </button>
              <button
                type="button"
                className="icon-button is-tiny"
                title={tr("刷新状态", "Refresh")}
                aria-label={tr("刷新状态", "Refresh")}
                disabled={loadingDetail}
                onClick={() => {
                  void loadDetail(activeId);
                  setCommits(null);
                  setBranches(null);
                  setStashes(null);
                }}
              >
                <RefreshIcon />
              </button>
            </div>
          )}
        </header>

        {noticeEl}

        {mobile ? (
          <div className="git-mobile-cockpit">
            <div className="git-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mobileTab === "workspace"}
                className={mobileTab === "workspace" ? "is-active" : ""}
                onClick={() => setMobileTab("workspace")}
              >
                {tr("工作区", "Workspace")}
                {changedCount > 0 && <span className="git-tab-count">{changedCount}</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileTab === "history"}
                className={mobileTab === "history" ? "is-active" : ""}
                onClick={() => setMobileTab("history")}
              >
                {tr("存档历史", "History")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileTab === "branches"}
                className={mobileTab === "branches" ? "is-active" : ""}
                onClick={() => setMobileTab("branches")}
              >
                {tr("分支", "Branches")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileTab === "stashes"}
                className={mobileTab === "stashes" ? "is-active" : ""}
                onClick={() => setMobileTab("stashes")}
              >
                {tr("暂存", "Stash")}
                {stashCount > 0 && <span className="git-tab-count">{stashCount}</span>}
              </button>
            </div>
            <div className="git-mobile-cockpit-body">
              {mobileTab === "workspace"
                ? workspacePanel
                : mobileTab === "history"
                  ? historyPanel
                  : mobileTab === "branches"
                    ? branchesPanel
                    : stashesPanel}
            </div>
          </div>
        ) : (
          <div className="git-cockpit-grid">
            <div className="git-cockpit-left">{workspacePanel}</div>
            <div className="git-cockpit-right">
              <div className="git-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "history"}
                  className={rightTab === "history" ? "is-active" : ""}
                  onClick={() => setRightTab("history")}
                >
                  {tr("存档历史", "Commit history")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "branches"}
                  className={rightTab === "branches" ? "is-active" : ""}
                  onClick={() => setRightTab("branches")}
                >
                  {tr("分支与合并", "Branches & merge")}
                  {localBranches.length > 0 && <span className="git-tab-count">{localBranches.length}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "stashes"}
                  className={rightTab === "stashes" ? "is-active" : ""}
                  onClick={() => setRightTab("stashes")}
                >
                  {tr("暂存箱", "Stashes")}
                  {stashCount > 0 && <span className="git-tab-count">{stashCount}</span>}
                </button>
              </div>
              <div className="git-cockpit-right-body">
                {rightTab === "history" ? historyPanel : rightTab === "branches" ? branchesPanel : stashesPanel}
              </div>
            </div>
          </div>
        )}

        {modals}
      </div>
    );
  }

  // ----------------------------- L1 Multi-repo Dashboard -----------------------------
  return (
    <div className={mobile ? "git-root is-mobile" : "git-root"}>
      {slotActions}

      <header className="git-board-head">
        <div className="git-filters" role="tablist" aria-label={tr("筛选仓库", "Filter repositories")}>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={filter === "all" ? "git-filter is-active" : "git-filter"}
            onClick={() => setFilter("all")}
          >
            {tr("全部", "All")} <span>{counts.all}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "dirty"}
            className={filter === "dirty" ? "git-filter is-active" : "git-filter"}
            onClick={() => setFilter("dirty")}
          >
            {tr("有改动", "Changed")} <span>{counts.dirty}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "sync"}
            className={filter === "sync" ? "git-filter is-active" : "git-filter"}
            onClick={() => setFilter("sync")}
          >
            {tr("待同步", "Pending")} <span>{counts.sync}</span>
          </button>
        </div>

        {!mobile && (
          <div className="git-board-tools">
            <button
              type="button"
              className="quiet-button is-small"
              disabled={fetchingAll || !repos?.length}
              title={tr("检查各仓库远端是否有新提交（仅提醒，不自动拉取）", "Fetch remotes to check for updates without pulling")}
              onClick={() => void runFetchAll()}
            >
              {fetchingAll ? <Spinner /> : <RefreshIcon />}
              {tr("检查远端", "Check remotes")}
            </button>
            <button
              type="button"
              className="quiet-button is-small"
              disabled={loadingList}
              onClick={() => void loadRepos()}
            >
              {tr("刷新", "Refresh")}
            </button>
            <button type="button" className="quiet-button is-primary is-small" onClick={() => setImportOpen(true)}>
              <PlusIcon />
              {tr("添加仓库", "Add repo")}
            </button>
          </div>
        )}
      </header>

      {noticeEl}

      <div className="git-board-body">
        {repos === null ? (
          <p className="git-empty-note">
            <Spinner /> {tr("正在读取 Git 仓库…", "Loading Git repositories…")}
          </p>
        ) : repos.length === 0 ? (
          <section className="git-onboard">
            <div className="git-onboard-head">
              <span className="git-onboard-icon">
                <GitIcon size={22} />
              </span>
              <div>
                <h3>{tr("选择你要管理的 Git 仓库", "Choose Git repositories to manage")}</h3>
                <p>
                  {tr(
                    "已自动扫描你现有项目中的 Git 仓库，勾选仍在维护的项目即可加入看板（久远不用的可不选），也可以手动添加任意路径。",
                    "We scanned your workspaces for Git repos. Check the active ones to track, or add any folder manually.",
                  )}
                </p>
              </div>
            </div>

            {onboardDiscovered === null ? (
              <p className="git-empty-note">
                <Spinner /> {tr("正在扫描现有项目…", "Scanning workspaces…")}
              </p>
            ) : onboardDiscovered.length > 0 ? (
              <>
                <div className="git-discover-actions">
                  <button
                    type="button"
                    className="quiet-button is-small"
                    onClick={() =>
                      setOnboardSelected(
                        onboardSelected.size === onboardDiscovered.length
                          ? new Set()
                          : new Set(onboardDiscovered.map((item) => item.path)),
                      )
                    }
                  >
                    {onboardSelected.size === onboardDiscovered.length
                      ? tr("取消全选", "Clear all")
                      : tr(`全选 (${onboardDiscovered.length})`, `Select all (${onboardDiscovered.length})`)}
                  </button>
                  {onboardDiscovered.some((item) => item.changedCount > 0) && (
                    <button
                      type="button"
                      className="quiet-button is-small"
                      onClick={() =>
                        setOnboardSelected(new Set(onboardDiscovered.filter((item) => item.changedCount > 0).map((item) => item.path)))
                      }
                    >
                      {tr("勾选有改动的项目", "Select dirty repos")}
                    </button>
                  )}
                </div>

                <ul className="git-discover-list is-onboard">
                  {onboardDiscovered.map((item) => (
                    <li key={item.path} className="git-discover-item">
                      <label>
                        <input
                          type="checkbox"
                          checked={onboardSelected.has(item.path)}
                          onChange={() =>
                            setOnboardSelected((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.path)) next.delete(item.path);
                              else next.add(item.path);
                              return next;
                            })
                          }
                        />
                        <span className="git-discover-info">
                          <span className="git-discover-head">
                            <strong>{item.name}</strong>
                            <span className="git-pill is-branch">{item.branch || "HEAD"}</span>
                            {item.changedCount > 0 && (
                              <span className="git-pill is-dirty">{tr(`${item.changedCount} 改动`, `${item.changedCount} changed`)}</span>
                            )}
                          </span>
                          <span className="git-discover-meta">
                            <span className="mono">{shortPath(item.path)}</span>
                            {item.lastCommitAt && <span>{relativeTime(item.lastCommitAt)}</span>}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>

                <div className="git-onboard-foot">
                  <button
                    type="button"
                    className="quiet-button is-primary"
                    disabled={onboardBusy || onboardSelected.size === 0}
                    onClick={() => void submitOnboard()}
                  >
                    {onboardBusy && <Spinner />}
                    {onboardSelected.size > 0
                      ? tr(`加入看板 (${onboardSelected.size})`, `Add to board (${onboardSelected.size})`)
                      : tr("勾选项目后加入看板", "Select repos to add")}
                  </button>
                  <button type="button" className="quiet-button" onClick={() => setImportOpen(true)}>
                    {tr("手动输入其他路径", "Add another path")}
                  </button>
                </div>
              </>
            ) : (
              <div className="git-onboard-foot">
                <button type="button" className="quiet-button is-primary" onClick={() => setImportOpen(true)}>
                  <PlusIcon />
                  {tr("手动添加 Git 仓库", "Add Git repository")}
                </button>
              </div>
            )}
          </section>
        ) : visibleRepos.length === 0 ? (
          <p className="git-empty-note">{tr("当前筛选条件下没有仓库。", "No repositories match this filter.")}</p>
        ) : (
          <ul className="git-cards">
            {visibleRepos.map((repo) => {
              const busy = busyRepoIds.has(repo.id);
              const inConflict = repo.conflictCount > 0 || repo.state !== "none";
              return (
                <li
                  key={repo.id}
                  className={`git-card${inConflict ? " is-conflict" : repo.changedCount > 0 ? " is-dirty" : ""}`}
                >
                  <div className="git-card-top">
                    <button type="button" className="git-card-open" onClick={() => openRepo(repo.id)}>
                      <span className="git-card-name">
                        <strong>{repo.name}</strong>
                        <ChevronIcon />
                      </span>
                      <span className="git-card-path mono" title={repo.path}>
                        {shortPath(repo.path)}
                      </span>
                    </button>
                    <div className="git-card-corner">
                      <button
                        type="button"
                        className={repo.pinned ? "icon-button is-tiny is-pinned" : "icon-button is-tiny"}
                        title={repo.pinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin")}
                        aria-label={repo.pinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin")}
                        onClick={() => void togglePin(repo)}
                      >
                        <PushpinIcon size={14} filled={repo.pinned} />
                      </button>
                      <button
                        type="button"
                        className="icon-button is-tiny"
                        title={tr("从列表移除", "Remove from list")}
                        aria-label={tr(`移除 ${repo.name}`, `Remove ${repo.name}`)}
                        onClick={() => setRemoveTarget(repo)}
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </div>

                  <div className="git-card-badges">
                    {repo.missing ? (
                      <span className="git-pill is-conflict">{tr("目录不可用", "Folder missing")}</span>
                    ) : (
                      <>
                        <span className="git-pill is-branch">{repo.branch || "HEAD"}</span>
                        {inConflict && (
                          <span className="git-pill is-conflict">
                            {tr(`冲突待处理 (${repo.conflictCount})`, `Conflict (${repo.conflictCount})`)}
                          </span>
                        )}
                        {!inConflict && repo.changedCount > 0 && (
                          <span className="git-pill is-dirty">
                            {tr(`${repo.changedCount} 改动`, `${repo.changedCount} changed`)}
                          </span>
                        )}
                        {repo.ahead > 0 && (
                          <span className="git-pill is-ahead">
                            ↑{repo.ahead} {tr("待推送", "to push")}
                          </span>
                        )}
                        {repo.behind > 0 && (
                          <span className="git-pill is-behind">
                            ↓{repo.behind} {tr("远端有更新", "remote updates")}
                          </span>
                        )}
                        {repo.stashCount > 0 && (
                          <span className="git-pill is-muted">
                            {tr(`暂存 ${repo.stashCount}`, `${repo.stashCount} stashed`)}
                          </span>
                        )}
                        {!inConflict && repo.changedCount === 0 && repo.ahead === 0 && repo.behind === 0 && (
                          <span className="git-pill is-sync">{tr("工作区干净", "Clean")}</span>
                        )}
                      </>
                    )}
                  </div>

                  {!repo.missing && (
                    <div className="git-card-meta">
                      {repo.autoMessage ? (
                        <span className="git-card-auto" title={repo.autoMessage}>
                          {tr("自动说明：", "Auto: ")}
                          {repo.autoMessage}
                        </span>
                      ) : repo.lastCommit ? (
                        <span className="git-card-last" title={repo.lastCommit.subject}>
                          {repo.lastCommit.subject} · {relativeTime(repo.lastCommit.date)}
                        </span>
                      ) : (
                        <span className="git-card-last">{tr("尚无提交记录", "No commits yet")}</span>
                      )}
                    </div>
                  )}

                  {!repo.missing && (
                    <div className="git-card-foot">
                      {inConflict ? (
                        <button type="button" className="quiet-button is-primary is-small" onClick={() => openRepo(repo.id)}>
                          {tr("处理冲突", "Resolve conflict")}
                        </button>
                      ) : repo.changedCount > 0 ? (
                        <button
                          type="button"
                          className="quiet-button is-primary is-small"
                          disabled={busy}
                          onClick={() => void runCommitPush(repo)}
                        >
                          {busy ? <Spinner /> : <SendIcon />}
                          {repo.hasRemote ? tr("提交并推送", "Commit & push") : tr("本地提交", "Commit")}
                        </button>
                      ) : repo.ahead > 0 && repo.hasRemote ? (
                        <button
                          type="button"
                          className="quiet-button is-primary is-small"
                          disabled={busy}
                          onClick={() => void runPush(repo)}
                        >
                          {busy ? <Spinner /> : <SendIcon />}
                          {tr(`推送 (↑${repo.ahead})`, `Push (↑${repo.ahead})`)}
                        </button>
                      ) : null}

                      {!inConflict && repo.hasRemote && (
                        <button
                          type="button"
                          className={repo.behind > 0 ? "quiet-button is-small is-behind-btn" : "quiet-button is-small"}
                          disabled={busy}
                          onClick={() => void runPull(repo)}
                        >
                          {busy ? <Spinner /> : <DownIcon />}
                          {repo.behind > 0 ? tr(`拉取 (↓${repo.behind})`, `Pull (↓${repo.behind})`) : tr("拉取", "Pull")}
                        </button>
                      )}

                      <button type="button" className="quiet-button is-small git-card-detail-btn" onClick={() => openRepo(repo.id)}>
                        {tr("详情", "Details")}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {modals}
    </div>
  );
}
