import type { AgentStatus } from "../../src/local/agent";
import type { LocalSettings, SyncDevice } from "../../src/shared/local";
import type { LocalProgress } from "./LocalSyncHost";
import { AlertIcon, DownIcon, PauseIcon, RefreshIcon, UpIcon } from "./icons";
import { tr } from "./i18n";

export interface LocalMarkState {
  mode?: LocalSettings["mode"];
  offline?: boolean;
  /** The project is paired with a Windows client, which syncs it in place of a browser. */
  agentBound: boolean;
  agent?: AgentStatus;
  /** A remote-compute project whose files also sync to MMC. */
  mirror?: boolean;
  paused?: boolean;
  /** The other computer that syncs this project, when it is not this one. */
  computer?: SyncDevice;
  /** This page's own sync of the folder. */
  progress?: LocalProgress;
}

interface Sign {
  kind: "up" | "down" | "sync" | "conflict" | "problem" | "paused";
  /** How many files it stands for. Left out where the sign is not about files. */
  files?: number;
  /** Files are moving now. */
  live?: boolean;
  /** The same in words, for the tooltip and a screen reader. */
  text: string;
}

const problem = (text: string): Sign => ({ kind: "problem", text });
const conflict = (files: number): Sign => ({ kind: "conflict", files, text: tr(`${files} 个文件冲突`, `${files} conflicting files`) });

/** What is still to move in a pass under way: it counts down, and is gone when the last file is through. */
function moving(transfer?: { phase: string; total: number; uploaded: number; downloaded: number }): Sign[] {
  if (!transfer) return [];
  const files = transfer.total - transfer.uploaded - transfer.downloaded;
  if (files <= 0) return [];
  return transfer.phase === "download"
    ? [{ kind: "down", files, live: true, text: tr(`正在下载到电脑，还剩 ${files} 个文件`, `Downloading to the computer, ${files} files left`) }]
    : [{ kind: "up", files, live: true, text: tr(`正在上传到 MMC，还剩 ${files} 个文件`, `Uploading to MMC, ${files} files left`) }];
}

/** The signs beside the word: none at all while both sides hold the same files. */
export function localSigns({ mode, offline, agentBound, agent, mirror, paused, computer, progress }: LocalMarkState): Sign[] {
  if (mode === "remote" && !agentBound) return [problem(tr("待配对 Windows 客户端", "Pair the Windows Agent"))];
  if (agentBound) {
    if (offline || (agent ? !agent.online : mode === "remote")) return [problem(tr("Windows 客户端离线", "Windows Agent offline"))];
    const sync = mode === "remote" && !mirror ? undefined : agent?.sync;
    if (sync?.phase === "upload" || sync?.phase === "download") return moving(sync);
    if (sync?.phase === "conflict") return [conflict(sync.conflicts)];
    if (sync?.phase === "error" || agent?.error) return [problem(tr("Windows 客户端有异常", "The Windows Agent reported a problem"))];
    return [];
  }
  if (mode === "ondemand") {
    if (progress?.phase === "permission") return [problem(tr("需要授权", "Needs folder access"))];
    if (progress?.phase === "unbound") return [problem(tr("此浏览器尚未关联", "Unlinked in this browser"))];
    if (progress?.phase === "error" || offline) return [problem(tr("已断开", "Disconnected"))];
    return [];
  }
  if (paused) return [{ kind: "paused", text: tr("同步已暂停", "Sync paused") }];
  // A synced copy says nothing about a dropped link: the page reconnects and takes the sync up again by itself.
  const waiting = (files: number): Sign => ({ kind: "sync", files, text: tr(`${files} 个文件待同步`, `${files} files to sync`) });
  if (computer) {
    if (computer.phase === "syncing" && computer.transfer) return moving(computer.transfer);
    if (computer.phase === "offline") return [problem(tr("同步电脑离线", "Sync computer offline"))];
    if (computer.phase && ["error", "conflict", "permission"].includes(computer.phase)) return [problem(tr("请在同步电脑上处理", "Check the sync computer"))];
    return computer.differs ? [waiting(computer.differs)] : [];
  }
  if (progress?.phase === "syncing" && progress.transfer) return moving(progress.transfer);
  if (progress?.phase === "permission") return [problem(tr("需要授权", "Needs folder access"))];
  if (progress?.phase === "error") return [problem(tr("同步失败", "Sync failed"))];
  const conflicts = progress?.conflicts?.length || progress?.diff?.conflicts || 0;
  const { upload = 0, download = 0 } = progress?.diff ?? {};
  return [
    ...(upload ? [{ kind: "up" as const, files: upload, text: tr(`${upload} 个文件待上传`, `${upload} files to upload`) }] : []),
    ...(download ? [{ kind: "down" as const, files: download, text: tr(`${download} 个文件待下载`, `${download} files to download`) }] : []),
    ...(conflicts ? [conflict(conflicts)] : []),
  ];
}

const icons = { up: UpIcon, down: DownIcon, sync: RefreshIcon, conflict: AlertIcon, problem: AlertIcon, paused: PauseIcon };

/**
 * Where a session's files are, said after its name in the secondary grey, as part of the title and not as a button
 * beside it. Files on their way add an arrow and how many are left; once both sides agree the word stands alone.
 * It still opens the sync settings, which only its cursor and focus ring give away.
 */
export function LocalMark({ onOpen, ...state }: LocalMarkState & { onOpen: () => void }) {
  const signs = localSigns(state);
  const label = state.mode === "remote" ? tr("远程计算", "Remote") : state.mode === "ondemand" ? tr("按需", "On demand") : tr("本地", "Local");
  const words = [label, ...signs.map((sign) => sign.text)].join(tr("，", ", "));
  return <button type="button" className="local-mark" title={words + tr("。点击打开同步设置", ". Open sync settings")} aria-label={words} onClick={onOpen}>
    {label}
    {signs.map(({ kind, files, live }) => {
      const SignIcon = icons[kind];
      return <span key={kind} className={`local-sign is-${kind}${live ? " is-live" : ""}`}><SignIcon />{files}</span>;
    })}
  </button>;
}
