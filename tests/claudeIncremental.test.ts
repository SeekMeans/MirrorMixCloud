import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSession } from "../src/catalog/readCatalog";
import { claudeTranscriptReader, parseClaudeJsonl, settleAbandoned } from "../src/transcript/claude";

const cwd = "E:/proj";
const at = (second: number) => new Date(Date.UTC(2026, 11, 8, 9, 0, second)).toISOString();
const user = (text: string, second: number) =>
  JSON.stringify({ type: "user", cwd, timestamp: at(second), message: { role: "user", content: text } });
const call = (id: string, second: number, name: string, input: unknown) =>
  JSON.stringify({
    type: "assistant",
    cwd,
    timestamp: at(second),
    message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }], usage: { output_tokens: 5 } },
  });
const result = (id: string, second: number, text: string) =>
  JSON.stringify({ type: "user", cwd, timestamp: at(second), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
const reply = (text: string, second: number) =>
  JSON.stringify({
    type: "assistant",
    cwd,
    timestamp: at(second),
    message: { id: `r-${second}`, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 3 } },
  });
const interrupt = (second: number) =>
  JSON.stringify({ type: "user", cwd, timestamp: at(second), message: { role: "user", content: "[Request interrupted by user]" } });

/** Two finished rounds, a third stopped mid-call, a fourth still running with a call open. */
const records = [
  user("看看目录", 0),
  call("t1", 1, "Bash", { command: "ls" }),
  result("t1", 2, "a.ts"),
  reply("有一个文件。", 3),
  user("改成中文", 4),
  reply("好了。", 5),
  user("跑测试", 6),
  call("t2", 7, "Bash", { command: "npm test" }),
  interrupt(8),
  user("再看一次", 9),
  call("t3", 10, "Read", { file_path: "E:/proj/a.ts" }),
];

const whole = (lines: string[]) => parseClaudeJsonl("s.jsonl", lines.join("\n"), at(30));

describe("读 Claude 会话：接着上次读到的地方读", () => {
  it("gives what one whole read gives, wherever the records are split", () => {
    for (let cut = 0; cut <= records.length; cut++) {
      const reader = claudeTranscriptReader("s.jsonl");
      reader.feed(records.slice(0, cut).map((line) => `${line}\n`).join(""));
      reader.feed(records.slice(cut).join("\n"));
      expect(reader.result(at(30))).toEqual(whole(records));
    }
  });

  it("keeps the session's folder when its shell only changed directory, read whole or in pieces", () => {
    const at2 = (dir: string, second: number) =>
      JSON.stringify({ type: "user", cwd: dir, timestamp: at(second), message: { role: "user", content: "继续" } });
    // The transcript sits under the folder the session was started in; `cd HVAC/Service` names another in its records.
    const lines = [at2("E:/old", 0), at2("E:/proj", 1), at2("E:/proj/HVAC", 2), at2("E:/proj/HVAC/Service", 3), at2("E:/proj", 4), at2("E:/proj/HVAC", 5)];
    const home = "E--proj";
    expect(parseClaudeJsonl("s.jsonl", lines.join("\n"), at(9), home)?.cwd).toBe("E:/proj");
    for (let cut = 0; cut <= lines.length; cut++) {
      const reader = claudeTranscriptReader("s.jsonl", home);
      reader.feed(lines.slice(0, cut).join("\n") + "\n");
      reader.fork().feed("x\n");
      reader.feed(lines.slice(cut).join("\n"));
      expect(reader.result(at(9))?.cwd).toBe("E:/proj");
    }
    // Before any record names the transcript's own folder, and when that folder is not known, the latest one stands.
    expect(parseClaudeJsonl("s.jsonl", lines.slice(0, 1).join("\n"), at(9), home)?.cwd).toBe("E:/old");
    expect(parseClaudeJsonl("s.jsonl", lines.join("\n"), at(9))?.cwd).toBe("E:/proj/HVAC");
  });

  it("follows the session to the folder it moved to, read whole or in pieces", () => {
    // A fork starts with its parent's records, in the parent's folder; then the desktop app moved it to another one.
    const moved = [
      user("修一下", 0),
      reply("好了。", 1),
      JSON.stringify({ type: "user", cwd: "E:/renamed", timestamp: at(2), message: { role: "user", content: "继续" } }),
      // A sub-agent working in its own worktree does not move the session.
      JSON.stringify({ type: "assistant", cwd: "E:/renamed/.worktrees/a", isSidechain: true, timestamp: at(3), message: { id: "sc", role: "assistant", content: [{ type: "text", text: "x" }] } }),
      JSON.stringify({ type: "assistant", cwd: "E:/renamed", timestamp: at(4), message: { id: "r-4", role: "assistant", content: [{ type: "text", text: "嗯" }] } }),
    ];
    expect(whole(moved)?.cwd).toBe("E:/renamed");
    for (let cut = 0; cut <= moved.length; cut++) {
      const reader = claudeTranscriptReader("s.jsonl");
      reader.feed(moved.slice(0, cut).map((line) => `${line}\n`).join(""));
      reader.feed(moved.slice(cut).join("\n"));
      expect(reader.result(at(30))).toEqual(whole(moved));
    }
  });

  it("gives the same after every record read one at a time", () => {
    const reader = claudeTranscriptReader("s.jsonl");
    records.forEach((line, index) => {
      reader.feed(`${line}\n`);
      expect(reader.result(at(30))).toEqual(whole(records.slice(0, index + 1)));
    });
  });

  it("leaves a session it handed out alone when it reads on", () => {
    const reader = claudeTranscriptReader("s.jsonl");
    reader.feed(records.slice(0, 8).map((line) => `${line}\n`).join(""));
    const before = reader.result(at(30))!;
    const running = JSON.stringify(before);
    expect(before.turnComplete).toBe(false);
    // Stopping the round marks its open call: on the reader's own messages, not on the ones already handed out.
    reader.feed(`${interrupt(8)}\n`);
    expect(JSON.stringify(before)).toBe(running);
    expect(reader.result(at(30))!.turnComplete).toBe(true);
  });

  it("reads on from a copy without moving the reader it came from", () => {
    const reader = claudeTranscriptReader("s.jsonl");
    reader.feed(records.slice(0, 4).map((line) => `${line}\n`).join(""));
    const fork = reader.fork();
    fork.feed(user("只在副本里", 20));
    expect(fork.result(at(30))!.messages.some((message) => message.text === "只在副本里")).toBe(true);
    expect(reader.result(at(30))).toEqual(whole(records.slice(0, 4)));
  });
});

describe("readSession 只读新加的字节", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });
  const file = (name: string) => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mmc-claude-grow-"));
    return path.join(dir, name);
  };
  const same = (filePath: string, lines: string[]) => {
    const read = readSession("claude", filePath)!;
    // readSession settles a round left open too long, so the whole parse gets the same treatment.
    const expected = settleAbandoned(parseClaudeJsonl(path.basename(filePath), lines.join("\n"), read.updatedAt)!);
    expect({ ...read, filePath: undefined }).toEqual({ ...expected, filePath: undefined });
  };

  it("follows a transcript as it grows, a last record without its newline included", () => {
    const target = file("11111111-1111-1111-1111-111111111111.jsonl");
    writeFileSync(target, records.slice(0, 3).map((line) => `${line}\n`).join(""));
    same(target, records.slice(0, 3));
    // The newline of the last record is not written yet.
    appendFileSync(target, records[3]);
    same(target, records.slice(0, 4));
    appendFileSync(target, `\n${records.slice(4, 8).join("\n")}\n`);
    same(target, records.slice(0, 8));
    // Half a record: the writer is in the middle of it.
    const half = records[8].slice(0, 20);
    appendFileSync(target, half);
    same(target, records.slice(0, 8));
    appendFileSync(target, `${records[8].slice(20)}\n${records.slice(9).join("\n")}\n`);
    same(target, records);
  });

  it("starts over when the file was written anew rather than grown", () => {
    const target = file("22222222-2222-2222-2222-222222222222.jsonl");
    writeFileSync(target, records.slice(0, 6).map((line) => `${line}\n`).join(""));
    same(target, records.slice(0, 6));
    // Different words where it had already read, and longer than before.
    const rewritten = [user("另一件事", 0), reply("好的。", 1), ...records.slice(6)];
    writeFileSync(target, rewritten.map((line) => `${line}\n`).join(""));
    same(target, rewritten);
    // Shorter than where it stopped.
    writeFileSync(target, `${user("短的", 0)}\n`);
    same(target, [user("短的", 0)]);
  });
});
