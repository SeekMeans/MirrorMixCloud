/**
 * The keys the page may send into a session's own terminal, for a question it cannot show as a menu: the ones a
 * terminal menu is driven with, and the digits that pick a numbered row. Nothing that types text or leaves the tool.
 */
export const TERMINAL_KEYS = {
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  enter: "\r",
  esc: "\u001b",
  space: " ",
  tab: "\t",
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  "7": "7",
  "8": "8",
  "9": "9",
} as const;

export type TerminalKey = keyof typeof TERMINAL_KEYS;

export function isTerminalKey(value: unknown): value is TerminalKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TERMINAL_KEYS, value);
}
