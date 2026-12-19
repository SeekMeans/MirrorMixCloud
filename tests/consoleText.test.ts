import { describe, expect, it } from "vitest";
import { decodeConsoleLog, oemEncoding } from "../src/process/consoleText";

// cmd.exe's "'reeye.cmd' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n" as it writes it on a Chinese
// Windows (GBK), copied from a real 服务管理 log.
const gbkError = Buffer.from(
  "277265657965 2e636d6427 20b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1eea3acd2b2b2bbcac7bfc9d4cbd0d0b5c4b3ccd0f20d0a bbf2c5fab4a6c0edcec4bcfea1a30d0a"
    .replace(/ /g, ""),
  "hex",
);

describe("decodeConsoleLog", () => {
  it("reads UTF-8 lines as UTF-8 and cmd's own OEM lines in the fallback code page", () => {
    const log = Buffer.concat([
      Buffer.from("── 2026-12-16T06:17:36.685Z  reeye.cmd restart\n[INFO] 正在重启 Flask + Celery...\n", "utf8"),
      gbkError,
    ]);
    expect(decodeConsoleLog(log, "gbk")).toBe(
      "── 2026-12-16T06:17:36.685Z  reeye.cmd restart\n[INFO] 正在重启 Flask + Celery...\n" +
        "'reeye.cmd' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
    );
  });

  it("drops a UTF-8 character cut at either end of a tail instead of decoding the line as OEM", () => {
    const whole = Buffer.from("正在启动\n已停止", "utf8");
    const cut = whole.subarray(1, whole.length - 1);
    expect(decodeConsoleLog(cut, "gbk", true)).toBe("在启动\n已停");
  });

  it("keeps plain UTF-8 decoding without a fallback code page", () => {
    expect(decodeConsoleLog(Buffer.from("ok 中文\n", "utf8"), null)).toBe("ok 中文\n");
    expect(oemEncoding("darwin")).toBeNull();
  });
});
