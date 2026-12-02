import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ParsedSession, ToolId } from "../shared/types";

const CONFIRM_TIMEOUT_MS = 60_000;
const RESPONSE_TIMEOUT_MS = 30 * 60_000;

interface Delivery {
  requestId: string;
  tool: ToolId;
  sessionId: string;
  action: "send" | "send-now";
  startedAt: number;
  text: string;
  previous: Set<string>;
  dispatchedAt?: number;
  confirmedId?: string;
  confirmedAt?: number;
  firstReply?: boolean;
}

export function createMessageLog(
  directory: string,
  readTranscript: (tool: ToolId, id: string) => ParsedSession | null | undefined,
  normalize: (text: string) => string,
) {
  const pending = new Set<Delivery>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let writeFailed = false;

  const record = (delivery: Delivery, event: string, extra: Record<string, unknown> = {}) => {
    const at = new Date();
    const { requestId, tool, sessionId, action, startedAt } = delivery;
    try {
      mkdirSync(directory, { recursive: true });
      appendFileSync(path.join(directory, `${at.toISOString().slice(0, 10)}.jsonl`), JSON.stringify({
        at: at.toISOString(), event, requestId, tool, sessionId, action, elapsedMs: at.getTime() - startedAt, ...extra,
      }) + "\n", "utf8");
      writeFailed = false;
    } catch {
      if (!writeFailed) console.warn("[message-log] Could not write the local message diagnostics log.");
      writeFailed = true;
    }
  };

  const read = (tool: ToolId, id: string) => {
    try { return readTranscript(tool, id); }
    catch { return undefined; }
  };

  const poll = () => {
    const now = Date.now();
    const snapshots = new Map<string, ParsedSession | null | undefined>();
    for (const delivery of pending) {
      if (delivery.dispatchedAt === undefined) continue;
      const { tool, sessionId } = delivery;
      const key = `${tool}:${sessionId}`;
      if (!snapshots.has(key)) snapshots.set(key, read(tool, sessionId));
      const stored = snapshots.get(key);
      const messages = stored?.messages ?? [];
      if (!delivery.confirmedId) {
        const words = normalize(delivery.text);
        const echoed = messages.find((message) => message.role === "user" && !delivery.previous.has(message.id) && normalize(message.text) === words);
        if (echoed) {
          delivery.confirmedId = echoed.id;
          delivery.confirmedAt = now;
          for (const other of pending) {
            if (other.tool === tool && other.sessionId === sessionId) other.previous.add(echoed.id);
          }
          record(delivery, "transcript_confirmed", { messageId: echoed.id });
        } else if (now - delivery.dispatchedAt >= CONFIRM_TIMEOUT_MS) {
          record(delivery, "confirmation_timeout");
          pending.delete(delivery);
        }
      }
      if (delivery.confirmedId) {
        const index = messages.findIndex((message) => message.id === delivery.confirmedId);
        if (index >= 0) {
          const nextUser = messages.findIndex((message, position) => position > index && message.role === "user");
          const reply = messages.slice(index + 1, nextUser < 0 ? undefined : nextUser);
          if (!delivery.firstReply && reply.some((message) => message.role === "assistant" && message.text.trim())) {
            delivery.firstReply = true;
            record(delivery, "first_reply", { sinceConfirmationMs: now - delivery.confirmedAt! });
          }
          if (reply.some((message) => message.role === "turn" && message.endedAt) ||
            (nextUser < 0 && delivery.firstReply && stored?.turnComplete)) {
            record(delivery, "turn_completed");
            pending.delete(delivery);
            continue;
          }
        }
        if (now - delivery.startedAt >= RESPONSE_TIMEOUT_MS) {
          record(delivery, "response_timeout", { firstReplySeen: Boolean(delivery.firstReply) });
          pending.delete(delivery);
        }
      }
    }
    if (!pending.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  return {
    async send(tool: ToolId, sessionId: string, text: string, action: Delivery["action"], dispatch: () => Promise<void>) {
      const startedAt = Date.now();
      const previous = new Set(read(tool, sessionId)?.messages.filter((message) => message.role === "user").map((message) => message.id));
      const delivery: Delivery = { requestId: randomUUID(), tool, sessionId, text, action, startedAt, previous };
      record(delivery, "submitted", typeof text === "string" ? { text } : {});
      pending.add(delivery);
      try {
        await dispatch();
      } catch (error) {
        pending.delete(delivery);
        const code = (error as { code?: unknown } | null)?.code;
        record(delivery, "dispatch_failed", { code: typeof code === "string" ? code : "failed" });
        throw error;
      }
      record(delivery, "dispatched");
      if (!pending.has(delivery)) return;
      delivery.dispatchedAt = Date.now();
      poll();
      if (pending.size && !timer) {
        timer = setInterval(poll, 1_000);
        timer.unref();
      }
    },
    dispose() {
      clearInterval(timer);
      timer = undefined;
      for (const delivery of pending) record(delivery, "tracking_stopped");
      pending.clear();
    },
  };
}
