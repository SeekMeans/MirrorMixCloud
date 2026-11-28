import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataDir, migrateDataDir } from "../src/settings/dataDir";

describe("MirrorMixCloud's own data folder", () => {
  it("is ~/.mirrormixcloud, not the older MirrorMix's ~/.mirrormix", () => {
    expect(dataDir("C:\Users\me", {})).toBe(path.join("C:\Users\me", ".mirrormixcloud"));
    expect(dataDir("C:\Users\me", { AIMISS_DATA_DIR: "D:\state" })).toBe("D:\state");
  });

  it("is filled from ~/.mirrormix once, leaving frpc's run files behind, and never again", () => {
    const home = mkdtempSync(path.join(tmpdir(), "aimiss-data-"));
    const legacy = path.join(home, ".mirrormix");
    const target = path.join(home, ".mirrormixcloud");
    mkdirSync(path.join(legacy, "uploads"), { recursive: true });
    writeFileSync(path.join(legacy, "users.json"), '{"users":[]}');
    writeFileSync(path.join(legacy, "uploads", "a.txt"), "a");
    writeFileSync(path.join(legacy, "frpc-run-1-2.toml"), "token");

    expect(migrateDataDir(target, legacy)).toBe(true);
    expect(readFileSync(path.join(target, "users.json"), "utf8")).toBe('{"users":[]}');
    expect(existsSync(path.join(target, "uploads", "a.txt"))).toBe(true);
    expect(existsSync(path.join(target, "frpc-run-1-2.toml"))).toBe(false);

    // From now on the older MirrorMix's changes stay its own.
    writeFileSync(path.join(legacy, "users.json"), '{"users":["old"]}');
    expect(migrateDataDir(target, legacy)).toBe(false);
    expect(readFileSync(path.join(target, "users.json"), "utf8")).toBe('{"users":[]}');
  });
});
