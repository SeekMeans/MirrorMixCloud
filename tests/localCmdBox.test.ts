import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

// The box brings xterm with it, which looks for `self` as soon as it loads.
Object.assign(globalThis, { self: globalThis });
const { LocalCmdBox } = await import("../client/src/LocalCmdBox");

const base = { owner: "o", projectId: "p", remote: false, mobile: false, onClose: () => {}, onPair: () => {} };
const device = { id: "p", computer: "OFFICE-PC", folder: "D:\\site", online: true, running: false, exitCode: 0, output: "ok\n", error: "" };

it("runs a local project's commands on the paired computer and shows what they print", () => {
  const html = renderToStaticMarkup(createElement(LocalCmdBox, { ...base, device }));
  expect(html).toContain("本地命令行");
  expect(html).toContain("OFFICE-PC · D:\\site");
  expect(html).toContain("ok");
  expect(html).toContain("退出码 0");
  expect(html).toContain("回车在本地电脑上执行");
  expect(html).not.toContain("PS");

  const running = renderToStaticMarkup(createElement(LocalCmdBox, { ...base, remote: true, device: { ...device, running: true, exitCode: null } }));
  expect(running).toContain("停止");
  expect(running).toContain("CMD");
  expect(running).toContain("等待那台电脑确认或执行中");

  const offline = renderToStaticMarkup(createElement(LocalCmdBox, { ...base, device: { ...device, online: false } }));
  expect(offline).toContain("电脑离线");
  expect(offline).toMatch(/<input[^>]*disabled/);
});

it("says what is missing when no computer can run the command", () => {
  expect(renderToStaticMarkup(createElement(LocalCmdBox, base))).toContain("去配对");
  expect(renderToStaticMarkup(createElement(LocalCmdBox, { ...base, canPair: false }))).toContain("浏览器不能执行命令");
});

it("shows the command line in a session of a local project, members included", () => {
  const app = readFileSync("client/src/App.tsx", "utf8");
  expect(app).toContain("(hostFiles || localCmd) && <ActionDock");
  expect(app).toContain("isMember() && !localCmd ? undefined");
  expect(app).toContain("<LocalCmdBox");
  // A user of 用户管理 gets the local command line in every local project, and never the host's.
  expect(app).toContain("(localAgentBound || !hostFiles || isMember())");
});

it("gives a client that can a real terminal, and an older one the one-command box", () => {
  const term = renderToStaticMarkup(createElement(LocalCmdBox, { ...base, device: { ...device, term: true } }));
  expect(term).toContain("local-term-screen");
  expect(term).toContain("第一次打开需要在那台电脑上点确认");
  expect(term).toContain("结束");
  expect(term).not.toContain("回车在本地电脑上执行");
  const old = renderToStaticMarkup(createElement(LocalCmdBox, { ...base, device }));
  expect(old).not.toContain("local-term-screen");
  expect(old).toContain("回车在本地电脑上执行");
});
