import { beforeAll, describe, expect, it } from "vitest";
import { ownedCatalog } from "../src/server/app";
import type { Catalog } from "../src/catalog/readCatalog";
import type { WorkspaceGroup } from "../src/shared/types";

let byOwner: typeof import("../client/src/sidebarGroups").byOwner;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ byOwner } = await import("../client/src/sidebarGroups"));
});

const group = (path: string, extra: Partial<WorkspaceGroup> = {}): WorkspaceGroup => ({ path, missing: false, sessions: [], ...extra });

const catalogOf = (claude: WorkspaceGroup[]): Catalog => ({ claude, codex: [], cursor: [], deepseek: [], antigravity: [], quotas: {} as Catalog["quotas"] });

const inside = (folder: string) => (target: string) => target.toLowerCase().startsWith(`${folder.toLowerCase()}\\`) || target.toLowerCase() === folder.toLowerCase();

describe("catalog tagged with the user each workspace belongs to", () => {
  const owners = [
    { slug: "ann", name: "Ann", inside: inside("E:\\ws\\ann") },
    { slug: "bob", name: "", inside: inside("E:\\ws\\bob") },
  ];

  it("tags a workspace in a user's folder and leaves the owner's own alone", () => {
    const tagged = ownedCatalog(catalogOf([group("E:\\ws\\ann\\site"), group("E:\\mine\\app"), group("E:\\ws\\bob")]), owners);
    expect(tagged.claude[0].owner).toEqual({ slug: "ann", name: "Ann" });
    expect(tagged.claude[1].owner).toBeUndefined();
    expect(tagged.claude[2].owner).toEqual({ slug: "bob", name: "" });
  });

  it("leaves a group that is not a folder on this PC untagged", () => {
    const tagged = ownedCatalog(catalogOf([group("E:\\ws\\ann\\site", { label: "桌面端会话" })]), owners);
    expect(tagged.claude[0].owner).toBeUndefined();
  });

  it("hands back the catalog as it is when 用户管理 has no users", () => {
    const plain = catalogOf([group("E:\\ws\\ann\\site")]);
    expect(ownedCatalog(plain, [])).toBe(plain);
  });
});

describe("工作台 / 钉住 grouped by user", () => {
  const rows = [
    { id: 1, owner: { slug: "bob", name: "Bob" } },
    { id: 2 },
    { id: 3, owner: { slug: "ann", name: "Ann" } },
    { id: 4, owner: { slug: "ann", name: "Ann" } },
  ];

  it("puts this computer's own first and the users after it by name", () => {
    const groups = byOwner(rows, (row) => row.owner);
    expect(groups.map((item) => item.key)).toEqual(["", "ann", "bob"]);
    expect(groups[0].name).toBe("本机");
    expect(groups[0].items).toHaveLength(1);
    expect(groups[1].items.map((item) => item.id)).toEqual([3, 4]);
  });

  it("names a user by their identifier when they have no name of their own", () => {
    expect(byOwner([{ owner: { slug: "bob", name: "" } }], (row) => row.owner)[0].name).toBe("bob");
  });

  it("makes one group, with no user in it, when nothing belongs to a user", () => {
    const groups = byOwner([{ id: 1 }, { id: 2 }], () => undefined);
    expect(groups).toHaveLength(1);
    // The lists only split themselves once a group has a user: this is what keeps them as they were.
    expect(groups.some((item) => item.key)).toBe(false);
  });
});

describe("列表顶上的名字", () => {
  it("is this computer's, as whose desk it is", async () => {
    const { workspaceName } = await import("../client/src/sidebarGroups");
    expect(workspaceName("chengsongsong")).toBe("chengsongsong's WorkSpace");
    // Nothing to name it by yet (the server has not answered): no stray apostrophe.
    expect(workspaceName("")).toBe("工作区");
  });

  it("is the display name of whoever signed in at their own address, admin included", async () => {
    const { workspaceName } = await import("../client/src/sidebarGroups");
    const { setRole } = await import("../client/src/role");
    try {
      setRole("member", { slug: "yufan", name: "余帆" });
      expect(workspaceName("chengsongsong")).toBe("余帆's WorkSpace");
      setRole("admin", { slug: "chengsongsong", name: "成松松" });
      expect(workspaceName("chengsongsong")).toBe("成松松's WorkSpace");
      setRole("member", { slug: "yufan", name: "" });
      expect(workspaceName("chengsongsong")).toBe("yufan's WorkSpace");
    } finally {
      setRole("local");
    }
  });

  it("on this PC is the display name of the user it is named after", async () => {
    const { workspaceName } = await import("../client/src/sidebarGroups");
    const { setRole } = await import("../client/src/role");
    try {
      setRole("local", null, { slug: "chengsongsong", name: "成松松" });
      expect(workspaceName("chengsongsong")).toBe("成松松's WorkSpace");
      // 用户管理 has nobody by that name: the computer's own name stands.
      setRole("local");
      expect(workspaceName("chengsongsong")).toBe("chengsongsong's WorkSpace");
    } finally {
      setRole("local");
    }
  });
});

