import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BOOT_COUNT, BOOT_FILES, bootHtml, countModules } from "../scripts/bootProgress";

const page = readFileSync("client/index.html", "utf8");
const sizes: Record<string, number> = { "/assets/index-a.js": 900, "/assets/index-b.css": 100 };
const built = (extra = "") => page
  .replace(/\s*<script type="module" src="\/src\/main\.tsx"><\/script>/, "")
  .replace("</head>", `${extra}<script type="module" crossorigin src="/assets/index-a.js"></script>\n<link rel="stylesheet" crossorigin href="/assets/index-b.css">\n</head>`);

describe("the loading screen of the built page", () => {
  it("downloads the script and styles itself, so nothing holds back the first paint", () => {
    const html = bootHtml(built(), (url) => sizes[url] ?? 0);
    expect(html).toContain('var files = [{"kind":"css","url":"/assets/index-b.css","size":100},{"kind":"js","url":"/assets/index-a.js","size":900}];');
    expect(html).not.toMatch(/<script type="module"/);
    expect(html).not.toMatch(/<link rel="stylesheet"/);
    expect(html).toContain('<div id="root"></div>');
  });

  it("leaves a page of another shape as it was built", () => {
    for (const html of [built('<link rel="modulepreload" href="/assets/x.js">'), built('<script type="module" src="/assets/two.js"></script>')]) {
      expect(bootHtml(html, () => 1)).toBe(html);
    }
    expect(bootHtml(built(), () => 0)).toBe(built());
  });

  it("has a place for the list in client/index.html, empty in development", () => {
    expect(page.split(BOOT_FILES)).toHaveLength(2);
    expect(page.split(BOOT_COUNT)).toHaveLength(2);
    expect(page.indexOf('id="boot"')).toBeLessThan(page.indexOf('id="root"'));
  });

  it("counts every file once in development, shared, circular and broken ones too", async () => {
    const graph: Record<string, string[]> = { "/a": ["/b", "/c"], "/b": ["/c", "/a"], "/c": ["/broken"], "/broken": [], "/unused": [] };
    const known = new Set<string>();
    const client = {
      transformRequest: async (url: string) => {
        known.add(url);
        if (url === "/broken") throw new Error("syntax");
        return null;
      },
      moduleGraph: { getModuleByUrl: async (url: string) => (known.has(url) ? { importedModules: new Set(graph[url].map((next) => ({ url: next }))) } : undefined) },
    };
    expect(await countModules({ environments: { client } } as never, "/a")).toBe(4);
  });
});
