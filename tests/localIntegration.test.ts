import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Catalog } from "../src/catalog/readCatalog";
import { LocalWorkspaces } from "../src/local/workspaces";
import { createUserStore } from "../src/users/userStore";
import { mergeLocalSnapshot, type LocalSnapshot } from "../client/src/LocalSyncHost";
import { Sidebar, type SidebarProps } from "../client/src/Sidebar";
import { setLanguage } from "../client/src/i18n";
import { errorText } from "../client/src/text";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("local workspaces end-to-end integration", () => {
  it("places local projects at the top of each tool's catalog (after member home for members)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mirror-local-int-"));
    tempDirs.push(dir);
    const users = createUserStore(path.join(dir, "users.json"));
    const root = path.join(dir, "users-root");
    users.setRoot(root);
    users.add({ slug: "alice", name: "Alice", password: "secret" });
    const alice = users.get("alice")!;
    const local = new LocalWorkspaces(path.join(dir, "data"), users);
    try {
      const hostScope = local.scope(null);
      local.store.settings(hostScope.owner, hostScope.root, { enabled: true, mode: "ondemand" });
      const hostProject = local.store.create(hostScope.owner, hostScope.root, "WebApp");

      const baseCatalog: Catalog = {
        claude: [{ path: "C:\\cloud-a", missing: false, sessions: [] }],
        codex: [{ path: "C:\\cloud-b", missing: false, sessions: [] }],
        cursor: [{ path: "C:\\cloud-c", missing: false, sessions: [] }],
        deepseek: [],
        antigravity: [],
        quotas: {} as Catalog["quotas"],
      };
      const hostCatalog = local.catalog(baseCatalog, null);
      expect(hostCatalog.claude[0]).toMatchObject({ localId: hostProject.id, projectName: "WebApp", localMode: "ondemand" });
      expect(hostCatalog.claude[1].path).toBe("C:\\cloud-a");
      expect(hostCatalog.codex[0]).toMatchObject({ localId: hostProject.id, projectName: "WebApp" });
      // On-demand projects only appear under Claude Code and Codex.
      expect(hostCatalog.cursor.some((g) => g.localId === hostProject.id)).toBe(false);

      const aliceScope = local.scope(alice);
      local.store.settings(aliceScope.owner, aliceScope.root, { enabled: true, mode: "persistent" });
      const aliceProject = local.store.create(aliceScope.owner, aliceScope.root, "ERP");
      const memberCatalog = local.catalog({
        ...baseCatalog,
        claude: [
          { path: aliceScope.root, memberPath: "", missing: false, sessions: [] },
          { path: path.join(aliceScope.root, "sub"), memberPath: "sub", missing: false, sessions: [] },
        ],
      }, alice);
      expect(memberCatalog.claude[0].memberPath).toBe("");
      expect(memberCatalog.claude[1]).toMatchObject({ localId: aliceProject.id, projectName: "ERP" });
      expect(memberCatalog.claude[2].memberPath).toBe("sub");

      // A CLI that has changed into a folder of the copy records that folder: its session stays in the project.
      const session = (id: string, updatedAt: string) => ({ id, title: id, updatedAt, status: "idle", pinned: false, working: false, unseen: false }) as never;
      const moved = local.catalog({
        ...baseCatalog,
        claude: [
          { path: aliceProject.path, missing: false, sessions: [session("stayed", "2026-12-22T10:00:00.000Z")] },
          { path: path.join(aliceProject.path, "Website", "src"), missing: false, sessions: [session("moved", "2026-12-22T11:00:00.000Z")] },
        ],
      }, alice);
      const mine = moved.claude.filter((g) => g.path.includes("local-"));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ localId: aliceProject.id, path: aliceProject.path });
      expect(mine[0].sessions.map((s) => s.id)).toEqual(["moved", "stayed"]);
    } finally {
      local.close();
    }
  });

  it("preserves unaffected project sync progress and agent status when LocalSyncHost refreshes view", () => {
    const baseSettings = { enabled: true, mode: "persistent" as const, auto: false, exclude: [], hours: 24 };
    const current: LocalSnapshot = {
      view: {
        owner: "host",
        settings: baseSettings,
        projects: [
          { id: "p1", name: "App1", path: "C:\\local-p1", mode: "persistent" },
          { id: "p2", name: "App2", path: "C:\\local-p2", mode: "temporary" },
        ],
        agentProjects: ["p2"],
      },
      offline: true,
      error: "no_root",
      progress: {
        p1: { phase: "ready", last: 1234, uploaded: 2, downloaded: 1 },
      },
      agents: {
        p2: { id: "p2", online: true, folder: "D:\\App2", running: false, exitCode: 0, output: "ok", error: "" },
      },
    };
    const next = mergeLocalSnapshot(current, {
      owner: "host",
      settings: { ...baseSettings, mode: "ondemand" },
      projects: [
        ...current.view!.projects,
        { id: "p3", name: "App3", path: "C:\\local-p3", mode: "ondemand" },
      ],
      agentProjects: ["p2"],
    });
    expect(next.offline).toBe(false);
    expect(next.error).toBeUndefined();
    expect(next.progress.p1).toEqual(current.progress.p1);
    expect(next.agents.p2).toEqual(current.agents.p2);

    // Once p1 is paired with a Windows Agent, its browser progress is dropped.
    const paired = mergeLocalSnapshot(next, {
      ...next.view!,
      agentProjects: ["p1", "p2"],
    });
    expect(paired.progress.p1).toBeUndefined();

    // Switching owners clears all previous owner progress and agent state.
    const switched = mergeLocalSnapshot(next, {
      ...next.view!,
      owner: "user-alice-1",
    });
    expect(switched.progress).toEqual({});
    expect(switched.agents).toEqual({});
  });

  it("hides internal server paths for local workspaces in Sidebar tooltips", () => {
    const props: SidebarProps = {
      view: "tool",
      tool: "claude",
      tools: ["claude"],
      offlineTools: [],
      host: "",
      catalog: {
        claude: [{
          path: "C:\\data\\local-11111111-1111-1111-1111-111111111111",
          projectName: "MyLocal",
          localId: "11111111-1111-1111-1111-111111111111",
          localMode: "ondemand",
          missing: false,
          sessions: [],
        }],
        codex: [],
        cursor: [],
        deepseek: [],
        antigravity: [],
      },
      offline: false,
      finished: new Set(),
      selectedId: null,
      selectedTool: null,
      loadingId: null,
      creatingPath: null,
      pinned: [],
      onSettings() {},
      onRunning() {},
      onPinned() {},
      onTool() {},
      onChoose() {},
      onChooseIn() {},
      onCreate() {},
      onDelete() {},
      onDismiss() {},
    };
    const html = renderToStaticMarkup(createElement(Sidebar, props));
    expect(html).toContain("本地 · MyLocal");
    expect(html).toContain('title="本地 · MyLocal"');
    expect(html).not.toContain("local-11111111-1111-1111-1111-111111111111");
  });

  it("provides bilingual copy for local workspace and agent error codes", async () => {
    await setLanguage("zh-CN");
    expect(errorText("local_disabled")).toContain("本地工作区");
    expect(errorText("agent_offline")).toContain("离线");
    expect(errorText("agent_busy")).toContain("命令");
    await setLanguage("en");
    try {
      expect(errorText("local_disabled")).toContain("Local workspaces");
      expect(errorText("agent_offline")).toContain("offline");
      expect(errorText("agent_busy")).toContain("command");
    } finally {
      await setLanguage("zh-CN");
    }
  });
});