describe("钉住：文件夹按最后更新时间排", () => {
  const at = (tool: "claude" | "codex", id: string, updatedAt: string) => ({
    tool,
    id,
    title: id,
    updatedAt,
    status: "idle" as const,
    pinned: false,
    working: false,
    unseen: false,
  });
  const site = at("claude", "site-1", "2026-12-01T10:00:00.000Z");
  const shopOld = at("claude", "shop-1", "2026-11-30T09:00:00.000Z");
  const shopNew = at("codex", "shop-2", "2026-12-01T18:00:00.000Z");
  const catalog = {
    claude: [
      { path: "E:/site", missing: false, sessions: [site] },
      { path: "E:/shop", missing: false, sessions: [shopOld] },
    ],
    codex: [{ path: "E:/shop", missing: false, sessions: [shopNew] }],
    cursor: [],
    deepseek: [],
    quotas: {},
  } as unknown as Parameters<typeof import("../client/src/sidebarGroups").pinnedFolders>[0];

  it("puts the folder whose session moved last first, and its newest session on top", async () => {
    const { pinnedFolders } = await import("../client/src/sidebarGroups");
    // Pinned in this order: site first, then the older shop session, then the newer one.
    const folders = pinnedFolders(catalog, ["claude", "codex"], ["claude:site-1", "claude:shop-1", "codex:shop-2"]);
    expect(folders.map((folder) => folder.path)).toEqual(["E:/shop", "E:/site"]);
    // Sessions of different tools share the folder, newest first.
    expect(folders[0].rows.map((row) => row.session.id)).toEqual(["shop-2", "shop-1"]);
    expect(folders[0].rows.map((row) => row.tool)).toEqual(["codex", "claude"]);
  });

  it("orders by when each reply finished, not by when the session's file last changed", async () => {
    const { pinnedFolders, sessionTime } = await import("../client/src/sidebarGroups");
    const session = (id: string, updatedAt: string, repliedAt?: string) =>
      ({ tool: "claude", id, title: id, updatedAt, ...(repliedAt ? { repliedAt } : {}), status: "idle", pinned: false, working: false, unseen: false }) as const;
    // "old" was written to just now, but its last reply ended four days ago.
    const replied = {
      claude: [{ path: "E:/p", missing: false, sessions: [
        session("old", "2026-12-08T04:58:00.000Z", "2026-12-04T05:32:00.000Z"),
        session("recent", "2026-12-08T03:20:00.000Z", "2026-12-08T03:16:00.000Z"),
        session("no-rounds", "2026-12-08T01:00:00.000Z"),
      ] }],
      codex: [], cursor: [], deepseek: [], antigravity: [],
    } as unknown as Parameters<typeof pinnedFolders>[0];
    const [folder] = pinnedFolders(replied, ["claude"], ["claude:old", "claude:recent", "claude:no-rounds"]);
    expect(folder.rows.map((row) => row.session.id)).toEqual(["recent", "no-rounds", "old"]);
    expect(sessionTime(folder.rows[2].session)).toBe("2026-12-04T05:32:00.000Z");
    expect(sessionTime(folder.rows[1].session)).toBe("2026-12-08T01:00:00.000Z");
  });

  it("skips a pin whose session is gone, and has nothing to show without a catalog", async () => {
    const { pinnedFolders } = await import("../client/src/sidebarGroups");
    const folders = pinnedFolders(catalog, ["claude", "codex"], ["claude:went-away", "claude:site-1"]);
    expect(folders.map((folder) => folder.path)).toEqual(["E:/site"]);
    expect(pinnedFolders(null, ["claude"], ["claude:site-1"])).toEqual([]);
  });
});
