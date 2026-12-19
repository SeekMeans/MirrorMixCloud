import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRemoteServer } from "../src/remote/tunnel";
import { dataDir } from "../src/settings/dataDir";
import { readServerConfig, serverPorts } from "../src/settings/serverConfig";

describe("MirrorMixCloud startup ports", () => {
  const dirs: string[] = [];
  function file(contents?: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "mmc-config-"));
    dirs.push(dir);
    const name = path.join(dir, "mirrormix.config.json");
    if (contents !== undefined) writeFileSync(name, contents);
    return name;
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("uses distinct defaults with a missing file or a remote-only config", () => {
    for (const config of [readServerConfig(file()), { remote: {} }]) {
      expect(serverPorts(config, "start", {})).toEqual({ port: 3789, previewPort: 3790 });
      expect(serverPorts(config, "dev", {})).toEqual({ port: 4789, previewPort: 4790 });
    }
  });

  it("keeps dev state separate without changing an explicit data directory", () => {
    const home = tmpdir();
    expect(dataDir(home, {}, "start")).toBe(path.join(home, ".mirrormixcloud"));
    expect(dataDir(home, {}, "dev")).toBe(path.join(home, ".mirrormixcloud", "dev"));
    expect(dataDir(home, { AIMISS_DATA_DIR: home }, "dev")).toBe(home);
  });

  it("reads both profiles and the existing tunnel from the same UTF-8 file", () => {
    const config = readServerConfig(file("\uFEFF" + JSON.stringify({
      start: { port: 8000, previewPort: 8090 },
      dev: { port: 9010 },
      remote: { serverPort: 7000 },
    })));
    expect(serverPorts(config, "start", {})).toEqual({ port: 8000, previewPort: 8090 });
    expect(serverPorts(config, "dev", {})).toEqual({ port: 9010, previewPort: 9011 });
    expect(loadRemoteServer(config).server.serverPort).toBe(7000);
  });

  it("preserves the temporary port override and its adjacent preview port", () => {
    const config = { dev: { port: 8000, previewPort: 8090 } };
    expect(serverPorts(config, "dev", { AIMISS_PORT: "9000" })).toEqual({ port: 9000, previewPort: 9001 });
    expect(serverPorts(config, "dev", { AIMISS_PREVIEW_PORT: "9010" })).toEqual({ port: 8000, previewPort: 9010 });
    expect(serverPorts(config, "dev", { AIMISS_PORT: "9000", AIMISS_PREVIEW_PORT: "9010" }))
      .toEqual({ port: 9000, previewPort: 9010 });
  });

  it.each([0, -1, 65536, 8.5, true, null, "", "5000abc"])("rejects invalid port %j", (port) => {
    expect(() => serverPorts({ start: { port } }, "start", {})).toThrow("start.port");
    expect(() => serverPorts({ dev: { previewPort: port } }, "dev", {})).toThrow("dev.previewPort");
  });

  it("rejects malformed input, overflow and a shared main and preview port", () => {
    expect(() => readServerConfig(file("{"))).toThrow("Invalid JSON");
    expect(() => readServerConfig(file("[]"))).toThrow("JSON object");
    expect(() => serverPorts({ dev: null }, "dev", {})).toThrow("dev");
    expect(() => serverPorts({ dev: { port: 65535 } }, "dev", {})).toThrow("dev.previewPort");
    expect(() => serverPorts({ start: { port: 7000, previewPort: 7000 } }, "start", {})).toThrow("must differ");
    expect(() => serverPorts({}, "start", { AIMISS_PORT: "invalid" })).toThrow("AIMISS_PORT");
  });
});
