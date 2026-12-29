import type { Plugin, ViteDevServer } from "vite";

/** Where the loading screen in client/index.html takes its list of files from. Empty in development. */
export const BOOT_FILES = "/*BOOT_FILES*/ []";

/** Where it takes the number of files from in development. 0 is unknown. */
export const BOOT_COUNT = "/*BOOT_COUNT*/ 0";

/**
 * The page's script is over a megabyte and may cross a slow tunnel (a phone opening it from the mini program), so the
 * built index.html does not name the script and styles itself: a plain `<link>` and `<script>` hold back the first paint
 * and cannot say how far they got. They go to the loading screen in client/index.html instead, each with its size, and
 * that downloads them, shows the percentage and starts the page.
 *
 * Only the usual shape is changed: one script and its styles. Anything else stays as Vite wrote it, and the loading
 * screen shows no percentage.
 */
export function bootHtml(html: string, sizeOf: (url: string) => number): string {
  const scripts = [...html.matchAll(/[ \t]*<script type="module"[^>]*\ssrc="([^"]+)"[^>]*><\/script>\r?\n?/g)];
  const styles = [...html.matchAll(/[ \t]*<link rel="stylesheet"[^>]*\shref="([^"]+)"[^>]*>\r?\n?/g)];
  if (scripts.length !== 1 || html.includes('rel="modulepreload"') || !html.includes(BOOT_FILES)) return html;
  const files = [...styles.map((match) => ({ kind: "css", url: match[1] })), { kind: "js", url: scripts[0][1] }]
    .map((file) => ({ ...file, size: sizeOf(file.url) }));
  if (files.some((file) => !file.size)) return html;
  let next = html;
  for (const [tag] of [...scripts, ...styles]) next = next.replace(tag, () => "");
  return next.replace(BOOT_FILES, () => JSON.stringify(files).replace(/</g, "\\u003c"));
}

export function bootProgress(): Plugin {
  return {
    name: "boot-progress",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (html, { bundle }) => bootHtml(html, (url) => {
        const file = bundle?.[url.replace(/^\//, "")];
        return file ? Buffer.byteLength(file.type === "chunk" ? file.code : file.source) : 0;
      }),
    },
  };
}

/** Every file the page loads from `entry` on. Vite keeps what it transformed, so only the first walk takes time. */
export async function countModules(vite: Pick<ViteDevServer, "environments">, entry: string): Promise<number> {
  const { client } = vite.environments;
  const seen = new Set<string>();
  const walk = async (url: string): Promise<void> => {
    if (seen.has(url)) return;
    seen.add(url);
    // A file with a mistake in it still counts: the page asks for it too, and Vite shows the error.
    await client.transformRequest(url).catch(() => null);
    const node = await client.moduleGraph.getModuleByUrl(url);
    await Promise.all([...(node?.importedModules ?? [])].map((next) => walk(next.url)));
  };
  await walk(entry);
  return seen.size;
}

/**
 * The same for development, where Vite hands out the page's files one by one: tells the loading screen how many there
 * are. The page never waits long for the number; without it the loading screen only says how many have arrived.
 */
export function bootCount(entry = "/src/main.tsx", waitMs = 1500): Plugin {
  let vite: ViteDevServer | undefined;
  return {
    name: "boot-count",
    apply: "serve",
    configureServer(server) {
      vite = server;
    },
    transformIndexHtml: {
      order: "post",
      async handler(html) {
        if (!vite || !html.includes(BOOT_COUNT)) return html;
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), waitMs); });
        const count = await Promise.race([countModules(vite, entry).catch(() => 0), late]);
        clearTimeout(timer);
        return html.replace(BOOT_COUNT, String(count));
      },
    },
  };
}
