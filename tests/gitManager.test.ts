import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildAutoCommitMessage } from "../src/git/autoMessage";
import { buildConflictPrompt, createGitManager } from "../src/git/gitManager";
import { createApp, memberRefused } from "../src/server/app";
import { createSettingsStore } from "../src/settings/toolSettings";
import type { Supervisor } from "../src/process/supervisor";
import { setLanguage } from "../client/src/i18n";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", branch);
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
}

function setupRemotePair(): { root: string; remote: string; repoA: string; repoB: string } {
  const root = mkdtempSync(path.join(tmpdir(), "mmc-git-test-"));
  const remote = path.join(root, "remote.git");
  const repoA = path.join(root, "pc-a");
  const repoB = path.join(root, "pc-b");

  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "-b", "main");

  const remoteUrl = pathToFileURL(remote).href;
  initRepo(repoA, "main");
  writeFileSync(path.join(repoA, "app.txt"), "line1\nline2\n", "utf8");
  git(repoA, "add", "-A");
  git(repoA, "commit", "-m", "initial commit");
  git(repoA, "remote", "add", "origin", remoteUrl);
  git(repoA, "push", "-u", "origin", "main");

  git(root, "clone", remoteUrl, repoB);
  git(repoB, "config", "user.name", "Other PC");
  git(repoB, "config", "user.email", "other@example.com");

  return { root, remote, repoA, repoB };
}

describe("buildAutoCommitMessage", () => {
  it("generates concise Chinese and English summaries without computer hostname", () => {
    const single = buildAutoCommitMessage(
      [{ path: "client/src/Plugins.tsx", kind: "modified", indexStatus: " ", worktreeStatus: "M", staged: false, unstaged: true, conflicted: false, additions: 18, deletions: 4 }],
      "zh-CN",
    );
    expect(single).toBe("修改 Plugins.tsx (+18/-4)");

    const singleAddEn = buildAutoCommitMessage(
      [{ path: "src/git/gitManager.ts", kind: "untracked", indexStatus: "?", worktreeStatus: "?", staged: false, unstaged: true, conflicted: false }],
      "en",
    );
    expect(singleAddEn).toBe("Add gitManager.ts");

    const multi = buildAutoCommitMessage(
      [
        { path: "client/src/Plugins.tsx", kind: "modified", indexStatus: " ", worktreeStatus: "M", staged: false, unstaged: true, conflicted: false, additions: 10, deletions: 2 },
        { path: "client/src/GitManager.tsx", kind: "added", indexStatus: "A", worktreeStatus: " ", staged: true, unstaged: false, conflicted: false, additions: 50, deletions: 0 },
      ],
      "zh-CN",
    );
    // Only staged subset is summarized when some files are staged.
    expect(multi).toBe("新增 GitManager.tsx (+50)");

    const many = buildAutoCommitMessage(
      [
        { path: "client/src/a.ts", kind: "added", indexStatus: "?", worktreeStatus: "?", staged: false, unstaged: true, conflicted: false, additions: 10, deletions: 0 },
        { path: "client/src/b.ts", kind: "modified", indexStatus: " ", worktreeStatus: "M", staged: false, unstaged: true, conflicted: false, additions: 5, deletions: 2 },
        { path: "client/src/c.ts", kind: "modified", indexStatus: " ", worktreeStatus: "M", staged: false, unstaged: true, conflicted: false, additions: 3, deletions: 1 },
        { path: "client/src/d.ts", kind: "deleted", indexStatus: " ", worktreeStatus: "D", staged: false, unstaged: true, conflicted: false, additions: 0, deletions: 8 },
      ],
      "zh-CN",
    );
    expect(many).toBe("更新 client/src 等 4 个文件（新增 1、修改 2、删除 1，+18/-11）");
  });
});

