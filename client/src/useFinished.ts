import { useEffect, useMemo, useRef, useState } from "react";
import { ALL_TOOLS, type Catalog, type ToolId } from "./api";

const FINISHED_KEY = "mirrormix.finished";
const WORKING_KEY = "mirrormix.working";

function readFinished(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FINISHED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function saveFinished(keys: Set<string>) {
  try {
    localStorage.setItem(FINISHED_KEY, JSON.stringify([...keys]));
  } catch {
    /* private mode: the list just lasts for this visit */
  }
}

/**
 * The sessions replying when this page last looked. A phone browser often drops a page left in the background, so a
 * reply that finishes meanwhile is still caught when the page loads again.
 */
function readWorking(): Set<string> | null {
  try {
    const saved = localStorage.getItem(WORKING_KEY);
    return saved ? new Set(JSON.parse(saved) as string[]) : null;
  } catch {
    return null;
  }
}

function saveWorking(keys: Set<string>) {
  try {
    localStorage.setItem(WORKING_KEY, JSON.stringify([...keys]));
  } catch {
    /* private mode */
  }
}

/** Opening a completed conversation is enough to acknowledge its reply. */
export function clearFinishedOnView(finished: Set<string>, viewing: string): Set<string> {
  if (!viewing || !finished.has(viewing)) return finished;
  const next = new Set(finished);
  next.delete(viewing);
  return next;
}

/** Codex can be read in its own desktop app; its unread flag changing to off acknowledges the same reply here. */
export function clearFinishedAfterNativeRead(
  finished: Set<string>,
  previouslyUnread: Set<string>,
  unread: Set<string>,
  known: Set<string>,
): Set<string> {
  let next: Set<string> | null = null;
  for (const key of finished) {
    if (!known.has(key) || !previouslyUnread.has(key) || unread.has(key)) continue;
    if (!next) next = new Set(finished);
    next.delete(key);
  }
  return next ?? finished;
}

/**
 * Sessions whose reply finished while this page watched, keyed `tool:id`. They stay in the running list
 * until the person opens them. `viewing` is the session on screen, or "" for none.
 */
export function useFinished(catalog: Catalog | null, viewing: string): Set<string> {
  const [finished, setFinished] = useState(readFinished);
  const working = useRef<Set<string> | null>(readWorking());
  const unread = useRef<Set<string> | null>(null);
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;

  useEffect(() => {
    if (!catalog) return;
    const now = new Set<string>();
    const known = new Set<string>();
    const unreadNow = new Set<string>();
    // A tool with no groups may just be closed; its sessions are not taken for gone.
    const listed = new Set(ALL_TOOLS.filter((tool) => catalog[tool].length > 0));
    for (const tool of ALL_TOOLS) {
      for (const group of catalog[tool]) {
        for (const session of group.sessions) {
          const key = `${tool}:${session.id}`;
          known.add(key);
          if (session.working) now.add(key);
          if (session.unseen) unreadNow.add(key);
        }
      }
    }
    const before = working.current;
    const unreadBefore = unread.current;
    working.current = now;
    saveWorking(now);
    unread.current = unreadNow;
    setFinished((current) => {
      const next = new Set(current);
      if (before) for (const key of before) if (!now.has(key) && known.has(key) && key !== viewingRef.current) next.add(key);
      for (const key of now) next.delete(key);
      for (const key of next) {
        const tool = key.slice(0, key.indexOf(":")) as ToolId;
        if (listed.has(tool) && !known.has(key)) next.delete(key);
      }
      const acknowledged = unreadBefore ? clearFinishedAfterNativeRead(next, unreadBefore, unreadNow, known) : next;
      if (acknowledged.size === current.size && [...acknowledged].every((key) => current.has(key))) return current;
      saveFinished(acknowledged);
      return acknowledged;
    });
  }, [catalog]);

  // A completed reply is seen as soon as its conversation is opened.
  useEffect(() => {
    setFinished((current) => {
      const next = clearFinishedOnView(current, viewing);
      if (next === current) return current;
      saveFinished(next);
      return next;
    });
  }, [viewing]);

  return finished;
}

const LINGER_KEY = "mirrormix.lingering";
/** How long a reply that has been read stays in 工作台 after the person leaves it. */
export const LINGER_MS = 5 * 60_000;

function readLingering(): Map<string, number> {
  try {
    const saved = JSON.parse(localStorage.getItem(LINGER_KEY) ?? "{}") as Record<string, number>;
    return new Map(Object.entries(saved).filter(([, until]) => typeof until === "number"));
  } catch {
    return new Map();
  }
}

function saveLingering(until: Map<string, number>) {
  try {
    localStorage.setItem(LINGER_KEY, JSON.stringify(Object.fromEntries(until)));
  } catch {
    /* private mode */
  }
}

/**
 * When each read reply leaves 工作台. A reply drops out of `finished` the moment it is opened; going straight back
 * and finding it gone made it hard to pick up again, so it stays listed (as read) until LINGER_MS after the person
 * left its conversation. While it is open it never expires, and leaving it starts a fresh 5-minute countdown.
 */
export function lingerUntil(
  previous: Map<string, number>,
  finishedBefore: Set<string>,
  finished: Set<string>,
  viewing: string,
  now: number,
  viewingBefore = "",
): Map<string, number> {
  const next = new Map<string, number>();
  for (const [key, until] of previous) {
    if (finished.has(key)) continue;
    // Never drop a conversation while it is open, or on the render the person just left it.
    if (until > now || key === viewing || (viewingBefore && key === viewingBefore)) {
      next.set(key, until);
    }
  }
  // Just read: it left the unread list without a new reply taking its place.
  for (const key of finishedBefore) if (!finished.has(key)) next.set(key, Math.max(next.get(key) ?? 0, now + LINGER_MS));
  // Leaving a viewed conversation starts a full 5-minute countdown from the moment of return.
  if (viewingBefore && viewingBefore !== viewing && next.has(viewingBefore)) {
    next.set(viewingBefore, now + LINGER_MS);
  }
  if (viewing && next.has(viewing)) next.set(viewing, now + LINGER_MS);
  return next;
}

/** The read replies still shown in 工作台, keyed `tool:id`, plus a callback to keep a session opened from 工作台. */
export function useLingering(
  finished: Set<string>,
  viewing: string,
  catalog: Catalog | null,
): { lingering: Set<string>; remember: (key: string) => void } {
  const [until, setUntil] = useState(readLingering);
  const beforeFinished = useRef(finished);
  const beforeViewing = useRef(viewing);
  const workingBefore = useRef<Set<string>>(readWorking() ?? new Set());

  // Catch any session that was replying and finished while the user was looking right at it (so it never entered
  // `finished`, yet still belongs on 工作台 for 5 minutes after they leave).
  useEffect(() => {
    if (!catalog) return;
    const nowWorking = new Set<string>();
    const known = new Set<string>();
    for (const tool of ALL_TOOLS) {
      for (const group of catalog[tool]) {
        for (const session of group.sessions) {
          const key = `${tool}:${session.id}`;
          known.add(key);
          if (session.working) nowWorking.add(key);
        }
      }
    }
    const prevWorking = workingBefore.current;
    workingBefore.current = nowWorking;
    if (viewing && prevWorking.has(viewing) && !nowWorking.has(viewing) && known.has(viewing)) {
      setUntil((current) => {
        const next = new Map(current);
        next.set(viewing, Date.now() + LINGER_MS);
        saveLingering(next);
        return next;
      });
    }
  }, [catalog, viewing]);

  useEffect(() => {
    const prevFinished = beforeFinished.current;
    const prevViewing = beforeViewing.current;
    beforeFinished.current = finished;
    beforeViewing.current = viewing;
    setUntil((current) => {
      const next = lingerUntil(current, prevFinished, finished, viewing, Date.now(), prevViewing);
      saveLingering(next);
      return next;
    });
  }, [finished, viewing]);

  // Wakes when the next one is due, so it leaves on time without anything else changing.
  useEffect(() => {
    const due = Math.min(...until.values());
    if (!Number.isFinite(due)) return;
    const timer = setTimeout(() => {
      const at = Date.now();
      setUntil((current) => {
        const next = lingerUntil(current, finished, finished, viewing, at, viewing);
        saveLingering(next);
        return next;
      });
    }, Math.max(0, due - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [until, finished, viewing]);

  const remember = useMemo(
    () => (key: string) => {
      if (!key) return;
      setUntil((current) => {
        const next = new Map(current);
        next.set(key, Date.now() + LINGER_MS);
        saveLingering(next);
        return next;
      });
    },
    [],
  );

  const lingering = useMemo(() => new Set(until.keys()), [until]);
  return { lingering, remember };
}
