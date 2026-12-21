import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { ALL_TOOLS, type ToolId } from "../client/src/api";
import { setLanguage } from "../client/src/i18n";
import { setRole } from "../client/src/role";

let AdminDialog: typeof import("../client/src/Admin").AdminDialog;
let adminShown: typeof import("../client/src/Admin").adminShown;
let SettingsDialog: typeof import("../client/src/Settings").SettingsDialog;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ AdminDialog, adminShown } = await import("../client/src/Admin"));
  ({ SettingsDialog } = await import("../client/src/Settings"));
});

const admin = (variant: "desk" | "page") =>
  renderToStaticMarkup(createElement(AdminDialog, { variant, onClose: () => undefined }));

const settings = (variant: "dialog" | "page", onAdmin?: () => void) =>
  renderToStaticMarkup(
    createElement(SettingsDialog, {
      variant,
      onAdmin,
      // The app always hands the page a way out; on a phone it is the only one.
      onLogout: () => undefined,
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

const source = (name: string) => readFileSync(fileURLToPath(new URL(`../client/src/${name}`, import.meta.url)), "utf8");

describe("管理员", () => {
  it("is laid out like 我的插件: the menu on the left, the chosen section beside it", () => {
    const page = admin("desk");
    expect(page).toContain('class="plugin-desk"');
    expect(page).toContain('class="plugin-desk-nav"');
    expect(page).toContain('class="plugin-desk-main"');
    expect(page).toContain('class="plugin-desk-body"');
  });

  it("has the two menu entries, Dashboard first", () => {
    const page = admin("desk");
    const dashboard = page.indexOf("Dashboard");
    const users = page.indexOf("用户管理");
    expect(dashboard).toBeGreaterThan(-1);
    expect(users).toBeGreaterThan(dashboard);
    // Dashboard is the one open when nothing was chosen before.
    expect(page).toMatch(/class="plugin-desk-item active"[^>]*aria-current="page"/);
  });

  it("shows the menu entries by name alone, with no line of description", () => {
    for (const variant of ["desk", "page"] as const) {
      expect(admin(variant)).not.toContain("每个用户每天使用 AI 工具的情况");
      expect(admin(variant)).not.toContain("只在这台电脑上显示");
    }
  });

  it("lists both sections as cards on a phone", () => {
    const page = admin("page");
    expect(page).toContain('class="mine-cards"');
    expect(page).toContain("Dashboard");
    expect(page).toContain("用户管理");
    // The page is reached from 设置, so its bar goes back there.
    expect(page).toContain('aria-label="返回设置"');
  });

  it("gives an admin both sections from their own address, and a user of 用户管理 nothing at all", () => {
    try {
      setRole("admin");
      expect(adminShown()).toBe(true);
      expect(admin("desk")).toContain("Dashboard");
      expect(admin("desk")).toContain("用户管理");
      setRole("member", { slug: "ann", name: "Ann" });
      expect(adminShown()).toBe(false);
    } finally {
      setRole("local");
    }
  });

  it("sits right above 插件 in the left bar, with both against the menu under them", () => {
    const bar = source("Sidebar.tsx");
    const entry = bar.indexOf("bar-item bar-admin");
    const plugins = bar.indexOf("bar-item bar-plugins");
    const more = bar.indexOf("bar-more-button");
    expect(entry).toBeGreaterThan(-1);
    expect(plugins).toBeGreaterThan(entry);
    expect(more).toBeGreaterThan(plugins);
    // The empty space in the bar opens above 管理员; nothing separates the three at its foot.
    const css = source("styles.css");
    expect(css).toContain(".tool-bar .bar-admin { margin-top: auto; }");
    expect(css).toContain(".tool-bar .bar-admin + .bar-plugins { margin-top: 0; }");
    expect(css).toContain(".tool-bar .bar-plugins + .bar-more { margin-top: 0; }");
  });
});

describe("设置", () => {
  it("offers settings to members in the left bar menu and reserves help for admins", () => {
    const bar = source("Sidebar.tsx");
    const menu = bar.slice(bar.indexOf('className="foot-menu bar-menu"'));
    const settingsEntry = menu.indexOf('<span>{tr("设置", "Settings")}</span>');
    const helpGuard = menu.indexOf("!isMember() && props.onHelp");
    const helpEntry = menu.indexOf('<span>{tr("帮助", "Help")}</span>');
    expect(settingsEntry).toBeGreaterThan(-1);
    expect(helpGuard).toBeGreaterThan(settingsEntry);
    expect(helpEntry).toBeGreaterThan(helpGuard);
    expect(menu.slice(0, settingsEntry)).not.toContain("!isMember()");
  });

  it("limits member desktop settings to WeChat and local workspaces", () => {
    try {
      setRole("member", { slug: "ann", name: "Ann" });
      const page = settings("dialog");
      expect(page).toContain('class="settings" role="dialog"');
      expect(page).toContain('class="settings-nav"');
      expect(page).toContain('class="settings-main"');
      expect(page).toContain('class="settings-tab active" aria-current="page"');
      expect(page.match(/class="settings-tab/g)).toHaveLength(2);
      expect(page).toContain("本地工作区");
      expect(page).toContain('<h2 id="settings-title">绑定微信</h2>');
      expect(page).toContain('class="quiet-button"');
      expect(page).not.toContain("外网访问");
      expect(page).not.toContain("AI 工具");
    } finally {
      setRole("local");
    }
  });

  it("shows member settings and WeChat binding on phones", () => {
    try {
      setRole("member", { slug: "ann", name: "Ann" });
      const page = settings("page");
      expect(page).toContain('<h2 id="settings-title">设置</h2>');
      expect(page).toContain('<span class="pref-title">绑定微信</span>');
      expect(page).toContain('<span class="pref-title">本地工作区</span>');
      // Both are this PC's own choice and the server refuses the save, so neither is offered.
      expect(page).not.toContain('<span class="pref-title">语言</span>');
      expect(page).not.toContain('<span class="pref-title">AI 工具</span>');
      // The way out stays: on a phone there is nowhere else for it.
      expect(page).toContain("退出登录");
      expect(page).toContain("外观");
    } finally {
      setRole("local");
    }
  });

  it("keeps the owner's own page whole", () => {
    const page = settings("page");
    expect(page).toContain('<span class="pref-title">通用设置</span>');
    expect(page).toContain('<span class="pref-title">AI 工具</span>');
  });


  it("no longer has 用户管理 or 用量统计 on a computer", () => {
    const page = settings("dialog");
    expect(page).not.toContain("用户管理");
    expect(page).not.toContain("用量统计");
    expect(page).toContain("通用设置</button>");
  });

  it("no longer has 用量统计 on a phone, and opens 管理员 instead", () => {
    expect(settings("page")).not.toContain("用量统计");
    expect(settings("page")).not.toContain("每个用户每天的用量");
    expect(settings("page", () => undefined)).toContain('<span class="pref-title">管理员</span>');
    // Without the page to open (a computer, where the left bar has it), the row is not there.
    expect(settings("page")).not.toContain('<span class="pref-title">管理员</span>');
  });

  it("names both in English once English is chosen", async () => {
    await setLanguage("en");
    try {
      expect(admin("desk")).toContain("Users");
      expect(admin("desk")).toContain("Dashboard");
      expect(settings("page", () => undefined)).toContain('<span class="pref-title">Admin</span>');
      expect(settings("dialog")).toContain("Local workspaces");
    } finally {
      await setLanguage("zh-CN");
    }
  });
});
