import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { posixSeal, posixUnseal } from "../settings/secrets";
import { readServerConfig } from "../settings/serverConfig";
import type { WechatAccount, WechatBinding } from "../shared/types";

/**
 * Reaching this desk from outside: MirrorMixCloud runs frpc, which keeps a tunnel open to the frps on your server.
 * Your server's nginx answers https://<subdomain>.<domain> and hands the traffic to frps, which passes it down
 * the tunnel to 127.0.0.1 here. Several PCs can share one server, each under its own subdomain.
 */
export interface RemoteConfig {
  enabled: boolean;
  /** This PC's name under the server's domain. */
  subdomain: string;
  /**
   * 指定域名, set on the page under 外网访问 in place of the shared address service: a domain of OneMgr's, no port
   * (2026-12-24 外网申请装到每台执行机). A new application asks it which forwarding server to go to (`assign`, on a
   * 负载服务器); an entry without that is taken to be a forwarding server itself, applied to at api.<domain>. The
   * address is then <subdomain>.<that forwarding server's suffix>, as its DNSMgr says. Absent only for the shared
   * address service, which is left for a config without `lbDomain` (the page offers 负载 and 直连 alone, 2026-12-24).
   * Always the domain of the mode in use: `lbDomain` (or the config's) under 负载, `directDomain` under 直连.
   */
  customDomain?: string;
  /**
   * 负载 (absent): ask the 负载服务器 at the entry which forwarding server to apply at. 直连 ("direct"): the entry is
   * a forwarding server's suffix and the application goes straight to api.<suffix>, the balancer never asked.
   */
  entryMode?: EntryMode;
  /** The 负载域名 typed on the page, when it is not the config's `lbDomain`. */
  lbDomain?: string;
  /** The forwarding server's suffix for 直连, kept while 负载 is in use so switching back needs no retyping. */
  directDomain?: string;
}

export type EntryMode = "lb" | "direct";

/** The server every PC shares. Read from mirrormix.config.json, not set from the page. */
export interface RemoteServer {
  /** frps address: the server's public IP or name. */
  server: string;
  /** frps bindPort. With `protocol` kcp or quic, the frps kcpBindPort / quicBindPort instead (a UDP port). */
  serverPort: number;
  /**
   * How frpc talks to frps (frpc `transport.protocol`). Left out, frpc uses TCP. kcp and quic run over UDP and hold up
   * far better on a lossy link, such as a PC abroad reaching a server in China; frps must listen for the same one.
   */
  protocol?: RemoteProtocol;
  /** The domain the server answers under (frps subDomainHost). Each PC is <subdomain>.<domain> on port 443. */
  domain: string;
  /** The HTTPS ingress routes per-target preview aliases to the existing preview tunnel. */
  previewTargetHosts?: boolean;
  /** DNSMgr: where this PC applies for its address, learns when it is approved and fetches its connection token. */
  api: string;
  /**
   * OneMgr's 负载域名, the 负载 mode's entry unless the page names another. With it the shared address service is
   * not offered (the page has 负载 and 直连 only); without it, as in older configs and the tests, it still is.
   */
  lbDomain?: string;
}

export type RemoteProtocol = "tcp" | "kcp" | "quic";
const PROTOCOLS: readonly RemoteProtocol[] = ["tcp", "kcp", "quic"];

/** Where an application for an address stands, as DNSMgr last said. */
export type ApplicationStatus = "pending" | "ready" | "rejected";

/** One application this PC sent for a subdomain. Kept on this PC as its 申请记录. */
export interface RemoteApplication {
  slug: string;
  status: ApplicationStatus;
  /** Why it was turned down. */
  message: string;
  /** When it was sent (ms since 1970). */
  submittedAt: number;
  /** When DNSMgr was last asked (ms since 1970). */
  checkedAt?: number;
  /** This PC is bound to this address now. */
  current?: boolean;
  /** Approved, and the connection token came with it: the record shows it (through the eye button) to keep safe. */
  hasToken?: boolean;
  /** Approved, but binding it to this PC did not work (another PC is connected to it, for one). */
  bindError?: string;
  /** Applied for one of 用户管理's users: never bound as this PC's own address, connected alongside it instead. */
  forUser?: boolean;
  /**
   * The domain (指定域名 entry) it was applied for under. Each has its own DNSMgr, so the same subdomain under two
   * of them is two applications. Absent in older saves: the default.
   */
  domain?: string;
  /** Under an entry: the forwarding server's DNSMgr this application lives on (`node.api`); a review may move it. */
  api?: string;
  /** Under an entry: that forwarding server's suffix, with `:port` when not 443. An approved address is under it. */
  site?: string;
  /** Under an entry: that forwarding server's frps, as `assign` named it or, once approved, as its DNSMgr says. */
  server?: { server: string; serverPort: number };
}

/** A 用户管理 user's address: how its application stands, and its own frpc. */
export interface UserAddress {
  url: string;
  application: ApplicationStatus | "none";
  /** Why the application was turned down. */
  message: string;
  state: RemoteState;
  /** Why it is not connected. */
  stateMessage: string;
}

/** A record as kept on disk: the key this PC applied with and the token it got, both encrypted. Never sent to the page. */
interface StoredApplication extends RemoteApplication {
  /** Generated here when applying; DNSMgr keeps only its hash and hands the token to whoever shows it once approved. */
  sealedKey?: string;
  sealedToken?: string;
}

/** This PC's address: bound with its subdomain and connection token. */
export interface RemoteBinding {
  /** Bound: a token is saved and DNSMgr has not said it stopped working. */
  bound: boolean;
  slug: string;
  /** A WeChat account has scanned this PC's code; it opens this PC straight from the mini program. */
  wechat: boolean;
  /**
   * The server this PC's address is on can bind a WeChat account, so the page offers it. Under an entry only when the
   * forwarding server says so (OneMgr puts its WeChat plugin there once the mini program's keys are set).
   */
  wechatAvailable: boolean;
  /** Every WeChat account bound to this address, the first bound first. `nickname` and `boundAt` are the last one's. */
  wechats: WechatAccount[];
  nickname: string;
  /** When the last WeChat account was bound (s since 1970). */
  boundAt?: number;
  /** DNSMgr could not be reached, turned the last request down, or said the token no longer works. */
  error?: string;
  /**
   * This PC was bound before, but that binding does not hold here any more: the domain was changed since, or the token
   * stopped working. The page says 需要重新绑定 rather than 没有连上.
   */
  rebind?: boolean;
}

/** The mini program code shown for 绑定微信. `image` is a PNG/JPEG as base64, empty when DNSMgr could not make one. */
export interface BindCode {
  image: string;
  ticket: string;
  /** What the code carries: the ticket, with the forwarding server's domain when the mini program has to ask that one. */
  scene?: string;
  expiresIn: number;
  imageError?: string;
}

/**
 * `unbound`: switched on, but there is no binding that holds for the domain in use (none yet, the domain was changed
 * on the page, or DNSMgr dropped the token). Nothing is connecting, so the page asks to bind instead of showing a
 * failed connection.
 */
export type RemoteState = "off" | "starting" | "connected" | "error" | "unbound";

export interface RemoteStatus {
  state: RemoteState;
  /** Why it is not connected, in plain words. */
  message: string;
  /** The address to open from outside, once a domain and subdomain are set. */
  url: string;
  /** When MirrorMixCloud tries again on its own (ms since 1970), while it is not connected and a retry is waiting. */
  retryAt?: number;
}

export interface RemoteView extends RemoteConfig, RemoteServer {
  /** The domain from mirrormix.config.json, which `domain` is unless `customDomain` is set. */
  defaultDomain: string;
  /** The config's 负载域名, which the page offers to go back to. Absent when the config has none (shared service). */
  defaultLbDomain?: string;
  /** Where the server settings come from, for the page to point at. */
  configFile: string;
  /** A connection token is saved. It is only sent to the page when asked for (the eye button). */
  hasToken: boolean;
  /** An access password is set: what someone coming in through the public address signs in with. */
  hasAccessPassword: boolean;
  status: RemoteStatus;
  /** The address this PC is bound to. */
  binding: RemoteBinding;
  /** Applications sent from this PC, newest first. */
  applications: RemoteApplication[];
}

/** What the page may send. The token is only written when a new one is given. */
export interface RemoteUpdate extends Partial<RemoteConfig> {
  token?: string;
  /** A new access password. Only written when one is given. */
  accessPassword?: string;
}

/** A bound WeChat account as kept on disk: which picture it has, not the picture. */
interface StoredAccount extends WechatAccount {
  avatarHash?: string;
}

export interface WechatAvatar {
  type: string;
  data: Buffer;
}

/** OneMgr's id for a WeChat account, the hash it names a picture by, and the picture as it sends it. */
const WECHAT_ID = /^u_[0-9a-f]{1,32}$/;
const AVATAR_HASH = /^[0-9a-f]{8,64}$/;
const AVATAR_DATA = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/;
/** OneMgr gives this many pictures in one answer. */
const AVATARS_ONCE = 10;

interface Stored extends RemoteConfig {
  /** The token, encrypted for this Windows account. */
  sealedToken: string;
  /** The access password as "scrypt:<salt>:<hash>"; the password itself is never kept. */
  accessHash?: string;
  /** The WeChat accounts bound to the address, as DNSMgr last said. Saved before there could be several: no `accounts`. */
  wechat?: { bound: boolean; nickname: string; boundAt?: number; accounts?: StoredAccount[]; available?: boolean };
  /** DNSMgr said the saved token no longer works (reset, bound by another PC, or the address taken back). */
  tokenDead?: string;
  /** Applications sent from this PC. */
  applications?: StoredApplication[];
  /** The frps this address was assigned to, when DNSMgr says one; otherwise the server from mirrormix.config.json. */
  assigned?: { server: string; serverPort: number };
  /**
   * The domain `subdomain` and `sealedToken` were bound under. The pair only works there: after the domain is changed
   * on the page it would only be refused, so the binding counts only while this is the domain in use.
   */
  boundDomain?: string;
  /**
   * Bindings made under other domains, by domain, kept when the domain is changed so that changing back binds again
   * by itself. Never sent to the page.
   */
  domainBindings?: Record<string, {
    subdomain: string;
    sealedToken: string;
    assigned?: { server: string; serverPort: number };
    boundApi?: string;
    site?: string;
  }>;
  /** Under an entry: the forwarding server's DNSMgr the binding is checked with. */
  boundApi?: string;
  /** Under an entry: the bound address's suffix (with `:port` when not 443), from the `url` its DNSMgr gave. */
  site?: string;
}

/** What DNSMgr answered: HTTP status and the JSON body ({} when there was none). */
export interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Routes that can be asked twice with the same outcome, so a request that got no answer is sent again before anything
 * is reported. A home connection loses one connection in fifty or so (the SYN goes unanswered while the server is
 * fine), and one of those used to show 连不上 until the next poll two minutes later. 申请 and 解绑 are left out.
 */
const REPEATABLE = /\/api\/site\/(?:status|apply-status|bind|bind-code|assign|locate)$/;
/** How long the first try of those waits. A healthy answer takes well under this, even from a server abroad. */
const FIRST_TRY_MS = 6_000;

