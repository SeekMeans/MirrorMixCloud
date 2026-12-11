import { describe, expect, it } from "vitest";
import { LINGER_MS, lingerUntil } from "../client/src/useFinished";

describe("工作台：看过的回复停留 5 分钟", () => {
  const empty = new Map<string, number>();

  it("keeps a reply that was just read, for five minutes from leaving it", () => {
    const read = lingerUntil(empty, new Set(["claude:a"]), new Set(), "claude:a", 1_000);
    expect(read.get("claude:a")).toBe(1_000 + LINGER_MS);
    // Still open a minute later: the clock starts again.
    const still = lingerUntil(read, new Set(), new Set(), "claude:a", 61_000);
    expect(still.get("claude:a")).toBe(61_000 + LINGER_MS);
    // Left: the time runs out and it goes.
    const left = lingerUntil(still, new Set(), new Set(), "", 62_000);
    expect(left.has("claude:a")).toBe(true);
    expect(lingerUntil(left, new Set(), new Set(), "", 61_000 + LINGER_MS + 1).has("claude:a")).toBe(false);
  });

  it("gives way to a new reply waiting to be read", () => {
    const read = lingerUntil(empty, new Set(["codex:b"]), new Set(), "", 0);
    expect(lingerUntil(read, new Set(), new Set(["codex:b"]), "", 10).has("codex:b")).toBe(false);
  });
});
