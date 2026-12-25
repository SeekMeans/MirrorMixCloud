import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";

let ConfirmDialog: typeof import("../client/src/ConfirmDialog").ConfirmDialog;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ ConfirmDialog } = await import("../client/src/ConfirmDialog"));
});

const source = readFileSync(fileURLToPath(new URL("../client/src/Users.tsx", import.meta.url)), "utf8");

const dialog = (props: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(ConfirmDialog, { title: "添加用户", confirmLabel: "添加", onConfirm: () => undefined, onCancel: () => undefined, ...props }),
  );

describe("对话框", () => {
  it("holds its confirm button until the form is filled in, and leaves 取消 alone", () => {
    const held = dialog({ confirmDisabled: true });
    expect(held).toMatch(/is-primary"[^>]*disabled/);
    // Cancel is always there to close it.
    expect(held).toMatch(/class="quiet-button">\s*取消/);
    expect(dialog()).not.toMatch(/is-primary"[^>]*disabled/);
  });
});

describe("用户管理 的根目录", () => {
  it("reads as text with 编辑 behind it, and only becomes a field once 编辑 is pressed", () => {
    const editing = source.indexOf("{editingRoot ? (");
    const field = source.indexOf("<input value={root}");
    const otherwise = source.indexOf(") : (", editing);
    const asText = source.indexOf('className="users-root"');
    expect(editing).toBeGreaterThan(-1);
    // The field sits in the editing branch; the line of text and its button in the other one.
    expect(field).toBeGreaterThan(editing);
    expect(otherwise).toBeGreaterThan(field);
    expect(asText).toBeGreaterThan(otherwise);
    expect(source.slice(asText)).toContain('tr("编辑", "Edit")');
  });
});

describe("添加用户", () => {
  it("happens in a dialog, not in a form in the page", () => {
    expect(source).not.toContain("onSubmit={(event) => void addUser");
    const open = source.indexOf("{adding && (");
    expect(open).toBeGreaterThan(-1);
    expect(source.slice(open)).toContain("<ConfirmDialog");
    // The three fields moved into it.
    const fields = source.slice(open, source.indexOf("</ConfirmDialog>", open));
    expect(fields).toContain('tr("域名标识", "Domain identifier")');
    expect(fields).toContain('tr("密码", "Password")');
    expect(fields).toContain("focusField");
  });

  it("is opened from the heading of the user list, beside 刷新", () => {
    const head = source.indexOf('className="users-block-head"');
    expect(head).toBeGreaterThan(-1);
    const buttons = source.slice(head, source.indexOf("data.users.length === 0", head));
    expect(buttons).toContain("onClick={openAdd}");
    expect(buttons).toContain("onClick={refresh}");
    expect(buttons).toContain('tr("刷新", "Refresh")');
  });
});
