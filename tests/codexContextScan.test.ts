import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as catalog from "../src/catalog/readCatalog";
import { createSupervisor } from "../src/process/supervisor";

vi.mock("../src/catalog/readCatalog", async (original) => {
  const actual = await original<typeof import("../src/catalog/readCatalog")>();
  return { ...actual, indexSessions: vi.fn(actual.indexSessions) };
});

it("does not scan every session again each time an open page asks for a new Codex session", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "codex-scan-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions);
  writeFileSync(path.join(sessions, "existing.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "existing", cwd: root } }));
  let output!: (data: string) => void;
  const supervisor = createSupervisor({
    roots: { claudeProjectsDir: "", claudeDataDir: "", codexSessionsDir: sessions },
    bins: { claudeExe: "", nodeExe: "", codexJs: "", codexExe: "codex.exe" },
    listProcesses: () => [], pollMs: 10,
    spawn: () => ({ pid: 77, write() {}, resize() {}, kill() {}, onData: (cb) => { output = cb; }, onExit() {} }),
  });
  try {
    const creating = supervisor.create("codex", root);
    output("› Ask Codex to do anything");
    const { id } = await creating;
    supervisor.getSession("codex", id);
    const scan = vi.mocked(catalog.indexSessions);
    scan.mockClear();
    for (let asked = 0; asked < 25; asked += 1) supervisor.getSession("codex", id);
    expect(scan.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    supervisor.dispose();
  }
});
