import { spawnSync } from "node:child_process";

/**
 * TextDecoder labels for the OEM code pages whose console text is not ASCII. Code pages missing here (437, 850, …)
 * print cmd's messages in plain ASCII on the systems that use them, which already reads as UTF-8.
 */
const OEM_ENCODINGS: Record<string, string> = {
  "936": "gbk",
  "950": "big5",
  "932": "shift_jis",
  "949": "euc-kr",
  "866": "ibm866",
};

let cachedOem: string | null | undefined;

/**
 * The encoding cmd.exe writes its own messages in when its output goes to a file. `chcp 65001` in the same command
 * line does not change that: cmd settles its message code page when it starts, so "'x' 不是内部或外部命令" still comes
 * out in the OEM code page (GBK on a Chinese Windows) while everything the command itself prints is UTF-8. Read once
 * from the registry; null when there is nothing to fall back to (not Windows, or a code page with ASCII messages).
 */
export function oemEncoding(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "win32") return null;
  if (cachedOem !== undefined) return cachedOem;
  cachedOem = null;
  try {
    const result = spawnSync("reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "OEMCP"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const codePage = /OEMCP\s+REG_SZ\s+(\d+)/.exec(result.stdout ?? "")?.[1];
    if (codePage && OEM_ENCODINGS[codePage]) cachedOem = OEM_ENCODINGS[codePage];
  } catch {
    /* keep null: the log is shown as UTF-8, as before */
  }
  return cachedOem;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Decode a service or task log line by line: UTF-8 where the bytes are valid UTF-8, the OEM code page where they are
 * not. One log mixes both, since cmd's own errors use the OEM code page and the programs it runs print UTF-8 after
 * `chcp 65001`. `partialStart` says the buffer is a tail cut at an arbitrary byte, so a broken UTF-8 character at the
 * very start is dropped instead of turning the whole first line into OEM mojibake.
 */
export function decodeConsoleLog(buffer: Buffer, fallback: string | null = oemEncoding(), partialStart = false): string {
  if (!fallback) return buffer.toString("utf8");
  let start = 0;
  if (partialStart) {
    while (start < buffer.length && start < 3 && (buffer[start] & 0xc0) === 0x80) start++;
  }
  const oem = new TextDecoder(fallback);
  const parts: string[] = [];
  while (start <= buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    const end = newline === -1 ? buffer.length : newline + 1;
    const line = buffer.subarray(start, end);
    try {
      // The last line may still be being written and end inside a character: drop that tail rather than reject it.
      parts.push(newline === -1 ? new TextDecoder("utf-8", { fatal: true }).decode(line, { stream: true }) : utf8.decode(line));
    } catch {
      parts.push(oem.decode(line));
    }
    if (newline === -1) break;
    start = end;
  }
  return parts.join("");
}
