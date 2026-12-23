import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { ALL_TOOLS, type ToolId } from "../client/src/api";
import { setLanguage } from "../client/src/i18n";
import { setRole } from "../client/src/role";

let SettingsDialog: typeof import("../client/src/Settings").SettingsDialog;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ SettingsDialog } = await import("../client/src/Settings"));
});

const settings = (variant: "dialog" | "page", startAt?: "market" | "appearance") => renderToStaticMarkup(
  createElement(SettingsDialog, {
    variant,
    startAt,
    prefs: {
      tools: [],
      pinned: [],
      status: Object.fromEntries(ALL_TOOLS.map((tool) => [tool, { running: false }])) as Record<ToolId, { running: boolean }>,
      host: "",
    },
    checking: false,
    checkedAt: null,
    error: "",
    installed: [],
    pluginBusy: false,
    onPlugin: () => undefined,
    onToggle: () => undefined,
    onLanguageChange: () => undefined,
    onCheck: () => undefined,
    onClose: () => undefined,
  }),
);

describe("settings", () => {
  it("does not offer the plugin market on a phone", () => {
    expect(settings("page")).not.toContain("插件市场");
    expect(settings("page")).not.toContain("通过你的服务器");
    expect(settings("page")).not.toContain("选择要显示的 AI 工具");
  });

  it("summarizes language and theme in one general settings entry on a phone", () => {
    const page = settings("page");
    expect(page.match(/<span class="pref-title">通用设置<\/span>/g)).toHaveLength(1);
    expect(page).toContain("中文 · 跟随系统");
    expect(page).not.toContain('role="radiogroup"');
    expect(page).not.toContain("恢复默认");
  });

  it("groups language, appearance and restore defaults on a page with a back button", () => {
    const page = settings("page", "appearance");
    expect(page).toContain('<h2 id="settings-title">通用设置</h2>');
    expect(page).toContain('aria-label="返回设置"');
    expect(page).toMatch(/aria-label="语言"><button[^>]*aria-checked="true"[^>]*>中文<\/button>/);
    expect(page).toContain(">English<");
    expect(page).toContain('role="radiogroup" aria-label="外观"');
    expect(page).toContain(">跟随系统<");
    expect(page).toContain(">浅色<");
    expect(page).toContain(">深色<");
    expect(page).toContain("清掉这台电脑上保存的外网访问配置");
    expect(page).toMatch(/<button[^>]*>恢复默认<\/button>/);
    expect(page).not.toContain('role="alertdialog"');
  });

  it("only offers browser appearance to a member opening the same phone page", () => {
    try {
      setRole("member", { slug: "ann", name: "Ann" });
      const page = settings("page", "appearance");
      expect(page).toContain('<h2 id="settings-title">外观</h2>');
      expect(page).toContain('aria-label="外观"');
      expect(page).not.toContain("语言");
      expect(page).not.toContain("恢复默认");
    } finally {
      setRole("local");
    }
  });

  it("shows the page in English once English is chosen", async () => {
    await setLanguage("en");
    try {
      expect(settings("page")).toContain("English · System");
      const page = settings("page", "appearance");
      expect(page).toContain("General settings");
      expect(page).toContain("Appearance");
      expect(page).toMatch(/aria-checked="true" class="active"[^>]*>English</);
      expect(page).toContain(">Restore defaults<");
      expect(page).not.toContain("外观");
      expect(settings("dialog")).toContain("General settings");
    } finally {
      await setLanguage("zh-CN");
    }
  });

  it("does not offer the plugin market on a desktop", () => {
    expect(settings("dialog")).not.toContain("插件市场");
    expect(settings("dialog")).not.toContain("通过你的服务器");
    expect(settings("dialog")).not.toContain("打开的工具会显示");
  });

  it("shows AI tools and remote access as peer settings sections", () => {
    const page = settings("dialog");
    expect(page).toContain("通用设置</button>");
    expect(page).toContain("AI 工具</button>");
    expect(page).toContain("外网访问</button>");
    expect(page).toContain(">恢复默认<");
    expect(page).not.toContain("连通性检测");
  });

  it("keeps AI tools and remote access on the main phone menu", async () => {
    await setLanguage("zh-CN");
    const page = settings("page");
    const general = page.indexOf('<span class="pref-title">通用设置</span>');
    const tools = page.indexOf('<span class="pref-title">AI 工具</span>');
    const remote = page.indexOf('<span class="pref-title">外网访问</span>');
    expect(general).toBeGreaterThan(-1);
    expect(tools).toBeGreaterThan(general);
    expect(remote).toBeGreaterThan(tools);
  });

  it("hides the left navigation menu when opened directly on the plugin market", () => {
    const market = settings("dialog", "market");
    expect(market).toContain('class="settings is-market"');
    expect(market).not.toContain('class="settings-nav"');
    expect(market).toContain("插件市场");
    expect(settings("dialog")).toContain('class="settings-nav"');
  });
});
