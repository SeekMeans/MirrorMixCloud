import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { setLanguage } from "../client/src/i18n";

let HelpDialog: typeof import("../client/src/HelpDialog").HelpDialog;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ HelpDialog } = await import("../client/src/HelpDialog"));
});

const help = async (language: "zh-CN" | "en", variant: "dialog" | "page" = "dialog") => {
  await setLanguage(language);
  try {
    return renderToStaticMarkup(createElement(HelpDialog, { variant, onClose: () => undefined }));
  } finally {
    await setLanguage("zh-CN");
  }
};

describe("帮助：命令行登录", () => {
  it("opens on it, since nothing works until a command line is signed in", async () => {
    const page = await help("zh-CN");
    expect(page).toContain("命令行登录</button>");
    expect(page).toContain("怎么接入");
    // It is the section the dialog starts on, and it comes before 安全说明 in the menu.
    expect(page.indexOf("命令行登录</button>")).toBeLessThan(page.indexOf("安全说明</button>"));
  });

  it("gives the sign-in command for each tool", async () => {
    const page = await help("zh-CN");
    expect(page).toContain("@anthropic-ai/claude-code");
    expect(page).toContain("claude auth login");
    expect(page).toContain("@openai/codex");
    expect(page).toContain("codex login");
    expect(page).toContain("cursor-agent login");
    expect(page).toContain("DEEPSEEK_API_KEY");
    expect(page).toContain("AIMISS_ANTIGRAVITY_CLI");
  });

  it("says the same in English, and reaches it from the phone's help page", async () => {
    const dialog = await help("en");
    expect(dialog).toContain("Command-line sign-in</button>");
    expect(dialog).toContain("claude auth login");
    expect(dialog).toContain("cursor-agent login");
    const phone = await help("en", "page");
    expect(phone).toContain("Command-line sign-in");
    expect(phone.indexOf("Command-line sign-in")).toBeLessThan(phone.indexOf("Security information"));
  });

  it("no longer tells the person their messages are typed into the desktop apps", async () => {
    expect(await help("zh-CN")).not.toContain("并在需要时与桌面应用交互");
    expect(await help("en")).not.toContain("may interact with desktop apps");
  });
});
