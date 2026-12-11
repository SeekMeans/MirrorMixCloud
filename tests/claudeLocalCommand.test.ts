import { describe, expect, it } from "vitest";
import { parseClaudeJsonl } from "../src/transcript/claude";

const at = "2026-11-17T00:00:00.000Z";
const line = (record: Record<string, unknown>) => JSON.stringify({ cwd: "E:\work", timestamp: at, ...record });
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: "user", message: { role: "user", content }, ...extra });
const reply = line({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "done" }] } });

describe("slash commands run in the client", () => {
  it("does not leave the session running after a local command like /model", () => {
    const content = [
      user("hello"),
      reply,
      user("<local-command-caveat>The command below was run directly…</local-command-caveat>", { isMeta: true }),
      user("<command-name>/model</command-name>\n<command-args>claude-opus-5-5</command-args>"),
      user("<local-command-stdout>Set model to `claude-opus-5-5`</local-command-stdout>"),
    ].join("\n");
    const parsed = parseClaudeJsonl("s.jsonl", content, at)!;
    expect(parsed.turnComplete).toBe(true);
    expect(parsed.localCommandAt).toBe(at);
    expect(parsed.messages.some((m) => m.text.includes("local-command"))).toBe(false);
  });

  it("closes an open round on Claude Code 2.1 system/local_command records and picks up model switches", () => {
    const t2 = "2026-11-17T00:01:00.000Z";
    const content = [
      user("hello"),
      reply,
      user("<command-name>/compact</command-name>\n<command-args></command-args>"),
      line({
        type: "system",
        subtype: "local_command",
        timestamp: t2,
        content: "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
      }),
      line({
        type: "system",
        subtype: "local_command",
        timestamp: t2,
        content: "<local-command-stdout>Set model to claude-opus-4-6</local-command-stdout>",
      }),
    ].join("\n");
    const parsed = parseClaudeJsonl("s.jsonl", content, t2)!;
    expect(parsed.turnComplete).toBe(true);
    expect(parsed.localCommandAt).toBe(t2);
    expect(parsed.model).toBe("claude-opus-4-6");
  });

  it("resets context size and closes an open round on compact_boundary and isCompactSummary", () => {
    const t2 = "2026-11-17T00:02:00.000Z";
    const t3 = "2026-11-17T00:03:00.000Z";
    const heavyReply = line({
      type: "assistant",
      message: {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 100, cache_read_input_tokens: 240_000, output_tokens: 50 },
      },
    });
    const boundary = parseClaudeJsonl(
      "s.jsonl",
      [
        user("hello"),
        heavyReply,
        user("<command-name>/compact</command-name>"),
        line({ type: "system", subtype: "compact_boundary", timestamp: t2, content: "Conversation compacted" }),
      ].join("\n"),
      t2,
    )!;
    expect(boundary.turnComplete).toBe(true);
    expect(boundary.contextTokens).toBe(0);
    expect(boundary.localCommandAt).toBe(t2);

    const summary = parseClaudeJsonl(
      "s.jsonl",
      [
        user("hello"),
        heavyReply,
        user("<command-name>/compact</command-name>"),
        user("This session is being continued from a previous conversation...", { isCompactSummary: true, timestamp: t3 }),
      ].join("\n"),
      t3,
    )!;
    expect(summary.turnComplete).toBe(true);
    expect(summary.contextTokens).toBe(0);
    expect(summary.localCommandAt).toBe(t3);
  });

  it("parses derived-from clear/compact links and skips command tags for fallback title", () => {
    const selfId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const priorClear = "11111111-2222-3333-4444-555555555555";
    const priorCompact = "66666666-7777-8888-9999-000000000000";
    const content = [
      line({
        type: "derived-from",
        sessions: [
          { type: "claude_code_session", id: selfId, via: "clear" },
          { type: "claude_code_session", id: priorClear, via: "clear" },
          { type: "claude_code_session", id: priorCompact, via: "compact" },
        ],
      }),
      user("<command-name>/clear</command-name>"),
      user("real task title"),
    ].join("\n");
    const parsed = parseClaudeJsonl(`${selfId}.jsonl`, content, at)!;
    expect(parsed.clearedFrom).toEqual([priorClear, priorCompact]);
    expect(parsed.title).toBe("real task title");
  });

  it("unwraps plugin skill slash-command XML into what the user typed so echoes match without duplicates", () => {
    const content = [
      user(
        "<command-message>frontend-design:frontend-design</command-message>\n" +
          "<command-name>/frontend-design:frontend-design</command-name>\n" +
          "<command-args>优化一下插件中的服务管理页面</command-args>",
      ),
      reply,
    ].join("\n");
    const parsed = parseClaudeJsonl("s.jsonl", content, at)!;
    const users = parsed.messages.filter((m) => m.role === "user").map((m) => m.text);
    expect(users).toEqual(["/frontend-design:frontend-design 优化一下插件中的服务管理页面"]);
  });

  it("still runs when a real message follows the local command", () => {
    const content = [
      user("hello"),
      reply,
      user("<command-name>/model</command-name>"),
      user("<local-command-stdout>Set model</local-command-stdout>"),
      user("next question"),
    ].join("\n");
    expect(parseClaudeJsonl("s.jsonl", content, at)!.turnComplete).toBe(false);
  });
});

describe("messages sent from MirrorMixCloud through Claude's inbox", () => {
  it("counts the meta record as the person's own message and starts a round", () => {
    const content = [
      user("hello"),
      reply,
      user(
        "Another Claude session sent a message:\nwhy did it fail\n\nThis came from another Claude session — not typed by your user.",
        { isMeta: true },
      ),
    ].join("\n");
    const parsed = parseClaudeJsonl("s.jsonl", content, at)!;
    expect(parsed.turnComplete).toBe(false);
    expect(parsed.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["hello", "why did it fail"]);
  });
});