describe("GitManager", () => {
  it("discovers, imports, pins, removes repos without deleting files, and commits+pushes with auto message", async () => {
    const { root, repoA } = setupRemotePair();
    const storeDir = path.join(root, "state");
    const manager = createGitManager(storeDir);

    const sub = path.join(repoA, "nested");
    mkdirSync(sub, { recursive: true });
    writeFileSync(path.join(sub, "note.txt"), "hello\n", "utf8");

    const discovered = await manager.discover([sub, repoA, path.join(root, "nonexistent")]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0].alreadyAdded).toBe(false);
    expect(discovered[0].changedCount).toBe(1);

    const added = await manager.addRepos([sub]);
    expect(added).toHaveLength(1);
    const repoId = added[0].id;

    manager.updateRepo(repoId, { pinned: true, name: "My Repo" });
    const summaries = await manager.listSummaries("zh-CN");
    expect(summaries[0].pinned).toBe(true);
    expect(summaries[0].name).toBe("My Repo");
    expect(summaries[0].autoMessage).toBe("新增 note.txt");

    const diff = await manager.diff(repoId, "nested/note.txt");
    expect(diff.diff).toContain("+hello");

    const res = await manager.commitPush(repoId, { locale: "zh-CN" });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.pushed).toBe(true);
    expect(res.message).toBe("新增 note.txt (+1)");

    const commits = await manager.log(repoId, 5);
    expect(commits[0].subject).toBe("新增 note.txt (+1)");

    const commitDetail = await manager.commitDetail(repoId, commits[0].hash);
    expect(commitDetail.files.map((f) => f.path)).toContain("nested/note.txt");

    // Removing from manager keeps files on disk.
    manager.removeRepo(repoId);
    expect(manager.listRepos()).toHaveLength(0);
    expect(existsSync(path.join(sub, "note.txt"))).toBe(true);
  }, 30_000);

  it("reminds on remote updates without auto-pulling, handles needs_pull, dirty_pull, conflict abort and resolve", async () => {
    const { root, repoA, repoB } = setupRemotePair();
    const manager = createGitManager(path.join(root, "state"));
    const [repo] = await manager.addRepos([repoA]);

    // Other PC pushes a change to app.txt
    writeFileSync(path.join(repoB, "app.txt"), "remote-change\nline2\n", "utf8");
    git(repoB, "add", "-A");
    git(repoB, "commit", "-m", "remote edit");
    git(repoB, "push");

    // Fetch notifies behind=1 without changing working tree
    const fetched = await manager.fetch(repo.id);
    expect(fetched.ok).toBe(true);
    expect(fetched.repo?.behind).toBe(1);
    expect(readFileSync(path.join(repoA, "app.txt"), "utf8")).toBe("line1\nline2\n");

    // Local dirty edit on the same line -> pull in normal mode asks user first (dirty_pull)
    writeFileSync(path.join(repoA, "app.txt"), "local-change\nline2\n", "utf8");
    const dirtyPull = await manager.pull(repo.id, { mode: "normal" });
    expect(dirtyPull.ok).toBe(false);
    expect(dirtyPull.outcome).toBe("dirty_pull");

    // Commit + push gets intercepted as needs_pull (local commit preserved safely)
    const cp = await manager.commitPush(repo.id, { message: "local edit" });
    expect(cp.ok).toBe(false);
    expect(cp.outcome).toBe("needs_pull");
    expect(cp.committed).toBe(true);
    expect(cp.pushed).toBe(false);

    // Now user confirms pull -> real merge conflict!
    const conflicted = await manager.pull(repo.id, { mode: "normal", pushAfter: true });
    expect(conflicted.ok).toBe(false);
    expect(conflicted.outcome).toBe("conflict");
    expect(conflicted.conflicts).toEqual(["app.txt"]);

    // Verify AI conflict prompt includes conflicted file and no-push instruction by default
    const prompt = buildConflictPrompt(conflicted.detail!, { autoPush: false, locale: "zh-CN" });
    expect(prompt).toContain("app.txt");
    expect(prompt).toContain("先不要执行 `git push`");

    // Test abort rollback restores clean pre-pull state
    const aborted = await manager.abortOperation(repo.id);
    expect(aborted.ok).toBe(true);
    expect(aborted.detail?.conflicts).toEqual([]);
    expect(aborted.detail?.repo.state).toBe("none");
    expect(readFileSync(path.join(repoA, "app.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("local-change\nline2\n");

    // Trigger conflict again and resolve with "ours", then finish merge & push
    const conflicted2 = await manager.pull(repo.id, { mode: "normal" });
    expect(conflicted2.outcome).toBe("conflict");

    const resolved = await manager.resolveConflict(repo.id, "app.txt", "ours");
    expect(resolved.conflicts).toEqual([]);

    const finished = await manager.completeMerge(repo.id, { pushAfter: true });
    expect(finished.ok).toBe(true);
    expect(finished.pushed).toBe(true);
    expect(readFileSync(path.join(repoA, "app.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("local-change\nline2\n");
  }, 30_000);

  it("supports branch creation/switching, staging/unstaging, discard, and undo last commit", async () => {
    const { root, repoA } = setupRemotePair();
    const manager = createGitManager(path.join(root, "state"));
    const [repo] = await manager.addRepos([repoA]);

    const created = await manager.checkoutBranch(repo.id, "feat/demo", { create: true });
    expect(created.ok).toBe(true);
    expect(created.repo?.branch).toBe("feat/demo");

    const branches = await manager.branches(repo.id);
    expect(branches.some((b) => b.name === "feat/demo" && b.current)).toBe(true);

    writeFileSync(path.join(repoA, "temp.txt"), "discard me\n", "utf8");
    await manager.stage(repo.id, ["temp.txt"]);
    let detail = await manager.detail(repo.id);
    expect(detail.repo.stagedCount).toBe(1);

    detail = await manager.unstage(repo.id, ["temp.txt"]);
    expect(detail.repo.stagedCount).toBe(0);

    detail = await manager.discard(repo.id, "temp.txt");
    expect(detail.files).toHaveLength(0);
    expect(existsSync(path.join(repoA, "temp.txt"))).toBe(false);

    // Local commit + undo last commit
    writeFileSync(path.join(repoA, "app.txt"), "undo-me\n", "utf8");
    const committed = await manager.commitPush(repo.id, { message: "to undo", commitOnly: true });
    expect(committed.ok).toBe(true);
    expect(committed.detail?.repo.canUndoCommit).toBe(true);

    const undone = await manager.undoLastCommit(repo.id);
    expect(undone.ok).toBe(true);
    expect(undone.detail?.files.some((f) => f.path === "app.txt")).toBe(true);
  }, 30_000);

  it("supports discardAll, stash save/restore/drop, branch merge, and safe commit revert", async () => {
    const { root, repoA } = setupRemotePair();
    const manager = createGitManager(path.join(root, "state"));
    const [repo] = await manager.addRepos([repoA]);

    // Stash save & restore
    writeFileSync(path.join(repoA, "wip.txt"), "half done\n", "utf8");
    const stashed = await manager.stashSave(repo.id, "wip stash");
    expect(stashed.ok).toBe(true);
    expect(stashed.detail?.repo.changedCount).toBe(0);
    expect(stashed.detail?.repo.stashCount).toBe(1);

    const list = await manager.stashes(repo.id);
    expect(list).toHaveLength(1);
    expect(list[0].message).toContain("wip stash");

    const restored = await manager.stashApply(repo.id, list[0].ref, { pop: true });
    expect(restored.ok).toBe(true);
    expect(existsSync(path.join(repoA, "wip.txt"))).toBe(true);
    expect(restored.detail?.repo.stashCount).toBe(0);

    // Discard all (tracked + untracked)
    writeFileSync(path.join(repoA, "app.txt"), "broken by ai\n", "utf8");
    const discarded = await manager.discardAll(repo.id);
    expect(discarded.ok).toBe(true);
    expect(discarded.detail?.files).toHaveLength(0);
    expect(existsSync(path.join(repoA, "wip.txt"))).toBe(false);
    expect(readFileSync(path.join(repoA, "app.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("line1\nline2\n");

    // Feature branch + merge into main + revert
    await manager.checkoutBranch(repo.id, "feat/ai-feature", { create: true });
    writeFileSync(path.join(repoA, "feature.txt"), "new feature\n", "utf8");
    const featCommit = await manager.commitPush(repo.id, { message: "add feature", commitOnly: true });
    expect(featCommit.ok).toBe(true);

    await manager.checkoutBranch(repo.id, "main");
    const merged = await manager.mergeBranch(repo.id, "feat/ai-feature");
    expect(merged.ok).toBe(true);
    expect(existsSync(path.join(repoA, "feature.txt"))).toBe(true);

    const commits = await manager.log(repo.id, 5);
    const reverted = await manager.revertCommit(repo.id, commits[0].hash);
    expect(reverted.ok).toBe(true);
    expect(existsSync(path.join(repoA, "feature.txt"))).toBe(false);
  }, 30_000);

  it("commits local changes to a new branch, fast-forwards base branch from remote, and merges remote updates into the new branch", async () => {
    const { root, repoA, repoB } = setupRemotePair();
    const manager = createGitManager(path.join(root, "state"));
    const [repo] = await manager.addRepos([repoA]);

    // Colleague pushes an update to origin/main
    writeFileSync(path.join(repoB, "colleague.txt"), "from colleague\n", "utf8");
    git(repoB, "add", "-A");
    git(repoB, "commit", "-m", "colleague update");
    git(repoB, "push");

    // Local user has uncommitted feature work on main
    writeFileSync(path.join(repoA, "my-feature.txt"), "pump model page\n", "utf8");

    const res = await manager.commitToBranch(repo.id, {
      branchName: "feat/pump-page",
      syncBase: true,
      mergeBase: true,
      pushNewBranch: false,
      locale: "zh-CN",
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.pulled).toBe(true);
    expect(res.pushed).toBe(false);
    expect(res.detail?.repo.branch).toBe("feat/pump-page");
    expect(res.detail?.files).toHaveLength(0);
    // New branch has both local feature and colleague update
    expect(existsSync(path.join(repoA, "my-feature.txt"))).toBe(true);
    expect(existsSync(path.join(repoA, "colleague.txt"))).toBe(true);

    // Base branch main stays clean and fast-forwarded to colleague's commit (without my-feature.txt)
    const mainFiles = git(repoA, "ls-tree", "--name-only", "main").split(/\r?\n/);
    expect(mainFiles).toContain("colleague.txt");
    expect(mainFiles).not.toContain("my-feature.txt");

    // Next day: colleague pushes day2.txt to origin/main; sync-merge updates main and merges into feat/pump-page
    writeFileSync(path.join(repoB, "day2.txt"), "day 2 update\n", "utf8");
    git(repoB, "add", "-A");
    git(repoB, "commit", "-m", "colleague day2");
    git(repoB, "push");

    const synced = await manager.syncBranchAndMerge(repo.id, "main", "zh-CN");
    expect(synced.ok).toBe(true);
    expect(synced.detail?.repo.branch).toBe("feat/pump-page");
    expect(existsSync(path.join(repoA, "day2.txt"))).toBe(true);
    expect(git(repoA, "ls-tree", "--name-only", "main")).toContain("day2.txt");
  }, 30_000);
});

describe("Git API routes, security, AI handoff & plugin market UI", () => {
  it("blocks members from /api/git/* and allows owner AI conflict handoff", async () => {
    expect(memberRefused("GET", "/api/git/repos")).toBe(403);
    expect(memberRefused("POST", "/api/git/repos/abc/commit-push")).toBe(403);

    const { root, repoA, repoB } = setupRemotePair();
    writeFileSync(path.join(repoB, "app.txt"), "pc-b\n", "utf8");
    git(repoB, "add", "-A");
    git(repoB, "commit", "-m", "pc-b edit");
    git(repoB, "push");

    writeFileSync(path.join(repoA, "app.txt"), "pc-a\n", "utf8");
    git(repoA, "add", "-A");
    git(repoA, "commit", "-m", "pc-a edit");

    const manager = createGitManager(path.join(root, "state"));
    const [repo] = await manager.addRepos([repoA]);
    const conflictRes = await manager.pull(repo.id);
    expect(conflictRes.outcome).toBe("conflict");

    const sent: Array<{ tool: string; id: string; text: string }> = [];
    const createdArgs: Array<{ tool: string; workspacePath: string; name?: string }> = [];
    const fakeSupervisor = {
      capabilities: () => ({ create: { claude: true, codex: true, cursor: false, deepseek: false, antigravity: false } }),
      catalog: () => ({
        claude: [{ path: repoA, missing: false, sessions: [] }],
        codex: [],
        cursor: [],
        deepseek: [],
        antigravity: [],
      }),
      schedules: () => [],
      getSession: () => {
        throw new Error("not_found");
      },
      open: () => {
        throw new Error("not_found");
      },
      create: async (tool: string, workspacePath: string, options?: { name?: string }) => {
        createdArgs.push({ tool, workspacePath, name: options?.name });
        return {
          tool,
          id: "sess-conflict-1",
          title: options?.name ?? "Conflict",
          workspacePath,
          status: "idle",
          messages: [],
          updatedAt: new Date().toISOString(),
        };
      },
      send: async (tool: string, id: string, text: string) => {
        sent.push({ tool, id, text });
      },
      close: () => undefined,
      interrupt: async () => undefined,
      answer: () => undefined,
      answerPrompt: async () => undefined,
      subscribe: () => () => undefined,
      connectTerminal: () => () => undefined,
      dispose: () => undefined,
    } as unknown as Supervisor;

    const settings = createSettingsStore(
      path.join(root, "settings.json"),
      () => [],
      () => ({ claude: true, codex: false, cursor: false, deepseek: false, antigravity: false }),
    );
    expect(settings.setPlugins({ installed: ["git"] })).toEqual(["git"]);

    const server = createApp(
      fakeSupervisor,
      settings,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      manager,
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/git/repos/${repo.id}/handoff-ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "claude", autoPush: false, locale: "zh-CN" }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { tool: string; sessionId: string; prompt: string };
      expect(body.tool).toBe("claude");
      expect(body.sessionId).toBe("sess-conflict-1");
      expect(body.prompt).toContain("app.txt");
      expect(createdArgs).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(sent[0].id).toBe("sess-conflict-1");

      // General AI assist mode works even after aborting conflict
      await manager.abortOperation(repo.id);
      const assistRes = await fetch(`http://127.0.0.1:${port}/api/git/repos/${repo.id}/handoff-ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool: "claude",
          mode: "assist",
          instruction: "把本地改动存到新分支并合并远端",
          locale: "zh-CN",
        }),
      });
      expect(assistRes.status).toBe(200);
      const assistBody = (await assistRes.json()) as { tool: string; sessionId: string; prompt: string };
      expect(assistBody.prompt).toContain("把本地改动存到新分支并合并远端");
      expect(sent).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("exposes Git 管理 / Git manager in the plugin market in both languages", async () => {
    Object.assign(globalThis, { self: globalThis });
    const { PluginMarket } = await import("../client/src/Plugins");

    await setLanguage("zh-CN");
    const zh = renderToStaticMarkup(createElement(PluginMarket, { installed: ["git"], busy: false, onChange: () => undefined }));
    expect(zh).toContain("Git 管理");
    expect(zh).toContain("移交 AI 处理");

    await setLanguage("en");
    try {
      const en = renderToStaticMarkup(createElement(PluginMarket, { installed: ["git"], busy: false, onChange: () => undefined }));
      expect(en).toContain("Git manager");
      expect(en).toContain("AI conflict handoff");
    } finally {
      await setLanguage("zh-CN");
    }
  });
});
