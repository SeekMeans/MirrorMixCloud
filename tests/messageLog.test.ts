import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMessageLog } from "../src/server/messageLog";
import type { ParsedSession } from "../src/shared/types";

afterEach(() => vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  const directory = mkdtempSync(path.join(tmpdir(), "mirrormix-message-log-"));
  const transcript: ParsedSession = {
    id: "session", cwd: directory, title: "", updatedAt: "", messages: [], turnComplete: false,
  };
  const log = createMessageLog(directory, () => transcript, (text) => text.trim());
  const events = () => readFileSync(path.join(directory, readdirSync(directory)[0]), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  return { log, transcript, events };
}

it("links delivery, transcript confirmation, and observed response times", async () => {
  const { log, transcript, events } = fixture();
  transcript.messages.push({ id: "old", role: "user", text: "你好" });
  await log.send("codex", "session", "你好", "send", async () => {});
  expect(events().map(({ event }) => event)).toEqual(["submitted", "dispatched"]);

  transcript.messages.push({ id: "new", role: "user", text: "你好" });
  await vi.advanceTimersByTimeAsync(1_000);
  transcript.messages.push({ id: "answer", role: "assistant", text: "收到" });
  transcript.turnComplete = true;
  await vi.advanceTimersByTimeAsync(1_000);
  const rows = events();
  expect(new Set(rows.map(({ requestId }) => requestId)).size).toBe(1);
  expect(rows).toMatchObject([
    { event: "submitted", text: "你好" },
    { event: "dispatched" },
    { event: "transcript_confirmed", messageId: "new", elapsedMs: 1_000 },
    { event: "first_reply", elapsedMs: 2_000, sinceConfirmationMs: 1_000 },
    { event: "turn_completed", elapsedMs: 2_000 },
  ]);
  log.dispose();
});

it("distinguishes rejected sends from accepted sends missing from the transcript", async () => {
  const { log, events } = fixture();
  await expect(log.send("codex", "session", "first", "send", async () => {
    throw Object.assign(new Error("busy"), { code: "not_idle" });
  })).rejects.toThrow("busy");
  await log.send("codex", "session", "second", "send", async () => {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(events()).toMatchObject([
    { event: "submitted" },
    { event: "dispatch_failed", code: "not_idle" },
    { event: "submitted" },
    { event: "dispatched" },
    { event: "confirmation_timeout", elapsedMs: 60_000 },
  ]);
  log.dispose();
});
