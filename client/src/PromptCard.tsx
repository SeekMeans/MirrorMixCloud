import { useEffect, useRef, useState } from "react";
import { api, type PromptAnswer, type SessionWindow, type ToolId, type ToolPrompt } from "./api";
import { CheckIcon, CloseIcon, Spinner } from "./icons";
import { errorText, toolName } from "./text";

import { tr } from "./i18n";
const KIND_LABEL = (): Record<ToolPrompt["kind"], string> => ({
  permission: tr("等你确认", "Needs your OK"),
  question: tr("等你选择", "Needs your choice"),
  plan: tr("计划待批准", "Plan to approve"),
  trust: tr("等你确认", "Needs your OK"),
});

/** Lines of detail shown before "展开全部": enough for a command or a short diff, not a whole plan. */
const FOLDED_LINES = 10;

/** The card still up this long after its answer went through: the page is not told of the change, so it is let go. */
const STILL_HERE_MS = 5_000;

/** A question put away with its cross: one line that still says something waits, and brings it back. */
export function FoldedPrompt({ title, onOpen }: { title: string; onOpen: () => void }) {
  return (
    <button type="button" className="prompt-folded" onClick={onOpen}>
      <span className="prompt-pulse" aria-hidden="true" />
      <span className="prompt-folded-title">{title}</span>
      <span className="prompt-folded-open">{tr("展开回答", "Answer")}</span>
    </button>
  );
}

/**
 * What the AI tool stopped to ask, as a card above the message box: the question, what it is about, and its own
 * answers as buttons. A pick is answered where it was asked (keys in the terminal, a click in the app window), and the
 * card goes away once the tool moves on.
 *
 * The cross in the corner does not cancel by itself: leaving a question unanswered stops the AI, which a stray tap
 * must not do. It asks which is meant, putting the card away for now or not answering.
 */
