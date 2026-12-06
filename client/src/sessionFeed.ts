import { api, liveUrl, type SessionWindow, type ToolId } from "./api";

export type FeedLink = "connecting" | "live" | "polling" | "reconnecting";

/** The server says it is there every 15 s (LIVE_PING_MS in src/server/app.ts); this much silence means the socket is dead. */
const SILENT_MS = 40_000;
/** Back on screen after this long without a word, the socket is not trusted: phones drop them while asleep. */
const RESUME_SILENT_MS = 20_000;
/** A message just sent puts a frame on the wire at once; none in this long means the frames are not getting through. */
const AFTER_SEND_MS = 4_000;

export interface SessionWatch {
  (): void;
  /** Call after sending: if no frame follows soon, the socket is replaced and the transcript read again over HTTP. */
  check(): void;
}

/** HTTP keeps the desk usable when a browser or proxy cannot maintain its WebSocket. */
export function watchSession(tool: ToolId, id: string, frame: (value: SessionWindow) => void, link: (value: FeedLink) => void): SessionWatch {
  let stopped = false;
  let socket: WebSocket | null = null;
  let retry = 0;
  let poll = 0;
  let reading = false;
  let attempts = 0;
  let hasLiveFrame = false;
  let hasSnapshot = false;
  /** When the socket last said anything, a heartbeat included. */
  let heard = Date.now();
  /** Frames seen, so a check after sending can tell whether one has arrived since. */
  let frames = 0;
  let sendCheck = 0;
  const refresh = async () => {
    if (stopped || reading || hasLiveFrame) return;
    reading = true;
    try {
      const value = await api.latest(tool, id);
      if (!stopped && !hasLiveFrame) {
        frame(value);
        hasSnapshot = true;
        link("polling");
      }
    } catch {
      // A 401 returns to Login through the API client; network failures are retried.
    } finally { reading = false; }
  };
  const startPolling = () => {
    void refresh();
    if (!poll) poll = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
  };
  const reconnect = () => {
    if (stopped) return;
    hasLiveFrame = false;
    link(hasSnapshot ? "polling" : "reconnecting");
    startPolling();
    window.clearTimeout(retry);
    retry = window.setTimeout(connect, Math.min(30000, 400 * 2 ** Math.min(attempts++, 7)));
  };
  /**
   * A half-open socket never fires onclose by itself. Detach it before closing so its late close cannot start a
   * second reconnect, then go through the usual path: poll over HTTP at once, and open a fresh socket.
   */
  const drop = () => {
    if (stopped) return;
    const dead = socket;
    socket = null;
    if (dead) {
      dead.onmessage = null;
      dead.onclose = null;
      try { dead.close(); } catch { /* already gone */ }
    }
    attempts = 0;
    reconnect();
  };
  const connect = () => {
    if (stopped) return;
    let opened: WebSocket;
    try { opened = new WebSocket(liveUrl("live", tool, id)); }
    catch { reconnect(); return; }
    socket = opened;
    heard = Date.now();
    opened.onmessage = (event) => {
      if (stopped) return;
      heard = Date.now();
      let value: SessionWindow & { type?: string };
      try { value = JSON.parse(String(event.data)) as SessionWindow & { type?: string }; } catch { return; }
      if (value.type === "ping") return;
      frames += 1;
      hasLiveFrame = true;
      hasSnapshot = true;
      attempts = 0;
      window.clearInterval(poll);
      poll = 0;
      frame(value);
      link("live");
    };
    opened.onclose = reconnect;
  };
  // Only a socket the page relies on (live, not polling) can go silently stale.
  const watchdog = window.setInterval(() => {
    if (hasLiveFrame && Date.now() - heard > SILENT_MS) drop();
  }, 5000);
  const onVisible = () => {
    if (!document.hidden && hasLiveFrame && Date.now() - heard > RESUME_SILENT_MS) drop();
  };
  document.addEventListener?.("visibilitychange", onVisible);
  startPolling();
  connect();
  const stop = () => {
    stopped = true;
    window.clearTimeout(retry);
    window.clearTimeout(sendCheck);
    window.clearInterval(poll);
    window.clearInterval(watchdog);
    document.removeEventListener?.("visibilitychange", onVisible);
    socket?.close();
  };
  const check = () => {
    if (stopped) return;
    const before = frames;
    window.clearTimeout(sendCheck);
    sendCheck = window.setTimeout(() => {
      if (stopped || frames !== before) return;
      // Polling reads the whole window anyway; only a socket that stayed quiet needs replacing.
      if (hasLiveFrame) drop();
      else void refresh();
    }, AFTER_SEND_MS);
  };
  return Object.assign(stop, { check });
}
