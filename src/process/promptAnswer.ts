import type { PromptAnswer } from "../shared/types";
import { readMenuStops, readScreenPrompt } from "../transcript/screenPrompt";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const LEFT = "\u001b[D";
const ESC = "\u001b";

/** How long the screen gets to follow a key before the key is taken for lost. */
const MOVE_MS = 1_500;
const TAKEN_MS = 2_500;
const LOOK_MS = 40;

export interface PromptTerminal {
  write(data: string): void;
  lines(): string[];
  /** False once the process behind it is gone or was replaced. */
  alive(): boolean;
}

/**
 * Answers the menu on a terminal's screen the way a person does: a key, a look at the screen, the next key. Arrows
 * and Enter used to go out in one write and nobody looked whether they were taken. A key can be dropped (Claude Code
 * ignores Enter for an instant after drawing a dialog), and then the card on the page waited for good for a question
 * to go away that had not been answered. Throws "not_taken" when the screen does not follow, so the page can say so.
 */
export async function answerOnScreen(terminal: PromptTerminal, promptId: string, answer: PromptAnswer, waits = { move: MOVE_MS, taken: TAKEN_MS }): Promise<void> {
  const same = () => readScreenPrompt(terminal.lines())?.id === promptId;
  const stops = () => (same() ? readMenuStops(terminal.lines()) : null);
  const until = async (done: () => boolean, ms: number) => {
    for (const start = Date.now(); Date.now() - start < ms; ) {
      if (!terminal.alive()) throw new Error("not_taken");
      if (done()) return true;
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    return done();
  };
  const press = async (keys: string, done: () => boolean, ms: number) => {
    // Pressed once more when nothing came of it, but only while the very same question is still up.
    for (let tries = 0; tries < 2; tries += 1) {
      if (!same()) break;
      terminal.write(keys);
      if (await until(done, ms)) return;
    }
    if (!done()) throw new Error("not_taken");
  };
  const moveTo = async (id: string) => {
    for (let tries = 0; tries < 3; tries += 1) {
      const now = stops();
      const from = now?.findIndex((stop) => stop.selected) ?? -1;
      const to = now?.findIndex((stop) => stop.id === id) ?? -1;
      if (from < 0 || to < 0) throw new Error("not_taken");
      if (from === to) return;
      terminal.write((to > from ? DOWN : UP).repeat(Math.abs(to - from)));
      await until(() => Boolean(stops()?.find((stop) => stop.id === id)?.selected), waits.move);
    }
    if (!stops()?.find((stop) => stop.id === id)?.selected) throw new Error("not_taken");
  };
  const gone = () => !same();
  const stop = (id: string) => stops()?.find((item) => item.id === id);

  const prompt = readScreenPrompt(terminal.lines());
  if (!prompt || prompt.id !== promptId) throw new Error("prompt_changed");
  if (answer.action === "back") return press(LEFT, gone, waits.taken);
  if (answer.action === "cancel") {
    if (!prompt.cancel) throw new Error("no_option");
    if (!prompt.review) return press(ESC, gone, waits.taken);
    await moveTo("2");
    return press("\r", gone, waits.taken);
  }

  const type = async (text: string) => {
    if (!prompt.text) throw new Error("no_option");
    const { id } = prompt.text;
    await moveTo(id);
    // On one line: a line break would be Enter, which sends the answer half written.
    const words = text.replace(/\s*[\r\n]+\s*/g, " ").trim();
    const before = stop(id)?.text;
    const old = readScreenPrompt(terminal.lines())?.text?.value;
    // Already there from before going back: it only has to be ticked still.
    if (old === words) {
      if (stop(id)?.checked === false) await press("\r", () => stop(id)?.checked === true, waits.taken);
      return;
    }
    // Typed earlier and changed since: what is on the row goes first, or the two would run together.
    terminal.write("\u007f".repeat(old ? [...old].length : 0) + words);
    if (!(await until(() => stop(id)?.text !== before, waits.move))) throw new Error("not_taken");
    // The rest of a long answer is still being drawn; Enter in the middle of it would send only the start.
    let seen = "";
    for (let still = 0; still < 4; ) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
      const now = terminal.lines().join("\n");
      still = now === seen ? still + 1 : 0;
      seen = now;
      if (!terminal.alive()) throw new Error("not_taken");
    }
  };

  if (prompt.multi) {
    const wanted = answer.optionIds ?? (answer.optionId ? [answer.optionId] : []);
    if (wanted.some((id) => !prompt.options.some((option) => option.id === id))) throw new Error("no_option");
    for (const option of prompt.options) {
      const on = wanted.includes(option.id);
      if (stop(option.id)?.checked === on) continue;
      await moveTo(option.id);
      await press("\r", () => stop(option.id)?.checked === on, waits.taken);
    }
    // Typing on the row ticks it by itself.
    if (answer.text) await type(answer.text);
    else if (prompt.text && stop(prompt.text.id)?.checked) {
      const { id } = prompt.text;
      await moveTo(id);
      await press("\r", () => stop(id)?.checked === false, waits.taken);
    }
    await moveTo("next");
    return press("\r", gone, waits.taken);
  }
  if (answer.text) {
    await type(answer.text);
    return press("\r", gone, waits.taken);
  }
  if (!prompt.options.some((option) => option.id === answer.optionId)) throw new Error("no_option");
  await moveTo(answer.optionId!);
  return press("\r", gone, waits.taken);
}
