import { beforeAll, describe, expect, it } from "vitest";
import { ownedCatalog } from "../src/server/app";
import type { Catalog } from "../src/catalog/readCatalog";
import type { WorkspaceGroup } from "../src/shared/types";

let byOwner: typeof import("../client/src/Sidebar").byOwner;

beforeAll(async () => {
  Object.assign(globalThis, { self: globalThis });
  ({ byOwner } = await import("../client/src/Sidebar"));
});

const group = (path: string, extra: Partial<WorkspaceGroup> = {}): WorkspaceGroup => ({ path, missing: false, sessions: [], ...extra });

const catalogOf = (claude: WorkspaceGroup[]): Catalog => ({ claude, codex: [], cursor: [], deepseek: [], quotas: {} as Catalog["quotas"] });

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
    const { workspaceName } = await import("../client/src/Sidebar");
    expect(workspaceName("chengsongsong")).toBe("chengsongsong's WorkSpace");
    // Nothing to name it by yet (the server has not answered): no stray apostrophe.
    expect(workspaceName("")).toBe("工作区");
  });

  it("is the display name of whoever signed in at their own address, admin included", async () => {
    const { workspaceName } = await import("../client/src/Sidebar");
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
    const { workspaceName } = await import("../client/src/Sidebar");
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
