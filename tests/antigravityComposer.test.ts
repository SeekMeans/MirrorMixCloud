import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = readFileSync(fileURLToPath(new URL("../src/process/antigravityComposer.ps1", import.meta.url)), "utf8");
const supervisor = readFileSync(fileURLToPath(new URL("../src/process/supervisor.ts", import.meta.url)), "utf8");
const texts = readFileSync(fileURLToPath(new URL("../client/src/text.ts", import.meta.url)), "utf8");

describe("Antigravity 的输入框", () => {
  it("is looked for as the ComboBox the app names 'Message input'", () => {
    const find = script.slice(script.indexOf("function Find-Prompt"), script.indexOf("function Is-ConversationActive"));
    // UI Automation reports the chat composer as a ComboBox, so searching Edit and Document alone finds nothing.
    expect(find).toContain("ControlType]::ComboBox");
    expect(find).toContain("'Message input'");
  });

  it("never takes a field of a page open in the agent's own browser", () => {
    const find = script.slice(script.indexOf("function Find-Prompt"), script.indexOf("function Is-ConversationActive"));
    expect(find).toMatch(/password[^)]*密码/);
    // Nothing is typed into a box that gave no sign of being the composer: `continue`, rather than a bottom-most guess.
    expect(find).toContain("else { continue }");
    expect(find).not.toContain("$score = $rect.Y + $rect.Height\n");
  });

  it("reads the composer without mistaking its placeholder for a draft", () => {
    const read = script.slice(script.indexOf("function Get-EditorText"), script.indexOf("function Has-Draft"));
    expect(read).toContain("ValuePattern");
    expect(read).toContain("TextPattern");
    expect(read).toContain("Clean-Title ([string]$el.Current.Name)");
  });
});

describe("Antigravity 发送", () => {
  it("matches the Send and Cancel buttons even when the label carries a shortcut", () => {
    expect(script).toContain("$SEND_PATTERNS = @('^Send\\b'");
    expect(script).toContain("'^Cancel\\b'");
  });

  it("answers that nothing was sent while the words are still in the composer", () => {
    const tail = script.slice(script.indexOf("$gone = $false"));
    expect(tail).toContain('Emit $false "unsent"');
    expect(tail).toContain('Log-Send ("sent with " + $tried)');
    // The failed attempt is on record, with the window's own controls, so the next report says why.
    expect(tail).toContain("Dump-WindowSummary $win");
  });

  it("tells the person the message is waiting on the computer", () => {
    expect(supervisor).toContain('if (reason === "unsent") throw new ApiError(502, "antigravity_desktop_unsent");');
    const message = texts.slice(texts.indexOf("antigravity_desktop_unsent"), texts.indexOf("antigravity_desktop_failed"));
    expect(message).toContain("还留在那里");
    expect(message).toContain("still sitting there");
  });

  it("keeps what it typed across restarts, as hashes, so its own leftovers are not taken for the person's", () => {
    expect(script).toContain("antigravity-typed.txt");
    expect(script).toContain("function Hash-Words");
    const remember = script.slice(script.indexOf("function Remember-Typed"), script.indexOf("function Typed-Here"));
    expect(remember).toContain("Hash-Words $words");
    expect(remember).toContain("Set-Content -Path $script:typedFile");
  });
});
