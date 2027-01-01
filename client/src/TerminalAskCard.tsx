import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api, type TerminalKey, type ToolId } from "./api";
import { tr } from "./i18n";
import { CloseIcon } from "./icons";
import { FoldedPrompt } from "./PromptCard";
import { errorText, toolName } from "./text";

/** Rows of the terminal shown on the card: the menu and the question above it, not the whole conversation. */
const SHOWN_ROWS = 14;

/** Keyboard keys on the card that go straight to the terminal. Tab is left to the page so focus can still leave. */
const KEY_OF: Record<string, TerminalKey> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Enter: "enter",
  Escape: "esc",
  " ": "space",
};

/** The bottom rows of the screen, where the tool draws what it is asking. */
export function screenTail(screen: string, rows = SHOWN_ROWS): string[] {
  const lines = screen.split("\n").map((line) => line.replace(/\s+$/, ""));
  return lines.slice(Math.max(0, lines.length - rows));
}

/**
 * The terminal stopped on something the page cannot read as a plain menu (several questions in tabs, ticks to set, a
 * list longer than the screen). The card sits where an ordinary question would, just above the message box, shows the
 * bottom of the terminal, and sends the arrow keys, Space, Enter and Esc to it, from its buttons or the keyboard,
 * so it can be answered without opening the terminal. The terminal itself is one click away for anything else.
 */
export function TerminalAskCard({
  tool,
  sessionId,
  screen,
  mobile,
  onOpenTerminal,
  onPressed,
}: {
  tool: ToolId;
  sessionId: string;
  screen: string;
  mobile: boolean;
  onOpenTerminal: () => void;
  /** After a key went in: the live feed is what shows the screen follow, so it is checked. */
  onPressed?: () => void;
}) {
  const card = useRef<HTMLElement>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [error, setError] = useState("");
  const [folded, setFolded] = useState(false);
  const [pressed, setPressed] = useState<TerminalKey | null>(null);

  // On a computer the keyboard answers at once; on a phone focusing would only scroll the page.
  useEffect(() => {
    if (!mobile) card.current?.focus({ preventScroll: true });
  }, [mobile]);

  // Presses go out one after another, in the order made, however fast they come.
  const press = (key: TerminalKey) => {
    setError("");
    setPressed(key);
    window.setTimeout(() => setPressed((current) => (current === key ? null : current)), 160);
    queue.current = queue.current.then(async () => {
      try {
        await api.pressKey(tool, sessionId, key);
        onPressed?.();
      } catch (failure) {
        setError(errorText((failure as { code?: string }).code));
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Buttons inside the card keep their own Enter and Space.
    if ((event.key === "Enter" || event.key === " ") && event.target !== card.current) return;
    const key = KEY_OF[event.key] ?? (/^[1-9]$/.test(event.key) ? (event.key as TerminalKey) : undefined);
    if (!key) return;
    event.preventDefault();
    press(key);
  };

  const rows = screenTail(screen);
  const keyButton = (key: TerminalKey, label: string, title: string, wide = false) => (
    <button
      type="button"
      className={`term-key${wide ? " is-wide" : ""}${pressed === key ? " is-pressed" : ""}`}
      title={title}
      aria-label={title}
      onClick={() => press(key)}
    >
      {label}
    </button>
  );

  if (folded) return <FoldedPrompt title={tr("终端在等你操作", "The terminal is waiting for you")} onOpen={() => setFolded(false)} />;

  return (
    <section
      ref={card}
      className="prompt-card is-question terminal-ask"
      role="group"
      tabIndex={-1}
      aria-label={tr("终端在等你操作", "The terminal is waiting for you")}
      onKeyDown={onKeyDown}
    >
      <div className="prompt-top">
        <span className="prompt-kind">
          <span className="prompt-pulse" aria-hidden="true" />
          {tr("终端在等你操作", "Waiting on the terminal")}
        </span>
        <span className="prompt-where">{toolName[tool]}</span>
        <button type="button" className="prompt-close" aria-label={tr("收起", "Put away")} title={tr("收起", "Put away")} onClick={() => setFolded(true)}>
          <CloseIcon />
        </button>
      </div>
      <pre className="terminal-ask-screen" aria-live="polite">
        {rows.map((row, index) => (
          <span key={index} className={/^\s*[❯›>▶]/.test(row) ? "is-selected" : undefined}>
            {row || " "}
            {"\n"}
          </span>
        ))}
      </pre>
      <div className="terminal-ask-keys" role="group" aria-label={tr("发送按键", "Send keys")}>
        {keyButton("up", "↑", tr("上一项", "Up"))}
        {keyButton("down", "↓", tr("下一项", "Down"))}
        {keyButton("left", "←", tr("左（上一题）", "Left (previous tab)"))}
        {keyButton("right", "→", tr("右（下一题）", "Right (next tab)"))}
        {keyButton("space", tr("空格", "Space"), tr("空格（勾选）", "Space (tick)"), true)}
        {keyButton("enter", tr("确定", "Enter"), tr("回车（确定）", "Enter (confirm)"), true)}
        {keyButton("esc", "Esc", tr("Esc（取消）", "Esc (cancel)"), true)}
      </div>
      <div className="terminal-ask-foot">
        <p className="prompt-note">
          {mobile
            ? tr("用上面的按键选择，屏幕会跟着变。", "Use the keys above; the screen follows.")
            : tr("可直接按键盘 ↑ ↓ ← → 空格 回车 Esc 或数字键。", "Your keyboard works too: arrows, Space, Enter, Esc or a number.")}
        </p>
        <button type="button" className="link-button" onClick={onOpenTerminal}>
          {tr("打开会话终端", "Open the terminal")}
        </button>
      </div>
      {error && (
        <p className="prompt-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
