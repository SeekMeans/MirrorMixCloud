import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const text = readFileSync(path.join(process.cwd(), "client", "src", "text.ts"), "utf8");

describe("Cursor errors in command-line mode", () => {
  it("does not blame a locked screen when the Cursor agent itself fails", () => {
    const block = (name: string) => {
      const start = text.indexOf(`${name}:`);
      expect(start).toBeGreaterThan(-1);
      const end = text.indexOf("],", start);
      return text.slice(start, end);
    };
    for (const name of ["cursor_login", "cursor_cli_failed", "cursor_failed", "cursor_locked"]) {
      expect(block(name)).not.toMatch(/电脑锁屏了|The computer is locked/);
      expect(block(name)).not.toMatch(/写进 Cursor 的输入框|written into Cursor's input box/);
    }
    expect(block("cursor_login")).toMatch(/cursor-agent login|agent login/);
  });
});
