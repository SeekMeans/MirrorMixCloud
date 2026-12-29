import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TranscriptMessage } from "./api";
import { CloseIcon, DownIcon, FileIcon, ImageIcon, PlusIcon, SendIcon, Spinner } from "./icons";
import { api, type SlashCommand, type ToolId } from "./api";
import { requestOpenFile } from "./openFile";

const SOURCE_LABEL = (): Record<SlashCommand["source"], string> => ({
  builtin: tr("内置", "Built-in"),
  user: tr("我的", "Mine"),
  project: tr("项目", "Project"),
  skill: tr("技能", "Skill"),
});

/** The "/" menu's entries for what has been typed after the slash: names starting with it first, then containing it. */
function matchCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const wanted = query.toLowerCase();
  const name = (command: SlashCommand) => command.name.toLowerCase();
  // A plugin's skill is "plugin:skill": typing the skill's own name finds it next, as Claude Code's menu does.
  const own = (command: SlashCommand) => name(command).slice(name(command).indexOf(":") + 1);
  const starts = commands.filter((command) => name(command).startsWith(wanted));
  const skillStarts = commands.filter((command) => !name(command).startsWith(wanted) && name(command).includes(":") && own(command).startsWith(wanted));
  const contains = commands.filter(
    (command) => !starts.includes(command) && !skillStarts.includes(command) && name(command).includes(wanted),
  );
  return [...starts, ...skillStarts, ...contains];
}
import { MarkdownMessage } from "./MarkdownMessage";
import { CursorThread } from "./CursorThread";
import { FlavorContext, RoundRow, StepRow, ThinkingRow, useMarks } from "./Transcript";
import { PAGE, type SessionHandle, type SessionState } from "./useSession";

import { tr, useLanguage } from "./i18n";
const LONG_USER_TEXT = 1500;

