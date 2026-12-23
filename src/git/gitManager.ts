import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  GitActionResult,
  GitBranchInfo,
  GitChangeKind,
  GitCommitDetail,
  GitCommitSummary,
  GitDiffResult,
  GitDiscoveredRepo,
  GitFileChange,
  GitOperationState,
  GitRepoConfig,
  GitRepoDetail,
  GitRepoSummary,
  GitStashItem,
} from "../shared/git";
import { buildAutoCommitMessage } from "./autoMessage";

const MAX_REPOS = 200;
const MAX_DIFF_BYTES = 200 * 1024;
const LOCAL_TIMEOUT_MS = 20_000;
const NETWORK_TIMEOUT_MS = 60_000;

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export class GitManagerError extends Error {
  constructor(
    public status: number,
    public code: string,
    public detail?: string,
  ) {
    super(code);
  }
}

interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function normalizePathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function repoDefaultName(repoPath: string): string {
  return path.basename(path.resolve(repoPath)) || repoPath;
}

function safeRepoFilePath(repoRoot: string, relativePosix: string): string {
  if (!relativePosix || relativePosix.includes("\0")) {
    throw new GitManagerError(400, "git_bad_path");
  }
  const normalized = relativePosix.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new GitManagerError(400, "git_bad_path");
  }
  const root = path.resolve(repoRoot);
  const full = path.resolve(root, normalized);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new GitManagerError(400, "git_bad_path");
  }
  return full;
}

function runGit(cwd: string, args: string[], timeoutMs = LOCAL_TIMEOUT_MS): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", ...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        if (err.code === "ENOENT") {
          reject(new GitManagerError(500, "git_not_installed"));
          return;
        }
        const timedOut = Boolean(err.killed);
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({
          code: exitCode,
          stdout: stdout ?? "",
          stderr: stderr ?? (timedOut ? "Git command timed out." : err.message),
          timedOut,
        });
      },
    );
  });
}

function combineOutput(result: GitExecResult): string {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n").trim();
}

function isPushRejectedBehind(output: string): boolean {
  return /non-fast-forward|fetch first|failed to push some refs|Updates were rejected because the remote contains work|Updates were rejected because the tip of your current branch is behind/i.test(
    output,
  );
}

function isConflictOutput(output: string): boolean {
  return /CONFLICT\s*\(|Automatic merge failed|fix conflicts and then commit|Merge conflict in|could not apply/i.test(output);
}

function isValidBranchName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.endsWith("/") || trimmed.endsWith(".lock")) return false;
  if (/[\x00-\x20~^:?*[\]\\]/.test(trimmed) || trimmed.includes("..") || trimmed.includes("@{") || trimmed.includes("//")) return false;
  return true;
}

function isValidCommitHash(hash: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(hash);
}

function isValidStashRef(ref: string): boolean {
  return /^stash@\{\d+\}$/.test(ref);
}

function parseBranchHeader(header: string): { branch: string; detached: boolean; upstream?: string; ahead: number; behind: number } {
  const line = header.startsWith("## ") ? header.slice(3) : header;
  if (line.startsWith("HEAD (no branch)")) {
    return { branch: "HEAD", detached: true, ahead: 0, behind: 0 };
  }
  const unbornMatch = line.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/);
  if (unbornMatch) {
    return { branch: unbornMatch[1].trim(), detached: false, ahead: 0, behind: 0 };
  }

  let ahead = 0;
  let behind = 0;
  let mainPart = line;
  const bracketMatch = line.match(/\s+\[([^\]]+)\]\s*$/);
  if (bracketMatch) {
    mainPart = line.slice(0, bracketMatch.index);
    const meta = bracketMatch[1];
    const aheadMatch = meta.match(/ahead\s+(\d+)/);
    const behindMatch = meta.match(/behind\s+(\d+)/);
    if (aheadMatch) ahead = Number(aheadMatch[1]) || 0;
    if (behindMatch) behind = Number(behindMatch[1]) || 0;
  }

  const dots = mainPart.indexOf("...");
  if (dots >= 0) {
    return {
      branch: mainPart.slice(0, dots).trim(),
      detached: false,
      upstream: mainPart.slice(dots + 3).trim() || undefined,
      ahead,
      behind,
    };
  }
  return { branch: mainPart.trim() || "HEAD", detached: false, ahead, behind };
}

function classifyChange(x: string, y: string): GitChangeKind {
  const pair = `${x}${y}`;
  if (CONFLICT_CODES.has(pair)) return "conflicted";
  if (pair === "??") return "untracked";
  if (x === "R" || y === "R") return "renamed";
  if (x === "A" || y === "A") return "added";
  if (x === "D" || y === "D") return "deleted";
  return "modified";
}

function parsePorcelainStatus(raw: string): {
  branch: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFileChange[];
} {
  const tokens = raw.split("\0");
  let branchInfo: { branch: string; detached: boolean; upstream?: string; ahead: number; behind: number } = {
    branch: "HEAD",
    detached: false,
    ahead: 0,
    behind: 0,
  };
  const files: GitFileChange[] = [];
  let index = 0;

  if (tokens.length > 0 && tokens[0].startsWith("## ")) {
    branchInfo = parseBranchHeader(tokens[0]);
    index = 1;
  }

  while (index < tokens.length) {
    const token = tokens[index];
    index += 1;
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = token.slice(3).replaceAll("\\", "/");
    let oldPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[index]?.replaceAll("\\", "/");
      index += 1;
    }
    const pair = `${x}${y}`;
    const conflicted = CONFLICT_CODES.has(pair);
    const untracked = pair === "??";
    const staged = !conflicted && !untracked && x !== " " && x !== "?";
    const unstaged = !conflicted && (untracked || (y !== " " && y !== "?"));

    files.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      kind: classifyChange(x, y),
      indexStatus: x,
      worktreeStatus: y,
      staged,
      unstaged,
      conflicted,
    });
  }

  return { ...branchInfo, files };
}

function parseNumstatZ(raw: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const map = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const tokens = raw.split("\0");
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index];
    index += 1;
    if (!entry) continue;
    const firstTab = entry.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = entry.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;

    const addStr = entry.slice(0, firstTab);
    const delStr = entry.slice(firstTab + 1, secondTab);
    let filePath = entry.slice(secondTab + 1);
    if (!filePath) {
      // Rename format under -z: "<adds>\t<dels>\t\0<oldPath>\0<newPath>\0"
      index += 1; // skip oldPath
      filePath = tokens[index] ?? "";
      index += 1;
    }
    if (!filePath) continue;
    const normalized = filePath.replaceAll("\\", "/");
    const binary = addStr === "-" || delStr === "-";
    const additions = binary ? 0 : Number(addStr) || 0;
    const deletions = binary ? 0 : Number(delStr) || 0;
    const prev = map.get(normalized);
    map.set(normalized, {
      additions: (prev?.additions ?? 0) + additions,
      deletions: (prev?.deletions ?? 0) + deletions,
      binary: Boolean(prev?.binary || binary),
    });
  }
  return map;
}