async function postJson(url: string, body: unknown, timeoutMs = 10_000): Promise<ApiResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let parsed: unknown = {};
  try {
    parsed = await response.json();
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {} };
}

export const ACCESS_PASSWORD_MIN = 6;
const ACCESS_PASSWORD_MAX = 256;

export function hashAccessPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString("base64")}:${scryptSync(password, salt, 32).toString("base64")}`;
}

export function accessPasswordMatches(hash: string | undefined, password: string): boolean {
  const [kind, salt, expected] = (hash ?? "").split(":");
  if (kind !== "scrypt" || !salt || !expected || !password || password.length > ACCESS_PASSWORD_MAX) return false;
  const want = Buffer.from(expected, "base64");
  const got = scryptSync(password, Buffer.from(salt, "base64"), want.length);
  return want.length > 0 && timingSafeEqual(want, got);
}

/**
 * The frpc binary MirrorMixCloud ships for a platform, relative to the install root. All of them are the same frp
 * release (0.61.0) taken from github.com/fatedier/frp: Windows keeps its long-standing `frpc.exe`, and macOS has one
 * per CPU (`frpc-darwin-arm64` for Apple silicon, `frpc-darwin-amd64` for Intel). Anything else gets a name that is not
 * shipped, so the page says frpc is missing instead of trying to run a binary built for another system.
 */
export function bundledFrpcFile(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  if (platform === "win32") return "frpc.exe";
  const cpu = arch === "x64" ? "amd64" : arch;
  return `frpc-${platform}-${cpu}`;
}

export interface FrpcProcess {
  onLine(callback: (line: string) => void): void;
  onExit(callback: (code: number | null) => void): void;
  kill(): void;
}

export interface TunnelDeps {
  /** Folder for remote.json and frpc's short-lived config. */
  dir: string;
  /** The port MirrorMixCloud listens on here. */
  localPort: number;
  /** MirrorMixCloud's preview listener, published on <subdomain>-preview when given. */
  previewPort?: number;
  /** The shared server. Defaults to DEFAULT_SERVER. */
  server?: RemoteServer;
  /** Shown on the page as where the server settings live. */
  configFile?: string;
  /** The frpc shipped with MirrorMixCloud for this platform (see `bundledFrpcFile`), launched for this tunnel. */
  bundledFrpc?: string;
  spawn?: (file: string, args: string[], env: Record<string, string>) => FrpcProcess;
  seal?: (secret: string) => string;
  unseal?: (sealed: string) => string;
  /** Waits before starting frpc again after it stopped. */
  retryMs?: (attempt: number) => number;
  /** Talks to DNSMgr. Defaults to fetch. Throws when nothing answered within `timeoutMs`. */
  post?: (url: string, body: unknown, timeoutMs?: number) => Promise<ApiResponse>;
  /** How long to wait before asking DNSMgr again: "pending" while an application is under review, "ready" while bound. 0 or less: not on its own. */
  pollMs?: (status: ApplicationStatus) => number;
}

export class RemoteError extends Error {
  /** `message` is DNSMgr's own words, when it gave some. */
  constructor(
    public code: string,
    message = "",
  ) {
    super(message || code);
  }
}

// No shared domain or address service: addresses come from the 负载 / 直连 entry and the forwarding server it leads to.
export const DEFAULT_SERVER: RemoteServer = { server: "seekmeans.cn", serverPort: 5000, domain: "", api: "" };
/** The 负载域名 a config gets when it names none: mirrormix.config.json always offers 负载 / 直连 (2026-12-24). */
export const DEFAULT_LB_DOMAIN = "one.seekmeans.cn";
const API = /^https?:\/\/[a-z0-9.\-:[\]]{1,253}$/i;
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST = /^[a-z0-9.\-:[\]]{1,253}$/i;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * 指定域名 as typed: a host name only, no port (owner's decision, 2026-12-24). The 负载服务器 answers on its own
 * 负载端口 (`RemoteServer.lbPort`, 5445), not on 443, which stays with the server's other sites; ports the
 * forwarding servers use come back from them (`node.api`, `url`). Lower case, a scheme, a trailing slash and stray
 * dots trimmed. Null when it is not a host name, a port included.
 */
export function cleanEntry(value: string): string | null {
  const host = String(value ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "").replace(/^\.+|\.+$/g, "");
  return DOMAIN.test(host) ? host : null;
}

/** An https address of a DNSMgr as OneMgr hands it out (`node.api`, or `api` after a move): no path, query or user. */
function cleanApi(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !DOMAIN.test(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Reads the "remote" part of mirrormix.config.json. Anything missing or malformed falls back
 * to DEFAULT_SERVER, and what was wrong is returned so startup can say so.
 */
export function loadRemoteServer(source: string | Record<string, unknown>): { server: RemoteServer; problems: string[] } {
  const server: RemoteServer = { ...DEFAULT_SERVER, lbDomain: DEFAULT_LB_DOMAIN };
  const problems: string[] = [];
  let raw: Record<string, unknown>;
  try {
    raw = typeof source === "string" ? readServerConfig(source) : source;
  } catch (error) {
    problems.push(String(error));
    return { server, problems };
  }
  const remote = (raw.remote as Record<string, unknown> | undefined) ?? {};
  if (remote.server !== undefined) {
    const value = String(remote.server).trim();
    if (value && HOST.test(value)) server.server = value;
    else problems.push(`remote.server "${value}" is not a host name or IP.`);
  }
  if (remote.serverPort !== undefined) {
    const value = Number(remote.serverPort);
    if (Number.isInteger(value) && value >= 1 && value <= 65535) server.serverPort = value;
    else problems.push(`remote.serverPort ${String(remote.serverPort)} is not a port.`);
  }
  if (remote.protocol !== undefined) {
    const value = String(remote.protocol).trim().toLowerCase() as RemoteProtocol;
    if (PROTOCOLS.includes(value)) server.protocol = value;
    else problems.push(`remote.protocol "${String(remote.protocol)}" is not one of ${PROTOCOLS.join(", ")}.`);
  }
  if (remote.domain !== undefined) {
    const value = String(remote.domain).trim().toLowerCase();
    if (DOMAIN.test(value)) server.domain = value;
    else problems.push(`remote.domain "${value}" is not a domain.`);
  }
  if (remote.previewTargetHosts !== undefined) {
    if (typeof remote.previewTargetHosts === "boolean") server.previewTargetHosts = remote.previewTargetHosts;
    else problems.push("remote.previewTargetHosts must be true or false.");
  }
  if (remote.lbDomain !== undefined) {
    const value = cleanEntry(String(remote.lbDomain));
    if (value) server.lbDomain = value;
    else problems.push(`remote.lbDomain "${String(remote.lbDomain)}" is not a domain (no port).`);
  }
  if (remote.api !== undefined) {
    const value = String(remote.api).trim().replace(/\/+$/, "");
    if (API.test(value)) server.api = value;
    else problems.push(`remote.api "${value}" is not an http(s) address like https://dns.seekmeans.cn.`);
  }
  return { server, problems };
}

/** This computer's name as a subdomain: lower case, anything else turned into dashes. */
export function defaultSubdomain(hostname = os.hostname()): string {
  const cleaned = hostname
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return cleaned || "pc";
}

function defaults(): RemoteConfig {
  return { enabled: false, subdomain: defaultSubdomain() };
}

