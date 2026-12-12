import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Sidebar, type SidebarProps } from "../client/src/Sidebar";
import { LINGER_MS, lingerUntil } from "../client/src/useFinished";

describe("工作台：看过的回复停留 5 分钟", () => {
  const empty = new Map<string, number>();

  it("keeps a reply for five minutes from when it was read, and no longer", () => {
    const read = lingerUntil(empty, new Set(["claude:a"]), new Set(), 1_000);
    expect(read.get("claude:a")).toBe(1_000 + LINGER_MS);
    expect(lingerUntil(read, new Set(), new Set(), 1_000 + LINGER_MS - 1).has("claude:a")).toBe(true);
    expect(lingerUntil(read, new Set(), new Set(), 1_000 + LINGER_MS + 1).has("claude:a")).toBe(false);
  });

  it("does not start the clock again while the reply stays open or when the person leaves it", () => {
    const read = lingerUntil(empty, new Set(["claude:a"]), new Set(), 1_000);
    // Anything that recomputes later, open or not, keeps the same deadline.
    const later = lingerUntil(read, new Set(), new Set(), 1_000 + 3 * 60_000);
    expect(later.get("claude:a")).toBe(1_000 + LINGER_MS);
    // Read 12 minutes ago: gone, wherever the person is now.
    expect(lingerUntil(later, new Set(), new Set(), 1_000 + 12 * 60_000).has("claude:a")).toBe(false);
  });

  it("gives way to a new reply waiting to be read", () => {
    const read = lingerUntil(empty, new Set(["codex:b"]), new Set(), 0);
    expect(lingerUntil(read, new Set(), new Set(["codex:b"]), 10).has("codex:b")).toBe(false);
  });

  it("shows 已查看 instead of 回复完了，等你查看 once viewed even when the native tool still reports unseen", () => {
    const base: SidebarProps = {
      view: "running",
      tool: "codex",
      tools: ["codex"],
      offlineTools: [],
      host: "",
      catalog: {
        claude: [],
        cursor: [],
        deepseek: [],
        antigravity: [],
        codex: [{
          path: "C:\\work",
          missing: false,
          sessions: [{
            tool: "codex",
            id: "s1",
            title: "已读测试",
            updatedAt: "2026-12-11T10:00:00Z",
            status: "idle",
            working: false,
            pinned: false,
            unseen: true,
          }],
        }],
      },
      offline: false,
      finished: new Set(["codex:s1"]),
      lingering: new Set(),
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
    const waiting = renderToStaticMarkup(createElement(Sidebar, base));
    expect(waiting).toContain("回复完了，等你查看");
    expect(waiting).toContain("is-waiting");

    const viewed = renderToStaticMarkup(createElement(Sidebar, {
      ...base,
      finished: new Set<string>(),
      lingering: new Set(["codex:s1"]),
    }));
    expect(viewed).toContain("已查看");
    expect(viewed).toContain("is-read");
    expect(viewed).not.toContain("回复完了，等你查看");
  });
});
