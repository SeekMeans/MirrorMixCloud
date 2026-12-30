import { readFileSync } from "node:fs";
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
  // The project's state sits on the folders' own line, to the right; with no folder known it stands alone.
  const withState = renderToStaticMarkup(createElement(SyncFolders, { project, rules: [], disabled: false, onChange: () => {}, aside: "尚未同步" }));
  expect(withState).toMatch(/<summary>.*local-folders-title.*local-folders-aside[^>]*>尚未同步<\/span><\/summary>/);
  const bare = { id: "e", name: "空", path: "/x", mode: "persistent" } as unknown as LocalProject;
  expect(renderToStaticMarkup(createElement(SyncFolders, { project: bare, rules: [], disabled: false, onChange: () => {}, aside: "此浏览器尚未关联" })))
    .toBe('<p class="local-folders-aside is-alone" role="status">此浏览器尚未关联</p>');
  // The bar no longer repeats it: idle with nothing known, it is the bar alone.
  expect(renderToStaticMarkup(createElement(SyncBar, { syncing: false, synced: false }))).not.toContain("local-row");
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
  // Exclusion rules belong to each project: the basics no longer hold them, and each card has a button for its own.
  expect(basics).not.toContain("排除规则");
  expect(basics).not.toContain("选择本地文件夹");
  expect(basics).not.toContain("为 Windows 客户端新建项目");

  // Opened for one project: the list, with its actions on the tab line and the basics out of the way.
  const list = renderToStaticMarkup(createElement(Panel, { view, projectId: "p" }));
  expect(list).toMatch(/role="tab" aria-selected="true"[^>]*>关联项目/);
  expect(list).toContain("local-tab-actions");
  expect(list).toContain("站点");
  expect(list).toMatch(/local-project-edit"[^>]*aria-label="编辑 站点 的排除规则" title="编辑排除规则"[^>]*>.*local-project-remove/);
  expect(list).not.toContain("下载客户端");
  expect(readFileSync("client/src/localWorkspaces.css", "utf8")).toContain(".local-toolbar { display: flex;");
  // One save for the basics, beside the tabs; no explanatory paragraph under them.
  // It is there only while there is something to save: the idle limit of temporary copies.
  expect(basics).not.toContain(">保存<");
  const temporary = renderToStaticMarkup(createElement(Panel, { view: { ...(view as object), settings: { enabled: true, auto: false, mode: "temporary", hours: 24, exclude: [] } } as never }));
  expect(temporary.match(/>保存</g)).toHaveLength(1);
  expect(temporary).toMatch(/local-tab-actions"><button[^>]*disabled[^>]*>保存/);
  expect(basics).not.toContain("保存规则");
  expect(basics).not.toContain("不再定时同步");
  const off = renderToStaticMarkup(createElement(Panel, { view: { ...(view as object), settings: { enabled: false, auto: false, mode: "persistent", hours: 24, exclude: [] } } as never }));
  // Off: one line saying what the switch beside the page's title does, and no switch or state word of its own.
  expect(off).toContain("打开标题旁的开关后");
  expect(off).not.toContain("未启用");
  expect(off).not.toContain('role="switch"');
  expect(readFileSync("client/src/Settings.tsx", "utf8").match(/<h2 id="settings-title">[^<]*<\/h2><LocalPower \/>/g)).toHaveLength(2);
  expect(off).not.toContain("role=\"tablist\"");
});

it("offers 同步 and the sync bar only while the folder and MMC's copy differ", async () => {
  const { readFileSync } = await import("node:fs");
  const panel = readFileSync("client/src/LocalWorkspaces.tsx", "utf8");
  expect(panel).toContain("(syncing || waiting) && <SyncBar");
  expect(panel).toContain("remote && (waiting || source.phase === \"error\")");
  expect(panel).toContain("(mode === \"ondemand\" || waiting)");
  expect(panel).not.toContain("尚未同步，点击");
  // A pass asked for around a turn asks for the two versions first and stops when they agree.
  const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
  expect(host).toContain("remote.version !== binding.version || mine !== binding.digest");
  expect(host).toMatch(/if \(!requested && !choice\) \{\s+const diff = await compare\(\);\s+if \(!differing\(diff\)\) \{\s+await finished\(\);\s+return report/);
});

it("opens a folder to the folders inside it, each with its own switch", () => {
  // What is left out below a folder is known on every device: it makes the folder openable, and counts.
  const project = { id: "p", name: "HVAC", path: "/x", mode: "persistent", exclude: ["Service/.reeye", "docs"] } as unknown as LocalProject;
  const html = renderToStaticMarkup(createElement(SyncFolders, {
    project, rules: [], disabled: false, onChange: () => {},
    status: { phase: "ready", linked: true, folders: ["Service", "Website", "docs"], browse: async () => [] } as never,
  }));
  expect(html).toContain("已排除 2 个");
  expect(html).toMatch(/<button[^>]*local-folder-toggle[^>]*aria-expanded="false"[^>]*>.*?Service<\/button>/);
  expect(html).toMatch(/aria-checked="true"[^>]*aria-label="HVAC · Service · 同步"/);
  expect(html).toMatch(/aria-checked="false"[^>]*aria-label="HVAC · docs · 同步"/);
  // Elsewhere only the left-out folders are known; a nested one still brings its parent into the list.
  const away = renderToStaticMarkup(createElement(SyncFolders, { project, rules: [], disabled: false, onChange: () => {} }));
  expect(away).toContain("Service");
  expect(away).toContain("local-folder-toggle");
});

it("keeps a started pass going until both sides agree, across failures and reloads", async () => {
  const { readFileSync } = await import("node:fs");
  const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
  // The regular tick becomes a pass while one is unfinished, and the folder remembers that it is.
  expect(host).toContain("if (binding.unfinished) wanted = true;");
  expect(host).toContain("if (wanted && selected && Date.now() >= retryAt) background = false;");
  expect(host).toMatch(/binding\.unfinished = true;\s+await setBinding/);
  expect(host).toContain("if (diff && !diff.upload && !diff.download) {");
});

it("always names the synced files and their size after 同步文件夹, and keeps a dropped link to itself", () => {
  const project = { id: "t", name: "站点", path: "/x", mode: "persistent" } as unknown as LocalProject;
  const html = renderToStaticMarkup(createElement(SyncFolders, {
    project, rules: [], disabled: false, onChange: () => {}, aside: "3 个文件待同步", totals: " · 1,234 个文件 · 56.7 MB",
    status: { phase: "ready", folders: ["src"] } as never,
  }));
  expect(html).toMatch(/local-folders-title">同步文件夹<span> · 1,234 个文件 · 56\.7 MB<\/span>/);
  const panel = readFileSync("client/src/LocalWorkspaces.tsx", "utf8");
  expect(panel).toMatch(/totals=\{here \|\| !source \? totals\(status\?\.scan\?\.files, status\?\.scan\?\.bytes\) : totals\(source\.files, source\.size\)\}/);
  // Opening the page checks each copy once, quietly.
  expect(panel).toMatch(/checked\.current\.add\(id\);\s+status\.run\?\.\(\);/);
  const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
  expect(host).toMatch(/if \(dropped && mode !== "ondemand"\) \{\s+report\(\{\s+phase: wanted \? "syncing" : "ready"/);
  expect(host).toContain("++misses >= 3");
  expect(readFileSync("client/src/LocalMark.tsx", "utf8")).not.toContain("连接已断开");
  // Opening a session of the project checks its copy too.
  expect(readFileSync("client/src/App.tsx", "utf8")).toMatch(/openedCheck\.current = openedKey;\s+syncCopyRef\.current\(\);/);
});
