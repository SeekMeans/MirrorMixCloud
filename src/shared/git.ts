import type { ToolId } from "./types";

export type GitChangeKind = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";

export type GitOperationState = "none" | "merging" | "rebasing" | "cherry-picking" | "reverting";

export interface GitStashItem {
  ref: string;
  index: number;
  message: string;
  date: string;
}

export interface GitRepoConfig {
  id: string;
  path: string;
  name: string;
  pinned?: boolean;
  addedAt: string;
}

export interface GitFileChange {
  /** Repo-relative POSIX path. */
  path: string;
  oldPath?: string;
  kind: GitChangeKind;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  conflicted: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
  unpushed?: boolean;
}

export interface GitRepoSummary {
  id: string;
  path: string;
  name: string;
  pinned: boolean;
  addedAt: string;
  missing: boolean;
  branch: string;
  detached: boolean;
  upstream?: string;
  hasRemote: boolean;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictCount: number;
  changedCount: number;
  state: GitOperationState;
  lastCommit?: GitCommitSummary;
  /** Deterministic summary preview of current changes (never includes computer name). */
  autoMessage: string;
  /** True when the latest local commit can safely be undone with soft reset. */
  canUndoCommit: boolean;
  /** Number of saved stashes in this repository. */
  stashCount: number;
}

export interface GitRepoDetail {
  repo: GitRepoSummary;
  files: GitFileChange[];
  conflicts: string[];
}

export interface GitDiscoveredRepo {
  path: string;
  name: string;
  branch: string;
  changedCount: number;
  lastCommitAt?: string;
  lastCommitSubject?: string;
  alreadyAdded: boolean;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  upstream?: string;
  lastCommit?: string;
}

export interface GitDiffResult {
  path: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
  conflicted?: boolean;
}

export interface GitCommitDetail {
  commit: GitCommitSummary;
  body: string;
  files: Array<{
    path: string;
    status: string;
    additions?: number;
    deletions?: number;
    binary?: boolean;
  }>;
}

export type GitActionOutcome = "ok" | "needs_pull" | "dirty_pull" | "conflict" | "no_changes" | "error";

export interface GitActionResult {
  ok: boolean;
  outcome: GitActionOutcome;
  detail?: GitRepoDetail;
  repo?: GitRepoSummary;
  message?: string;
  output?: string;
  committed?: boolean;
  pushed?: boolean;
  pulled?: boolean;
  conflicts?: string[];
}

export interface GitHandoffRequest {
  tool: ToolId;
  sessionId?: string;
  autoPush?: boolean;
  /** "conflict" (default) for resolving conflicts; "assist" for general natural-language Git tasks. */
  mode?: "conflict" | "assist";
  /** Natural-language instruction when mode="assist". */
  instruction?: string;
  locale?: "zh-CN" | "en";
}

export interface GitHandoffResult {
  tool: ToolId;
  sessionId: string;
  prompt: string;
}