export function publicUrl(subdomain: string, domain: string): string {
  return subdomain && domain ? `https://${subdomain}.${domain}` : "";
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** The subdomain local web pages are shown on, next to MirrorMixCloud's own. Null when the name would be too long. */
export function previewSubdomain(subdomain: string): string | null {
  const name = `${subdomain}-preview`;
  return subdomain && name.length <= 63 ? name : null;
}

export function remotePreviewSubdomain(slug: string, targetLabel: string): string | null {
  if (!SUBDOMAIN.test(slug) || !/^(?:p\d{1,5}|f[a-f0-9]{12})$/.test(targetLabel)) return null;
  const name = `${slug}-preview-${targetLabel}`;
  return name.length <= 63 ? name : null;
}

/**
 * The frpc config, token included. Each PC logs in as its own frp user: the user is the subdomain
 * and the token is the one DNSMgr issued when the address this PC applied for was approved.
 * The server's auth plugin checks the pair and only lets this user register <subdomain> and
 * <subdomain>-preview. frpc 0.61 sent a wrong token when it was given as an {{ .Envs.X }} template,
 * so the token is written in plain; the file only lives until frpc has read it.
 */
export function frpcConfig(config: RemoteConfig & Omit<RemoteServer, "api">, localPort: number, token: string, previewPort?: number): string {
  const preview = previewPort ? previewSubdomain(config.subdomain) : null;
  // A proxy is always a subdomain, which the frps puts under its own suffix (subDomainHost). OneMgr's frps 鉴权 turns
  // customDomains down ("custom domains not granted to this user"), forwarding servers under an entry included.
  const host = (name: string) => `subdomain = ${tomlString(name)}`;
  return [
    `serverAddr = ${tomlString(config.server)}`,
    `serverPort = ${config.serverPort}`,
    // Only when asked for: without the line frpc keeps its own default (TCP), as every config written before had it.
    ...(config.protocol && config.protocol !== "tcp" ? [`transport.protocol = ${tomlString(config.protocol)}`] : []),
    `user = ${tomlString(config.subdomain)}`,
    `metadatas.token = ${tomlString(token)}`,
    // Keep trying when the server is unreachable instead of quitting on the first failure.
    `loginFailExit = false`,
    // With connection multiplexing (the default) frpc sends no heartbeat, so the server never asks again whether this
    // address is still granted: a revoked one stayed connected. With it, a revoke ends the connection within 30 s.
    `transport.heartbeatInterval = 30`,
    `transport.heartbeatTimeout = 90`,
    `log.to = "console"`,
    `log.level = "info"`,
    `log.disablePrintColor = true`,
    ``,
    `[[proxies]]`,
    `name = ${tomlString(`mirrormix-${config.subdomain}`)}`,
    `type = "http"`,
    `localIP = "127.0.0.1"`,
    `localPort = ${localPort}`,
    host(config.subdomain),
    ``,
    // Pages running on this PC (a dev server), relayed by MirrorMixCloud's preview listener at the root of their own address.
    ...(preview
      ? [
          `[[proxies]]`,
          `name = ${tomlString(`mirrormix-${preview}`)}`,
          `type = "http"`,
          `localIP = "127.0.0.1"`,
          `localPort = ${previewPort}`,
          host(preview),
          ``,
        ]
      : []),
  ].join("\n");
}

/**
 * The frpc line is about the proxy called `name`. frpc logs a proxy as frps names it, and frps puts the frp user in
 * front when the client logs in as one (`user = "alice"` → `[alice.mirrormix-alice-preview] start proxy success`),
 * so a user's tunnel never printed the bare name and its preview stayed "not ready" for good.
 */
export function aboutProxy(line: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\[(?:[^\\]\\s.]+\\.)?${escaped}\\]`).test(line);
}

/** Turns one line of frpc output into a change of state, when it says something that matters. */
export function readFrpcLine(line: string): { state: RemoteState; message: string } | null {
  const text = line.trim();
  if (!text) return null;
  // A request can arrive before the local HTTP listener starts, even though frps registered the proxy.
  if (/connect to local service\s+\[/i.test(text)) return null;
  if (/start proxy success/i.test(text)) return { state: "connected", message: "" };
  if (/not granted/i.test(text)) {
    return { state: "error", message: "这个子域名没有分配给这台电脑的连接口令，正在向服务器重新取口令。" };
  }
  if (/token|authorization/i.test(text) && /(fail|invalid|mismatch|error)/i.test(text)) {
    return { state: "error", message: "服务器拒绝了连接口令，可能被管理员重置或收回了。正在向服务器重新取口令。" };
  }
  // frps still has this proxy from another connection: another computer using the same subdomain, or an old link
  // the server has not noticed is gone. frpc keeps trying, so it connects by itself once that one is released.
  if (/proxy \[[^\]]*\] already exists/i.test(text)) {
    return {
      state: "error",
      message: "这个子域名正被另一条连接占用：可能是另一台电脑上的 MirrorMixCloud 也用了这个子域名，也可能是服务器上还挂着一条没断开的旧连接。关掉另一台电脑的外网访问，或者等几分钟，这里会自动连上；一直不行就重启服务器上的 frps。",
    };
  }
  if (/subdomain/i.test(text) && /(used|exist|conflict)/i.test(text)) {
    return { state: "error", message: "这个子域名已经被另一台电脑占用。换一个子域名。" };
  }
  if (/subdomain/i.test(text) && /(not support|subDomainHost|invalid)/i.test(text)) {
    return { state: "error", message: "服务器没有开启子域名转发。检查 frps.toml 里的 subDomainHost 和 vhostHTTPPort。" };
  }
  if (/(connection refused|i\/o timeout|no such host|connect: |dial tcp)/i.test(text)) {
    return { state: "error", message: "连不上服务器。检查服务器地址、端口，以及服务器的安全组是否放行了这个端口。" };
  }
  if (/login to (the )?server success/i.test(text)) return { state: "starting", message: "" };
  if (/start proxy error|login to (the )?server fail/i.test(text)) {
    return { state: "error", message: text.replace(/^.*?\]\s*/, "").slice(0, 200) };
  }
  return null;
}

/** DPAPI: the token can only be read back by this Windows account on this machine. */
function runPowerShell(script: string, input: string): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, MIRRORMIX_SECRET: input },
  }).trim();
}

function dpapiSeal(secret: string): string {
  if (process.platform !== "win32") return posixSeal(secret);
  return runPowerShell(
    "Add-Type -AssemblyName System.Security; $b=[Text.Encoding]::UTF8.GetBytes($env:MIRRORMIX_SECRET); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))",
    secret,
  );
}

function dpapiUnseal(sealed: string): string {
  // macOS: the login Keychain's key (see settings/secrets), reading older base64-only tokens too.
  if (process.platform !== "win32") return posixUnseal(sealed);
  // The bytes come back as base64: PowerShell would print text in the console's code page and mangle anything non-ASCII.
  const bytes = runPowerShell(
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:MIRRORMIX_SECRET); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))",
    sealed,
  );
  return Buffer.from(bytes, "base64").toString("utf8");
}

function realSpawn(file: string, args: string[], env: Record<string, string>): FrpcProcess {
  const child = spawnProcess(file, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const listeners: Array<(line: string) => void> = [];
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => listeners.forEach((listener) => listener(line)));
  }
  return {
    onLine: (callback) => void listeners.push(callback),
    onExit: (callback) => {
      child.on("exit", (code) => callback(code));
      child.on("error", () => callback(-1));
    },
    kill: () => {
      child.kill();
    },
  };
}

export interface Tunnel {
  view(): RemoteView;
  update(change: RemoteUpdate): RemoteView;
  /** Connects again at once, without waiting for the next automatic try. */
  retryNow(): RemoteView;
  /** The public address this PC answers under while the tunnel is on, so the page served there is let in. */
  origin(): string | null;
  /** Where local pages are shown through the tunnel, while it is on. */
  previewOrigin(slug?: string, targetLabel?: string): string | null;
  /** The saved connection token in plain text, or null when none is saved or it cannot be read.
   * With a subdomain: the token kept in that application record. */
  token(slug?: string): string | null;
  /** Whether an access password is set. */
  hasAccessPassword(): boolean;
  /** Whether this is the access password. False while none is set. */
  checkAccess(password: string): boolean;
  /**
   * Applies to DNSMgr for <subdomain>.<domain>; the subdomain is the one key. The application shows in this PC's records.
   * `forUser`: the address is a 用户管理 user's, connected next to this PC's own once approved, never bound in its place.
   */
  apply(subdomain: string, options?: { forUser?: boolean }): Promise<RemoteView>;
  /** Removes a local PC application record. The PC's binding is stored separately. */
  deleteApplication(subdomain: string): Promise<RemoteView>;
  /**
   * 解绑: this PC lets go of its address. frpc stops and the saved token is forgotten; the subdomain stays filled in and
   * the application records keep their tokens, so binding again is the same form as the first time.
   */
  unbind(): Promise<RemoteView>;
  /** The users whose approved addresses are connected too, each by an frpc of its own, while remote access is on. */
  setUsers?(slugs: string[]): void;
  /** 用户管理's 刷新: asks how the users' addresses stand now, and tries the ones not connected again at once. */
  refreshUsers?(): Promise<void>;
  /** Each user's address, by slug. */
  userAddresses?(): Record<string, UserAddress>;
  /** 用户管理: the WeChat accounts bound to one user's own address, as DNSMgr says now. */
  userWechat?(slug: string): Promise<WechatBinding>;
  /** Unlinks the account with this `id`; without one, the only account of a server that keeps one per address. */
  userWechatUnbind?(slug: string, id?: string): Promise<void>;
  /** The same for this PC's own address. */
  wechatUnbind?(id?: string): Promise<RemoteView>;
  /** The picture of a bound WeChat account by its hash, when it was fetched. */
  wechatAvatar?(hash: string): WechatAvatar | null;
  /** 用户管理: a mini program code that binds a WeChat account to one user's own address when scanned. */
  userBindCode?(slug: string): Promise<BindCode>;
  /** Binds this PC to an approved address with its subdomain and connection token; DNSMgr refuses while another PC is connected to it. */
  bind(subdomain: string, token: string): Promise<RemoteView>;
  /** Asks DNSMgr how the applications under review and this PC's address stand now. */
  refresh(): Promise<RemoteView>;
  /** Forgets remote access on this PC: the tunnel stops, and the address, token and access password are cleared. */
  reset(): RemoteView;
  /** A fresh mini program code that binds a WeChat account to this PC's address when scanned. */
  bindCode(): Promise<BindCode>;
  dispose(): void;
}

export function createTunnel(deps: TunnelDeps): Tunnel {
  const file = path.join(deps.dir, "remote.json");
  // 用户管理's addresses live in a file of their own. remote.json is shared with any older MirrorMix on this PC (same
  // ~/.mirrormix), which knows nothing of them and rewrites remote.json without them on its own saves; with the records
  // kept there, a restart lost each user's key and token, so the address could neither connect nor be applied for again.
  const userFile = path.join(deps.dir, "user-addresses.json");
  /** frpc's config holds the token, so each run gets its own file, removed as soon as frpc has read it. */
  const RUN_FILE = /^frpc(-run-.+)?\.toml$/;
  const removeFile = (target: string) => {
    try {
      unlinkSync(target);
    } catch {
      /* already gone */
    }
  };
  // Left behind by a run that ended without cleaning up (or the older frpc.toml).
  try {
    for (const name of readdirSync(deps.dir)) if (RUN_FILE.test(name)) removeFile(path.join(deps.dir, name));
  } catch {
    /* folder not made yet */
  }
  const spawn = deps.spawn ?? realSpawn;
  const seal = deps.seal ?? dpapiSeal;
  const unseal = deps.unseal ?? dpapiUnseal;
  const retryMs = deps.retryMs ?? ((attempt: number) => Math.min(30_000, 2_000 * 2 ** attempt));
  const send = deps.post ?? postJson;
  const post = async (url: string, body: unknown): Promise<ApiResponse> => {
    if (REPEATABLE.test(url)) {
      try {
        return await send(url, body, FIRST_TRY_MS);
      } catch {
        // Lost on the way, most likely: the second try opens a new connection.
      }
    }
    return send(url, body);
  };
  // An application under review: every 15 s, so it binds soon after approval. Bound: every 2 min, to notice a token
  // that was reset, a WeChat account that was bound, or an address that was taken back.
  const pollMs = deps.pollMs ?? ((state: ApplicationStatus) => (state === "pending" ? 15_000 : state === "ready" ? 120_000 : 0));
  const shared: RemoteServer = deps.server ?? DEFAULT_SERVER;
  const bundledFrpc = () => {
    const file = deps.bundledFrpc;
    if (!file || !existsSync(file) || !statSync(file).isFile()) return null;
    // Unpacking a zip or copying the folder can drop the execute bit on macOS, and spawn then fails with EACCES.
    if (process.platform !== "win32" && (statSync(file).mode & 0o111) === 0) {
      try {
        chmodSync(file, 0o755);
      } catch {
        /* read-only install: spawn reports it */
      }
    }
    return file;
  };
  /**
   * The domain in use, the key bindings and applications are kept under: the 指定域名 entry when one is set on the
   * page, else the shared server's.
   */
  const domainNow = () => stored.customDomain || shared.domain;
  /** 负载: the entry is a 负载服务器, asked which forwarding server takes an application; the address is that server's. */
  const balanced = () => Boolean(shared.lbDomain && stored.customDomain) && stored.entryMode !== "direct";
  /**
   * Where this PC's address is: under the shared domain, that domain. Under an entry, the suffix (and port) of the
   * forwarding server the binding is on, as its DNSMgr said. Under 负载 the 负载域名 stands in until an approved
   * binding says which server that is; under 直连 there is nothing until then.
   */
  const siteNow = () => {
    if (!stored.customDomain) return shared.domain;
    if (stored.boundDomain !== stored.customDomain) return "";
    if (!balanced()) return stored.site || "";
    const approved = Boolean(stored.sealedToken) && !stored.tokenDead;
    return (approved && stored.site) || stored.customDomain;
  };
  /**
   * The suffix of one application's address: a record is only looked at while its domain is the one in use. Approved,
   * it is the forwarding server's; before that, under 负载, no server is settled as far as the person is concerned.
   */
  const recordSite = (record: StoredApplication | undefined) =>
    record && balanced() && (record.status !== "ready" || !record.site) ? stored.customDomain : record?.site;
  const urlOf = (config: Pick<RemoteConfig, "subdomain">) => publicUrl(config.subdomain, siteNow());

  let stored: Stored = { ...defaults(), sealedToken: "" };
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored> & Record<string, unknown>;
    // Older saves carried the server, its port and the domain; those come from mirrormix.config.json now.
    const { domain: _d, publicPort: _p, server: _s, serverPort: _sp, frpcPath: _fp, ...rest } = saved;
    stored = { ...stored, ...rest };
  } catch {
    /* nothing saved yet */
  }
  try {
    const saved = JSON.parse(readFileSync(userFile, "utf8")) as { applications?: StoredApplication[] };
    const own = (Array.isArray(saved.applications) ? saved.applications : []).map((item) => ({ ...item, forUser: true as const }));
    // The user file wins; a user's record still in remote.json (saved before the file existed) is moved over.
    const kept = new Set(own.map((item) => item.slug));
    stored = { ...stored, applications: [...(stored.applications ?? []).filter((item) => !kept.has(item.slug)), ...own] };
  } catch {
    /* no user addresses yet */
  }

  // Saved before bindings named their domain: such a binding was made under the domain in use then, which is the one
  // still in use (changing the domain is what writes boundDomain from now on).
  if (stored.sealedToken && stored.subdomain && !stored.boundDomain) stored = { ...stored, boundDomain: domainNow() };
  // 负载 / 直连 (2026-12-24): with a 负载域名 configured there is always an entry. A save from before carries either
  // nothing (the shared service, now gone: its binding then asks to be bound again) or a 指定域名, kept as the 负载
  // entry, which still goes to api.<entry> when it is no balancer.
  if (shared.lbDomain) {
    const legacy = !stored.entryMode && !stored.lbDomain && stored.customDomain && stored.customDomain !== shared.lbDomain ? stored.customDomain : undefined;
    const lbDomain = stored.lbDomain || legacy;
    const direct = stored.entryMode === "direct" && stored.directDomain;
    stored = {
      ...stored,
      ...(lbDomain ? { lbDomain } : {}),
      ...(direct ? {} : { entryMode: undefined }),
      customDomain: direct ? stored.directDomain : lbDomain || shared.lbDomain,
    };
  }

  let status: RemoteStatus = { state: "off", message: "", url: urlOf(stored) };
  let child: FrpcProcess | null = null;
  let retry: NodeJS.Timeout | null = null;
  let retryAt: number | undefined;
  let attempts = 0;
  let generation = 0;
  let forgetRunFile: (() => void) | null = null;

  const save = (snapshot = stored) => {
    if (!existsSync(deps.dir)) mkdirSync(deps.dir, { recursive: true });
    const pc = snapshot.applications && { applications: snapshot.applications.filter((item) => !item.forUser) };
    const users = (snapshot.applications ?? []).filter((item) => item.forUser);
    if (users.length || existsSync(userFile)) writeFileSync(userFile, `${JSON.stringify({ version: 1, applications: users }, null, 2)}\n`);
    writeFileSync(file, `${JSON.stringify({ ...snapshot, ...pc }, null, 2)}\n`);
  };

  const setStatus = (state: RemoteState, message = "") => {
    status = { state, message, url: urlOf(stored) };
  };

  /** Starts again after a wait that grows with each failure (2 s, 4 s, 8 s… up to 30 s). One wait at a time. */
  const scheduleRetry = (mine: number) => {
    if (retry) return;
    const wait = retryMs(attempts);
    attempts += 1;
    retryAt = Date.now() + wait;
    retry = setTimeout(() => {
      retry = null;
      retryAt = undefined;
      if (mine === generation) start();
    }, wait);
  };

  const stop = () => {
    generation += 1;
    if (retry) clearTimeout(retry);
    retry = null;
    retryAt = undefined;
    forgetRunFile?.();
    forgetRunFile = null;
    const running = child;
    child = null;
    try {
      running?.kill();
    } catch {
      /* already gone */
    }
  };

  const frpcBinary = (): string | null => bundledFrpc();

  /** A binding exists, but it was made under another domain than the one in use. */
  const otherDomain = () => Boolean(stored.subdomain && stored.boundDomain && stored.boundDomain !== domainNow());

  const missing = (): string => {
    if (otherDomain()) {
      return `域名换成了 ${domainNow()}，原来的绑定（${stored.subdomain}.${stored.boundDomain}）在这里用不了。用这个域名下的域名标识和连接口令重新绑定。`;
    }
    if (stored.tokenDead) return stored.tokenDead;
    if (!stored.sealedToken || !stored.subdomain) {
      if ((stored.applications ?? []).some((record) => !record.forUser && record.status === "pending")) return "申请还在审核，通过后会自动绑定并连上。";
      return "还没有绑定地址。用域名标识和连接口令绑定。";
    }
    return "";
  };

  /** The frps to connect to: the one DNSMgr assigned, or the shared one from mirrormix.config.json. */
  // Under an entry, frpc goes over TCP: OneMgr's forwarding servers listen on their bindPort only, whatever protocol the
  // shared server is set to use.
  const frpsServer = (): RemoteServer =>
    stored.customDomain ? { ...shared, protocol: "tcp", ...stored.assigned } : stored.assigned ? { ...shared, ...stored.assigned } : shared;

  const start = () => {
    stop();
    if (!stored.enabled) {
      setStatus("off");
      return;
    }
    const gap = missing();
    if (gap) {
      setStatus("unbound", gap);
      return;
    }
    const binary = frpcBinary();
    if (!binary) {
      setStatus("error", `MirrorMixCloud 自带的 frpc（${path.basename(deps.bundledFrpc ?? "frpc")}）不存在。请重新安装 MirrorMixCloud。`);
      return;
    }
    let token: string;
    try {
      token = unseal(stored.sealedToken);
    } catch {
      setStatus("error", "保存的连接口令无法读取，可能是在别的电脑或系统账户下保存的。重新填一次口令。");
      return;
    }
    if (!existsSync(deps.dir)) mkdirSync(deps.dir, { recursive: true });
    const mine = ++generation;
    const runFile = path.join(deps.dir, `frpc-run-${process.pid}-${mine}.toml`);
    writeFileSync(runFile, frpcConfig({ ...stored, ...frpsServer() }, deps.localPort, token, deps.previewPort), { mode: 0o600 });
    // frpc reads its config once, before it prints anything. Remove the file at its first line,
    // when it stops, or after a while in case it never says a word.
    let removed = false;
    const forget = () => {
      if (removed) return;
      removed = true;
      clearTimeout(timer);
      removeFile(runFile);
    };
    const timer = setTimeout(forget, 15_000);
    forgetRunFile = forget;
    setStatus("starting");
    let proc: FrpcProcess;
    try {
      proc = spawn(binary, ["-c", runFile], {});
    } catch {
      forget();
      setStatus("error", "frpc 没有启动。");
      return;
    }
    child = proc;
    proc.onLine((line) => {
      forget();
      if (mine !== generation) return;
      const change = readFrpcLine(line);
      if (!change) return;
      if (change.state === "connected") {
        attempts = 0;
        if (retry) clearTimeout(retry);
        retry = null;
        retryAt = undefined;
      }
      // A login success says nothing new while already connected.
      if (change.state === "starting" && status.state === "connected") return;
      setStatus(change.state, change.message);
      if (change.state === "error") scheduleRetry(mine);
      // The token was reset or the address taken back: ask DNSMgr for the current one.
      if (change.state === "error" && /口令/.test(change.message)) tokenRejected();
    });
    proc.onExit(() => {
      forget();
      if (mine !== generation) return;
      child = null;
      if (!stored.enabled) {
        setStatus("off");
        return;
      }
      if (status.state !== "error") setStatus("error", "frpc 退出了，正在重新连接。");
      scheduleRetry(mine);
    });
  };

  const view = (): RemoteView => {
    const {
      sealedToken, accessHash, wechat, tokenDead, applications: _all, assigned: _a, boundDomain: _bd, domainBindings: _db,
      boundApi: _ba, site: _s, lbDomain, ...config
    } = stored;
    const bound = Boolean(sealedToken && stored.subdomain && !tokenDead) && !otherDomain();
    const rebind = !bound && Boolean(stored.subdomain && ((sealedToken && otherDomain()) || tokenDead));
    return {
      ...config,
      ...frpsServer(),
      // The suffix addresses are shown under: the bound forwarding server's under an entry, else the entry itself.
      domain: siteNow() || domainNow(),
      defaultDomain: shared.domain,
      ...(shared.lbDomain ? { lbDomain: lbDomain || shared.lbDomain, defaultLbDomain: shared.lbDomain } : {}),
      configFile: deps.configFile ?? "",
      hasToken: Boolean(sealedToken),
      hasAccessPassword: Boolean(accessHash),
      status: { ...status, url: urlOf(stored), ...(retryAt && status.state !== "connected" ? { retryAt } : {}) },
      binding: {
        bound,
        slug: stored.subdomain,
        wechat: Boolean(bound && wechat?.bound),
        wechats: bound ? storedAccounts().map(shownAccount) : [],
        wechatAvailable: Boolean(bound && (!stored.customDomain || wechat?.available)),
        nickname: bound ? wechat?.nickname ?? "" : "",
        ...(bound && wechat?.boundAt ? { boundAt: wechat.boundAt } : {}),
        ...(tokenDead || apiError ? { error: tokenDead || apiError } : {}),
        ...(rebind ? { rebind: true } : {}),
      },
      // Only the domain in use: the others' applications wait for it to be in use again.
      applications: records().map(({ sealedKey: _k, sealedToken: recordToken, api: _api, server: _server, ...record }) => {
        const current = bound && record.status === "ready" && record.slug === stored.subdomain;
        const site = recordSite(record) || domainNow();
        return { ...record, site, current, hasToken: record.status === "ready" && Boolean(recordToken || current) };
      }),
    };
  };

  // ---- Applying for an address and binding this PC to it, with DNSMgr ----

  let apiError = "";
  /** The 连不上 notice last given, to tell it from what DNSMgr itself answered. */
  let unreachable = "";
  let poll: NodeJS.Timeout | null = null;
  /** Bumped when remote access is restored to defaults, so a request already in flight cannot write the old address back. */
  let epoch = 0;
  let lastTokenCheck = 0;
  let disposed = false;
  /** One DNSMgr conversation at a time, so a poll cannot undo a binding made a moment later. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  /** The token in plain text as last sealed or read, so a poll does not unseal it each time. */
  let plainToken: string | null = null;
  const currentToken = (): string | null => {
    if (plainToken !== null) return plainToken;
    if (!stored.sealedToken) return null;
    try {
      plainToken = unseal(stored.sealedToken);
    } catch {
      plainToken = null;
    }
    return plainToken;
  };

  /**
   * Under an entry the address is applied for and approved too, by the owner's decision (2026-12-24, replacing that
   * day's earlier "go straight to the forwarding server"), following OneMgr's 外网申请装到每台执行机: each forwarding
   * server keeps its own DNSMgr. `directApi` is the entry's own, api.<entry> (第一期, an entry that is a forwarding
   * server); `apiNow` is where this PC's binding is checked, the forwarding server it was bound on.
   */
  const directApi = () => `https://api.${stored.customDomain}`;
  /** The 负载服务器 under the entry. */
  const lbOrigin = () => `https://${stored.customDomain}`;
  const apiNow = () =>
    stored.customDomain ? (stored.boundDomain === stored.customDomain && stored.boundApi) || directApi() : shared.api;
  /** The DNSMgr an application lives on: the shared one, or under an entry the forwarding server's it was sent to. */
  const recordApi = (item: StoredApplication) =>
    item.api || (recordDomain(item) === shared.domain ? shared.api : `https://api.${recordDomain(item)}`);
  const recordDomain = (item: StoredApplication) => item.domain || shared.domain;
  /** Every record kept, under any domain. */
  const allRecords = () => stored.applications ?? [];
  /** The records under the domain in use: the only ones applied, polled, bound or shown while it is. */
  const records = () => allRecords().filter((item) => recordDomain(item) === domainNow());
  const bound = () => Boolean(stored.sealedToken && stored.subdomain && !stored.tokenDead) && !otherDomain();

  const schedulePoll = () => {
    if (poll) clearTimeout(poll);
    poll = null;
    if (disposed) return;
    const usual = records().some((record) => record.status === "pending") ? pollMs("pending") : bound() ? pollMs("ready") : 0;
    // The page says 稍后会再试: soon, rather than after the quiet two minutes of an address that works.
    const wait = unreachable && apiError === unreachable ? Math.min(usual, pollMs("pending")) : usual;
    if (wait > 0) poll = setTimeout(() => void refresh().catch(() => undefined), wait);
  };

  const call = async (route: string, body: unknown, api = apiNow()): Promise<ApiResponse> => {
    let answer: ApiResponse;
    try {
      answer = await post(`${api}${route}`, body);
    } catch {
      apiError = unreachable = `连不上 ${api}，稍后会再试。`;
      schedulePoll();
      throw new RemoteError("api_unreachable", apiError);
    }
    // It answers again, whatever it says: 绑定微信 may succeed long before the next poll would take the notice away.
    if (apiError === `连不上 ${api}，稍后会再试。`) apiError = "";
    // nginx sent the request to DNSMgr's admin page, which wants a sign-in: the server's nginx config predates these endpoints.
    if (answer.status === 401 && answer.body.error === "login_required") {
      apiError = `地址服务器还没开放外网访问的接口（${api} 上的 nginx 配置是旧的），请服务器管理员按 DNSMgr 的说明更新 nginx 配置。`;
      throw new RemoteError("api_outdated", apiError);
    }
    return answer;
  };

  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const cleanSlug = (value: string) => {
    const slug = String(value ?? "").trim().toLowerCase();
    if (!SUBDOMAIN.test(slug)) throw new RemoteError("bad_subdomain");
    return slug;
  };
  const cleanToken = (value: string) => {
    const token = String(value ?? "").trim();
    if (!token) throw new RemoteError("bad_token", "请填写连接口令。");
    if (token.length > 512) throw new RemoteError("bad_token");
    return token;
  };
  const opened = (sealed?: string): string | null => {
    if (!sealed) return null;
    try {
      return unseal(sealed);
    } catch {
      return null;
    }
  };

  /**
   * A forwarding server answers that a review moved the application to another one (OneMgr's 2.1.0: `apply-status`
   * says status "moved", `bind` and `status` a 409 "moved", each with the new `api`). Ask that one instead, once; the
   * caller keeps the address it ended at.
   */
  const callNode = async (route: string, body: unknown, api: string): Promise<{ answer: ApiResponse; api: string }> => {
    const answer = await call(route, body, api);
    const moved = answer.body.status === "moved" || answer.body.error === "moved" ? cleanApi(answer.body.api) : null;
    if (!moved || moved === api) return { answer, api };
    return { answer: await call(route, body, moved), api: moved };
  };

  interface Node { api: string; site: string; server?: { server: string; serverPort: number } }
  /** OneMgr's `node`: {api, domain, public_port, server: {host, port}}. Null when it is not one. */
  const readNode = (value: unknown): Node | null => {
    const node = value as { api?: unknown; domain?: unknown; public_port?: unknown; server?: { host?: unknown; port?: unknown } } | null;
    const api = cleanApi(node?.api);
    const domain = text(node?.domain).toLowerCase();
    if (!api || !DOMAIN.test(domain)) return null;
    const port = Number(node?.public_port);
    const host = text(node?.server?.host);
    const frps = Number(node?.server?.port);
    return {
      api,
      site: Number.isInteger(port) && port > 0 && port < 65536 && port !== 443 ? `${domain}:${port}` : domain,
      ...(host && HOST.test(host) && Number.isInteger(frps) && frps > 0 && frps < 65536 ? { server: { server: host, serverPort: frps } } : {}),
    };
  };
  /** The entry taken as a forwarding server itself: what to use when it has no assign or locate. */
  const entryNode = (): Node => ({ api: directApi(), site: stored.customDomain ?? "" });
  /**
   * The entry has no such route: unreachable, or a 404 that is not OneMgr's "missing" (nginx's own page, or a 负载 from
   * before assign, which hands unknown paths round to the forwarding servers).
   */
  const unsupported = (answer: ApiResponse | null) =>
    !answer || answer.status === 405 || (answer.status === 404 && answer.body.error !== "missing");

  /**
   * 第二期: ask the entry, a 负载服务器, which forwarding server takes a new application for `slug`. It only picks one;
   * the application itself is sent there. An entry without assign is applied to directly.
   */
  const assignNode = async (slug: string): Promise<Node & { unreached?: boolean }> => {
    let answer: ApiResponse | null = null;
    try {
      answer = await post(`${lbOrigin()}/api/site/assign`, { slug });
    } catch {
      /* not a 负载服务器 that can be reached: try it as a forwarding server */
    }
    // Not reached at all: when api.<entry> is not reached either, the entry is what to look at, not api.<entry> alone.
    if (unsupported(answer)) return { ...entryNode(), ...(answer ? {} : { unreached: true }) };
    const node = answer!.status === 200 ? readNode(answer!.body.node) : null;
    if (node) return node;
    throw new RemoteError(text(answer!.body.error) || "assign_failed", text(answer!.body.message) || `${stored.customDomain} 返回了 ${answer!.status}。`);
  };

  /**
   * Binding by hand under an entry: which forwarding servers hold `slug` (OneMgr's locate, usually one). A record of
   * this PC's own goes first. Empty when the entry says there is none; the entry itself when it has no locate.
   */
  const locateNodes = async (slug: string): Promise<Node[]> => {
    const own = records().find((item) => item.slug === slug && !item.forUser);
    const first = own ? [recordNode(own)] : [];
    let answer: ApiResponse | null = null;
    try {
      // 直连: the entry is the forwarding server, no balancer to ask.
      if (stored.entryMode !== "direct") answer = await post(`${lbOrigin()}/api/site/locate`, { slug });
    } catch {
      /* as with assign */
    }
    let found: Node[];
    if (unsupported(answer)) found = [entryNode()];
    else if (answer!.status === 200 && Array.isArray(answer!.body.nodes)) found = answer!.body.nodes.map(readNode).filter((node): node is Node => Boolean(node));
    else if (answer!.status === 404) found = [];
    else throw new RemoteError(text(answer!.body.error) || "locate_failed", text(answer!.body.message) || `${stored.customDomain} 返回了 ${answer!.status}。`);
    return [...first, ...found.filter((node) => !first.some((item) => item.api === node.api))];
  };

  /** Keeps a record of an application, newest first, one per subdomain, at most 20 besides the users' own. */
  const keepRecord = (record: StoredApplication) => {
    const others = allRecords().filter((item) => item.slug !== record.slug || recordDomain(item) !== recordDomain(record));
    const all = [record, ...others];
    let kept = 0;
    stored = { ...stored, applications: all.filter((item) => item.forUser || ++kept <= 20) };
  };

  const setRecord = (slug: string, change: Partial<StoredApplication>) => {
    stored = {
      ...stored,
      applications: allRecords().map((item) => (item.slug === slug && recordDomain(item) === domainNow() ? { ...item, ...change } : item)),
    };
  };

  /** The suffix (with `:port` when not 443) of an address DNSMgr gave for `slug`; null when it is not one. */
  const siteOfUrl = (value: unknown, slug: string): string | null => {
    let shown: URL;
    try {
      shown = new URL(text(value));
    } catch {
      return null;
    }
    const suffix = shown.hostname.slice(slug.length + 1);
    if (shown.protocol !== "https:" || !shown.hostname.startsWith(`${slug}.`) || !DOMAIN.test(suffix)) return null;
    return suffix + (shown.port ? `:${shown.port}` : "");
  };

  /**
   * Pictures of bound WeChat accounts, by the hash the server names them by: null when it had none to give. Kept in
   * memory only; after a restart the next answer asks for them once more.
   */
  const avatars = new Map<string, WechatAvatar | null>();
  const storedAccounts = (): StoredAccount[] => {
    const { wechat } = stored;
    if (wechat?.accounts) return wechat.accounts;
    return wechat?.bound ? [{ nickname: wechat.nickname, ...(wechat.boundAt ? { boundAt: wechat.boundAt } : {}) }] : [];
  };
  const shownAccount = ({ avatarHash, ...account }: StoredAccount): WechatAccount =>
    avatarHash && avatars.get(avatarHash) ? { ...account, avatarUrl: `/api/wechat-avatar/${avatarHash}` } : account;

  /** The WeChat accounts in a DNSMgr's answer (bind or status), the first bound first. */
  const accountsIn = (body: Record<string, unknown>): StoredAccount[] => {
    const at = (value: unknown) => (typeof value === "number" ? { boundAt: value } : {});
    if (Array.isArray(body.wechats)) {
      return (body.wechats as Array<Record<string, unknown> | null>).flatMap((item) => {
        const id = text(item?.id);
        if (!WECHAT_ID.test(id)) return [];
        const hash = text(item?.avatar_hash);
        return [{ id, nickname: text(item?.nickname), ...at(item?.bound_at), ...(AVATAR_HASH.test(hash) ? { avatarHash: hash } : {}) }];
      });
    }
    if (body.bound !== true) return [];
    // A server that keeps one account per address says it in the answer itself.
    const avatar = text(body.avatar_url) || text(body.avatar);
    const url = avatar && URL.canParse(avatar, apiNow()) ? new URL(avatar, apiNow()) : null;
    const safe = url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
    return [{ nickname: text(body.nickname), ...(safe ? { avatarUrl: url.href } : {}), ...at(body.bound_at) }];
  };

  /** Asks for the pictures not fetched yet. Going without one is no reason to report anything: the next answer asks again. */
  const fetchAvatars = async (accounts: StoredAccount[], slug: string, token: string, api: string) => {
    const missing = accounts.filter((item) => item.id && item.avatarHash && !avatars.has(item.avatarHash)).slice(0, AVATARS_ONCE);
    if (!missing.length) return;
    try {
      const { status: code, body } = await post(`${api}/api/site/status`, { slug, token, avatars: missing.map((item) => item.id) });
      if (code !== 200 || !Array.isArray(body.wechats)) return;
      if (avatars.size > 500) avatars.clear();
      const sent = body.wechats as Array<Record<string, unknown> | null>;
      for (const { id, avatarHash } of missing) {
        const item = sent.find((candidate) => candidate?.id === id);
        const picture = AVATAR_DATA.exec(text(item?.avatar));
        avatars.set(avatarHash!, picture && item?.avatar_hash === avatarHash ? { type: picture[1], data: Buffer.from(picture[2], "base64") } : null);
      }
    } catch {
      /* the next answer asks again */
    }
  };

  /** The frps in a DNSMgr's `tunnel` (bind or status); undefined when it names none. */
  const frpsOf = (value: unknown): { server: string; serverPort: number } | undefined => {
    const server = (value as { server?: { host?: unknown; port?: unknown } } | undefined)?.server;
    const host = text(server?.host);
    const port = Number(server?.port);
    return host && HOST.test(host) && Number.isInteger(port) && port > 0 && port < 65536 ? { server: host, serverPort: port } : undefined;
  };

  /**
   * What DNSMgr says about this PC's address (bind or status): token, server, WeChat, and under an entry where it was
   * asked (`api`) and the address's suffix from its `url` (`site` when there is none). Starts or restarts frpc when it changed.
   */
  const absorbPc = (body: Record<string, unknown>, api?: string, site?: string) => {
    const tunnel = body.tunnel as { user?: unknown; token?: unknown } | undefined;
    const next: Stored = {
      ...stored,
      tokenDead: undefined,
      // Each DNSMgr answers for its own domain: the one in use when it was asked.
      boundDomain: domainNow(),
      wechat: {
        bound: body.bound === true,
        nickname: text(body.nickname),
        ...(typeof body.bound_at === "number" ? { boundAt: body.bound_at } : {}),
        accounts: accountsIn(body),
        ...(body.wechat === true ? { available: true } : {}),
      },
    };
    const slug = text(tunnel?.user) || text(body.slug);
    if (SUBDOMAIN.test(slug)) next.subdomain = slug;
    if (stored.customDomain) {
      next.boundApi = api ?? next.boundApi;
      // OneMgr: "网址以返回的 url 为准，不要自己拼" — the suffix and port come from it.
      next.site = siteOfUrl(body.url, next.subdomain) ?? site ?? next.site;
    }
    const token = text(tunnel?.token);
    if (token && token !== currentToken()) {
      next.sealedToken = seal(token);
      plainToken = token;
    }
    if (tunnel) next.assigned = frpsOf(tunnel);
    const restart =
      (["subdomain", "sealedToken", "boundDomain"] as const).some((key) => next[key] !== stored[key]) ||
      JSON.stringify(next.assigned) !== JSON.stringify(stored.assigned) ||
      Boolean(stored.tokenDead);
    stored = next;
    if (next.customDomain && next.site && next.subdomain) setRecord(next.subdomain, { site: next.site });
    apiError = "";
    save();
    if (restart && stored.enabled) {
      attempts = 0;
      start();
    } else {
      status = { ...status, url: urlOf(stored) };
    }
    // Not waited for: the page reads the view every 2 s, and shows them once they are here.
    const current = currentToken();
    if (current) void fetchAvatars(storedAccounts(), stored.subdomain, current, apiNow());
  };

  /** DNSMgr says the token no longer works: stop, keep the subdomain so binding again is one click. */
  const tokenGone = (message: string) => {
    stored = { ...stored, tokenDead: message, sealedToken: "", wechat: undefined };
    plainToken = null;
    save();
    if (stored.enabled) start();
  };

  /**
   * Inside `serial`: binds this PC with a subdomain and token, at `node` under an entry (the shared DNSMgr otherwise).
   * Returns DNSMgr's refusal, or "" when bound.
   */
  const bindNow = async (slug: string, token: string, mine: number, node?: Node): Promise<string> => {
    const { answer, api } = await callNode("/api/site/bind", { slug, token }, node?.api ?? apiNow());
    if (mine !== epoch) return "";
    if (answer.status !== 200) {
      return text(answer.body.message) || `DNSMgr 返回了 ${answer.status}。`;
    }
    absorbPc(answer.body, api, node?.site);
    return "";
  };
  const recordNode = (item: StoredApplication): Node => ({ api: recordApi(item), site: item.site ?? stored.customDomain ?? "" });

  /** Users' addresses whose token their frps refused: asked about again at the next refresh, approved or not. */
  const refusedUsers = new Set<string>();
  /** Approved, but where it is or which frps it connects to is not known yet. This PC's own learns its frps by binding. */
  const unplaced = (item: StoredApplication) => Boolean(stored.customDomain) && (!item.site || Boolean(item.forUser && !item.server));

  const refresh = (): Promise<RemoteView> =>
    serial(async () => {
      const mine = epoch;
      const dropped = () => mine !== epoch;
      try {
        // Applications under review: ask how they stand, with the key they were sent with. Once approved the token comes
        // back: it is kept in the record for the person to save, and binds this PC at once when it has no address yet.
        for (const record of records().filter((item) => item.status === "pending" || (item.status === "ready" && (item.bindError || !item.sealedToken || unplaced(item) || (item.forUser && refusedUsers.has(item.slug)))))) {
          const key = opened(record.sealedKey);
          const asked = await callNode("/api/site/apply-status", key ? { slug: record.slug, key } : { slug: record.slug }, recordApi(record));
          const answer = asked.answer;
          if (dropped()) return view();
          const doubted = Boolean(record.forUser) && refusedUsers.delete(record.slug);
          // Moved to another forwarding server at review: that one is where it lives from now on.
          // Its suffix and its frps are that one's too, not the ones assign named.
          if (asked.api !== recordApi(record)) setRecord(record.slug, { api: asked.api, site: undefined, server: undefined });
          if (answer.status === 404) {
            setRecord(record.slug, { status: "rejected", message: "服务器上没有这条申请了", checkedAt: Date.now() });
            continue;
          }
          if (answer.status !== 200) continue;
          const state = (["pending", "ready", "rejected"] as const).find((value) => value === answer.body.status) ?? "pending";
          const token = text(answer.body.token);
          setRecord(record.slug, {
            status: state,
            message: text(answer.body.message),
            checkedAt: Date.now(),
            ...(token ? { sealedToken: seal(token) } : {}),
            ...(state !== "ready" ? { sealedToken: undefined } : {}),
          });
          const current = records().find((item) => item.slug === record.slug) ?? record;
          const kept = token || opened(current.sealedToken);
          if (state === "ready" && kept && !bound() && !record.forUser) {
            const refused = await bindNow(record.slug, kept, mine, stored.customDomain ? recordNode(current) : undefined);
            if (dropped()) return view();
            setRecord(record.slug, refused ? { bindError: refused } : { bindError: undefined });
          }
          const settled = records().find((item) => item.slug === record.slug) ?? record;
          if (state === "ready" && kept && stored.customDomain && (unplaced(settled) || doubted)) {
            // Ask the server the application ended up on where the address is and which frps it connects to: binding
            // says it too, but not every approved address is bound here (a user's never is). Refused by the frps it
            // has: that may be the one it was moved away from. Unreachable for now: a later poll asks again.
            try {
              const told = await callNode("/api/site/status", { slug: record.slug, token: kept }, recordApi(settled));
              if (dropped()) return view();
              const site = told.answer.status === 200 ? siteOfUrl(told.answer.body.url, record.slug) : null;
              const server = told.answer.status === 200 ? frpsOf(told.answer.body.tunnel) : undefined;
              if (site || server) setRecord(record.slug, { ...(site ? { site } : {}), ...(server ? { server } : {}) });
            } catch {
              /* the address shows under the 负载域名 until then */
            }
          }
        }
        // The binding left is one made under another domain (the domain was just changed, with none put aside for this
        // one, as in a save from before they were), while an approved application here still holds its token: bind
        // with it again, the current subdomain's first, so the page does not ask for it. Not after 解绑, which leaves none.
        if (!bound() && otherDomain()) {
          const ready = records().filter((item) => !item.forUser && item.status === "ready" && !item.bindError && item.sealedToken);
          const record = ready.find((item) => item.slug === stored.subdomain) ?? ready[0];
          const kept = opened(record?.sealedToken);
          if (record && kept) {
            const refused = await bindNow(record.slug, kept, mine, stored.customDomain ? recordNode(record) : undefined);
            if (dropped()) return view();
            setRecord(record.slug, refused ? { bindError: refused } : { bindError: undefined });
          }
        }
        save();
        syncUsers();
        // This PC's address: the WeChat account bound to it, and whether the token still works.
        const token = currentToken();
        if (bound() && token) {
          const { answer, api } = await callNode("/api/site/status", { slug: stored.subdomain, token }, apiNow());
          if (dropped()) return view();
          if (answer.status === 401) tokenGone(text(answer.body.message) || "连接口令已经失效。拿到新口令后重新绑定。");
          else if (answer.status === 200) absorbPc(answer.body, api);
          else apiError = text(answer.body.message) || `DNSMgr 返回了 ${answer.status}。`;
        }
        apiError = dropped() ? "" : apiError;
      } catch (error) {
        if (dropped()) {
          apiError = "";
          return view();
        }
        schedulePoll();
        throw error;
      }
      if (!dropped()) schedulePoll();
      return view();
    });

  const tokenRejected = () => {
    // frpc says so on every try; asking DNSMgr once every 30 s is enough.
    if (!stored.sealedToken || Date.now() - lastTokenCheck < 30_000) return;
    lastTokenCheck = Date.now();
    void refresh().catch(() => undefined);
  };

  /** The same for a user's address: its record is asked about again, for the token and the frps it has now. */
  const lastUserCheck = new Map<string, number>();
  const userRejected = (slug: string) => {
    if (disposed || Date.now() - (lastUserCheck.get(slug) ?? 0) < 30_000) return;
    lastUserCheck.set(slug, Date.now());
    refusedUsers.add(slug);
    void refresh().catch(() => undefined);
  };

  const apply = (subdomain: string, applyOptions: { forUser?: boolean } = {}): Promise<RemoteView> =>
    serial(async () => {
      const mine = epoch;
      const slug = cleanSlug(subdomain);
      // This PC's own key for the application: DNSMgr keeps its hash and gives the token only to whoever shows it.
      const key = randomBytes(24).toString("base64url");
      let answer: ApiResponse;
      let node: (Node & { unreached?: boolean }) | undefined;
      try {
        // Under an entry: the forwarding server it picks, kept with the record and asked from then on (not assigned again).
        node = !stored.customDomain ? undefined : stored.entryMode === "direct" ? entryNode() : await assignNode(slug);
        if (mine !== epoch) return view();
        answer = await call("/api/site/apply", { slug, key }, node?.api ?? apiNow());
      } catch (error) {
        if (mine !== epoch) {
          apiError = "";
          return view();
        }
        if (node?.unreached && error instanceof RemoteError && error.code === "api_unreachable") {
          apiError = `连不上 ${lbOrigin()}，也连不上 ${node.api}。`;
          throw new RemoteError("api_unreachable", apiError);
        }
        throw error;
      }
      if (mine !== epoch) return view();
      if (answer.status !== 200) {
        throw new RemoteError(text(answer.body.error) || "apply_failed", text(answer.body.message));
      }
      const state = (["pending", "ready", "rejected"] as const).find((value) => value === answer.body.status) ?? "pending";
      keepRecord({
        slug,
        status: state,
        message: "",
        submittedAt: Date.now(),
        checkedAt: Date.now(),
        sealedKey: seal(key),
        domain: domainNow(),
        ...(node ? { api: node.api, site: node.site, ...(node.server ? { server: node.server } : {}) } : {}),
        ...(applyOptions.forUser ? { forUser: true } : {}),
      });
      apiError = "";
      save();
      if (stored.enabled && !bound() && !applyOptions.forUser) start();
      schedulePoll();
      return view();
    });

  const deleteApplication = (subdomain: string): Promise<RemoteView> =>
    serial(async () => {
      const slug = cleanSlug(subdomain);
      const record = records().find((item) => item.slug === slug && !item.forUser);
      if (!record) throw new RemoteError("application_not_found");
      const next = { ...stored, applications: allRecords().filter((item) => item !== record) };
      save(next);
      stored = next;
      if (stored.enabled && !bound()) setStatus("unbound", missing());
      schedulePoll();
      return view();
    });

  const unbind = (): Promise<RemoteView> =>
    serial(async () => {
      stored = {
        ...stored, sealedToken: "", tokenDead: undefined, wechat: undefined, assigned: undefined, boundDomain: undefined,
        boundApi: undefined, site: undefined,
      };
      plainToken = null;
      apiError = "";
      save();
      attempts = 0;
      // Switched on, start() finds nothing to connect with and says so; off, frpc is not running anyway.
      if (stored.enabled) start();
      else stop();
      schedulePoll();
      syncUsers();
      return view();
    });

  const bind = (subdomain: string, tokenInput: string): Promise<RemoteView> =>
    serial(async () => {
      const mine = epoch;
      const slug = cleanSlug(subdomain);
      const token = cleanToken(tokenInput);
      let refused = "";
      try {
        if (!stored.customDomain) refused = await bindNow(slug, token, mine);
        else {
          // Under an entry: the forwarding servers that hold this subdomain, tried in turn until one takes the token.
          const nodes = await locateNodes(slug);
          if (!nodes.length) refused = "没有这个标识的申请。";
          for (const node of nodes) {
            refused = await bindNow(slug, token, mine, node);
            if (!refused || mine !== epoch) break;
          }
        }
      } catch (error) {
        if (mine !== epoch) {
          apiError = "";
          return view();
        }
        throw error;
      }
      if (mine !== epoch) return view();
      if (refused) throw new RemoteError("bind_refused", refused);
      if (records().some((item) => item.slug === slug)) {
        setRecord(slug, { status: "ready", bindError: undefined, checkedAt: Date.now(), sealedToken: seal(token) });
        save();
      }
      schedulePoll();
      return view();
    });

  const bindCode = (): Promise<BindCode> =>
    serial(async () => {
      const token = currentToken();
      if (!bound() || !token) throw new RemoteError("not_bound", "先用域名标识和连接口令绑定这台电脑，再绑定微信。");
      const answer = await call("/api/site/bind-code", { slug: stored.subdomain, token });
      if (answer.status === 401) {
        tokenGone(text(answer.body.message) || "连接口令已经失效。拿到新口令后重新绑定。");
        throw new RemoteError("token", stored.tokenDead ?? "");
      }
      if (answer.status !== 200 || typeof answer.body.ticket !== "string") {
        throw new RemoteError(text(answer.body.error) || "bind_failed", text(answer.body.message));
      }
      return {
        image: text(answer.body.image),
        ticket: answer.body.ticket,
        ...(text(answer.body.scene) ? { scene: text(answer.body.scene) } : {}),
        expiresIn: Number(answer.body.expires_in) || 600,
        ...(text(answer.body.image_error) ? { imageError: text(answer.body.image_error) } : {}),
      };
    });

  /** A user's own address and its connection token, once its application was approved. */
  const userToken = (slug: string): string => {
    const record = records().find((item) => item.slug === slug && item.forUser);
    const token = record?.status === "ready" ? opened(record.sealedToken) : null;
    if (!token) throw new RemoteError("no_address", "管理员还没有为你开通外网地址，开通后才能绑定微信。");
    return token;
  };

  /** A user's address may be on another forwarding server than this PC's own: its DNSMgr is the one to ask. */
  const userApi = (slug: string) => {
    const record = userRecord(slug);
    return record ? recordApi(record) : apiNow();
  };

  const userWechat = (slug: string): Promise<WechatBinding> =>
    serial(async () => {
      const { answer, api } = await callNode("/api/site/status", { slug, token: userToken(slug) }, userApi(slug));
      if (answer.status === 401) throw new RemoteError("token", text(answer.body.message) || "你的地址的连接口令已经失效，请联系管理员。");
      if (answer.status !== 200) throw new RemoteError(text(answer.body.error) || "status_failed", text(answer.body.message));
      const found = accountsIn(answer.body);
      const last = found.at(-1);
      if (!last) return { bound: false, nickname: "", accounts: [], ...(answer.body.wechat === false ? { available: false } : {}) };
      // Waited for here: this page asks once, not every 2 s.
      await fetchAvatars(found, slug, userToken(slug), api);
      const { id: _id, ...latest } = shownAccount(last);
      return { bound: true, ...latest, accounts: found.map(shownAccount) };
    });

  /** Unlinks one WeChat account from an address and checks that it is gone. Answers with how the address stands then. */
  const unbindWechat = async (slug: string, token: string, from: string, id?: string) => {
    if (id !== undefined && !WECHAT_ID.test(id)) throw new RemoteError("bad_request");
    try {
      if (id === undefined) {
        // Without an id the server unlinks every account. That is meant only for one that keeps a single account, and
        // the server may have been updated since the page was drawn.
        const now = await callNode("/api/site/status", { slug, token }, from);
        if (accountsIn(now.answer.body).some((item) => item.id)) {
          throw new RemoteError("wechat_unbind_failed", "绑定的微信刚变过。关掉这个框，看一下现在的列表再解绑。");
        }
      }
      const { answer, api } = await callNode("/api/site/unbind-wechat", { slug, token, ...(id ? { id } : {}) }, from);
      if (answer.status === 404 || answer.status === 405) throw new RemoteError("wechat_unbind_unavailable");
      if (answer.status === 401) throw new RemoteError("token", text(answer.body.message));
      if (answer.status !== 204 && (answer.status !== 200 || answer.body.error)) {
        throw new RemoteError(text(answer.body.error) || "wechat_unbind_failed", text(answer.body.message));
      }
      const status = await call("/api/site/status", { slug, token }, api);
      const left = accountsIn(status.body);
      if (status.status !== 200 || (id ? left.some((item) => item.id === id) : left.length > 0)) throw new RemoteError("wechat_unbind_failed");
      return { body: status.body, api };
    } catch (error) {
      if (error instanceof RemoteError && error.code === "api_outdated") throw new RemoteError("wechat_unbind_unavailable");
      throw error;
    }
  };

  const userWechatUnbind = (slug: string, id?: string): Promise<void> =>
    serial(async () => void (await unbindWechat(slug, userToken(slug), userApi(slug), id)));

  const wechatUnbind = (id?: string): Promise<RemoteView> =>
    serial(async () => {
      const token = currentToken();
      if (!bound() || !token) throw new RemoteError("not_bound", "先用域名标识和连接口令绑定这台电脑。");
      const { body, api } = await unbindWechat(stored.subdomain, token, apiNow(), id);
      absorbPc(body, api);
      return view();
    });

  // The same code this PC's own address gets, asked for with the user's address and token instead.
  const userBindCode = (slug: string): Promise<BindCode> =>
    serial(async () => {
      const { answer } = await callNode("/api/site/bind-code", { slug, token: userToken(slug) }, userApi(slug));
      if (answer.status === 401) throw new RemoteError("token", text(answer.body.message) || "你的地址的连接口令已经失效，请联系管理员。");
      if (answer.status !== 200 || typeof answer.body.ticket !== "string") {
        throw new RemoteError(text(answer.body.error) || "bind_failed", text(answer.body.message));
      }
      return {
        image: text(answer.body.image),
        ticket: answer.body.ticket,
        ...(text(answer.body.scene) ? { scene: text(answer.body.scene) } : {}),
        expiresIn: Number(answer.body.expires_in) || 600,
        ...(text(answer.body.image_error) ? { imageError: text(answer.body.image_error) } : {}),
      };
    });

  /** Stops the tunnel and writes remote.json back to a fresh install: off, this PC's name, no token or password. */
  const reset = (): RemoteView => {
    epoch += 1;
    stop();
    if (poll) clearTimeout(poll);
    poll = null;
    stored = { ...defaults(), sealedToken: "" };
    plainToken = null;
    apiError = "";
    save();
    setStatus("off");
    syncUsers();
    return view();
  };

  /** Tries again right away (the page's 重试 button), with the waits starting over. */
  const retryNow = (): RemoteView => {
    if (stored.enabled) {
      attempts = 0;
      start();
    }
    return view();
  };

  /**
   * The domain in `next` differs from the one in use: put the binding made under the old domain aside, and bring back
   * the one made under the new domain if there was one, so changing back and forth needs no second binding. Without
   * one the binding stays as it was, which `otherDomain` then no longer counts: the page asks to bind again.
   */
  const switchDomain = (next: Stored) => {
    const domain = next.customDomain || shared.domain;
    if (domain === domainNow()) return;
    const kept = { ...(next.domainBindings ?? {}) };
    if (next.sealedToken && next.subdomain && next.boundDomain && next.boundDomain !== domain && !next.tokenDead) {
      kept[next.boundDomain] = {
        subdomain: next.subdomain,
        sealedToken: next.sealedToken,
        ...(next.assigned ? { assigned: next.assigned } : {}),
        ...(next.boundApi ? { boundApi: next.boundApi } : {}),
        ...(next.site ? { site: next.site } : {}),
      };
    }
    const earlier = kept[domain];
    if (earlier && next.boundDomain !== domain) {
      Object.assign(next, {
        subdomain: earlier.subdomain, sealedToken: earlier.sealedToken, assigned: earlier.assigned, boundDomain: domain,
        boundApi: earlier.boundApi, site: earlier.site,
      });
      next.tokenDead = undefined;
      next.wechat = undefined;
      plainToken = null;
      delete kept[domain];
    }
    if (Object.keys(kept).length) next.domainBindings = kept;
    else delete next.domainBindings;
  };

  const update = (change: RemoteUpdate): RemoteView => {
    const next: Stored = { ...stored };
    if (change.subdomain !== undefined) {
      const subdomain = String(change.subdomain).trim().toLowerCase();
      if (subdomain && !SUBDOMAIN.test(subdomain)) throw new RemoteError("bad_subdomain");
      next.subdomain = subdomain;
    }
    if (shared.lbDomain && (change.customDomain !== undefined || change.entryMode !== undefined)) {
      // 负载 / 直连: the domain typed is the one of the mode chosen (or the mode in use). An empty 负载域名 is the
      // config's again; 直连 needs a forwarding server's suffix.
      const mode: EntryMode = change.entryMode === "direct" || change.entryMode === "lb" ? change.entryMode : next.entryMode ?? "lb";
      const typed = change.customDomain === undefined ? undefined : String(change.customDomain ?? "").trim();
      const domain = typed ? cleanEntry(typed) : typed;
      if (domain === null) throw new RemoteError("bad_domain");
      if (mode === "direct") {
        const target = domain || (domain === undefined ? next.directDomain : "");
        if (!target) throw new RemoteError("bad_domain");
        next.directDomain = target;
        next.entryMode = "direct";
        next.customDomain = target;
      } else {
        if (domain !== undefined) {
          if (domain && domain !== shared.lbDomain) next.lbDomain = domain;
          else delete next.lbDomain;
        }
        delete next.entryMode;
        next.customDomain = next.lbDomain || shared.lbDomain;
      }
      switchDomain(next);
    } else if (change.customDomain !== undefined) {
      // Empty, or the shared server's own domain, is the default again.
      const typed = String(change.customDomain ?? "").trim();
      const domain = typed ? cleanEntry(typed) : "";
      if (domain === null) throw new RemoteError("bad_domain");
      if (domain && domain !== shared.domain) next.customDomain = domain;
      else delete next.customDomain;
      switchDomain(next);
    }
    if (typeof change.token === "string" && change.token.trim()) {
      if (change.token.length > 512) throw new RemoteError("bad_token");
      next.sealedToken = seal(change.token.trim());
      next.tokenDead = undefined;
      next.boundDomain = next.customDomain || shared.domain;
      plainToken = null;
    }
    if (typeof change.accessPassword === "string" && change.accessPassword) {
      if (change.accessPassword.length < ACCESS_PASSWORD_MIN || change.accessPassword.length > ACCESS_PASSWORD_MAX) throw new RemoteError("bad_access_password");
      next.accessHash = hashAccessPassword(change.accessPassword);
    }
    if (change.enabled !== undefined) next.enabled = Boolean(change.enabled);
    // Switching on puts this PC on the internet: not without an access password to sign in with.
    if (next.enabled && !stored.enabled && !next.accessHash) throw new RemoteError("access_password_required");
    const restart =
      next.enabled !== stored.enabled ||
      (next.enabled &&
        // The domain is in frpc's config when it is the owner's own, so changing it starts frpc again.
        (["subdomain", "sealedToken", "customDomain"] as const).some((key) => next[key] !== stored[key]));
    const domainChanged = (next.customDomain || shared.domain) !== domainNow();
    // A DNSMgr request still on its way belongs to the old domain: its answer must not land under the new one.
    if (domainChanged) epoch += 1;
    stored = next;
    save();
    if (restart) {
      attempts = 0;
      start();
    } else {
      status = { ...status, url: urlOf(stored) };
    }
    syncUsers();
    // The new domain's DNSMgr checks the binding brought back, binds an approved application again, and picks up
    // the applications still under review there.
    if (domainChanged) void refresh().catch(() => undefined);
    return view();
  };

  // ---- 用户管理: each user's approved address, connected by an frpc of its own ----

  interface UserRun {
    proc: FrpcProcess | null;
    token: string;
    /** The record's own frps it was started with, "" for this PC's. */
    server: string;
    state: RemoteState;
    previewReady: boolean;
    message: string;
    retry: NodeJS.Timeout | null;
    attempts: number;
    generation: number;
    forget: (() => void) | null;
  }
  let userSlugs: string[] = [];
  const userRuns = new Map<string, UserRun>();
  let userRunCount = 0;

  const userRecord = (slug: string) => records().find((item) => item.slug === slug && item.forUser);
  const userServer = (slug: string) => {
    const server = userRecord(slug)?.server;
    return server ? `${server.server}:${server.serverPort}` : "";
  };

  const stopUser = (slug: string) => {
    const run = userRuns.get(slug);
    if (!run) return;
    run.generation += 1;
    if (run.retry) clearTimeout(run.retry);
    run.forget?.();
    try {
      run.proc?.kill();
    } catch {
      /* already gone */
    }
    userRuns.delete(slug);
  };

  const launchUser = (slug: string, run: UserRun) => {
    const binary = frpcBinary();
    if (!binary) {
      run.state = "error";
      run.message = `MirrorMixCloud 自带的 frpc（${path.basename(deps.bundledFrpc ?? "frpc")}）不存在。`;
      return;
    }
    if (!existsSync(deps.dir)) mkdirSync(deps.dir, { recursive: true });
    const mine = ++run.generation;
    const runFile = path.join(deps.dir, `frpc-run-${process.pid}-u${++userRunCount}.toml`);
    const preview = deps.previewPort ? previewSubdomain(slug) : null;
    // Under an entry a user's address may be on another forwarding server than this PC's.
    const server = { ...frpsServer(), ...userRecord(slug)?.server };
    writeFileSync(runFile, frpcConfig({ enabled: true, subdomain: slug, ...server }, deps.localPort, run.token, deps.previewPort), { mode: 0o600 });
    let removed = false;
    const forget = () => {
      if (removed) return;
      removed = true;
      clearTimeout(timer);
      removeFile(runFile);
    };
    const timer = setTimeout(forget, 15_000);
    run.forget = forget;
    run.state = "starting";
    run.previewReady = false;
    run.message = "";
    const again = () => {
      if (run.retry || mine !== run.generation) return;
      const wait = retryMs(run.attempts);
      run.attempts += 1;
      run.retry = setTimeout(() => {
        run.retry = null;
        if (mine === run.generation && userRuns.get(slug) === run) launchUser(slug, run);
      }, wait);
    };
    try {
      run.proc = spawn(binary, ["-c", runFile], {});
    } catch {
      forget();
      run.state = "error";
      run.message = "frpc 没有启动。";
      again();
      return;
    }
    run.proc.onLine((line) => {
      forget();
      if (mine !== run.generation) return;
      const change = readFrpcLine(line);
      if (preview && aboutProxy(line, `mirrormix-${preview}`)) {
        if (change) run.previewReady = change.state === "connected";
        return;
      }
      if (!change) return;
      if (change.state === "connected") run.attempts = 0;
      if (change.state === "starting" && run.state === "connected") return;
      run.state = change.state;
      run.message = change.message;
      // frpc already retries while it is alive. Starting a second copy here competes for the user's own proxy names.
      // The token was reset, or the address is on another forwarding server now: ask, and syncUsers starts it anew.
      if (change.state === "error" && /口令/.test(change.message)) userRejected(slug);
    });
    run.proc.onExit(() => {
      forget();
      if (mine !== run.generation) return;
      run.proc = null;
      run.previewReady = false;
      if (run.state !== "error") {
        run.state = "error";
        run.message = "frpc 退出了，正在重新连接。";
      }
      again();
    });
  };

  /** Starts an frpc for each user with an approved address while remote access is on; stops the rest. */
  function syncUsers() {
    const want = new Map<string, string>();
    if (stored.enabled && !disposed) {
      for (const slug of userSlugs) {
        const record = userRecord(slug);
        const token = record?.status === "ready" ? opened(record.sealedToken) : null;
        if (token) want.set(slug, token);
      }
    }
    for (const [slug, run] of userRuns) if (want.get(slug) !== run.token || userServer(slug) !== run.server) stopUser(slug);
    for (const [slug, token] of want) {
      if (userRuns.has(slug)) continue;
      const run: UserRun = { proc: null, token, server: userServer(slug), state: "starting", previewReady: false, message: "", retry: null, attempts: 0, generation: 0, forget: null };
      userRuns.set(slug, run);
      launchUser(slug, run);
    }
  }

  const setUsers = (slugs: string[]) => {
    userSlugs = [...new Set(slugs.filter((slug) => SUBDOMAIN.test(slug)))];
    syncUsers();
  };

  const refreshUsers = async (): Promise<void> => {
    const failed = [...userRuns].filter(([, run]) => run.state === "error").map(([slug]) => slug);
    // Its token was reset or it was moved to another forwarding server, perhaps: ask about it as a refused one.
    for (const slug of failed) refusedUsers.add(slug);
    try {
      await refresh();
    } finally {
      // Whatever the server said, the person asked for another try now rather than after the wait.
      for (const slug of failed) if (userRuns.get(slug)?.state === "error") stopUser(slug);
      syncUsers();
    }
  };

  const userAddresses = (): Record<string, UserAddress> => {
    const result: Record<string, UserAddress> = {};
    for (const slug of new Set([...userSlugs, ...records().filter((item) => item.forUser).map((item) => item.slug)])) {
      const record = userRecord(slug);
      const run = userRuns.get(slug);
      result[slug] = {
        url: publicUrl(slug, recordSite(record) ?? siteNow()),
        application: record?.status ?? "none",
        message: record?.message ?? "",
        state: run ? run.state : "off",
        stateMessage: run ? run.message : record?.status === "ready" && !stored.enabled ? "外网访问没有开启，开启后会自动连上。" : "",
      };
    }
    return result;
  };

  if (stored.enabled) start();
  // Catch up with DNSMgr once at startup: approved while MirrorMixCloud was closed, a token reset, a WeChat account bound.
  if (records().some((record) => record.status === "pending") || (stored.subdomain && stored.sealedToken)) {
    poll = setTimeout(() => void refresh().catch(() => undefined), 1_000);
    poll.unref?.();
  }

  return {
    view,
    update,
    reset,
    retryNow,
    apply,
    deleteApplication,
    unbind,
    bind,
    refresh,
    bindCode,
    userWechat,
    userWechatUnbind,
    wechatUnbind,
    wechatAvatar: (hash) => avatars.get(hash) ?? null,
    userBindCode,
    setUsers,
    refreshUsers,
    userAddresses,
    origin: () => (stored.enabled ? urlOf(stored) || null : null),
    previewOrigin: (slug, targetLabel) => {
      if (!stored.enabled || !deps.previewPort || (slug && !userRuns.get(slug)?.previewReady)) return null;
      const account = slug ?? stored.subdomain;
      const name = shared.previewTargetHosts && targetLabel
        ? remotePreviewSubdomain(account, targetLabel)
        : previewSubdomain(account);
      const site = (slug ? recordSite(userRecord(slug)) : undefined) ?? siteNow();
      return name && site ? `https://${name}.${site}` : null;
    },
    hasAccessPassword: () => Boolean(stored.accessHash),
    checkAccess: (password) => accessPasswordMatches(stored.accessHash, password),
    token: (slug?: string) => {
      if (slug) {
        const record = records().find((item) => item.slug === slug && item.status === "ready");
        if (!record) return null;
        return opened(record.sealedToken) ?? (bound() && record.slug === stored.subdomain ? opened(stored.sealedToken) : null);
      }
      return opened(stored.sealedToken);
    },
    dispose: () => {
      disposed = true;
      if (poll) clearTimeout(poll);
      poll = null;
      stop();
      for (const slug of [...userRuns.keys()]) stopUser(slug);
    },
  };
}
