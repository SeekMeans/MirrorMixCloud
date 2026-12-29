import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { api, type CodexModel, type ToolId } from "./api";
import { Spinner } from "./icons";
import { modelFamily, modelName } from "./modelName";
import { modelAllowed } from "../../src/shared/roles";
import { useMobile } from "./useMobile";

import { tr } from "./i18n";
/** What Claude Code's `/model` takes. "default" goes back to what the account would pick. */
const CLAUDE_CHOICES: Array<{ alias: string; label: string; note: string }> = [
  {
    // The full id as well: Claude Code has no short alias that is sure to mean Fable 5.2 on every account.
    alias: "claude-fable-5-2",
    label: "Fable 5.2",
    get note() {
      return tr("最新旗舰，需账号已开通", "Newest flagship, if the account has it");
    },
  },
  {
    // Full ids for the 5.6 models (in Claude Code from 2.1.357): the short aliases mean whatever the installed
    // Claude Code was built with, which on an older one is still 5.5.
    alias: "claude-opus-5-6",
    label: "Opus 5.6",
    get note() {
      return tr("最强，适合难题", "Most capable, for hard problems");
    },
  },
  {
    // The full id, so the choice is Opus 5.5 itself rather than whatever the alias points at on this account.
    alias: "claude-opus-5-5",
    label: "Opus 5.5",
    get note() {
      return tr("上一代 Opus", "The previous Opus");
    },
  },
  {
    alias: "claude-sonnet-5-6",
    label: "Sonnet 5.6",
    get note() {
      return tr("新一代 Sonnet，又快又好", "The new Sonnet, fast and strong");
    },
  },
  {
    alias: "sonnet",
    label: "Sonnet",
    get note() {
      return tr("又快又好，日常主力", "Fast and strong, for everyday work");
    },
  },
  {
    alias: "haiku",
    label: "Haiku",
    get note() {
      return tr("最快、最省", "Fastest and cheapest");
    },
  },
  {
    alias: "default",
    get label() {
      return tr("默认", "Default");
    },
    get note() {
      return tr("按账号的默认设置", "What the account would pick");
    },
  },
];

const WHERE = (): Record<ToolId, string> => ({
  claude: tr("在 Claude 桌面端的输入框旁边切换", "Switch it next to the input box in the Claude desktop app"),
  codex: tr("会话接入后可以在这里切换", "Switch it here once the session is connected"),
  cursor: tr("在 Cursor 的输入框下方切换", "Switch it under Cursor's input box"),
  deepseek: tr("在 DSH 的模型设置里切换", "Switch it in DSH's model settings"),
  antigravity: tr("在 Antigravity 的设置或 agy 里切换", "Switch it in Antigravity settings or agy"),
});

/** Codex's reasoning efforts, as the page says them. An effort not listed here shows as Codex names it. */
const EFFORT = (): Record<string, string> => ({
  minimal: tr("最低", "Minimal"),
  low: tr("低", "Low"),
  medium: tr("中", "Medium"),
  high: tr("高", "High"),
  xhigh: tr("超高", "Extra high"),
  max: tr("最高", "Max"),
  ultra: tr("极限", "Ultra"),
});
const effortName = (effort: string) => EFFORT()[effort] ?? effort;

/** Read once per page: the list only changes when Codex itself fetches a new catalogue. */
let codexModelList: Promise<CodexModel[]> | null = null;
const loadCodexModels = () => {
  codexModelList ??= api.codexModels().then((result) => result.models).catch((error) => {
    codexModelList = null;
    throw error;
  });
  return codexModelList;
};

const SWITCH_ERRORS = (): Record<string, string> => ({
  not_idle: tr("正在回复中，等这轮回复结束再切换。", "A reply is under way. Switch once it ends."),
  bad_model: tr("模型 ID 不对。", "That model ID is not valid."),
  model_switch_unsupported: tr("这个会话现在不能切换模型。", "This session cannot switch models now."),
  tool_offline: tr("Codex 命令行不可用。", "The Codex CLI is not available."),
});

