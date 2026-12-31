import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Machines } from "../client/src/LocalWorkspaces";
import { LocalStore } from "../src/local/store";
import type { LocalMachine, LocalView } from "../src/shared/local";

const owner = "alice:1";
const a = "a".repeat(64);
const b = "b".repeat(64);
let base: string;
let root: string;
let store: LocalStore;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mirror-machines-"));
  root = path.join(base, "alice");
  store = new LocalStore(path.join(base, "data"));
  store.settings(owner, root, { enabled: true, mode: "persistent", hours: 1 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the account's computers (执行机)", () => {
  it("keeps a computer with its name and mode, and gives its projects that mode", () => {
    store.setMachine(owner, a, " 公司电脑 ", "ondemand");
    expect(store.machines(owner).machines).toEqual([{ id: a, name: "公司电脑", mode: "ondemand" }]);
    store.setMachine(owner, a, "公司电脑", "temporary");
    expect(store.machines(owner).machines).toEqual([{ id: a, name: "公司电脑", mode: "temporary" }]);
    expect(() => store.setMachine(owner, a, "", "temporary")).toThrow("local_invalid");
    expect(() => store.setMachine(owner, a, "x", "nonsense")).toThrow("local_invalid");
    const made = store.create(owner, root, "demo", "temporary", a);
    expect(made).toMatchObject({ mode: "temporary", machine: a });
    // Without a computer of its own, a project still gets the account's mode.
    expect(store.create(owner, root, "plain").mode).toBe("persistent");
  });

  it("removes a computer with the projects only it holds, and only unlinks it from shared ones", () => {
    store.setMachine(owner, a, "公司电脑", "persistent");
    const alone = store.create(owner, root, "alone", "persistent", a);
    const shared = store.create(owner, root, "shared", "persistent", a);
    const other = store.create(owner, root, "other", "persistent", b);
    store.updateDevices(owner, root, alone.id, (p) => { p.devices = [{ id: a, name: "公司电脑" }]; p.syncDevice = a; });
    store.updateDevices(owner, root, shared.id, (p) => { p.devices = [{ id: a, name: "公司电脑" }, { id: b, name: "家里电脑" }]; p.syncDevice = a; });
    store.updateDevices(owner, root, other.id, (p) => { p.devices = [{ id: b, name: "家里电脑" }]; p.syncDevice = b; });
    expect(store.dropMachine(owner, root, a)).toEqual([alone.id]);
    const { machines, removed } = store.machines(owner);
    expect(machines).toEqual([]);
    expect(removed).toEqual([a]);
    const left = store.view(owner, root).projects;
    expect(left.find((p) => p.id === shared.id)).toMatchObject({ devices: [{ id: b, name: "家里电脑" }], syncDevice: null });
    expect(left.find((p) => p.id === other.id)?.syncDevice).toBe(b);
    // The caller removes what was returned; the store has only named it.
    expect(existsSync(alone.path)).toBe(true);
    // Adding it again takes it back in.
    store.setMachine(owner, a, "公司电脑", "persistent");
    expect(store.machines(owner).removed).toEqual([]);
  });

  it("is routed and reported as designed", () => {
    const routes = readFileSync("src/local/workspaces.ts", "utf8");
    expect(routes).toContain('url.pathname === "/api/local/machines" && method === "POST"');
    expect(routes).toMatch(/for \(const id of this\.store\.dropMachine\(owner, root, machine\[1\]\)\) \{\s+this\.store\.remove\(owner, root, id\);/);
    expect(routes).toContain("if (view.settings.enabled && !removed) this.devices.report(scope, view, browserId, body);");
    expect(routes).toContain("return this.store.create(owner, root, body?.name, mode, browserId, body?.rules);");
  });
});

describe("执行机 in 基本配置", () => {
  const machine = (over: Partial<LocalMachine>): LocalMachine => ({ id: a, name: "公司电脑", mode: "persistent", online: true, removes: [], unlinks: [], ...over });
  const view = (machines: LocalMachine[], thisDevice = a) => ({
    owner, settings: { enabled: true, mode: "persistent", auto: false, exclude: [], hours: 24 }, projects: [], machines, thisDevice,
  }) as LocalView;
  const render = (v: LocalView, supported = true) => renderToStaticMarkup(createElement(Machines, { view: v, supported, disabled: false, onSave: () => {}, onRemove: () => {} }));

  it("lists each computer with name, mode and state, marks this one, and offers to remove", () => {
    const html = render(view([machine({}), machine({ id: b, name: "家里电脑", mode: "ondemand", online: false })]));
    expect(html).toMatch(/<strong>公司电脑<\/strong><span class="local-machine-self">本机<\/span>/);
    expect(html).toContain("长期副本");
    expect(html).toContain("按需访问");
    expect(html).toContain("在线");
    expect(html).toContain("离线");
    expect(html.match(/local-machine-self/g)).toHaveLength(1);
    expect(html).toContain('aria-label="移除 家里电脑"');
    // Only this computer's own row can be edited, and there is nothing to add.
    expect(html.match(/>编辑</g)).toHaveLength(1);
    expect(html).not.toContain("添加本机");
  });

  it("ends with a row to add this computer when it is not on the list", () => {
    const html = render(view([machine({ id: b, name: "家里电脑" })]));
    expect(html).toMatch(/本机不在列表中.*添加本机<\/button><\/span><\/li><\/ul>/);
    // A browser that cannot hold a folder has nothing to add.
    expect(render(view([]), false)).not.toContain("添加本机");
    const panel = readFileSync("client/src/LocalWorkspaces.tsx", "utf8");
    expect(panel).toContain("会连同它的 ${removing.removes.length} 个项目一起移除");
    expect(panel).not.toContain('tr("本机名称", "This computer")');
    // Choosing or linking a local folder is offered only to a computer on the list.
    expect(panel).toContain('{tab === "projects" && supported && listed && !remote && <button');
    // The card no longer offers 关联已有文件夹; sync is a switch, removal an icon, and the computer leads the name.
    expect(panel).not.toContain('tr("关联已有文件夹"');
    // A refresh beside 选择本地文件夹; and conflicts are not carried past a comparison that finds none, or past sync being off.
    expect(panel).toContain('className="quiet-button local-refresh"');
    expect(panel).toContain('{tr("刷新", "Refresh")}</button>}');
    const host = readFileSync("client/src/LocalSyncHost.tsx", "utf8");
    expect(host).toContain("...(status?.conflicts && (!diff || diff.conflicts > 0) ? { conflicts: status.conflicts } : {}),");
    expect(host).toContain("...(selected ? (status?.conflicts ? { conflicts: status.conflicts } : {}) : { diff: undefined }),");
    expect(panel).toMatch(/className="switch" role="switch"\s+aria-label=\{name \+ " · " \+ tr\("同步", "Sync"\)\}/);
    expect(panel).toMatch(/className="icon-button local-project-remove"[^>]*\s+aria-label=\{tr\(`移除项目 \$\{name\}`/);
    expect(panel).toContain('{machineName && <span className="local-project-machine">{machineName}</span>}');
    expect(readFileSync("client/src/localWorkspaces.css", "utf8")).toContain(".local-mode-tag.is-persistent { background: var(--signal-soft); color: var(--signal); }");
    expect(panel).toContain("const listed = !!view.thisDevice && !!view.machines?.some((machine) => machine.id === view.thisDevice);");
  });
});
