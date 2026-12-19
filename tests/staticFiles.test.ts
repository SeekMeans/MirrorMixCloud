import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { serveStaticFile } from "../src/server/staticFiles";

let dir = "";
let server: http.Server | null = null;

afterEach(() => {
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A server over a temp `dist`, answering 404 where the file is not one of its own. */
async function serve(): Promise<string> {
  dir = mkdtempSync(path.join(os.tmpdir(), "aimiss-static-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<html>page</html>");
  writeFileSync(path.join(dir, "assets", "index-BiX-OWSa.js"), "console.log(1);".repeat(2000));
  writeFileSync(path.join(dir, "assets", "logo-AbCd1234.png"), Buffer.from([1, 2, 3, 4]));
  writeFileSync(path.join(dir, "favicon.svg"), "<svg></svg>");
  server = http.createServer((request, response) => {
    const sent = serveStaticFile(dir, new URL(request.url ?? "/", "http://x").pathname, String(request.headers["accept-encoding"] ?? ""), response);
    if (!sent) response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** `fetch` would unzip the body itself, so the bytes on the wire are read with a plain request. */
function get(url: string, encoding: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers: { "accept-encoding": encoding } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

describe("the built page's files", () => {
  it("go gzipped to a browser that takes gzip, and whole to one that does not", async () => {
    const base = await serve();
    const plain = "console.log(1);".repeat(2000);
    const zipped = await get(`${base}/assets/index-BiX-OWSa.js`, "gzip, deflate, br");
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.headers.vary).toBe("accept-encoding");
    expect(Number(zipped.headers["content-length"])).toBe(zipped.body.length);
    expect(zipped.body.length).toBeLessThan(plain.length / 10);
    expect(gunzipSync(zipped.body).toString()).toBe(plain);
    const whole = await get(`${base}/assets/index-BiX-OWSa.js`, "identity");
    expect(whole.headers["content-encoding"]).toBeUndefined();
    expect(whole.body.toString()).toBe(plain);
    // Already compressed: sent as it is.
    const image = await get(`${base}/assets/logo-AbCd1234.png`, "gzip");
    expect(image.headers["content-encoding"]).toBeUndefined();
    expect(image.body).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("are kept by the browser when named after their content, while the page itself is checked every time", async () => {
    const base = await serve();
    expect((await get(`${base}/assets/index-BiX-OWSa.js`, "gzip")).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await get(`${base}/assets/logo-AbCd1234.png`, "gzip")).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await get(`${base}/`, "gzip")).headers["cache-control"]).toBe("no-cache");
    expect((await get(`${base}/favicon.svg`, "gzip")).headers["cache-control"]).toBeUndefined();
  });

  it("send the new content after a rebuild put another file under the same name", async () => {
    const base = await serve();
    await get(`${base}/favicon.svg`, "gzip");
    writeFileSync(path.join(dir, "favicon.svg"), "<svg><!-- a longer, newer drawing --></svg>");
    expect(gunzipSync((await get(`${base}/favicon.svg`, "gzip")).body).toString()).toBe("<svg><!-- a longer, newer drawing --></svg>");
  });

  it("refuse what is not a file of the page", async () => {
    const base = await serve();
    expect((await get(`${base}/assets`, "gzip")).status).toBe(404);
    expect((await get(`${base}/nope.js`, "gzip")).status).toBe(404);
    expect((await get(`${base}/..%2F..%2Fetc%2Fpasswd`, "gzip")).status).toBe(404);
  });
});
