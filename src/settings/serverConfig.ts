import { readFileSync } from "node:fs";

type Mode = "start" | "dev";
export const serverMode: Mode = process.argv.includes("--dev") ? "dev" : "start";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readServerConfig(file: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`[config] ${file} JSON 格式错误 / Invalid JSON`);
  }
  if (!record(raw)) throw new Error(`[config] ${file} 须为 JSON 对象 / Expected a JSON object`);
  return raw;
}

function portNumber(value: unknown, key: string): number {
  const port = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`[config] ${key} 须为 1–65535 的整数 / Expected a port from 1 to 65535`);
  }
  return port;
}

export function serverPorts(config: Record<string, unknown>, mode: Mode, env: NodeJS.ProcessEnv = process.env) {
  const profile = config[mode] === undefined ? {} : config[mode];
  if (!record(profile)) throw new Error(`[config] ${mode} 须为对象 / Expected an object`);
  const { port: configuredPort = mode === "dev" ? 4789 : 3789 } = profile;
  const override = env.AIMISS_PORT !== undefined;
  const port = portNumber(env.AIMISS_PORT ?? configuredPort, override ? "AIMISS_PORT" : `${mode}.port`);
  // A temporary main-port override has always moved the preview listener with it.
  const { previewPort: configuredPreview = port + 1 } = profile;
  const previewPort = portNumber(
    env.AIMISS_PREVIEW_PORT ?? (override ? port + 1 : configuredPreview),
    env.AIMISS_PREVIEW_PORT === undefined ? `${mode}.previewPort` : "AIMISS_PREVIEW_PORT",
  );
  if (port === previewPort) {
    throw new Error(`[config] ${mode}.port 和 ${mode}.previewPort 不能相同 / Main and preview ports must differ (${port})`);
  }
  return { port, previewPort };
}