const MessageRow = memo(function MessageRow({ message }: { message: TranscriptMessage }) {
  useLanguage();
  const [expanded, setExpanded] = useState(false);
  const marks = useMarks();
  if (message.role === "step") return <StepRow step={message} />;
  if (message.role === "thinking") return <ThinkingRow message={message} />;
  if (message.role === "turn") return <RoundRow round={message} />;
  if (message.role === "assistant") {
    return (
      <article className="message assistant">
        <span className="cc-bullet" aria-hidden="true">{marks.bullet}</span>
        <MarkdownMessage text={message.text} />
      </article>
    );
  }
  const { words, files } = splitAttachments(message.text);
  const long = words.length > LONG_USER_TEXT;
  const queued = message.id.startsWith("queued-");
  const pending = message.id === "pending-user" || queued;
  return (
    <article className={pending ? "message user pending" : "message user"}>
      <span className="cc-prompt" aria-hidden="true">{marks.prompt}</span>
      <div className="user-copy">
        {pending && <span className="queue-mark">{queued ? tr("排队", "Queued") : tr("等待送达", "Sending")}</span>}
        {long && !expanded ? `${words.slice(0, LONG_USER_TEXT)}…` : words}
        {long && (
          <button type="button" className="link-button unfold" onClick={() => setExpanded((open) => !open)}>
            {expanded ? tr("收起", "Show less") : tr(`展开全文（${words.length} 字）`, `Show all (${words.length} characters)`)}
          </button>
        )}
        {files.length > 0 && (
          <ul className="message-attachments" aria-label={tr("附件", "Attachments")}>
            {files.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="message-attachment"
                  title={tr(`查看或下载 ${attachmentName(file.path)}`, `View or download ${attachmentName(file.path)}`)}
                  onClick={() => requestOpenFile(file.path)}
                >
                  <span className="attachment-icon">{file.image ? <ImageIcon /> : <FileIcon />}</span>
                  <span className="attachment-name">{attachmentName(file.path)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
});

const ATTACHMENT_LINE = /^\[(图片|Image|文件|File)\] (.+)$/;
const PASTED_BLOCK = /^<pasted_content id="[^"]*">\r?\n?([\s\S]*?)\r?\n?<\/pasted_content id="[^"]*">$/;
const ATTACHMENT_HEADS = new Set(["附件：", "Attachments:", "请查看附件：", "Please look at the attachments:"]);

/**
 * A sent message as `withAttachments` wrote it, taken apart again: the words, and the files listed under its 附件
 * heading (in either language, whichever the page was in when it was sent). Text without that ending is all words.
 */
export function splitAttachments(text: string): { words: string; files: Array<{ path: string; image: boolean }> } {
  // Claude Code keeps a message typed in as several lines wrapped in one <pasted_content> block; the bubble shows
  // what was written inside it.
  const wrapped = PASTED_BLOCK.exec(text.trim());
  const inner = wrapped ? wrapped[1] : text;
  const lines = inner.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n");
  let start = lines.length;
  while (start > 0 && ATTACHMENT_LINE.test(lines[start - 1])) start -= 1;
  if (start === lines.length || start === 0 || !ATTACHMENT_HEADS.has(lines[start - 1].trim())) return { words: wrapped ? inner.trim() : text, files: [] };
  const files = lines.slice(start).map((line) => {
    const [, kind, path] = ATTACHMENT_LINE.exec(line)!;
    return { path: path.trim(), image: kind === "图片" || kind === "Image" };
  });
  return { words: lines.slice(0, start - 1).join("\n").trim(), files };
}

/** The name the file was added under: its last path part, without the random prefix the server gave it. */
function attachmentName(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  return base.replace(/^[0-9a-f]{8}-/, "");
}

/** What a tool call counts as in the one-line summary of a run of calls. */
const KINDS: Array<{ match: RegExp; one: string; many: string }> = [
  { match: /^(Bash|PowerShell|Ran)$/, one: "ran a command", many: "ran {n} commands" },
  { match: /^Read$/, one: "read a file", many: "read {n} files" },
  { match: /^(Update|Edited)$/, one: "edited a file", many: "edited {n} files" },
  { match: /^Write$/, one: "created a file", many: "created {n} files" },
  { match: /^(Search|Searched)$/, one: "searched once", many: "searched {n} times" },
  { match: /^(Web Search|Fetch)$/, one: "looked up a page", many: "looked up {n} pages" },
  { match: /^(Update Todos|Updated Plan)$/, one: "updated the plan", many: "updated the plan {n} times" },
];
const OTHER = { one: "used a tool", many: "used {n} tools" };

/** "Ran 3 commands, read 2 files (1 failed)": the kinds in the order they first appear. */
export function summarizeSteps(steps: TranscriptMessage[]): string {
  const counts = new Map<{ one: string; many: string }, number>();
  let failed = 0;
  for (const step of steps) {
    if (step.role !== "step") continue;
    const kind = KINDS.find((entry) => entry.match.test(step.tool ?? "")) ?? OTHER;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (step.result?.status === "error") failed += 1;
  }
  const parts = [...counts].map(([kind, count]) => (count === 1 ? kind.one : kind.many.replace("{n}", String(count))));
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${failed ? ` (${failed} failed)` : ""}`;
}

type Block = { kind: "message"; message: TranscriptMessage } | { kind: "steps"; id: string; items: TranscriptMessage[] };

/**
 * A run of tool calls, with any reasoning between them, becomes one foldable block.
 * The task list is not part of that: while a round is running, its latest list is a card under the reply,
 * always in view. Once the round is over the card goes away.
 */
function blocksOf(messages: TranscriptMessage[]): Block[] {
  const blocks: Block[] = [];
  let run: TranscriptMessage[] = [];
  let tasks: TranscriptMessage | null = null;
  const placeTasks = () => {
    if (tasks) blocks.push({ kind: "message", message: tasks });
    tasks = null;
  };
  const flush = () => {
    if (!run.length) return;
    // Reasoning after the last call belongs to the reply that follows, not to the folded run.
    let end = run.length;
    while (end > 0 && run[end - 1].role !== "step") end -= 1;
    if (end > 0) blocks.push({ kind: "steps", id: run[0].id, items: run.slice(0, end) });
    for (const message of run.slice(end)) blocks.push({ kind: "message", message });
    run = [];
  };
  for (const message of messages) {
    if (message.role === "step" && message.result?.todos) {
      // Only the newest state of the list matters; an update that empties it takes the card away.
      tasks = message.result.todos.length ? message : null;
    } else if (message.role === "step" || (message.role === "thinking" && run.length > 0)) run.push(message);
    else {
      flush();
      // The card sits at the foot of a round that is still running, above the line that shows its clock.
      // A round that has ended, or one the person has already answered, no longer shows it.
      if (message.role === "turn" && !message.endedAt) placeTasks();
      else if (message.role === "turn" || message.role === "user") tasks = null;
      blocks.push({ kind: "message", message });
    }
  }
  flush();
  return blocks;
}

const StepGroup = memo(
  function StepGroup({ items }: { items: TranscriptMessage[] }) {
    useLanguage();
    const [open, setOpen] = useState(false);
    const running = items.filter((item) => item.role === "step" && item.result?.status === "running");
    const failed = items.some((item) => item.result?.status === "error");
    return (
      <div className="cc-step step-group">
        <button
          type="button"
          className={`cc-call step-group-head${running.length ? " is-running" : failed ? " is-error" : ""}`}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="cc-dot" aria-hidden="true">●</span>
          <span className="cc-call-text">{summarizeSteps(items)}</span>
          <span className={open ? "step-group-caret open" : "step-group-caret"} aria-hidden="true">›</span>
        </button>
        {open ? (
          <div className="step-group-body">
            {items.map((item) => (
              <MessageRow key={item.id} message={item} />
            ))}
          </div>
        ) : (
          // While folded, the call that is still running stays in view so progress is visible.
          running.length > 0 && (
            <div className="step-group-body">
              {running.map((item) => (
                <MessageRow key={item.id} message={item} />
              ))}
            </div>
          )
        )}
      </div>
    );
  },
  (before, after) => before.items.length === after.items.length && before.items.every((item, index) => item === after.items[index]),
);

function Skeleton() {
  return (
    <div className="skeleton" role="status">
      <span className="visually-hidden">{tr("正在读取会话", "Loading the conversation")}</span>
      <span className="bone right" style={{ width: "38%" }} />
      <span className="bone" style={{ width: "92%" }} />
      <span className="bone" style={{ width: "84%" }} />
      <span className="bone" style={{ width: "57%" }} />
      <span className="bone right" style={{ width: "26%" }} />
      <span className="bone" style={{ width: "88%" }} />
      <span className="bone" style={{ width: "71%" }} />
    </div>
  );
}

export function MessageList({ session, state }: { session: SessionHandle; state: SessionState }) {
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const olderRow = useRef<HTMLDivElement>(null);
  const previous = useRef({ key: "", offset: 0, height: 0 });
  const [away, setAway] = useState(false);
  const { atBottom, loadOlder, trim } = session;

  // Keep the reader where they were: glued to the newest message, or on the same line when history is added above.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const before = previous.current;
    if (before.key !== state.key) {
      atBottom.current = true;
      setAway(false);
    }
    if (atBottom.current) element.scrollTop = element.scrollHeight;
    else if (before.key === state.key && state.offset < before.offset) {
      element.scrollTop += element.scrollHeight - before.height;
    }
    previous.current = { key: state.key, offset: state.offset, height: element.scrollHeight };
  }, [state.key, state.messages, state.offset, state.phase, state.older, atBottom]);

  // Late layout changes (images, fonts, window resize) should not unstick the view from the bottom.
  useEffect(() => {
    const element = scroller.current;
    const inner = column.current;
    if (!element || !inner) return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) element.scrollTop = element.scrollHeight;
      previous.current.height = element.scrollHeight;
    });
    observer.observe(inner);
    observer.observe(element);
    return () => observer.disconnect();
  }, [atBottom]);

  // Reaching the top asks for the previous page.
  const canLoadOlder = state.phase === "ready" && state.offset > 0 && state.older === "idle";
  useEffect(() => {
    const root = scroller.current;
    const marker = olderRow.current;
    if (!canLoadOlder || !root || !marker) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadOlder();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, [canLoadOlder, state.key, state.offset, loadOlder]);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
    if (bottom && !atBottom.current) trim();
    atBottom.current = bottom;
    setAway(!bottom);
    // Scroll events are the dependable trigger; the observer above covers lists too short to scroll.
    if (element.scrollTop < 320) loadOlder();
  }, [atBottom, trim, loadOlder]);

  const jump = () => {
    const element = scroller.current;
    if (!element) return;
    atBottom.current = true;
    element.scrollTop = element.scrollHeight;
    setAway(false);
    trim();
  };

  const olderCount = Math.min(PAGE, state.offset);
  const blocks = useMemo(() => blocksOf(state.messages), [state.messages]);

  return (
    <div className="messages-wrap">
      <div className="messages" ref={scroller} onScroll={onScroll}>
        <div className="column" ref={column}>
          {state.phase === "loading" && <Skeleton />}
          {state.phase === "missing" && (
            <p className="blank">{tr("这条会话已经不在了。它可能被归档或删除，从左侧换一条。", "This conversation is gone. It may have been archived or deleted; pick another on the left.")}</p>
          )}
          {state.phase === "ready" && (
            <>
              <div className="older" ref={olderRow}>
                {state.offset > 0 && state.older === "loading" && (
                  <span className="older-status" role="status">
                    <Spinner />
                    {tr(`正在读取更早的 ${olderCount} 条`, `Loading ${olderCount} earlier messages`)}
                  </span>
                )}
                {state.offset > 0 && state.older === "idle" && (
                  <button type="button" className="link-button" onClick={loadOlder}>
                    {tr(`读取更早的 ${olderCount} 条（前面还有 ${state.offset} 条）`, `Load ${olderCount} earlier messages (${state.offset} before them)`)}
                  </button>
                )}
                {state.offset > 0 && state.older === "failed" && (
                  <button type="button" className="link-button is-warning" onClick={loadOlder}>
                    {tr("更早的消息没有读到，再试一次", "Earlier messages did not load; try again")}
                  </button>
                )}
                {state.offset === 0 && state.total > 0 && <span className="older-status">{tr("会话从这里开始", "The conversation starts here")}</span>}
              </div>
              {state.total === 0 && <p className="blank">{tr("这条会话还没有消息。在下面写第一句话。", "No messages yet. Write the first one below.")}</p>}
              {state.meta?.tool === "cursor" ? (
                <CursorThread messages={state.messages} />
              ) : (
                /* Each tool's transcript is drawn with that tool's own terminal marks. */
                <FlavorContext.Provider value={state.meta?.tool === "codex" ? "codex" : "claude"}>
                  {blocks.map((block) =>
                    block.kind === "steps" ? (
                      <StepGroup key={`steps-${block.id}`} items={block.items} />
                    ) : (
                      <MessageRow key={block.message.id} message={block.message} />
                    ),
                  )}
                </FlavorContext.Provider>
              )}
            </>
          )}
        </div>
      </div>
      {away && state.phase === "ready" && (
        <button type="button" className="jump" onClick={jump}>
          <DownIcon />
          {tr("回到最新", "Back to latest")}
        </button>
      )}
    </div>
  );
}

const drafts = new Map<string, string>();

const DRAFT_RETURNED = "mirrormix:draft-returned";

/**
 * Words that went out but were never sent (queued behind a reply that was then stopped) come back into the session's
 * box, ahead of anything typed there since, so nothing is lost and they can be edited and sent again.
 */
export function returnToDraft(sessionKey: string, texts: string[]) {
  const words = texts.map((text) => text.trim()).filter(Boolean);
  if (!words.length) return;
  const current = drafts.get(sessionKey) ?? "";
  const next = [...words, ...(current.trim() ? [current] : [])].join("\n\n");
  drafts.set(sessionKey, next);
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(DRAFT_RETURNED, { detail: sessionKey }));
}

/** A file or picture added to the message: uploaded at once, named by its path in the message that goes out. */
interface Attachment {
  key: string;
  name: string;
  image: boolean;
  /** A local preview of a picture, shown until the message goes. */
  preview?: string;
  status: "uploading" | "done" | "error";
  path?: string;
  error?: string;
}

const attached = new Map<string, Attachment[]>();
let attachmentSeq = 0;

const UPLOAD_ERRORS = (): Record<string, string> => ({
  too_large: tr("超过 30 MB", "over 30 MB"),
  empty_file: tr("是空文件", "the file is empty"),
});

/** The message as sent: the words, then each attachment's full path on a line, so the AI opens them itself. */
export function withAttachments(text: string, paths: Array<{ path: string; image: boolean }>): string {
  if (!paths.length) return text;
  const lines = paths.map((item) => `${item.image ? tr("[图片]", "[Image]") : tr("[文件]", "[File]")} ${item.path}`).join("\n");
  const words = text.trim();
  return words ? tr(`${words}\n\n附件：\n${lines}`, `${words}\n\nAttachments:\n${lines}`) : tr(`请查看附件：\n${lines}`, `Please look at the attachments:\n${lines}`);
}

/** A pasted picture has no name of its own; it gets one from the time it was pasted. */
function pastedName(file: File): string {
  if (file.name && file.name !== "image.png") return file.name;
  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map((part) => String(part).padStart(2, "0")).join("");
  const extension = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
  return tr(`粘贴图片-${stamp}.${extension}`, `pasted-image-${stamp}.${extension}`);
}

/** Mount with `key={session key}` so each session keeps its own unsent text. */
export function Composer({
  sessionKey,
  uploadTo,
  enabled,
  canEditDraft = enabled,
  placeholder,
  queue,
  onSend,
  onSendNow,
  loadCommands,
  onModelCommand,
  tools,
  busy = false,
  stopping = false,
  onStop,
  mobile = false,
  clearOnSend = false,
  respondingPlaceholder,
}: {
  sessionKey: string;
  /** The session whose project folder keeps the files added here (its `attachments` folder). */
  uploadTo?: { tool: ToolId; id: string };
  /** A reply is under way: a stop button shows beside send. */
  busy?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  /** Shown at the bottom left while the box has focus, opposite the send button: the model picker. */
  tools?: ReactNode;
  enabled: boolean;
  /** Whether the message field can be edited while delivery is unavailable. */
  canEditDraft?: boolean;
  placeholder: string;
  /** Touch keyboards: return adds a line, the button sends, and the keyboard stays up after sending. */
  mobile?: boolean;
  /** Clear before delivery resolves; a failed delivery restores the draft. */
  clearOnSend?: boolean;
  /** Replaces the normal hint while this composer is sending or receiving. */
  respondingPlaceholder?: string;
  /** Follow-ups waiting in Cursor's queue, shown above the input the way that client does. */
  queue?: string[];
  onSend: (text: string) => Promise<boolean>;
  /** Interrupts the running reply and sends this queued line, the way Cursor's Send now does. */
  onSendNow?: (text: string) => Promise<boolean>;
  /** The session's slash commands, asked for the first time a message starts with "/". */
  loadCommands?: () => Promise<SlashCommand[]>;
  /**
   * `/model`, picked from the menu or sent, with what follows it. True when the page handled it (the model list
   * opened, or a Codex session is switching); false sends it to the tool as written.
   */
  onModelCommand?: (args: string) => boolean;
}) {
  const [draft, setDraft] = useState(() => drafts.get(sessionKey) ?? "");
  const [attachments, setAttachmentsState] = useState<Attachment[]>(() => attached.get(sessionKey) ?? []);
  const setAttachments = (update: (current: Attachment[]) => Attachment[]) => {
    setAttachmentsState((current) => {
      const next = update(current);
      if (next.length) attached.set(sessionKey, next);
      else attached.delete(sessionKey);
      return next;
    });
  };
  const [addOpen, setAddOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const addMenu = useRef<HTMLDivElement>(null);
  const uploading = attachments.some((item) => item.status === "uploading");
  const ready = attachments.filter((item) => item.status === "done" && item.path);
  const [sending, setSending] = useState(false);
  const [sendingNow, setSendingNow] = useState<string | null>(null);
  const canSend = enabled && !sending && !uploading && (Boolean(draft.trim()) || ready.length > 0);
  /** Focus is somewhere in the box: the text, the model picker or its menu. The box then opens to two rows. */
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // A press outside closes it. Some browsers (Safari) do not focus a clicked button, so focus alone cannot tell.
  useEffect(() => {
    if (!focused) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      // A part of the box shown on the page itself (the model list on a phone) counts as inside it.
      if (box.current?.contains(target) || target?.closest?.("[data-composer-part]")) return;
      setFocused(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [focused]);
  /** Two rows (the text, then the model picker and send). A computer has the room for it always; a phone only while typing. */
  const open = focused || !mobile;
  const field = useRef<HTMLTextAreaElement>(null);
  const [commands, setCommands] = useState<SlashCommand[] | null>(null);
  const asked = useRef(false);
  const commandRequest = useRef(0);
  const [picked, setPicked] = useState(0);
  /** The text the menu was closed for with Esc, so it stays closed until the word changes. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const menuRef = useRef<HTMLUListElement>(null);

  // The menu belongs to the first word only: "/" and a name, before any space.
  const slash = /^\/(\S*)$/.exec(draft);
  const menuOpen = Boolean(slash && loadCommands && enabled && dismissed !== draft);
  const matches = menuOpen && commands ? matchCommands(commands, slash![1]) : [];

  // Read the list again each time the menu opens, so a skill or command installed while the page was open shows up
  // without a reload. The last list stays on screen meanwhile, so the menu does not blink empty.
  useEffect(() => {
    if (!menuOpen) {
      asked.current = false;
      return;
    }
    if (asked.current || !loadCommands) return;
    asked.current = true;
    // loadCommands is a new function on every render of the page, so an effect cleanup would drop the answer;
    // a numbered request keeps only the newest one instead.
    const request = ++commandRequest.current;
    loadCommands()
      .then((next) => {
        if (request === commandRequest.current) setCommands(next);
      })
      .catch(() => {
        if (request === commandRequest.current) setCommands((last) => last ?? []);
      });
  }, [menuOpen, loadCommands]);

  useEffect(() => setPicked(0), [slash?.[1]]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>(".slash-item.is-picked")?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  const choose = (command: SlashCommand) => {
    // `/model` opens the page's own model list rather than going into the box to be sent.
    if (command.name === "model" && onModelCommand?.("")) {
      change("");
      setDismissed(null);
      return;
    }
    change(`/${command.name} `);
    setDismissed(null);
    field.current?.focus();
  };

  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`;
  }, [draft]);

  const addFiles = (files: File[]) => {
    if (!enabled || !files.length) return;
    for (const file of files) {
      const key = `a${++attachmentSeq}`;
      const name = pastedName(file);
      const image = file.type.startsWith("image/");
      setAttachments((current) => [...current, { key, name, image, preview: image ? URL.createObjectURL(file) : undefined, status: "uploading" }]);
      api
        .upload(file, name, uploadTo)
        .then((saved) =>
          setAttachments((current) =>
            current.map((item) => (item.key === key ? { ...item, status: "done", path: saved.path, image: item.image || saved.image } : item)),
          ),
        )
        .catch((error: { code?: string }) =>
          setAttachments((current) =>
            current.map((item) => (item.key === key ? { ...item, status: "error", error: UPLOAD_ERRORS()[error.code ?? ""] ?? tr("上传失败", "Upload failed") } : item)),
          ),
        );
    }
    field.current?.focus();
  };

  const removeAttachment = (key: string) =>
    setAttachments((current) => {
      const gone = current.find((item) => item.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return current.filter((item) => item.key !== key);
    });

  // The + menu closes on a press outside it or on Escape.
  useEffect(() => {
    if (!addOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!addMenu.current?.contains(event.target as Node)) setAddOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [addOpen]);

  const change = (text: string) => {
    setDraft(text);
    if (text) drafts.set(sessionKey, text);
    else drafts.delete(sessionKey);
  };

  // Words handed back by Stop (returnToDraft) show in the box at once.
  useEffect(() => {
    const onReturned = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== sessionKey) return;
      setDraft(drafts.get(sessionKey) ?? "");
      field.current?.focus();
    };
    window.addEventListener(DRAFT_RETURNED, onReturned);
    return () => window.removeEventListener(DRAFT_RETURNED, onReturned);
  }, [sessionKey]);

  /**
   * The box empties the moment Send is pressed, for every tool (`clearOnSend` asked it of Cursor alone before), and
   * the message shows in the conversation at once; delivering it (a few seconds when it is typed into a desktop
   * window) goes on behind, counted in the reply's time. Only if it is not delivered do the words and attachments
   * come back, unless something new was typed meanwhile.
   */
  const submit = async () => {
    if (!canSend) return;
    void clearOnSend;
    const text = draft;
    const sent = ready;
    const modelCommand = sent.length ? null : /^\/model(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (modelCommand && onModelCommand?.(modelCommand[1]?.trim() ?? "")) {
      change("");
      return;
    }
    const message = withAttachments(text, sent.map((item) => ({ path: item.path!, image: item.image })));
    change("");
    setAttachments((current) => current.filter((item) => !sent.includes(item)));
    // Keep the keyboard up on a phone only when there is more to say; otherwise let the reply have the screen.
    if (!mobile) field.current?.focus();
    else {
      field.current?.blur();
      setFocused(false);
    }
    setSending(true);
    const delivered = await onSend(message);
    setSending(false);
    if (delivered) {
      for (const item of sent) if (item.preview) URL.revokeObjectURL(item.preview);
      return;
    }
    // Not sent: give the words back. The session may have been left meanwhile, so its saved draft takes them too.
    if (!drafts.get(sessionKey)) {
      drafts.set(sessionKey, text);
      change(text);
    }
    if (sent.length) {
      attached.set(sessionKey, [...sent, ...(attached.get(sessionKey) ?? []).filter((item) => !sent.includes(item))]);
      setAttachments((current) => [...sent, ...current.filter((item) => !sent.includes(item))]);
    }
    field.current?.focus();
  };

  const sendNow = async (text: string) => {
    if (!onSendNow || sendingNow) return;
    setSendingNow(text);
    try {
      await onSendNow(text);
    } finally {
      setSendingNow(null);
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {queue && queue.length > 0 && (
        <section className="queue-tray" aria-label="Queued messages">
          <div className="queue-tray-head">{queue.length} Queued</div>
          <ul>
            {queue.map((text, index) => (
              <li key={index}>
                <p>{text}</p>
                {onSendNow && (
                  <button type="button" className="queue-now" disabled={sendingNow === text} onClick={() => void sendNow(text)}>
                    {tr("立即发送", "Send now")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {menuOpen && (
        <div className="slash-menu" role="listbox" aria-label={tr("斜杠命令", "Slash commands")}>
          {commands === null ? (
            <p className="slash-note loading-note">{tr("正在读取命令…", "Loading commands…")}</p>
          ) : matches.length === 0 ? (
            <p className="slash-note">{tr(`没有以“/${slash![1]}”开头的命令，回车会照原样发送`, `No command starts with "/${slash![1]}"; Enter sends it as written`)}</p>
          ) : (
            <ul ref={menuRef}>
              {matches.map((command, index) => (
                <li key={command.name}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === picked}
                    className={index === picked ? "slash-item is-picked" : "slash-item"}
                    // Keep the caret in the box: a press here must not blur it first.
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setPicked(index)}
                    onClick={() => choose(command)}
                  >
                    <span className="slash-name">/{command.name}</span>
                    <span className="slash-desc">{command.description}</span>
                    <span className="slash-source">{SOURCE_LABEL()[command.source]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div
        ref={box}
        className={`composer-box${enabled ? "" : " disabled"}${open ? " is-open" : ""}${dragging ? " is-dropping" : ""}`}
        onDragOver={(event) => {
          if (!enabled || !event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          setDragging(false);
          addFiles([...event.dataTransfer.files]);
        }}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          // Moving between the text and the picker keeps the box open; focus moving to something else closes it.
          const next = event.relatedTarget as Node | null;
          if (next && !event.currentTarget.contains(next)) setFocused(false);
        }}
      >
        {attachments.length > 0 && (
          <ul className="attachments" aria-label={tr("附件", "Attachments")}>
            {attachments.map((item) => (
              <li
                key={item.key}
                className={`attachment is-${item.status}${item.preview ? " has-preview" : ""}`}
                title={item.error ? tr(`${item.name}：${item.error}`, `${item.name}: ${item.error}`) : item.path ?? item.name}
              >
                {item.preview ? (
                  <img src={item.preview} alt={item.name} />
                ) : (
                  <span className="attachment-icon">
                    <FileIcon />
                  </span>
                )}
                {!item.preview && <span className="attachment-name">{item.name}</span>}
                {item.status === "uploading" && (
                  <span className="attachment-state">
                    <Spinner />
                  </span>
                )}
                {item.status === "error" && <span className="attachment-error">{item.error}</span>}
                <button type="button" className="attachment-remove" aria-label={tr(`移除 ${item.name}`, `Remove ${item.name}`)} onClick={() => removeAttachment(item.key)}>
                  <CloseIcon />
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={field}
          rows={1}
          value={draft}
          placeholder={(sending || busy) && respondingPlaceholder ? respondingPlaceholder : placeholder}
          aria-label={tr("消息", "Message")}
          disabled={!canEditDraft}
          enterKeyHint={mobile ? "enter" : "send"}
          onChange={(event) => change(event.target.value)}
          onPaste={(event) => {
            // A picture or file on the clipboard becomes an attachment; text pastes as usual.
            const files = [...event.clipboardData.items]
              .filter((item) => item.kind === "file")
              .map((item) => item.getAsFile())
              .filter((file): file is File => Boolean(file));
            if (!files.length) return;
            event.preventDefault();
            addFiles(files);
          }}
          onKeyDown={(event) => {
            if (menuOpen && matches.length && !event.nativeEvent.isComposing) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setPicked((current) => (current + step + matches.length) % matches.length);
                return;
              }
              if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                event.preventDefault();
                choose(matches[Math.min(picked, matches.length - 1)]);
                return;
              }
            }
            if (menuOpen && event.key === "Escape") {
              event.preventDefault();
              setDismissed(draft);
              return;
            }
            if (!mobile && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="composer-bar">
          <div className="composer-add" ref={addMenu}>
            <button
              type="button"
              className={addOpen ? "add-button active" : "add-button"}
              aria-label={tr("添加文件或图片", "Add files or images")}
              aria-haspopup="menu"
              aria-expanded={addOpen}
              title={tr("添加文件或图片，也可以直接粘贴或拖进来", "Add files or images; you can also paste or drag them in")}
              disabled={!enabled}
              onClick={() => setAddOpen((value) => !value)}
            >
              <PlusIcon />
            </button>
            {addOpen && (
              <div className="add-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddOpen(false);
                    fileInput.current?.click();
                  }}
                >
                  <FileIcon />
                  <span>{tr("添加文件", "Add files")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddOpen(false);
                    imageInput.current?.click();
                  }}
                >
                  <ImageIcon />
                  <span>{tr("添加图片", "Add images")}</span>
                </button>
                <p className="add-hint">{tr("也可以粘贴截图，或把文件拖进输入框", "You can also paste a screenshot or drag files into the box")}</p>
              </div>
            )}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addFiles([...(event.target.files ?? [])]);
                event.target.value = "";
              }}
            />
            <input
              ref={imageInput}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(event) => {
                addFiles([...(event.target.files ?? [])]);
                event.target.value = "";
              }}
            />
          </div>
          {open && tools && <div className="composer-tools">{tools}</div>}
          {busy && onStop && (
            <button type="button" className="stop-reply" disabled={stopping} aria-label={tr("终止回复", "Stop the reply")} title={tr("终止正在进行的回复", "Stop the reply in progress")} onClick={onStop}>
              {stopping ? <Spinner /> : <span className="stop-square" aria-hidden="true" />}
              <span>{stopping ? tr("正在终止", "Stopping") : tr("终止", "Stop")}</span>
            </button>
          )}
          <button type="submit" className="send" disabled={!canSend}>
            <SendIcon />
            <span>{tr("发送", "Send")}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