function detectOperationState(gitDir: string): GitOperationState {
  if (existsSync(path.join(gitDir, "MERGE_HEAD"))) return "merging";
  if (existsSync(path.join(gitDir, "REVERT_HEAD"))) return "reverting";
  if (existsSync(path.join(gitDir, "rebase-merge")) || existsSync(path.join(gitDir, "rebase-apply"))) return "rebasing";
  if (existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-picking";
  return "none";
}

function truncateDiff(text: string): { diff: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_DIFF_BYTES) return { diff: text, truncated: false };
  const slice = Buffer.from(text, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
  return { diff: slice, truncated: true };
}

export function buildConflictPrompt(
  detail: GitRepoDetail,
  options: { autoPush?: boolean; locale?: "zh-CN" | "en" } = {},
): string {
  const { repo, conflicts } = detail;
  const isEn = options.locale === "en";
  const fileLines = conflicts.map((file) => `- ${file}`).join("\n");
  const stateLabel =
    repo.state === "rebasing"
      ? isEn
        ? "rebase"
        : "变基 (rebase)"
      : repo.state === "cherry-picking"
        ? isEn
          ? "cherry-pick"
          : "拣选 (cherry-pick)"
        : repo.state === "reverting"
          ? isEn
            ? "revert"
            : "回滚 (revert)"
          : isEn
            ? "merge"
            : "合并 (merge)";

  if (isEn) {
    return [
      `This repository currently has a Git ${stateLabel} conflict. Please help resolve it safely:`,
      `- Repository: ${repo.path}`,
      `- Branch: ${repo.branch}`,
      `- Conflicted files (${conflicts.length}):`,
      fileLines,
      "",
      "Please follow these steps:",
      "1. Inspect the conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) and recent commits to understand both sides' intent.",
      "2. Merge the changes cleanly while preserving valid edits from both sides. If the intent is ambiguous and you are unsure which side to keep, pause and ask me instead of guessing.",
      "3. Stage all resolved files (`git add`) and complete the merge/rebase commit.",
      options.autoPush
        ? "4. After verifying there are no remaining conflict markers, run `git push` to push the resolved branch."
        : "4. Do NOT run `git push` automatically—let me review and push from Git Manager.",
    ].join("\n");
  }

  return [
    `当前仓库在 Git ${stateLabel} 时发生了冲突，请帮我安全解决：`,
    `- 仓库路径：${repo.path}`,
    `- 当前分支：${repo.branch}`,
    `- 冲突文件（${conflicts.length} 个）：`,
    fileLines,
    "",
    "请按以下步骤处理：",
    "1. 检查每个冲突文件中的冲突标记（`<<<<<<<`、`=======`、`>>>>>>>`）以及双方改动意图。",
    "2. 合理合并，尽量保留双方有效代码；如果某处逻辑明显矛盾、不确定该保留哪边，请先暂停询问我，不要随意丢弃代码。",
    "3. 确认不再残留冲突标记后，执行 `git add` 标记已解决并完成本次合并提交。",
    options.autoPush
      ? "4. 合并提交完成后，帮我执行 `git push` 推送到远端。"
      : "4. 完成后先不要执行 `git push`，等我回到「Git 管理」里确认后再推送。",
  ].join("\n");
}

export function buildGitAssistPrompt(
  detail: GitRepoDetail,
  instruction: string,
  options: { locale?: "zh-CN" | "en" } = {},
): string {
  const { repo, files, conflicts } = detail;
  const isEn = options.locale === "en";
  const listedFiles = files.slice(0, 30).map((f) => `- [${f.kind}] ${f.path}`);
  if (files.length > 30) {
    listedFiles.push(isEn ? `- ... and ${files.length - 30} more files` : `- ……其余还有 ${files.length - 30} 个文件`);
  }

  if (isEn) {
    const lines = [
      "Please help me handle the following Git task in this repository:",
      `- Repository: ${repo.path}`,
      `- Current branch: ${repo.branch}${repo.upstream ? ` (upstream: ${repo.upstream})` : ""}`,
      `- Sync status: ahead ${repo.ahead}, behind ${repo.behind}`,
      `- Working tree: ${files.length} changed file(s), ${conflicts.length} conflict(s), ${repo.stashCount} stash(es)`,
    ];
    if (listedFiles.length > 0) {
      lines.push("- Changed files:", ...listedFiles);
    }
    lines.push("", "My request:", instruction.trim(), "", "Please execute safely and summarize what branches/commits changed when done.");
    return lines.join("\n");
  }

  const lines = [
    "请帮我在当前仓库中处理以下 Git 操作：",
    `- 仓库路径：${repo.path}`,
    `- 当前分支：${repo.branch}${repo.upstream ? `（追踪远端：${repo.upstream}）` : ""}`,
    `- 同步状态：领先远端 ${repo.ahead} 条，落后远端 ${repo.behind} 条`,
    `- 工作区：${files.length} 个变动文件，${conflicts.length} 个冲突，${repo.stashCount} 条暂存`,
  ];
  if (listedFiles.length > 0) {
    lines.push("- 当前变动文件：", ...listedFiles);
  }
  lines.push("", "我的要求：", instruction.trim(), "", "请安全执行并在完成后简明总结分支、提交及是否推送的状态。");
  return lines.join("\n");
}

export interface GitManager {
  listRepos(): GitRepoConfig[];
  listSummaries(locale?: "zh-CN" | "en"): Promise<GitRepoSummary[]>;
  discover(workspacePaths: string[]): Promise<GitDiscoveredRepo[]>;
  addRepos(paths: string[], options?: { name?: string }): Promise<GitRepoConfig[]>;
  updateRepo(id: string, patch: { name?: unknown; pinned?: unknown }): GitRepoConfig;
  removeRepo(id: string): void;
  getRepo(id: string): GitRepoConfig;
  detail(id: string, locale?: "zh-CN" | "en"): Promise<GitRepoDetail>;
  fetch(id: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  fetchAll(locale?: "zh-CN" | "en"): Promise<{ repos: GitRepoSummary[]; errors: Array<{ id: string; name: string; error: string }> }>;
  stage(id: string, paths?: string[], locale?: "zh-CN" | "en"): Promise<GitRepoDetail>;
  unstage(id: string, paths?: string[], locale?: "zh-CN" | "en"): Promise<GitRepoDetail>;
  discard(id: string, filePath: string, locale?: "zh-CN" | "en"): Promise<GitRepoDetail>;
  discardAll(id: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  diff(id: string, filePath: string, staged?: boolean): Promise<GitDiffResult>;
  commitPush(
    id: string,
    options?: { message?: string; locale?: "zh-CN" | "en"; pullIfBehind?: boolean; commitOnly?: boolean },
  ): Promise<GitActionResult>;
  commitToBranch(
    id: string,
    options: {
      branchName: string;
      message?: string;
      syncBase?: boolean;
      mergeBase?: boolean;
      pushNewBranch?: boolean;
      locale?: "zh-CN" | "en";
    },
  ): Promise<GitActionResult>;
  pull(
    id: string,
    options?: { mode?: "normal" | "commit_then_pull" | "autostash"; message?: string; locale?: "zh-CN" | "en"; pushAfter?: boolean },
  ): Promise<GitActionResult>;
  push(id: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  resolveConflict(id: string, filePath: string, side: "ours" | "theirs", locale?: "zh-CN" | "en"): Promise<GitRepoDetail>;
  completeMerge(id: string, options?: { pushAfter?: boolean; message?: string; locale?: "zh-CN" | "en" }): Promise<GitActionResult>;
  abortOperation(id: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  undoLastCommit(id: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  revertCommit(id: string, hash: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  branches(id: string): Promise<GitBranchInfo[]>;
  checkoutBranch(
    id: string,
    name: string,
    options?: { create?: boolean; startPoint?: string; locale?: "zh-CN" | "en" },
  ): Promise<GitActionResult>;
  mergeBranch(id: string, branch: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  syncBranchAndMerge(id: string, branch: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  stashes(id: string): Promise<GitStashItem[]>;
  stashSave(id: string, message?: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  stashApply(id: string, ref: string, options?: { pop?: boolean; locale?: "zh-CN" | "en" }): Promise<GitActionResult>;
  stashDrop(id: string, ref: string, locale?: "zh-CN" | "en"): Promise<GitActionResult>;
  log(id: string, limit?: number): Promise<GitCommitSummary[]>;
  commitDetail(id: string, hash: string): Promise<GitCommitDetail>;
  commitFileDiff(id: string, hash: string, filePath: string): Promise<GitDiffResult>;
}

export function createGitManager(dir: string): GitManager {
  const file = path.join(dir, "git-repos.json");
  const locks = new Set<string>();

  function readStore(): GitRepoConfig[] {
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { repos?: unknown } | unknown[];
      const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.repos) ? parsed.repos : [];
      const result: GitRepoConfig[] = [];
      const seen = new Set<string>();
      for (const item of rows) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.id !== "string" || typeof row.path !== "string" || !row.id.trim() || !row.path.trim()) continue;
        const resolved = path.resolve(row.path.trim());
        const key = normalizePathKey(resolved);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({
          id: row.id.trim(),
          path: resolved,
          name: typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 80) : repoDefaultName(resolved),
          ...(row.pinned === true ? { pinned: true } : {}),
          addedAt: typeof row.addedAt === "string" && row.addedAt ? row.addedAt : new Date().toISOString(),
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  function writeStore(repos: GitRepoConfig[]): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ repos }, null, 2)}\n`, "utf8");
  }

  function getRepo(id: string): GitRepoConfig {
    const repo = readStore().find((item) => item.id === id);
    if (!repo) throw new GitManagerError(404, "git_repo_missing");
    return repo;
  }

  async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (locks.has(id)) throw new GitManagerError(409, "git_busy");
    locks.add(id);
    try {
      return await fn();
    } finally {
      locks.delete(id);
    }
  }

  async function resolveGitRoot(candidatePath: string): Promise<string | null> {
    const trimmed = candidatePath.trim();
    if (!trimmed) return null;
    let resolved: string;
    try {
      resolved = path.resolve(trimmed);
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) return null;
    } catch {
      return null;
    }
    const res = await runGit(resolved, ["rev-parse", "--show-toplevel"]);
    if (res.code !== 0 || !res.stdout.trim()) return null;
    return path.resolve(res.stdout.trim());
  }

  async function inspectDetail(repo: GitRepoConfig, locale: "zh-CN" | "en" = "zh-CN"): Promise<GitRepoDetail> {
    const missingSummary = (): GitRepoDetail => ({
      repo: {
        id: repo.id,
        path: repo.path,
        name: repo.name,
        pinned: Boolean(repo.pinned),
        addedAt: repo.addedAt,
        missing: true,
        branch: "",
        detached: false,
        hasRemote: false,
        ahead: 0,
        behind: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
        changedCount: 0,
        state: "none",
        autoMessage: "",
        canUndoCommit: false,
        stashCount: 0,
      },
      files: [],
      conflicts: [],
    });

    if (!existsSync(repo.path)) return missingSummary();
    try {
      if (!statSync(repo.path).isDirectory()) return missingSummary();
    } catch {
      return missingSummary();
    }

    const gitDirRes = await runGit(repo.path, ["rev-parse", "--git-dir"]);
    if (gitDirRes.code !== 0 || !gitDirRes.stdout.trim()) return missingSummary();
    const gitDir = path.resolve(repo.path, gitDirRes.stdout.trim());

    const [statusRes, unstagedStatRes, stagedStatRes, remoteRes, logRes, countRes, stashRes] = await Promise.all([
      runGit(repo.path, ["status", "--porcelain=v1", "-b", "-z", "-uall"]),
      runGit(repo.path, ["diff", "--numstat", "-z"]),
      runGit(repo.path, ["diff", "--cached", "--numstat", "-z"]),
      runGit(repo.path, ["remote"]),
      runGit(repo.path, ["log", "-n", "1", "--format=%H%x00%h%x00%s%x00%an%x00%aI"]),
      runGit(repo.path, ["rev-list", "--count", "--max-count=2", "HEAD"]),
      runGit(repo.path, ["stash", "list", "--format=%gd"]),
    ]);

    const parsed = parsePorcelainStatus(statusRes.stdout);
    const unstagedStats = parseNumstatZ(unstagedStatRes.stdout);
    const stagedStats = parseNumstatZ(stagedStatRes.stdout);

    const files: GitFileChange[] = parsed.files.map((item) => {
      const u = unstagedStats.get(item.path);
      const s = stagedStats.get(item.path);
      const additions = (u?.additions ?? 0) + (s?.additions ?? 0);
      const deletions = (u?.deletions ?? 0) + (s?.deletions ?? 0);
      const binary = Boolean(u?.binary || s?.binary);
      return {
        ...item,
        ...(additions > 0 || deletions > 0 ? { additions, deletions } : {}),
        ...(binary ? { binary: true } : {}),
      };
    });

    const remotes = remoteRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const hasRemote = remotes.length > 0;

    let lastCommit: GitCommitSummary | undefined;
    if (logRes.code === 0 && logRes.stdout.trim()) {
      const parts = logRes.stdout.trim().split("\0");
      if (parts.length >= 5) {
        lastCommit = {
          hash: parts[0],
          shortHash: parts[1],
          subject: parts[2],
          author: parts[3],
          date: parts[4],
        };
      }
    }

    const state = detectOperationState(gitDir);
    const conflicts = files.filter((item) => item.conflicted).map((item) => item.path);
    const stagedCount = files.filter((item) => item.staged).length;
    const unstagedCount = files.filter((item) => item.unstaged && item.kind !== "untracked").length;
    const untrackedCount = files.filter((item) => item.kind === "untracked").length;
    const commitCount = countRes.code === 0 ? Number(countRes.stdout.trim()) || 0 : 0;
    const canUndoCommit =
      state === "none" &&
      conflicts.length === 0 &&
      commitCount >= 2 &&
      (!hasRemote || !parsed.upstream || parsed.ahead > 0);

    const stashCount =
      stashRes.code === 0
        ? stashRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean).length
        : 0;

    const summary: GitRepoSummary = {
      id: repo.id,
      path: repo.path,
      name: repo.name,
      pinned: Boolean(repo.pinned),
      addedAt: repo.addedAt,
      missing: false,
      branch: parsed.branch,
      detached: parsed.detached,
      ...(parsed.upstream ? { upstream: parsed.upstream } : {}),
      hasRemote,
      ahead: parsed.ahead,
      behind: parsed.behind,
      stagedCount,
      unstagedCount,
      untrackedCount,
      conflictCount: conflicts.length,
      changedCount: files.length,
      state,
      ...(lastCommit ? { lastCommit } : {}),
      autoMessage: conflicts.length > 0 ? "" : buildAutoCommitMessage(files, locale),
      canUndoCommit,
      stashCount,
    };

    return { repo: summary, files, conflicts };
  }

  async function defaultRemoteName(repoPath: string): Promise<string | null> {
    const res = await runGit(repoPath, ["remote"]);
    const remotes = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (remotes.length === 0) return null;
    return remotes.includes("origin") ? "origin" : remotes[0];
  }

  async function doPush(repo: GitRepoConfig, current: GitRepoSummary): Promise<{ ok: boolean; needsPull: boolean; output: string }> {
    if (!current.hasRemote) {
      return { ok: false, needsPull: false, output: "No remote configured." };
    }
    if (current.detached) {
      throw new GitManagerError(409, "git_detached_head");
    }
    let args: string[];
    if (current.upstream) {
      args = ["push"];
    } else {
      const remoteName = await defaultRemoteName(repo.path);
      if (!remoteName) return { ok: false, needsPull: false, output: "No remote configured." };
      args = ["push", "-u", remoteName, current.branch];
    }
    const pushRes = await runGit(repo.path, args, NETWORK_TIMEOUT_MS);
    const output = combineOutput(pushRes);
    if (pushRes.code === 0) {
      return { ok: true, needsPull: false, output };
    }
    return { ok: false, needsPull: isPushRejectedBehind(output), output };
  }

  async function ensureValidRepo(repo: GitRepoConfig): Promise<void> {
    const root = await resolveGitRoot(repo.path);
    if (!root) throw new GitManagerError(409, "git_not_repo");
  }

  async function hasHeadCommit(repoPath: string): Promise<boolean> {
    const res = await runGit(repoPath, ["rev-parse", "--verify", "HEAD"]);
    return res.code === 0;
  }

  async function resolveBranchUpstream(repoPath: string, branchName: string): Promise<string | null> {
    const upRes = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branchName}@{u}`]);
    if (upRes.code === 0 && upRes.stdout.trim()) return upRes.stdout.trim();
    const remoteName = await defaultRemoteName(repoPath);
    if (!remoteName) return null;
    const candidate = `${remoteName}/${branchName}`;
    const check = await runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/remotes/${candidate}`]);
    return check.code === 0 ? candidate : null;
  }

  async function fastForwardBranchToUpstream(
    repoPath: string,
    branchName: string,
    upstreamRef: string,
  ): Promise<{ updated: boolean; targetToMerge: string; note?: string }> {
    const anc = await runGit(repoPath, ["merge-base", "--is-ancestor", `refs/heads/${branchName}`, upstreamRef]);
    if (anc.code === 0) {
      const ff = await runGit(repoPath, ["branch", "-f", branchName, upstreamRef]);
      if (ff.code === 0) {
        return { updated: true, targetToMerge: branchName };
      }
      return { updated: false, targetToMerge: upstreamRef, note: combineOutput(ff) };
    }
    return {
      updated: false,
      targetToMerge: upstreamRef,
      note: `${branchName} has local commits not on ${upstreamRef}; kept ${branchName} intact and used ${upstreamRef}.`,
    };
  }

  return {
    listRepos: () => readStore(),

    async listSummaries(locale = "zh-CN") {
      const repos = readStore();
      const details = await Promise.all(repos.map((repo) => inspectDetail(repo, locale)));
      return details.map((item) => item.repo);
    },

    async discover(workspacePaths) {
      const existing = readStore();
      const existingKeys = new Set(existing.map((repo) => normalizePathKey(repo.path)));
      const seenRoots = new Set<string>();
      const roots: string[] = [];

      for (const candidate of workspacePaths) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        const root = await resolveGitRoot(candidate);
        if (!root) continue;
        const key = normalizePathKey(root);
        if (seenRoots.has(key)) continue;
        seenRoots.add(key);
        roots.push(root);
      }

      const discovered = await Promise.all(
        roots.map(async (root): Promise<GitDiscoveredRepo> => {
          const [statusRes, logRes] = await Promise.all([
            runGit(root, ["status", "--porcelain=v1", "-b", "-z", "-uall"]),
            runGit(root, ["log", "-n", "1", "--format=%aI%x00%s"]),
          ]);
          const parsed = parsePorcelainStatus(statusRes.stdout);
          const logParts = logRes.code === 0 && logRes.stdout.trim() ? logRes.stdout.trim().split("\0") : [];
          return {
            path: root,
            name: repoDefaultName(root),
            branch: parsed.branch,
            changedCount: parsed.files.length,
            ...(logParts[0] ? { lastCommitAt: logParts[0] } : {}),
            ...(logParts[1] ? { lastCommitSubject: logParts[1] } : {}),
            alreadyAdded: existingKeys.has(normalizePathKey(root)),
          };
        }),
      );

      discovered.sort((a, b) => {
        if (a.alreadyAdded !== b.alreadyAdded) return a.alreadyAdded ? 1 : -1;
        if ((a.changedCount > 0) !== (b.changedCount > 0)) return a.changedCount > 0 ? -1 : 1;
        const ta = a.lastCommitAt ? Date.parse(a.lastCommitAt) : 0;
        const tb = b.lastCommitAt ? Date.parse(b.lastCommitAt) : 0;
        return tb - ta;
      });

      return discovered;
    },

    async addRepos(paths, options = {}) {
      if (!Array.isArray(paths) || paths.length === 0) {
        throw new GitManagerError(400, "git_path_required");
      }
      const repos = readStore();
      const existingKeys = new Set(repos.map((repo) => normalizePathKey(repo.path)));
      const added: GitRepoConfig[] = [];

      for (const rawPath of paths) {
        if (typeof rawPath !== "string" || !rawPath.trim()) {
          throw new GitManagerError(400, "git_path_required");
        }
        const root = await resolveGitRoot(rawPath);
        if (!root) {
          throw new GitManagerError(400, "git_not_repo", rawPath);
        }
        const key = normalizePathKey(root);
        if (existingKeys.has(key)) continue;
        if (repos.length + added.length >= MAX_REPOS) {
          throw new GitManagerError(400, "git_limit");
        }
        existingKeys.add(key);
        const customName = paths.length === 1 && typeof options.name === "string" && options.name.trim() ? options.name.trim().slice(0, 80) : repoDefaultName(root);
        added.push({
          id: randomBytes(8).toString("hex"),
          path: root,
          name: customName,
          addedAt: new Date().toISOString(),
        });
      }

      if (added.length > 0) {
        writeStore([...repos, ...added]);
      }
      return readStore();
    },

    updateRepo(id, patch) {
      const repos = readStore();
      const index = repos.findIndex((item) => item.id === id);
      if (index < 0) throw new GitManagerError(404, "git_repo_missing");
      const current = repos[index];
      let name = current.name;
      if (patch.name !== undefined) {
        if (typeof patch.name !== "string" || !patch.name.trim() || patch.name.trim().length > 80) {
          throw new GitManagerError(400, "git_bad_name");
        }
        name = patch.name.trim();
      }
      const pinned = patch.pinned === undefined ? current.pinned : Boolean(patch.pinned);
      const next: GitRepoConfig = {
        ...current,
        name,
        ...(pinned ? { pinned: true } : { pinned: undefined }),
      };
      if (!pinned) delete next.pinned;
      repos[index] = next;
      writeStore(repos);
      return next;
    },

    removeRepo(id) {
      const repos = readStore();
      const next = repos.filter((item) => item.id !== id);
      if (next.length === repos.length) throw new GitManagerError(404, "git_repo_missing");
      writeStore(next);
    },

    getRepo,

    async detail(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return inspectDetail(repo, locale);
    },

    async fetch(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const res = await runGit(repo.path, ["fetch", "--prune"], NETWORK_TIMEOUT_MS);
        const output = combineOutput(res);
        const detail = await inspectDetail(repo, locale);
        if (res.code !== 0) {
          return { ok: false, outcome: "error", detail, repo: detail.repo, output };
        }
        return { ok: true, outcome: "ok", detail, repo: detail.repo, output };
      });
    },

    async fetchAll(locale = "zh-CN") {
      const repos = readStore();
      const errors: Array<{ id: string; name: string; error: string }> = [];
      await Promise.all(
        repos.map(async (repo) => {
          if (locks.has(repo.id)) return;
          const root = await resolveGitRoot(repo.path);
          if (!root) return;
          const remoteRes = await runGit(repo.path, ["remote"]);
          if (!remoteRes.stdout.trim()) return;
          const res = await runGit(repo.path, ["fetch", "--prune"], NETWORK_TIMEOUT_MS);
          if (res.code !== 0) {
            errors.push({ id: repo.id, name: repo.name, error: combineOutput(res) || "fetch failed" });
          }
        }),
      );
      const summaries = await Promise.all(repos.map((repo) => inspectDetail(repo, locale)));
      return { repos: summaries.map((item) => item.repo), errors };
    },

    async stage(id, paths, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        if (!paths || paths.length === 0) {
          const res = await runGit(repo.path, ["add", "-A"]);
          if (res.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(res));
        } else {
          for (const item of paths) safeRepoFilePath(repo.path, item);
          const res = await runGit(repo.path, ["add", "--", ...paths]);
          if (res.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(res));
        }
        return inspectDetail(repo, locale);
      });
    },

    async unstage(id, paths, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const hasHead = await hasHeadCommit(repo.path);
        if (!paths || paths.length === 0) {
          const args = hasHead ? ["reset", "HEAD"] : ["rm", "-r", "--cached", "."];
          const res = await runGit(repo.path, args);
          if (res.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(res));
        } else {
          for (const item of paths) safeRepoFilePath(repo.path, item);
          const args = hasHead ? ["reset", "HEAD", "--", ...paths] : ["rm", "--cached", "--", ...paths];
          const res = await runGit(repo.path, args);
          if (res.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(res));
        }
        return inspectDetail(repo, locale);
      });
    },

    async discard(id, filePath, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const full = safeRepoFilePath(repo.path, filePath);
        const current = await inspectDetail(repo, locale);
        const target = current.files.find((item) => item.path === filePath);
        if (!target) return current;
        if (target.conflicted) throw new GitManagerError(409, "git_in_conflict");

        if (target.kind === "untracked") {
          rmSync(full, { recursive: true, force: true });
          return inspectDetail(repo, locale);
        }

        const hasHead = await hasHeadCommit(repo.path);
        if (target.indexStatus === "A" || !hasHead) {
          await runGit(repo.path, ["rm", "-f", "--", filePath]);
          if (existsSync(full)) rmSync(full, { recursive: true, force: true });
          return inspectDetail(repo, locale);
        }

        const res = await runGit(repo.path, ["checkout", "HEAD", "--", filePath]);
        if (res.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(res));
        return inspectDetail(repo, locale);
      });
    },

    async discardAll(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length === 0) {
          return { ok: true, outcome: "no_changes", detail: before, repo: before.repo };
        }
        const hasHead = await hasHeadCommit(repo.path);
        const outputs: string[] = [];
        if (hasHead) {
          const resetRes = await runGit(repo.path, ["reset", "--hard", "HEAD"]);
          outputs.push(combineOutput(resetRes));
          if (resetRes.code !== 0) {
            const after = await inspectDetail(repo, locale);
            return { ok: false, outcome: "error", detail: after, repo: after.repo, output: outputs.filter(Boolean).join("\n") };
          }
        } else {
          await runGit(repo.path, ["rm", "-rf", "--cached", "."]);
        }
        const cleanRes = await runGit(repo.path, ["clean", "-fd"]);
        outputs.push(combineOutput(cleanRes));
        const after = await inspectDetail(repo, locale);
        return {
          ok: cleanRes.code === 0,
          outcome: cleanRes.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          output: outputs.filter(Boolean).join("\n"),
        };
      });
    },

    async diff(id, filePath, staged = false) {
      const repo = getRepo(id);
      await ensureValidRepo(repo);
      const full = safeRepoFilePath(repo.path, filePath);
      const current = await inspectDetail(repo);
      const entry = current.files.find((item) => item.path === filePath);

      if (entry?.kind === "untracked") {
        if (!existsSync(full)) return { path: filePath, diff: "", binary: false, truncated: false };
        const stat = statSync(full);
        if (stat.isDirectory()) {
          return { path: filePath, diff: "", binary: false, truncated: false };
        }
        const buf = readFileSync(full);
        const sample = buf.subarray(0, Math.min(buf.length, 8192));
        if (sample.includes(0)) {
          return { path: filePath, diff: "", binary: true, truncated: false };
        }
        const truncated = buf.length > MAX_DIFF_BYTES;
        const text = (truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf).toString("utf8");
        const lines = text.split(/\r?\n/);
        const rendered = [
          `--- /dev/null`,
          `+++ b/${filePath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
        ].join("\n");
        return { path: filePath, diff: rendered, binary: false, truncated };
      }

      if (entry?.conflicted) {
        const res = await runGit(repo.path, ["diff", "--", filePath]);
        if (res.stdout.trim()) {
          const { diff, truncated } = truncateDiff(res.stdout);
          return { path: filePath, diff, binary: /Binary files .+ differ/.test(diff), truncated, conflicted: true };
        }
        if (existsSync(full) && !statSync(full).isDirectory()) {
          const raw = readFileSync(full, "utf8");
          const { diff, truncated } = truncateDiff(raw);
          return { path: filePath, diff, binary: false, truncated, conflicted: true };
        }
        return { path: filePath, diff: "", binary: false, truncated: false, conflicted: true };
      }

      const primaryArgs = staged ? ["diff", "--cached", "--", filePath] : ["diff", "--", filePath];
      let res = await runGit(repo.path, primaryArgs);
      if (!res.stdout.trim() && !staged && entry?.staged) {
        res = await runGit(repo.path, ["diff", "--cached", "--", filePath]);
      }
      const { diff, truncated } = truncateDiff(res.stdout);
      const binary = /Binary files .+ differ|GIT binary patch/.test(diff);
      return { path: filePath, diff, binary, truncated };
    },

    async commitPush(id, options = {}) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return {
            ok: false,
            outcome: "conflict",
            detail: before,
            repo: before.repo,
            conflicts: before.conflicts,
          };
        }
        if (before.files.length === 0) {
          return { ok: false, outcome: "no_changes", detail: before, repo: before.repo };
        }

        // If nothing is explicitly staged, stage everything (mirrors the one-click workflow).
        if (before.repo.stagedCount === 0) {
          const addRes = await runGit(repo.path, ["add", "-A"]);
          if (addRes.code !== 0) {
            const after = await inspectDetail(repo, locale);
            return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(addRes) };
          }
        }

        const readyDetail = await inspectDetail(repo, locale);
        const customMessage = typeof options.message === "string" ? options.message.trim() : "";
        const commitMessage = customMessage || readyDetail.repo.autoMessage || (locale === "en" ? "Update files" : "更新文件");

        const commitRes = await runGit(repo.path, ["commit", "-m", commitMessage]);
        if (commitRes.code !== 0) {
          const after = await inspectDetail(repo, locale);
          return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(commitRes) };
        }

        const afterCommit = await inspectDetail(repo, locale);
        if (options.commitOnly || !afterCommit.repo.hasRemote) {
          return {
            ok: true,
            outcome: "ok",
            detail: afterCommit,
            repo: afterCommit.repo,
            message: commitMessage,
            committed: true,
            pushed: false,
          };
        }

        const pushAttempt = await doPush(repo, afterCommit.repo);
        if (pushAttempt.ok) {
          const afterPush = await inspectDetail(repo, locale);
          return {
            ok: true,
            outcome: "ok",
            detail: afterPush,
            repo: afterPush.repo,
            message: commitMessage,
            output: pushAttempt.output,
            committed: true,
            pushed: true,
          };
        }

        if (pushAttempt.needsPull) {
          if (!options.pullIfBehind) {
            const after = await inspectDetail(repo, locale);
            return {
              ok: false,
              outcome: "needs_pull",
              detail: after,
              repo: after.repo,
              message: commitMessage,
              output: pushAttempt.output,
              committed: true,
              pushed: false,
            };
          }

          const pullRes = await runGit(repo.path, ["pull"], NETWORK_TIMEOUT_MS);
          const pullOutput = combineOutput(pullRes);
          const afterPull = await inspectDetail(repo, locale);
          if (pullRes.code !== 0) {
            const conflicted = afterPull.conflicts.length > 0 || afterPull.repo.state !== "none" || isConflictOutput(pullOutput);
            return {
              ok: false,
              outcome: conflicted ? "conflict" : "error",
              detail: afterPull,
              repo: afterPull.repo,
              message: commitMessage,
              output: pullOutput,
              committed: true,
              pushed: false,
              pulled: false,
              conflicts: afterPull.conflicts,
            };
          }

          const secondPush = await doPush(repo, afterPull.repo);
          const finalDetail = await inspectDetail(repo, locale);
          return {
            ok: secondPush.ok,
            outcome: secondPush.ok ? "ok" : secondPush.needsPull ? "needs_pull" : "error",
            detail: finalDetail,
            repo: finalDetail.repo,
            message: commitMessage,
            output: secondPush.output || pullOutput,
            committed: true,
            pulled: true,
            pushed: secondPush.ok,
          };
        }

        const afterError = await inspectDetail(repo, locale);
        return {
          ok: false,
          outcome: "error",
          detail: afterError,
          repo: afterError.repo,
          message: commitMessage,
          output: pushAttempt.output,
          committed: true,
          pushed: false,
        };
      });
    },

    async commitToBranch(id, options) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      const branchName = (options.branchName ?? "").trim();
      if (!isValidBranchName(branchName)) {
        throw new GitManagerError(400, "git_bad_branch");
      }
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length === 0) {
          return { ok: false, outcome: "no_changes", detail: before, repo: before.repo };
        }

        const existsRef = await runGit(repo.path, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
        if (existsRef.code === 0) {
          throw new GitManagerError(409, "git_branch_exists");
        }

        const baseBranch = before.repo.branch;
        const baseDetached = before.repo.detached;

        // 1. Create and switch to the new branch while keeping baseBranch untouched.
        const coRes = await runGit(repo.path, ["checkout", "-b", branchName]);
        if (coRes.code !== 0) {
          const after = await inspectDetail(repo, locale);
          return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(coRes) };
        }

        // 2. Stage (if nothing staged yet) and commit on the new branch.
        if (before.repo.stagedCount === 0) {
          const addRes = await runGit(repo.path, ["add", "-A"]);
          if (addRes.code !== 0) {
            const after = await inspectDetail(repo, locale);
            return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(addRes) };
          }
        }
        const ready = await inspectDetail(repo, locale);
        const commitMessage = (options.message ?? "").trim() || ready.repo.autoMessage || (locale === "en" ? "Update files" : "更新文件");
        const commitRes = await runGit(repo.path, ["commit", "-m", commitMessage]);
        if (commitRes.code !== 0) {
          const after = await inspectDetail(repo, locale);
          return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(commitRes) };
        }

        const notes: string[] = [];
        let pulled = false;

        // 3. Optionally fetch remote, fast-forward base branch, and merge into the new branch.
        if (options.syncBase && !baseDetached && before.repo.hasRemote) {
          const fetchRes = await runGit(repo.path, ["fetch", "--prune"], NETWORK_TIMEOUT_MS);
          const fetchOut = combineOutput(fetchRes);
          if (fetchRes.code !== 0) {
            const after = await inspectDetail(repo, locale);
            return {
              ok: false,
              outcome: "error",
              detail: after,
              repo: after.repo,
              message: commitMessage,
              committed: true,
              pulled: false,
              pushed: false,
              output: fetchOut,
            };
          }

          const upstreamRef = await resolveBranchUpstream(repo.path, baseBranch);
          if (upstreamRef) {
            const ff = await fastForwardBranchToUpstream(repo.path, baseBranch, upstreamRef);
            if (ff.note) notes.push(ff.note);
            pulled = ff.updated;

            if (options.mergeBase) {
              const mergeRes = await runGit(repo.path, ["merge", ff.targetToMerge]);
              const mergeOut = combineOutput(mergeRes);
              if (mergeOut) notes.push(mergeOut);
              if (mergeRes.code !== 0) {
                const afterConflict = await inspectDetail(repo, locale);
                const conflicted = afterConflict.conflicts.length > 0 || afterConflict.repo.state !== "none" || isConflictOutput(mergeOut);
                return {
                  ok: false,
                  outcome: conflicted ? "conflict" : "error",
                  detail: afterConflict,
                  repo: afterConflict.repo,
                  message: commitMessage,
                  committed: true,
                  pulled,
                  pushed: false,
                  conflicts: afterConflict.conflicts,
                  output: notes.join("\n"),
                };
              }
              pulled = true;
            }
          }
        }

        // 4. Optionally push the new branch (default false).
        let pushed = false;
        if (options.pushNewBranch && before.repo.hasRemote) {
          const prePush = await inspectDetail(repo, locale);
          const pushRes = await doPush(repo, prePush.repo);
          if (pushRes.output) notes.push(pushRes.output);
          pushed = pushRes.ok;
          if (!pushRes.ok) {
            const after = await inspectDetail(repo, locale);
            return {
              ok: false,
              outcome: pushRes.needsPull ? "needs_pull" : "error",
              detail: after,
              repo: after.repo,
              message: commitMessage,
              committed: true,
              pulled,
              pushed: false,
              output: notes.join("\n"),
            };
          }
        }

        const finalDetail = await inspectDetail(repo, locale);
        return {
          ok: true,
          outcome: "ok",
          detail: finalDetail,
          repo: finalDetail.repo,
          message: commitMessage,
          committed: true,
          pulled,
          pushed,
          output: notes.join("\n") || undefined,
        };
      });
    },

    async pull(id, options = {}) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      const mode = options.mode ?? "normal";
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return {
            ok: false,
            outcome: "conflict",
            detail: before,
            repo: before.repo,
            conflicts: before.conflicts,
          };
        }

        let committed = false;
        let stashed = false;
        if (before.files.length > 0) {
          if (mode === "normal") {
            return { ok: false, outcome: "dirty_pull", detail: before, repo: before.repo };
          }
          if (mode === "commit_then_pull") {
            if (before.repo.stagedCount === 0) {
              const addRes = await runGit(repo.path, ["add", "-A"]);
              if (addRes.code !== 0) {
                const after = await inspectDetail(repo, locale);
                return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(addRes) };
              }
            }
            const ready = await inspectDetail(repo, locale);
            const msg = (options.message ?? "").trim() || ready.repo.autoMessage || (locale === "en" ? "Update files" : "更新文件");
            const commitRes = await runGit(repo.path, ["commit", "-m", msg]);
            if (commitRes.code !== 0) {
              const after = await inspectDetail(repo, locale);
              return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(commitRes) };
            }
            committed = true;
          } else if (mode === "autostash") {
            const stashRes = await runGit(repo.path, ["stash", "push", "-u", "-m", "mirrormix-autostash"]);
            if (stashRes.code !== 0) {
              const after = await inspectDetail(repo, locale);
              return { ok: false, outcome: "error", detail: after, repo: after.repo, output: combineOutput(stashRes) };
            }
            stashed = !/No local changes to save/i.test(combineOutput(stashRes));
          }
        }

        const pullRes = await runGit(repo.path, ["pull"], NETWORK_TIMEOUT_MS);
        const pullOutput = combineOutput(pullRes);
        if (pullRes.code !== 0) {
          const afterPullFail = await inspectDetail(repo, locale);
          const conflicted = afterPullFail.conflicts.length > 0 || afterPullFail.repo.state !== "none" || isConflictOutput(pullOutput);
          return {
            ok: false,
            outcome: conflicted ? "conflict" : "error",
            detail: afterPullFail,
            repo: afterPullFail.repo,
            output: pullOutput,
            committed,
            pulled: false,
            conflicts: afterPullFail.conflicts,
          };
        }

        if (stashed) {
          const popRes = await runGit(repo.path, ["stash", "pop"]);
          if (popRes.code !== 0) {
            const afterPopFail = await inspectDetail(repo, locale);
            const popOutput = combineOutput(popRes);
            return {
              ok: false,
              outcome: afterPopFail.conflicts.length > 0 || isConflictOutput(popOutput) ? "conflict" : "error",
              detail: afterPopFail,
              repo: afterPopFail.repo,
              output: [pullOutput, popOutput].filter(Boolean).join("\n"),
              committed,
              pulled: true,
              conflicts: afterPopFail.conflicts,
            };
          }
        }

        const afterPull = await inspectDetail(repo, locale);
        if (options.pushAfter && afterPull.repo.hasRemote) {
          const pushRes = await doPush(repo, afterPull.repo);
          const finalDetail = await inspectDetail(repo, locale);
          return {
            ok: pushRes.ok,
            outcome: pushRes.ok ? "ok" : pushRes.needsPull ? "needs_pull" : "error",
            detail: finalDetail,
            repo: finalDetail.repo,
            output: pushRes.output || pullOutput,
            committed,
            pulled: true,
            pushed: pushRes.ok,
          };
        }

        return {
          ok: true,
          outcome: "ok",
          detail: afterPull,
          repo: afterPull.repo,
          output: pullOutput,
          committed,
          pulled: true,
        };
      });
    },

    async push(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (!before.repo.hasRemote) {
          throw new GitManagerError(409, "git_no_remote");
        }
        const pushRes = await doPush(repo, before.repo);
        const after = await inspectDetail(repo, locale);
        return {
          ok: pushRes.ok,
          outcome: pushRes.ok ? "ok" : pushRes.needsPull ? "needs_pull" : "error",
          detail: after,
          repo: after.repo,
          output: pushRes.output,
          pushed: pushRes.ok,
        };
      });
    },

    async resolveConflict(id, filePath, side, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        safeRepoFilePath(repo.path, filePath);
        const stagesRes = await runGit(repo.path, ["ls-files", "-u", "--", filePath]);
        const stages = new Set(
          stagesRes.stdout
            .split(/\r?\n/)
            .map((line) => line.match(/^\d+\s+[0-9a-f]+\s+(\d+)\t/)?.[1])
            .filter((item): item is string => Boolean(item)),
        );
        const targetStage = side === "ours" ? "2" : "3";
        if (stages.size > 0 && !stages.has(targetStage)) {
          const rmRes = await runGit(repo.path, ["rm", "-f", "--", filePath]);
          if (rmRes.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(rmRes));
        } else {
          const coRes = await runGit(repo.path, ["checkout", side === "ours" ? "--ours" : "--theirs", "--", filePath]);
          if (coRes.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(coRes));
          const addRes = await runGit(repo.path, ["add", "--", filePath]);
          if (addRes.code !== 0) throw new GitManagerError(400, "git_command_failed", combineOutput(addRes));
        }
        return inspectDetail(repo, locale);
      });
    },

    async completeMerge(id, options = {}) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }

        let res: GitExecResult;
        if (before.repo.state === "merging") {
          const msg = (options.message ?? "").trim();
          res = await runGit(repo.path, msg ? ["commit", "-m", msg] : ["commit", "--no-edit"]);
        } else if (before.repo.state === "reverting") {
          res = await runGit(repo.path, ["-c", "core.editor=true", "revert", "--continue"]);
        } else if (before.repo.state === "rebasing") {
          res = await runGit(repo.path, ["-c", "core.editor=true", "rebase", "--continue"]);
        } else if (before.repo.state === "cherry-picking") {
          res = await runGit(repo.path, ["-c", "core.editor=true", "cherry-pick", "--continue"]);
        } else {
          return { ok: true, outcome: "ok", detail: before, repo: before.repo };
        }

        const output = combineOutput(res);
        const after = await inspectDetail(repo, locale);
        if (res.code !== 0) {
          return {
            ok: false,
            outcome: after.conflicts.length > 0 ? "conflict" : "error",
            detail: after,
            repo: after.repo,
            output,
            conflicts: after.conflicts,
          };
        }

        if (options.pushAfter && after.repo.hasRemote) {
          const pushRes = await doPush(repo, after.repo);
          const finalDetail = await inspectDetail(repo, locale);
          return {
            ok: pushRes.ok,
            outcome: pushRes.ok ? "ok" : pushRes.needsPull ? "needs_pull" : "error",
            detail: finalDetail,
            repo: finalDetail.repo,
            output: pushRes.output || output,
            committed: true,
            pushed: pushRes.ok,
          };
        }

        return { ok: true, outcome: "ok", detail: after, repo: after.repo, output, committed: true };
      });
    },

    async abortOperation(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        let args: string[] | null = null;
        if (before.repo.state === "merging") args = ["merge", "--abort"];
        else if (before.repo.state === "reverting") args = ["revert", "--abort"];
        else if (before.repo.state === "rebasing") args = ["rebase", "--abort"];
        else if (before.repo.state === "cherry-picking") args = ["cherry-pick", "--abort"];
        if (!args) return { ok: true, outcome: "ok", detail: before, repo: before.repo };

        const res = await runGit(repo.path, args);
        const after = await inspectDetail(repo, locale);
        return {
          ok: res.code === 0,
          outcome: res.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          output: combineOutput(res),
        };
      });
    },

    async undoLastCommit(id, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (!before.repo.canUndoCommit) {
          throw new GitManagerError(409, "git_cannot_undo");
        }
        const res = await runGit(repo.path, ["reset", "--soft", "HEAD~1"]);
        const after = await inspectDetail(repo, locale);
        return {
          ok: res.code === 0,
          outcome: res.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          output: combineOutput(res),
        };
      });
    },

    async revertCommit(id, hash, locale = "zh-CN") {
      const repo = getRepo(id);
      if (!isValidCommitHash(hash)) throw new GitManagerError(400, "git_bad_hash");
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length > 0) {
          return { ok: false, outcome: "dirty_pull", detail: before, repo: before.repo };
        }
        const res = await runGit(repo.path, ["revert", "--no-edit", hash]);
        const output = combineOutput(res);
        const after = await inspectDetail(repo, locale);
        if (res.code !== 0) {
          const conflicted = after.conflicts.length > 0 || after.repo.state !== "none" || isConflictOutput(output);
          return {
            ok: false,
            outcome: conflicted ? "conflict" : "error",
            detail: after,
            repo: after.repo,
            output,
            conflicts: after.conflicts,
          };
        }
        return { ok: true, outcome: "ok", detail: after, repo: after.repo, output, committed: true };
      });
    },

    async mergeBranch(id, branch, locale = "zh-CN") {
      const repo = getRepo(id);
      const trimmed = branch.trim();
      if (!isValidBranchName(trimmed)) throw new GitManagerError(400, "git_bad_branch");
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length > 0) {
          return { ok: false, outcome: "dirty_pull", detail: before, repo: before.repo };
        }
        const res = await runGit(repo.path, ["merge", trimmed]);
        const output = combineOutput(res);
        const after = await inspectDetail(repo, locale);
        if (res.code !== 0) {
          const conflicted = after.conflicts.length > 0 || after.repo.state !== "none" || isConflictOutput(output);
          return {
            ok: false,
            outcome: conflicted ? "conflict" : "error",
            detail: after,
            repo: after.repo,
            output,
            conflicts: after.conflicts,
          };
        }
        return { ok: true, outcome: "ok", detail: after, repo: after.repo, output };
      });
    },

    async syncBranchAndMerge(id, branch, locale = "zh-CN") {
      const repo = getRepo(id);
      const trimmed = branch.trim();
      if (!isValidBranchName(trimmed)) throw new GitManagerError(400, "git_bad_branch");
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length > 0) {
          return { ok: false, outcome: "dirty_pull", detail: before, repo: before.repo };
        }

        const notes: string[] = [];
        let targetToMerge = trimmed;
        if (before.repo.hasRemote) {
          const fetchRes = await runGit(repo.path, ["fetch", "--prune"], NETWORK_TIMEOUT_MS);
          const fetchOut = combineOutput(fetchRes);
          if (fetchRes.code !== 0) {
            const after = await inspectDetail(repo, locale);
            return { ok: false, outcome: "error", detail: after, repo: after.repo, output: fetchOut };
          }
          const upstreamRef = await resolveBranchUpstream(repo.path, trimmed);
          if (upstreamRef) {
            const ff = await fastForwardBranchToUpstream(repo.path, trimmed, upstreamRef);
            if (ff.note) notes.push(ff.note);
            targetToMerge = ff.targetToMerge;
          }
        }

        const mergeRes = await runGit(repo.path, ["merge", targetToMerge]);
        const mergeOut = combineOutput(mergeRes);
        if (mergeOut) notes.push(mergeOut);
        const after = await inspectDetail(repo, locale);
        if (mergeRes.code !== 0) {
          const conflicted = after.conflicts.length > 0 || after.repo.state !== "none" || isConflictOutput(mergeOut);
          return {
            ok: false,
            outcome: conflicted ? "conflict" : "error",
            detail: after,
            repo: after.repo,
            pulled: true,
            conflicts: after.conflicts,
            output: notes.join("\n"),
          };
        }
        return { ok: true, outcome: "ok", detail: after, repo: after.repo, pulled: true, output: notes.join("\n") || undefined };
      });
    },

    async stashes(id) {
      const repo = getRepo(id);
      await ensureValidRepo(repo);
      const res = await runGit(repo.path, ["stash", "list", "--format=%gd%x00%gs%x00%aI"]);
      if (res.code !== 0 || !res.stdout.trim()) return [];
      const items: GitStashItem[] = [];
      let index = 0;
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [ref, message = "", date = ""] = line.split("\0");
        if (!ref) continue;
        items.push({ ref, index, message, date });
        index += 1;
      }
      return items;
    },

    async stashSave(id, message, locale = "zh-CN") {
      const repo = getRepo(id);
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }
        if (before.files.length === 0) {
          return { ok: false, outcome: "no_changes", detail: before, repo: before.repo };
        }
        const msg = (message ?? "").trim() || before.repo.autoMessage || (locale === "en" ? "Saved changes" : "临时暂存改动");
        const res = await runGit(repo.path, ["stash", "push", "-u", "-m", msg]);
        const output = combineOutput(res);
        const after = await inspectDetail(repo, locale);
        return {
          ok: res.code === 0,
          outcome: res.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          message: msg,
          output,
        };
      });
    },

    async stashApply(id, ref, options = {}) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      const pop = options.pop !== false;
      if (!isValidStashRef(ref)) throw new GitManagerError(400, "git_bad_stash");
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const res = await runGit(repo.path, ["stash", pop ? "pop" : "apply", ref]);
        const output = combineOutput(res);
        const after = await inspectDetail(repo, locale);
        if (res.code !== 0) {
          const conflicted = after.conflicts.length > 0 || isConflictOutput(output);
          return {
            ok: false,
            outcome: conflicted ? "conflict" : "error",
            detail: after,
            repo: after.repo,
            output,
            conflicts: after.conflicts,
          };
        }
        return { ok: true, outcome: "ok", detail: after, repo: after.repo, output };
      });
    },

    async stashDrop(id, ref, locale = "zh-CN") {
      const repo = getRepo(id);
      if (!isValidStashRef(ref)) throw new GitManagerError(400, "git_bad_stash");
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const res = await runGit(repo.path, ["stash", "drop", ref]);
        const after = await inspectDetail(repo, locale);
        return {
          ok: res.code === 0,
          outcome: res.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          output: combineOutput(res),
        };
      });
    },

    async branches(id) {
      const repo = getRepo(id);
      await ensureValidRepo(repo);
      const [localRes, remoteRes] = await Promise.all([
        runGit(repo.path, ["for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%00%(refname:short)%00%(upstream:short)%00%(contents:subject)", "refs/heads"]),
        runGit(repo.path, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%00%(contents:subject)", "refs/remotes"]),
      ]);
      const list: GitBranchInfo[] = [];
      for (const line of localRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [head, name, upstream, subject] = line.split("\0");
        if (!name) continue;
        list.push({
          name,
          current: head === "*",
          remote: false,
          ...(upstream ? { upstream } : {}),
          ...(subject ? { lastCommit: subject } : {}),
        });
      }
      for (const line of remoteRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [name, subject] = line.split("\0");
        if (!name || name.endsWith("/HEAD")) continue;
        list.push({
          name,
          current: false,
          remote: true,
          ...(subject ? { lastCommit: subject } : {}),
        });
      }
      return list;
    },

    async checkoutBranch(id, name, options = {}) {
      const repo = getRepo(id);
      const locale = options.locale ?? "zh-CN";
      const trimmed = name.trim();
      if (!isValidBranchName(trimmed)) {
        throw new GitManagerError(400, "git_bad_branch");
      }
      return withLock(id, async () => {
        await ensureValidRepo(repo);
        const before = await inspectDetail(repo, locale);
        if (before.repo.state !== "none" || before.conflicts.length > 0) {
          return { ok: false, outcome: "conflict", detail: before, repo: before.repo, conflicts: before.conflicts };
        }

        let args: string[];
        if (options.create) {
          args = ["checkout", "-b", trimmed];
          if (options.startPoint && isValidBranchName(options.startPoint)) {
            args.push(options.startPoint.trim());
          }
        } else {
          // If checking out a remote branch like origin/feat and local feat doesn't exist, create tracking branch.
          const isRemoteRef = await runGit(repo.path, ["show-ref", "--verify", "--quiet", `refs/remotes/${trimmed}`]);
          if (isRemoteRef.code === 0) {
            const slash = trimmed.indexOf("/");
            const localName = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
            const localExists = await runGit(repo.path, ["show-ref", "--verify", "--quiet", `refs/heads/${localName}`]);
            args = localExists.code === 0 ? ["checkout", localName] : ["checkout", "--track", trimmed];
          } else {
            args = ["checkout", trimmed];
          }
        }

        const res = await runGit(repo.path, args);
        const after = await inspectDetail(repo, locale);
        return {
          ok: res.code === 0,
          outcome: res.code === 0 ? "ok" : "error",
          detail: after,
          repo: after.repo,
          output: combineOutput(res),
        };
      });
    },

    async log(id, limit = 30) {
      const repo = getRepo(id);
      await ensureValidRepo(repo);
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 30));
      const [logRes, unpushedRes] = await Promise.all([
        runGit(repo.path, ["log", "-n", String(safeLimit), "--format=%H%x00%h%x00%s%x00%an%x00%aI"]),
        runGit(repo.path, ["rev-list", "@{u}..HEAD"]),
      ]);
      if (logRes.code !== 0) return [];
      const unpushed = new Set(
        unpushedRes.code === 0
          ? unpushedRes.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
          : [],
      );
      const commits: GitCommitSummary[] = [];
      for (const line of logRes.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const [hash, shortHash, subject, author, date] = line.split("\0");
        if (!hash) continue;
        commits.push({
          hash,
          shortHash,
          subject,
          author,
          date,
          ...(unpushed.has(hash) ? { unpushed: true } : {}),
        });
      }
      return commits;
    },

    async commitDetail(id, hash) {
      const repo = getRepo(id);
      if (!isValidCommitHash(hash)) throw new GitManagerError(400, "git_bad_hash");
      await ensureValidRepo(repo);
      const [metaRes, statusRes, numstatRes] = await Promise.all([
        runGit(repo.path, ["show", "-s", "--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%b", hash]),
        runGit(repo.path, ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root", "-z", hash]),
        runGit(repo.path, ["diff-tree", "--no-commit-id", "--numstat", "-r", "--root", "-z", hash]),
      ]);
      if (metaRes.code !== 0) throw new GitManagerError(404, "git_commit_missing");
      const [fullHash, shortHash, subject, author, date, body = ""] = metaRes.stdout.split("\0");
      const stats = parseNumstatZ(numstatRes.stdout);

      const files: GitCommitDetail["files"] = [];
      const tokens = statusRes.stdout.split("\0");
      let i = 0;
      while (i < tokens.length) {
        const status = tokens[i];
        i += 1;
        if (!status) continue;
        if (status.startsWith("R") || status.startsWith("C")) {
          i += 1; // skip old path
          const nextPath = tokens[i]?.replaceAll("\\", "/");
          i += 1;
          if (!nextPath) continue;
          const st = stats.get(nextPath);
          files.push({
            path: nextPath,
            status: status[0],
            ...(st && !st.binary ? { additions: st.additions, deletions: st.deletions } : {}),
            ...(st?.binary ? { binary: true } : {}),
          });
        } else {
          const nextPath = tokens[i]?.replaceAll("\\", "/");
          i += 1;
          if (!nextPath) continue;
          const st = stats.get(nextPath);
          files.push({
            path: nextPath,
            status: status[0],
            ...(st && !st.binary ? { additions: st.additions, deletions: st.deletions } : {}),
            ...(st?.binary ? { binary: true } : {}),
          });
        }
      }

      return {
        commit: { hash: fullHash, shortHash, subject, author, date },
        body: body.trim(),
        files,
      };
    },

    async commitFileDiff(id, hash, filePath) {
      const repo = getRepo(id);
      if (!isValidCommitHash(hash)) throw new GitManagerError(400, "git_bad_hash");
      safeRepoFilePath(repo.path, filePath);
      await ensureValidRepo(repo);
      const res = await runGit(repo.path, ["show", "--format=", hash, "--", filePath]);
      if (res.code !== 0) throw new GitManagerError(404, "git_commit_missing");
      const { diff, truncated } = truncateDiff(res.stdout);
      const binary = /Binary files .+ differ|GIT binary patch/.test(diff);
      return { path: filePath, diff, binary, truncated };
    },
  };
}