interface Props {
  tool: ToolId;
  sessionId: string;
  model?: string;
  effort?: string;
  /** The page can switch this session's model (`SessionView.modelSwitch`, and the session takes messages). */
  canSwitch: boolean;
  /** The only models the user's role lets them switch to; absent or empty for any. */
  allowed?: string[];
  /** Whether a reply is under way: switching then would land in the middle of it. */
  busy: boolean;
  /** Claude: sends `/model <name>` the way it would be typed in its terminal. */
  onSwitch: (text: string) => Promise<boolean>;
  /** `/model` sent from the message box: opens the list, or with a name after it switches straight to that model. */
  command?: { seq: number; args: string } | null;
}

/**
 * The model the session is on, beside the session name, and the place to switch it. Claude switches by sending
 * `/model <name>` to its own terminal. Codex's `/model` only opens a picker in its terminal, so a Codex session is
 * started again on the model picked (`codex resume <id> -m <model>`), with the reasoning effort chosen beside it.
 */
export function ModelChip({ tool, sessionId, model, effort, canSwitch, allowed, busy, onSwitch, command }: Props) {
  const limited = Boolean(allowed?.length);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  /** The alias asked for, until the transcript shows the model changed. */
  const [asked, setAsked] = useState<{ alias: string; from: string } | null>(null);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState("");
  const [codexModels, setCodexModels] = useState<CodexModel[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  /** Codex: the model and effort marked in the list, switched to with the button below it. */
  const [picked, setPicked] = useState("");
  const [pickedEffort, setPickedEffort] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const mobile = useMobile();
  const codex = tool === "codex";

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!box.current?.contains(target) && !sheet.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The switch shows as done once the transcript names another model, or after a while if it never does.
  useEffect(() => {
    if (!asked) return;
    if ((model ?? "") !== asked.from) {
      setAsked(null);
      return;
    }
    const timer = window.setTimeout(() => setAsked(null), 20_000);
    return () => window.clearTimeout(timer);
  }, [asked, model]);

  /** The effort to mark for `id`: the one now in use if that model takes it, else the model's own default. */
  const effortFor = (id: string, list = codexModels) => {
    const found = list?.find((item) => item.id === id);
    if (!found) return effort ?? "";
    return effort && found.efforts.includes(effort) ? effort : found.defaultEffort;
  };

  const openMenu = () => {
    // On a phone the keyboard would cover the list that comes up from the bottom, so it goes away first.
    if (mobile && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setError("");
    setOpen(true);
    if (!codex) return;
    setPicked(model ?? "");
    setPickedEffort(effort ?? "");
    setListFailed(false);
    loadCodexModels()
      .then((list) => {
        setCodexModels(list);
        const start = model && list.some((item) => item.id === model) ? model : list[0]?.id ?? "";
        setPicked(start);
        setPickedEffort(effortFor(start, list));
      })
      .catch(() => setListFailed(true));
  };

  const switchCodex = async (id: string, level: string) => {
    setSending(id);
    setError("");
    try {
      await api.switchModel(tool, sessionId, id, level);
      setOpen(false);
      setCustom("");
    } catch (failure) {
      const code = (failure as { code?: string }).code ?? "";
      setError(SWITCH_ERRORS()[code] ?? tr("切换失败，请再试一次。", "Could not switch. Try again."));
      setOpen(true);
    } finally {
      setSending(null);
    }
  };

  // `/model` from the message box: the list, or `/model <id> [effort]` switches a Codex session at once. A command
  // already there when the chip appears (another session's, or one handled before the box folded away) is not redone.
  const handled = useRef(command?.seq ?? 0);
  useEffect(() => {
    if (!command || command.seq === handled.current) return;
    handled.current = command.seq;
    if (!canSwitch) return;
    const [id = "", level = ""] = command.args.trim().split(/\s+/).filter(Boolean);
    openMenu();
    if (codex && id) void switchCodex(id, level.toLowerCase() || effortFor(id));
    // Only a new command counts, not the props changing under one already handled.
  }, [command?.seq]);

  if (!model && !canSwitch) return null;

  const name = model ? modelName(model) : codex ? "Codex" : "Opus 5.5";
  // A session that has not said which model it is on yet started on Opus 5.5 (MirrorMixCloud launches new ones on it).
  const current = model
    ? /opus-5-6/i.test(model) ? "claude-opus-5-6" : /sonnet-5-6/i.test(model) ? "claude-sonnet-5-6" : /opus-5-5/i.test(model) ? "claude-opus-5-5" : /fable-5-2/i.test(model) ? "claude-fable-5-2" : modelFamily(model)
    : "claude-opus-5-5";

  const pick = async (alias: string) => {
    setSending(alias);
    const sent = await onSwitch(`/model ${alias}`);
    setSending(null);
    if (sent) {
      setAsked({ alias, from: model ?? "" });
      setOpen(false);
      setCustom("");
    }
  };

  const submitCustom = (event: SyntheticEvent) => {
    event.preventDefault();
    const value = custom.trim();
    if (!value || /\s/.test(value)) return;
    if (!modelAllowed(allowed, value)) {
      setError(tr("你的角色不能使用这个模型。", "Your role does not include this model."));
      return;
    }
    setError("");
    if (codex) void switchCodex(value, effortFor(value));
    else void pick(value);
  };

  // The name alone: the reasoning effort is in the tooltip and the list, the chip stays short beside the input.
  const label = name;

  if (!canSwitch) {
    return (
      <span className="model-chip is-static" title={model ? tr(`${model}${effort ? `，推理强度 ${effort}` : ""}。${WHERE()[tool]}`, `${model}${effort ? `, reasoning effort ${effort}` : ""}. ${WHERE()[tool]}`) : undefined}>
        {label}
      </span>
    );
  }

  const pickedModel = codexModels?.find((item) => item.id === picked);
  const unchanged = picked === (model ?? "") && pickedEffort === (effort ?? "");

  const codexBody = (
    <>
      {busy && <p className="preview-hint">{tr("正在回复中。等这轮回复结束才能切换。", "Replying now. Switch once this reply ends.")}</p>}
      {codexModels === null && !listFailed && (
        <p className="model-loading loading-note"><Spinner /> {tr("正在读取 Codex 的模型列表", "Reading Codex's models")}</p>
      )}
      {listFailed && <p className="preview-hint">{tr("读不到 Codex 的模型列表，可以在下面直接填模型 ID。", "Could not read Codex's models. Enter a model ID below.")}</p>}
      {codexModels && codexModels.length > 0 && (
        <>
          <ul className="model-list is-codex" role="radiogroup" aria-label={tr("模型", "Model")}>
            {codexModels.filter((item) => modelAllowed(allowed, item.id)).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={item.id === picked}
                  className={[item.id === picked ? "is-picked" : "", item.id === model ? "is-current" : ""].filter(Boolean).join(" ")}
                  disabled={sending !== null}
                  onClick={() => {
                    setPicked(item.id);
                    setPickedEffort(effortFor(item.id));
                  }}
                >
                  <span className="model-codex-text">
                    <span className="model-codex-name">
                      {item.name}
                      {item.id === model && <span className="model-now">{tr("当前", "Current")}</span>}
                    </span>
                    {item.description && <span className="model-codex-note">{item.description}</span>}
                  </span>
                  <span className="model-radio" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          {pickedModel && pickedModel.efforts.length > 0 && (
            <div className="model-effort-row">
              <span className="model-effort-title">{tr("推理强度", "Reasoning")}</span>
              <span className="model-effort-options" role="radiogroup" aria-label={tr("推理强度", "Reasoning effort")}>
                {pickedModel.efforts.map((level) => (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={level === pickedEffort}
                    className={level === pickedEffort ? "is-on" : ""}
                    disabled={sending !== null}
                    onClick={() => setPickedEffort(level)}
                  >
                    {effortName(level)}
                  </button>
                ))}
              </span>
            </div>
          )}
          <button
            type="button"
            className="model-apply"
            disabled={!picked || unchanged || busy || sending !== null}
            onClick={() => void switchCodex(picked, pickedEffort)}
          >
            {sending === picked ? <Spinner /> : null}
            {unchanged
              ? tr("正在使用", "In use")
              : tr(`切换到 ${pickedModel?.name ?? picked}${pickedEffort ? ` · ${effortName(pickedEffort)}` : ""}`, `Switch to ${pickedModel?.name ?? picked}${pickedEffort ? ` · ${effortName(pickedEffort)}` : ""}`)}
          </button>
        </>
      )}
    </>
  );

  const menu = (
    <div className={[mobile ? "model-menu is-sheet" : "model-menu", codex ? "is-codex" : ""].filter(Boolean).join(" ")} role="menu">
      <div className="preview-head">
        <span>{tr("切换模型", "Switch model")}</span>
        {mobile && (
          <button type="button" className="model-sheet-close" onClick={() => setOpen(false)}>
            {tr("完成", "Done")}
          </button>
        )}
      </div>
      {codex ? (
        codexBody
      ) : (
        <>
          {busy && <p className="preview-hint">{tr("正在回复中。新模型从下一轮回复开始用。", "Replying now. The new model is used from the next reply.")}</p>}
          <ul className="model-list">
            {CLAUDE_CHOICES.filter((choice) => modelAllowed(allowed, choice.alias)).map((choice) => (
              <li key={choice.alias}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={choice.alias === current}
                  className={choice.alias === current ? "is-current" : ""}
                  disabled={sending !== null}
                  onClick={() => void pick(choice.alias)}
                >
                  <span className="model-option">{choice.label}</span>
                  <span className="preview-name">{choice.note}</span>
                  {sending === choice.alias ? <Spinner /> : choice.alias === current ? <span className="model-tick">✓</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {error && <p className="model-error" role="alert">{error}</p>}
      {/* Not a <form>: the chip can sit inside the message box's form, and Enter here must not send the draft. */}
      <div className="preview-custom">
        <input
          value={custom}
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) submitCustom(event);
          }}
          placeholder={codex ? tr("其他模型 ID，如 gpt-6.2-sol", "Another model ID, e.g. gpt-6.2-sol") : tr("其他模型 ID，如 claude-opus-5-5", "Another model ID, e.g. claude-opus-5-5")}
          aria-label={tr("模型 ID", "Model ID")}
          spellCheck={false}
        />
        <button type="button" className="quiet-button" disabled={!custom.trim() || /\s/.test(custom.trim()) || sending !== null || (codex && busy)} onClick={submitCustom}>
          {tr("切换", "Switch")}
        </button>
      </div>
      {limited && <p className="preview-hint">{tr("可用的模型由你的角色决定。", "Your role decides which models are offered.")}</p>}
      <p className="preview-hint model-foot">
        {codex
          ? <>{tr("切换时会带着新模型重新接上这个会话", "Switching reconnects this session on the new model")} <code className="model-cli">codex resume -m</code>{tr("，对话记录不变。", "; the conversation stays.")}</>
          : tr("发送的是 /model 命令，对这条会话之后的回复生效。", "This sends a /model command; it applies to this conversation's later replies.")}
      </p>
    </div>
  );

  return (
    <div className="model" ref={box}>
      <button
        type="button"
        className={open ? "model-chip is-on" : "model-chip"}
        aria-haspopup="menu"
        aria-expanded={open}
        title={model ? tr(`当前模型 ${model}${effort ? `，推理强度 ${effort}` : ""}。点击切换`, `Current model ${model}${effort ? `, reasoning effort ${effort}` : ""}. Click to switch`) : tr("切换模型", "Switch model")}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        {asked || (codex && sending) ? <Spinner /> : null}
        {asked ? tr(`切换到 ${asked.alias}`, `Switching to ${asked.alias}`) : codex && sending ? tr("正在切换", "Switching") : label}
        <span className="model-caret" aria-hidden="true">▾</span>
      </button>
      {open &&
        (mobile
          ? // On a phone the list is put on the page itself, over a dimmed backdrop: inside the message box it sat
            // under the floating dock and the box's own edges and could not be seen. `data-composer-part` keeps the
            // message box open while the list is pressed, so the chip is still there to take the choice.
            createPortal(
              <div ref={sheet} className="model-sheet" data-composer-part="">
                <div className="model-sheet-scrim" onClick={() => setOpen(false)} />
                {menu}
              </div>,
              document.body,
            )
          : menu)}
    </div>
  );
}
