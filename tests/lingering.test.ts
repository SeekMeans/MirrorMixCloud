import { describe, expect, it } from "vitest";
import { LINGER_MS, lingerUntil } from "../client/src/useFinished";

describe("工作台：看过的回复停留 5 分钟", () => {
  const empty = new Map<string, number>();

  it("keeps a reply that was just read, for five minutes from leaving it", () => {
    const read = lingerUntil(empty, new Set(["claude:a"]), new Set(), "claude:a", 1_000, "");
    expect(read.get("claude:a")).toBe(1_000 + LINGER_MS);
    // Still open 8 minutes later (longer than LINGER_MS): stays alive while open.
    const stillOpen = lingerUntil(read, new Set(), new Set(), "claude:a", 1_000 + 8 * 60_000, "claude:a");
    expect(stillOpen.get("claude:a")).toBe(1_000 + 8 * 60_000 + LINGER_MS);
    // User returns to the workbench (viewing becomes "") at t = 10min: gets a FULL 5 minutes from return!
    const leaveAt = 1_000 + 10 * 60_000;
    const left = lingerUntil(stillOpen, new Set(), new Set(), "", leaveAt, "claude:a");
    expect(left.get("claude:a")).toBe(leaveAt + LINGER_MS);
    // Still visible 4m59s after returning, gone right after 5m.
    expect(lingerUntil(left, new Set(), new Set(), "", leaveAt + LINGER_MS - 1_000, "").has("claude:a")).toBe(true);
    expect(lingerUntil(left, new Set(), new Set(), "", leaveAt + LINGER_MS + 1, "").has("claude:a")).toBe(false);
  });

  it("never drops a session immediately on return even if read longer than 5 minutes without intermediate refreshes", () => {
    const read = lingerUntil(empty, new Set(["claude:a"]), new Set(), "claude:a", 1_000, "");
    // No intermediate calls for 12 minutes while reading, then user hits Back on mobile:
    const returnAt = 1_000 + 12 * 60_000;
    const returned = lingerUntil(read, new Set(), new Set(), "", returnAt, "claude:a");
    expect(returned.get("claude:a")).toBe(returnAt + LINGER_MS);
  });

  it("gives way to a new reply waiting to be read", () => {
    const read = lingerUntil(empty, new Set(["codex:b"]), new Set(), "", 0, "");
    expect(lingerUntil(read, new Set(), new Set(["codex:b"]), "", 10, "").has("codex:b")).toBe(false);
  });
});
