import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Secrets at rest (SSH passwords, private keys, the tunnel's connection token): sealed with Windows DPAPI, so only
 * this Windows account on this machine can read them back. On macOS they are encrypted (AES-256-GCM) with a key kept
 * in the login Keychain, which plays the same part: only this Mac account can read it. Elsewhere (Linux, or a Mac
 * whose Keychain cannot be reached) they are only base64-wrapped, as before.
 */
export interface SecretBox {
  seal(secret: string): string;
  unseal(sealed: string): string;
}

function runPowerShell(script: string, input: string): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, MIRRORMIX_SECRET: input },
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

/** Prefix of a value sealed with the macOS Keychain key, so older base64-only values are still told apart and read. */
const KEYCHAIN_PREFIX = "mmk1:";
const KEYCHAIN_SERVICE = "MirrorMixCloud secrets";
const KEYCHAIN_ACCOUNT = "mirrormixcloud";

let keychainKey: Buffer | null | undefined;

/**
 * The 32-byte key in the login Keychain, made on first use. It goes in through `security -i` on stdin rather than as
 * an argument, because any process on a Mac can read another's command line. Null when the Keychain cannot be used.
 */
export function macKeychainKey(security: (args: string[], input?: string) => string = runSecurity): Buffer | null {
  if (keychainKey !== undefined) return keychainKey;
  try {
    const found = security(["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", KEYCHAIN_SERVICE, "-w"]).trim();
    const key = Buffer.from(found, "base64");
    if (key.length === 32) return (keychainKey = key);
  } catch {
    /* not made yet */
  }
  try {
    const key = randomBytes(32);
    security(["-i"], `add-generic-password -U -a ${KEYCHAIN_ACCOUNT} -s "${KEYCHAIN_SERVICE}" -w ${key.toString("base64")}\n`);
    const back = Buffer.from(security(["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", KEYCHAIN_SERVICE, "-w"]).trim(), "base64");
    keychainKey = back.length === 32 ? back : null;
  } catch {
    keychainKey = null;
  }
  return keychainKey;
}

function runSecurity(args: string[], input?: string): string {
  return execFileSync("/usr/bin/security", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], timeout: 15_000 });
}

/** AES-256-GCM with `key`: prefix, then base64 of iv (12) + tag (16) + ciphertext. */
export function keySeal(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return KEYCHAIN_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function keyUnseal(sealed: string, key: Buffer): string {
  const raw = Buffer.from(sealed.slice(KEYCHAIN_PREFIX.length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** Sealing outside Windows: the Keychain key on a Mac, base64 when there is none. */
export function posixSeal(secret: string, key: Buffer | null = process.platform === "darwin" ? macKeychainKey() : null): string {
  return key ? keySeal(secret, key) : Buffer.from(secret, "utf8").toString("base64");
}

/** Opens both kinds: a Keychain-sealed value, and a base64 one saved before the Keychain was used (or without it). */
export function posixUnseal(sealed: string, key: () => Buffer | null = () => (process.platform === "darwin" ? macKeychainKey() : null)): string {
  if (!sealed.startsWith(KEYCHAIN_PREFIX)) return Buffer.from(sealed, "base64").toString("utf8");
  const found = key();
  if (!found) throw new Error("这台电脑的钥匙串里没有 MirrorMixCloud 的密钥，保存的密码无法读取。重新填一次。");
  return keyUnseal(sealed, found);
}

export function dpapiSeal(secret: string): string {
  if (process.platform !== "win32") return posixSeal(secret);
  return runPowerShell(
    "Add-Type -AssemblyName System.Security; $b=[Text.Encoding]::UTF8.GetBytes($env:MIRRORMIX_SECRET); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))",
    secret,
  );
}

export function dpapiUnseal(sealed: string): string {
  if (process.platform !== "win32") return posixUnseal(sealed);
  // The bytes come back as base64: PowerShell would print text in the console's code page and mangle anything non-ASCII.
  const bytes = runPowerShell(
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:MIRRORMIX_SECRET); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))",
    sealed,
  );
  return Buffer.from(bytes, "base64").toString("utf8");
}

/** DPAPI with an in-memory cache of what was already opened, since each call starts PowerShell. */
export function dpapiBox(): SecretBox {
  const opened = new Map<string, string>();
  return {
    seal(secret) {
      const sealed = dpapiSeal(secret);
      opened.set(sealed, secret);
      return sealed;
    },
    unseal(sealed) {
      const known = opened.get(sealed);
      if (known != null) return known;
      const secret = dpapiUnseal(sealed);
      opened.set(sealed, secret);
      return secret;
    },
  };
}

/** For tests: reversible, and plainly not a real protection. */
export function plainBox(): SecretBox {
  return {
    seal: (secret) => `plain:${Buffer.from(secret, "utf8").toString("base64")}`,
    unseal: (sealed) => Buffer.from(sealed.replace(/^plain:/, ""), "base64").toString("utf8"),
  };
}
