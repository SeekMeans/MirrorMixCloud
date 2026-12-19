import { describe, expect, it } from "vitest";
import { formatContextTokens, modelFamily, modelName } from "../client/src/modelName";
import { parseAntigravityJsonl } from "../src/transcript/antigravity";
import { parseClaudeJsonl } from "../src/transcript/claude";
import { parseCodexJsonl } from "../src/transcript/codex";
import { parseDeepseekEvents } from "../src/transcript/deepseek";

const lines = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n");

describe("the model a session is on", () => {
  it("is the model of Claude's latest reply", () => {
    const parsed = parseClaudeJsonl(
      "a.jsonl",
      lines(
        { type: "user", cwd: "C:\\p", timestamp: "2026-11-17T01:00:00Z", message: { role: "user", content: "hi" } },
        { type: "assistant", timestamp: "2026-11-17T01:00:01Z", message: { id: "m1", model: "claude-sonnet-5", role: "assistant", content: [{ type: "text", text: "a" }] } },
        { type: "user", timestamp: "2026-11-17T01:00:02Z", message: { role: "user", content: "again" } },
        { type: "assistant", timestamp: "2026-11-17T01:00:03Z", message: { id: "m2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "b" }] } },
        // Claude Code's own error notices name no real model.
        { type: "assistant", timestamp: "2026-11-17T01:00:04Z", message: { id: "m3", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "API error" }] } },
      ),
      "2026-11-17T01:00:04Z",
    );
    expect(parsed?.model).toBe("claude-opus-5-5");
  });

  it("follows /model before the next reply", () => {
    const parsed = parseClaudeJsonl(
      "a.jsonl",
      lines(
        { type: "user", cwd: "C:\\p", timestamp: "2026-11-17T01:00:00Z", message: { role: "user", content: "hi" } },
        { type: "assistant", timestamp: "2026-11-17T01:00:01Z", message: { id: "m1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "a" }] } },
        { type: "user", timestamp: "2026-11-17T01:00:02Z", message: { role: "user", content: "<local-command-stdout>Set model to \u001b[1mclaude-sonnet-5\u001b[22m</local-command-stdout>" } },
      ),
      "2026-11-17T01:00:02Z",
    );
    expect(parsed?.model).toBe("claude-sonnet-5");
  });

  it("is Codex's latest turn context, with its effort", () => {
    const parsed = parseCodexJsonl(
      lines(
        { type: "session_meta", payload: { id: "t1", cwd: "C:\\p" } },
        { type: "turn_context", payload: { model: "gpt-6", effort: "medium" } },
        { type: "turn_context", payload: { model: "gpt-6.1-sol", effort: "high" } },
      ),
      "2026-11-17T01:00:00Z",
    );
    expect(parsed).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });
  });
});

describe("model names", () => {
  it("reads ids the way people say them", () => {
    expect(modelName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelName("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelName("claude-opus-5-5[1m]")).toBe("Opus 5.5 1M");
    expect(modelName("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelFamily("claude-fable-5-2")).toBe("fable");
    expect(modelName("gpt-6.1-sol")).toBe("GPT 6.1 Sol");
    expect(modelName("composer-2")).toBe("Composer 2");
    expect(modelName("gemini-4-neon-high")).toBe("Neon");
    expect(modelName("gemini-4-neon-medium")).toBe("Neon");
    expect(modelName("gemini-neon")).toBe("Neon");
    expect(modelName("Gemini Neon")).toBe("Neon");
    expect(modelName("gemini-4-hydrogen-high")).toBe("Gemini 4 Hydrogen High");
    expect(modelName("")).toBe("");
  });

  it("formats context token counts compactly", () => {
    expect(formatContextTokens(undefined)).toBe("");
    expect(formatContextTokens(0)).toBe("");
    expect(formatContextTokens(850)).toBe("850");
    expect(formatContextTokens(9252)).toBe("9.3k");
    expect(formatContextTokens(66795)).toBe("66.8k");
    expect(formatContextTokens(227091)).toBe("227k");
    expect(formatContextTokens(1_250_000)).toBe("1.3M");
    expect(formatContextTokens(1_000_000)).toBe("1M");
  });

  it("extracts contextTokens from Codex, Antigravity and DeepSeek transcripts", () => {
    const codex = parseCodexJsonl(
      lines(
        { type: "session_meta", payload: { id: "t1", cwd: "C:\\p" } },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 66795, output_tokens: 473 } },
          },
        },
      ),
      "2026-12-08T00:00:00Z",
    );
    expect(codex?.contextTokens).toBe(66795);

    const agy = parseAntigravityJsonl(
      lines(
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: "hi", created_at: "2026-12-08T00:00:00Z" },
        {
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 2799,
          cache_read_tokens: 224292,
          output_tokens: 380,
          content: "ok",
          status: "CORTEX_STEP_STATUS_DONE",
          created_at: "2026-12-08T00:00:01Z",
        },
      ),
      { id: "a1", cwd: "C:\\p", updatedAt: "2026-12-08T00:00:01Z" },
    );
    expect(agy?.contextTokens).toBe(227091);

    const dsh = parseDeepseekEvents(
      [
        { type: "session", id: "d1", cwd: "C:\\p", time: 1_796_688_000_000 },
        { type: "request/context", time: 1_796_688_001_000, data: { model: "deepseek-v4-pro" } },
        {
          type: "assistant/message",
          time: 1_796_688_002_000,
          data: { message: { content: [{ type: "text", text: "ok" }] }, usage: { inputTokens: 12000, outputTokens: 200 } },
        },
      ],
      "2026-12-08T00:00:02Z",
    );
    expect(dsh?.contextTokens).toBe(12000);
  });

  it("knows which /model alias an id belongs to", () => {
    expect(modelFamily("claude-opus-5-5")).toBe("opus");
    expect(modelFamily("claude-haiku-5-5")).toBe("haiku");
    expect(modelFamily("gpt-6.1-sol")).toBe("");
  });
});