export function PromptCard({
  tool,
  sessionId,
  prompt,
  onAnswered,
  onOpenTerminal,
}: {
  tool: ToolId;
  sessionId: string;
  prompt: ToolPrompt;
  /** The session as it is once the answer was taken. */
  onAnswered?: (view: SessionWindow) => void;
  onOpenTerminal?: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [unfolded, setUnfolded] = useState(false);
  const [away, setAway] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [own, setOwn] = useState(prompt.text?.value ?? "");
  const [ticked, setTicked] = useState<string[]>(() => prompt.options.filter((option) => option.checked).map((option) => option.id));
  const release = useRef(0);
  useEffect(() => () => window.clearTimeout(release.current), []);
  // A new question starts clean.
  useEffect(() => {
    setBusy(null);
    setError("");
    setUnfolded(false);
  }, [prompt.id]);

  const answer = async (mark: string, value: PromptAnswer) => {
    setBusy(mark);
    setError("");
    try {
      const view = await api.answerPrompt(tool, sessionId, prompt.id, value);
      // Kept "busy" until the tool moves on and the card goes, so a second click cannot answer the next question.
      // But not for good: a card nothing takes away again was dead until the page was reloaded.
      release.current = window.setTimeout(() => setBusy(null), STILL_HERE_MS);
      onAnswered?.(view);
    } catch (failure) {
      setError(errorText((failure as { code?: string }).code));
      setBusy(null);
    }
  };

  const pick = (optionId: string) => answer(optionId, { optionId });
  const tick = (optionId: string) => setTicked((now) => (now.includes(optionId) ? now.filter((id) => id !== optionId) : [...now, optionId]));
  const words = own.trim();
  const sendOwn = () => {
    if (busy !== null || !words) return;
    void answer("own", prompt.multi ? { optionIds: ticked, text: words } : { text: words });
  };

  if (away) return <FoldedPrompt title={prompt.title} onOpen={() => { setAway(false); setLeaving(false); }} />;

  const lines = prompt.detail ? prompt.detail.split("\n") : [];
  const long = lines.length > FOLDED_LINES;
  const shownDetail = long && !unfolded ? lines.slice(0, FOLDED_LINES).join("\n") : prompt.detail;
  const listed = prompt.kind === "question" || prompt.options.some((option) => option.description);
  const firstYes = prompt.options.find((option) => option.tone === "yes")?.id ?? (prompt.kind === "question" ? undefined : prompt.options[0]?.id);
  const titleId = `prompt-${prompt.id}`;

  return (
    <section className={`prompt-card is-${prompt.kind}${prompt.readOnly ? " is-readonly" : ""}`} role="alertdialog" aria-labelledby={titleId} aria-live="polite">
      <div className="prompt-top">
        <span className="prompt-kind">
          <span className="prompt-pulse" aria-hidden="true" />
          {KIND_LABEL()[prompt.kind]}
        </span>
        {prompt.header && <span className="prompt-chip">{prompt.header}</span>}
        <span className="prompt-where">{toolName[tool]}</span>
        <button
          type="button"
          className="prompt-close"
          aria-label={tr("关闭", "Close")}
          title={tr("关闭", "Close")}
          aria-expanded={prompt.cancel ? leaving : undefined}
          disabled={busy !== null}
          onClick={() => (prompt.cancel ? setLeaving((open) => !open) : setAway(true))}
        >
          <CloseIcon />
        </button>
      </div>
      {leaving && (
        <div className="prompt-leave" role="group" aria-label={tr("关闭这个问题", "Close this question")}>
          <p>{tr("不回答的话，AI 会停下来等你说话。", "Left unanswered, the AI stops and waits for your next message.")}</p>
          <button type="button" className="quiet-button" disabled={busy !== null} onClick={() => setAway(true)}>
            {tr("先收起", "Put away")}
          </button>
          <button type="button" className="quiet-button prompt-no" disabled={busy !== null} onClick={() => void answer("cancel", { action: "cancel" })}>
            {busy === "cancel" && <Spinner />}
            {tr("不回答", "Don't answer")}
          </button>
        </div>
      )}
      {prompt.steps && prompt.steps.length > 1 && (
        <ul className="prompt-steps" aria-label={tr("这次一共问了几件事", "Questions asked together")}>
          {prompt.steps.map((step, index) => (
            <li key={index} className={step.done ? "is-done" : undefined}>
              {step.done && <CheckIcon />}
              {step.label}
            </li>
          ))}
        </ul>
      )}
      <h3 id={titleId} className="prompt-title">
        {prompt.title}
      </h3>
      {prompt.detail && (
        <div className={prompt.kind === "plan" ? "prompt-detail is-plan" : "prompt-detail"}>
          <pre>{shownDetail}</pre>
          {long && (
            <button type="button" className="link-button prompt-unfold" onClick={() => setUnfolded((open) => !open)}>
              {unfolded ? tr("收起", "Show less") : tr(`展开全部（${lines.length} 行）`, `Show all (${lines.length} lines)`)}
            </button>
          )}
        </div>
      )}

      {prompt.review ? (
        <div className="prompt-actions" role="group" aria-label={tr("选项", "Options")}>
          <button type="button" className="quiet-button is-primary" disabled={busy !== null} onClick={() => void pick("1")}>
            {busy === "1" && <Spinner />}
            {tr("提交回答", "Submit answers")}
          </button>
          <button type="button" className="quiet-button" disabled={busy !== null} onClick={() => void answer("back", { action: "back" })}>
            {busy === "back" && <Spinner />}
            {tr("返回修改", "Go back")}
          </button>
        </div>
      ) : prompt.multi ? (
        <>
          <div className="prompt-choices" role="group" aria-label={tr("选项，可多选", "Options, pick any number")}>
            {prompt.options.map((option) => {
              const on = ticked.includes(option.id);
              return (
                <button key={option.id} type="button" role="checkbox" aria-checked={on} className={`prompt-choice${on ? " is-on" : ""}`} disabled={busy !== null} onClick={() => tick(option.id)}>
                  <span className="prompt-choice-n" aria-hidden="true">{on && <CheckIcon />}</span>
                  <span className="prompt-choice-text">
                    <strong>{option.label}</strong>
                    {option.description && <span>{option.description}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          {prompt.text && (
            <div className="prompt-own">
              <input value={own} disabled={busy !== null} placeholder={tr("其他，自己写…", "Something else…")} aria-label={tr("自己写答案", "Your own answer")} onChange={(event) => setOwn(event.target.value)} />
            </div>
          )}
          <div className="prompt-actions">
            <button type="button" className="quiet-button is-primary" disabled={busy !== null || (!ticked.length && !words)} onClick={() => void answer("ticks", { optionIds: ticked, ...(words ? { text: words } : {}) })}>
              {busy === "ticks" && <Spinner />}
              {ticked.length ? tr(`选好了（${ticked.length} 项）`, `Done (${ticked.length})`) : tr("选好了", "Done")}
            </button>
          </div>
        </>
      ) : prompt.readOnly ? (
        <>
          {prompt.options.length > 0 && (
            <ul className="prompt-choices is-static">
              {prompt.options.map((option) => (
                <li key={option.id}>
                  <strong>{option.label}</strong>
                  {option.description && <span>{option.description}</span>}
                </li>
              ))}
            </ul>
          )}
          <p className="prompt-note">{tr(`这个需要在 ${toolName[tool]} 里直接回答，回答后这里会接着显示。`, `Answer this in ${toolName[tool]} itself; this page carries on once it is answered.`)}</p>
        </>
      ) : listed ? (
        <div className="prompt-choices" role="group" aria-label={tr("选项", "Options")}>
          {prompt.options.map((option, index) => (
            <button
              key={option.id}
              type="button"
              className={`prompt-choice${option.tone === "no" ? " is-no" : ""}${busy === option.id ? " is-busy" : ""}`}
              disabled={busy !== null}
              onClick={() => void pick(option.id)}
            >
              <span className="prompt-choice-n" aria-hidden="true">
                {busy === option.id ? <Spinner /> : index + 1}
              </span>
              <span className="prompt-choice-text">
                <strong>{option.label}</strong>
                {option.description && <span>{option.description}</span>}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="prompt-actions" role="group" aria-label={tr("选项", "Options")}>
          {prompt.options.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`quiet-button${option.id === firstYes ? " is-primary" : ""}${option.tone === "no" ? " prompt-no" : ""}`}
              disabled={busy !== null}
              onClick={() => void pick(option.id)}
            >
              {busy === option.id && <Spinner />}
              {option.label}
            </button>
          ))}
        </div>
      )}
      {prompt.text && !prompt.multi && (
        <form className="prompt-own" onSubmit={(event) => { event.preventDefault(); sendOwn(); }}>
          <input
            value={own}
            disabled={busy !== null}
            placeholder={prompt.kind === "plan" ? tr("要改哪里，写在这里…", "What should change…") : tr("其他，自己写…", "Something else…")}
            aria-label={tr("自己写答案", "Your own answer")}
            onChange={(event) => setOwn(event.target.value)}
          />
          <button type="submit" className="quiet-button" disabled={busy !== null || !words}>
            {busy === "own" && <Spinner />}
            {tr("发送", "Send")}
          </button>
        </form>
      )}
      {error && (
        <p className="prompt-error" role="alert">
          {error}
          {onOpenTerminal && (
            <button type="button" className="link-button" onClick={onOpenTerminal}>
              {tr("打开会话终端", "Open the terminal")}
            </button>
          )}
        </p>
      )}
    </section>
  );
}
