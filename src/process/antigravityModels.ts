import { execFile } from "node:child_process";
import type { AntigravityBins } from "./antigravityAgent";

/** One entry of a tool's model list, as the 切换模型 menu shows it. */
export interface ModelChoice {
  /** What goes on the command line (`gemini-4-neon-high`). */
  id: string;
  /** The tool's own name for it ("Gemini 4 Neon (High)"). */
  label: string;
}

/**
 * `agy models` prints one model per line as "<id>\t<label>", after a "Fetching available models..." notice it
 * writes while it asks the account. Lines without a tab are that notice and anything else it has to say.
 */
export function parseAntigravityModels(raw: string): ModelChoice[] {
  const found: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const [left, ...rest] = line.split("\t");
    const id = left?.trim() ?? "";
    const label = rest.join(" ").trim();
    if (!id || !label || /\s/.test(id) || id.startsWith("-")) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ id, label });
  }
  return found;
}

export interface AntigravityModelReader {
  /** The list, read from `agy models` at most once every `ttlMs`. Empty when the CLI is absent or said nothing. */
  list(): Promise<ModelChoice[]>;
}

/**
 * Reads `agy models` when the page asks for the list, and keeps the answer: it goes out to the account over the
 * network, which takes a second or two, and the list changes about as often as the CLI is updated. A failed read is
 * not cached, so the next open tries again.
 */
export function createAntigravityModelReader(options: {
  getBins: () => AntigravityBins | null;
  ttlMs?: number;
  run?: (bins: AntigravityBins) => Promise<string>;
}): AntigravityModelReader {
  const ttl = options.ttlMs ?? 10 * 60_000;
  let cached: { at: number; models: ModelChoice[] } | null = null;
  let reading: Promise<ModelChoice[]> | null = null;
  const run =
    options.run ??
    ((bins: AntigravityBins) =>
      new Promise<string>((resolve, reject) => {
        execFile(
          bins.exe,
          [...(bins.args ?? []), "models"],
          { encoding: "utf8", timeout: 25_000, maxBuffer: 1024 * 1024, windowsHide: true },
          (error, stdout) => (error && !stdout ? reject(error) : resolve(stdout)),
        );
      }));
  return {
    async list() {
      if (cached && Date.now() - cached.at < ttl) return cached.models;
      // One read at a time: opening several sessions at once would otherwise each spawn their own `agy`.
      if (reading) return reading;
      const bins = options.getBins();
      if (!bins) return [];
      reading = run(bins)
        .then((output) => {
          const models = parseAntigravityModels(output);
          if (models.length) cached = { at: Date.now(), models };
          return models;
        })
        .catch(() => [] as ModelChoice[])
        .finally(() => {
          reading = null;
        });
      return reading;
    },
  };
}
