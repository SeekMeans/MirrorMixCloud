import { describe, expect, it, vi } from "vitest";
import { inputBoxEmpty } from "../src/process/autoCompact";
import { createScreenMirror } from "../src/transcript/mirror";
import { readScreenPrompt } from "../src/transcript/screenPrompt";

describe("interactive terminal protocol", () => {
  it("answers cursor position requests so an unattended TUI can finish initializing", async () => {
    const mirror = createScreenMirror();
    const reply = vi.fn();
    mirror.replyWith(reply);
    mirror.write("\u001b[6n");
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith("\u001b[1;1R"));
  });
  it("exposes a blocked startup prompt and clears it after the regular composer returns", async () => {
    const mirror = createScreenMirror();
    mirror.write("Trust this folder?\r\n❯ 1. Yes\r\n  2. No");
    await vi.waitFor(() => expect(mirror.allowsInput()).toBe(false));
    expect(mirror.prompt()).toContain("Trust this folder?");
    mirror.write("\r\n❯ ");
    await vi.waitFor(() => expect(mirror.allowsInput()).toBe(true));
  });
  it("reads the live viewport instead of top scrollback after a resumed session prints long history", async () => {
    const mirror = createScreenMirror(100, 28);
    const history = Array.from({ length: 60 }, (_, i) => `old history line ${i + 1}`).join("\r\n");
    mirror.write(
      `${history}\r\nResume this conversation?\r\n❯ 1. Resume\r\n  2. Start a new conversation\r\nEnter to confirm · Esc to resume`,
    );
    await vi.waitFor(() => expect(mirror.allowsInput()).toBe(false));
    expect(readScreenPrompt(mirror.lines())?.title).toContain("Resume this conversation");
    mirror.write("\u001b[2J\u001b[H──── mmc-1 ─\r\n❯ \r\n────\r\n");
    await vi.waitFor(() => expect(mirror.allowsInput()).toBe(true));
    expect(readScreenPrompt(mirror.lines())).toBeNull();
    expect(inputBoxEmpty(mirror.lines())).toBe(true);
  });
});
