import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { formatSize, SyncBar, SyncFolders } from "../client/src/LocalWorkspaces";
import type { LocalProject } from "../src/shared/local";

it("writes sizes the way people read them", () => {
  expect([0, 812, 1024, 1536, 59_453_645, 3_435_973_837].map(formatSize)).toEqual(["0 B", "812 B", "1 KB", "1.5 KB", "56.7 MB", "3.2 GB"]);
});

it("keeps the sync bar in the list whether or not a pass is running", () => {
  const idle = renderToStaticMarkup(createElement(SyncBar, { label: "已同步", syncing: false, synced: true, files: 1234, size: 59_453_645 }));
  expect(idle).toContain("已同步");
  expect(idle).toContain("1,234 个文件 · 56.7 MB");
  expect(idle).toMatch(/<progress[^>]*value="100"/);

  const never = renderToStaticMarkup(createElement(SyncBar, { label: "等待同步", syncing: false, synced: false }));
  expect(never).toMatch(/<progress[^>]*value="0"/);

  const scanning = renderToStaticMarkup(createElement(SyncBar, { label: "x", syncing: true, synced: false }));
  expect(scanning).toContain("正在扫描文件");
  expect(scanning).not.toMatch(/<progress[^>]*value=/);

  const moving = renderToStaticMarkup(createElement(SyncBar, {
    label: "x", syncing: true, synced: false, files: 10, size: 10,
    transfer: { phase: "upload", total: 8, uploaded: 2, downloaded: 0, bytes: 3 * 1024 * 1024 },
  }));
  expect(moving).toContain("正在上传到 MMC");
  expect(moving).toContain("2/8 · 25% · 已传 3 MB");
  expect(moving).toMatch(/<progress[^>]*value="25"/);
});

it("lists a project's folders with what each holds and a switch to leave it out", () => {
  const project = { id: "p", name: "站点", path: "/x", mode: "persistent", exclude: ["media"] } as unknown as LocalProject;
  const html = renderToStaticMarkup(createElement(SyncFolders, {
    project, rules: ["cache"], disabled: false, onChange: () => {},
    status: {
      phase: "ready", linked: true, run: () => {}, disconnect: async () => {},
      folders: ["src", "media", "node_modules", "cache"],
      scan: { files: 3, bytes: 3000, skipped: 0, folders: { "": { files: 1, bytes: 1000 }, src: { files: 2, bytes: 2048 } } },
    } as never,
  }));
  expect(html).toContain("同步文件夹");
  expect(html).toContain("已排除 1 个");
  expect(html).toContain("2 个文件 · 2 KB");
  expect(html).toMatch(/aria-checked="true"[^>]*aria-label="站点 · src · 同步"/);
  expect(html).toMatch(/aria-checked="false"[^>]*aria-label="站点 · media · 同步"/);
  // Built in or ruled out for the whole account: shown, with no switch of its own.
  expect(html).toContain("默认排除");
  expect(html).toContain("已被排除规则排除");
  expect(html).not.toContain("node_modules · 同步");
  expect(html).not.toContain("cache · 同步");
  expect(html).toContain("（根目录下的文件）");
});

it("shows the settings as two tabs, the client with the basics and the list's actions beside the tabs", async () => {
  const { readFileSync } = await import("node:fs");
  const { Panel } = await import("../client/src/LocalWorkspaces");
  const view = {
    owner: "o", thisDevice: "d", agentProjects: [],
    settings: { enabled: true, auto: false, mode: "persistent", hours: 24, exclude: [] },
    projects: [{ id: "p", name: "站点", path: "/x/local-p", mode: "persistent", devices: [] }],
  } as never;
  const basics = renderToStaticMarkup(createElement(Panel, { view }));
  expect(basics).toMatch(/role="tab" aria-selected="true"[^>]*>基本配置/);
  expect(basics).toContain("工作模式");
  expect(basics).not.toContain("新项目工作模式");
  expect(basics).toContain("Windows 客户端");
  expect(basics).toContain("排除规则");
  expect(basics).not.toContain("local-tab-actions");
  expect(basics).not.toContain("为 Windows 客户端新建项目");

  // Opened for one project: the list, with its actions on the tab line and the basics out of the way.
  const list = renderToStaticMarkup(createElement(Panel, { view, projectId: "p" }));
  expect(list).toMatch(/role="tab" aria-selected="true"[^>]*>关联项目/);
  expect(list).toContain("local-tab-actions");
  expect(list).toContain("站点");
  expect(list).not.toContain("排除规则");
  expect(list).not.toContain("下载客户端");
  expect(readFileSync("client/src/localWorkspaces.css", "utf8")).toContain(".local-toolbar { display: flex;");
  // One save for the basics, beside the tabs; no explanatory paragraph under them.
  expect(basics.match(/>保存</g)).toHaveLength(1);
  expect(basics).toMatch(/local-tab-actions"><button[^>]*disabled[^>]*>保存/);
  expect(basics).not.toContain("保存规则");
  expect(basics).not.toContain("不再定时同步");
  const off = renderToStaticMarkup(createElement(Panel, { view: { ...(view as object), settings: { enabled: false, auto: false, mode: "persistent", hours: 24, exclude: [] } } as never }));
  expect(off).toContain("未启用");
  expect(off).not.toContain("role=\"tablist\"");
});
