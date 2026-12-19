import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** Text that shrinks well. Images and fonts are compressed already, so gzip would only cost time. */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".map", ".txt"]);

/** Vite names a built file after its content (`index-BiX-OWSa.js`), so one name never holds two contents. */
const HASHED = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/**
 * Each built file gzipped once and kept, keyed by the file as it was then: the page's script is over a megabyte and
 * is asked for by every visitor, and a rebuild replaces the files under a server that keeps running.
 */
const zipped = new Map<string, { mtimeMs: number; size: number; body: Buffer }>();

function gzipped(filePath: string, mtimeMs: number, size: number): Buffer {
  const kept = zipped.get(filePath);
  if (kept && kept.mtimeMs === mtimeMs && kept.size === size) return kept.body;
  const body = gzipSync(readFileSync(filePath));
  zipped.set(filePath, { mtimeMs, size, body });
  return body;
}

/**
 * Sends one file of the built page. Reached through the tunnel, the page's script and styles cross a slow, lossy
 * link, where a megabyte sent as it is took most of a minute and was often cut off half-way. So text goes gzipped
 * (about a third of the bytes), and a file named after its content may be kept by the browser for good, so a second
 * visit does not fetch it at all. index.html is checked every time: it is what names the current files.
 */
export function serveStaticFile(distDir: string, pathname: string, acceptEncoding: string | undefined, response: http.ServerResponse): boolean {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(distDir, `.${requested}`);
  // Only what is inside the folder: a bare prefix test would also pass a sibling folder whose name starts the same.
  if (!filePath.startsWith(distDir + path.sep) || !existsSync(filePath)) return false;
  const stat = statSync(filePath);
  if (!stat.isFile()) return false;
  const ext = path.extname(filePath);
  const headers: Record<string, string | number> = { "content-type": TYPES[ext] ?? "application/octet-stream" };
  if (ext === ".html") headers["cache-control"] = "no-cache";
  else if (requested.startsWith("/assets/") && HASHED.test(requested)) headers["cache-control"] = "public, max-age=31536000, immutable";
  if (COMPRESSIBLE.has(ext)) {
    // A cache between the browser and here must not hand the gzipped copy to something that did not ask for it.
    headers.vary = "accept-encoding";
    if (/\bgzip\b/i.test(acceptEncoding ?? "")) {
      const body = gzipped(filePath, stat.mtimeMs, stat.size);
      response.writeHead(200, { ...headers, "content-encoding": "gzip", "content-length": body.length });
      response.end(body);
      return true;
    }
  }
  response.writeHead(200, { ...headers, "content-length": stat.size });
  createReadStream(filePath).pipe(response);
  return true;
}
