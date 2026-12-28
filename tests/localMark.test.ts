import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LocalMark, localSigns, type LocalMarkState } from "../client/src/LocalMark";

const at = (state: Partial<LocalMarkState>): LocalMarkState => ({ mode: "persistent", agentBound: false, ...state });
const short = (state: Partial<LocalMarkState>) => localSigns(at(state)).map(({ kind, files, live }) => [kind, files, Boolean(live)]);
const none = { upload: 0, download: 0, conflicts: 0 };

it("shows the word alone once both sides agree, and while nothing is known yet", () => {
  expect(short({ progress: { phase: "ready", last: 1, diff: none } })).toEqual([]);
  expect(short({ progress: { phase: "ready" } })).toEqual([]);
  expect(short({ computer: { id: "a", name: "b", phase: "ready", differs: 0 } })).toEqual([]);
  const html = renderToStaticMarkup(createElement(LocalMark, { ...at({ progress: { phase: "ready", diff: none } }), onOpen() {} }));
  expect(html).toMatch(/^<button[^>]*class="local-mark"[^>]*>本地<\/button>$/);
  expect(html).not.toContain("quiet-button");
});

it("counts the files to move each way, and those left while they move", () => {
  expect(short({ progress: { phase: "ready", diff: { upload: 3, download: 2, conflicts: 1 } } }))
    .toEqual([["up", 3, false], ["down", 2, false], ["conflict", 1, false]]);
  const transfer = { phase: "download" as const, total: 8, uploaded: 2, downloaded: 1 };
  expect(short({ progress: { phase: "syncing", transfer } })).toEqual([["down", 5, true]]);
  expect(short({ computer: { id: "a", name: "b", phase: "syncing", transfer } })).toEqual([["down", 5, true]]);
  expect(short({ progress: { phase: "syncing", transfer: { ...transfer, downloaded: 6 } } })).toEqual([]);
  const html = renderToStaticMarkup(createElement(LocalMark, { ...at({ progress: { phase: "syncing", transfer } }), onOpen() {} }));
  expect(html).toContain('aria-label="本地，正在下载到电脑，还剩 5 个文件"');
});

it("marks what needs a person, and reads a paired client's own progress", () => {
  expect(short({ progress: { phase: "error" } })).toEqual([["problem", undefined, false]]);
  expect(short({ paused: true })).toEqual([["paused", undefined, false]]);
  expect(short({ mode: "remote" })).toEqual([["problem", undefined, false]]);
  const agent = { id: "p", online: true, folder: "", running: false, exitCode: null, output: "", error: "",
    sync: { phase: "upload" as const, total: 4, uploaded: 1, downloaded: 0, conflicts: 0, updated: 0 } };
  expect(short({ agentBound: true, agent })).toEqual([["up", 3, true]]);
  // Remote compute without the host copy syncs nothing, whatever an earlier pass left behind.
  expect(short({ mode: "remote", agentBound: true, agent })).toEqual([]);
  expect(short({ mode: "remote", agentBound: true, mirror: true, agent })).toEqual([["up", 3, true]]);
});
