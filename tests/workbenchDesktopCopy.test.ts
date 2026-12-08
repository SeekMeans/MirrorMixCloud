import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Sidebar, type SidebarProps } from "../client/src/Sidebar";
import { setRole } from "../client/src/role";

const read = (file: string) => readFileSync(path.join(process.cwd(), "client", "src", file), "utf8");

describe("desktop workbench copy", () => {
  it("shows pending creation in the sidebar and puts desktop session actions in the header", () => {
    const workspace = "C:\\work";
    const session = { tool: "codex", updatedAt: "", status: "idle", working: false, pinned: false, unseen: false } as const;
    const props: SidebarProps = {
      view: "tool", tool: "codex", tools: ["codex"], offlineTools: [], host: "",
      catalog: { claude: [], cursor: [], deepseek: [], antigravity: [], codex: [{ path: workspace, missing: false, sessions: [
        { ...session, id: "created", title: "自己新建", deletable: true },
        { ...session, id: "external", title: "外部会话" },
      ] }] },
      offline: false, finished: new Set(), selectedId: null, selectedTool: null, loadingId: null, creatingPath: workspace,
      pinned: [], onSettings() {}, onRunning() {}, onPinned() {}, onTool() {}, onChoose() {}, onChooseIn() {},
      onCreate() {}, onDelete() {}, onDismiss() {},
    };
    const desktop = renderToStaticMarkup(createElement(Sidebar, props));
    expect(desktop).not.toContain('class="brand-workspace"');
    const createEntry = desktop.indexOf('class="rail-create-button"');
    expect(createEntry).toBeGreaterThan(-1);
    expect(createEntry).toBeLessThan(desktop.indexOf('class="rail-list"'));
    expect(desktop).toContain('class="session" role="status"><span class="session-label">新会话');
    expect(desktop).not.toContain("session-delete");
    for (const view of ["running", "pinned"] as const) {
      const otherView = renderToStaticMarkup(createElement(Sidebar, { ...props, view }));
      expect(otherView).toContain('class="brand-workspace"');
      expect(otherView).not.toContain("rail-create-button");
    }
    const secondWorkspace = { path: "C:\\other", missing: false, sessions: [] };
    const catalog = { ...props.catalog!, codex: [...props.catalog!.codex, secondWorkspace] };
    const multiple = renderToStaticMarkup(createElement(Sidebar, { ...props, catalog, creatingPath: null }));
    expect(multiple).toContain("rail-create-select");
    const phone = renderToStaticMarkup(createElement(Sidebar, { ...props, mobile: true }));
    expect(phone).toContain("swipe-delete");
    expect(phone).not.toContain("rail-create-button");
    try {
      setRole("member", { slug: "ann", name: "Ann" });
      const memberMobile = renderToStaticMarkup(createElement(Sidebar, { ...props, mobile: true }));
      expect(memberMobile).toContain('class="create-fab"');
      const memberDesktop = renderToStaticMarkup(createElement(Sidebar, props));
      expect(memberDesktop).toContain('class="rail-create-button"');
      expect(memberDesktop).not.toContain('class="create-fab"');
    } finally {
      setRole("local");
    }
    const header = read("App.tsx").split('<header className="session-head">')[1]?.split("</header>")[0];
    expect(header).toContain('className="session-manage"');
    expect(header).toContain("setRowRename(");
    expect(header).toContain("meta.deletable");
    expect(header).toContain("setRowDelete(");
  });
  it("calls the desktop home entry 工作台 and leaves out the running-task explainer", () => {
    const sidebar = read("Sidebar.tsx");
    const app = read("App.tsx");
    expect(sidebar).toContain('<span className="bar-label">{tr("工作台", "Home")}</span>');
    expect(sidebar).toContain('aria-label={tr(`工作台，${busyCount} 个运行中或有新回复的会话`, `Home, ${busyCount} conversations running or with new replies`)}');
    expect(app).not.toContain("运行中的任务");
    expect(app).not.toContain("左侧按 AI 工具列出了正在回复的会话");
  });

  it("does not append Codex reasoning effort to the model shown beside the input", () => {
    expect(read("ModelChip.tsx")).toContain("const label = name;");
  });
});
