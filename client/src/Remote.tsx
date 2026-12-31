import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, type RemoteApplication, type RemoteBindCode, type RemoteView } from "./api";
import { CloseIcon, EyeIcon, EyeOffIcon, Spinner, TrashIcon, WeChatIcon } from "./icons";
import { ConfirmDialog } from "./ConfirmDialog";
import type { WechatAccount } from "../../src/shared/types";
import { WechatAccounts, bindLabel, newlyBound, replacesNote, takesSeveral } from "./WechatAccounts";

import { tr } from "./i18n";
const STATE_TEXT = (): Record<RemoteView["status"]["state"], string> => ({
  off: tr("未开启", "Off"),
  starting: tr("正在连接", "Connecting"),
  connected: tr("已连接", "Connected"),
  error: tr("没有连上", "Not connected"),
  unbound: tr("还没绑定", "Not bound"),
});

const RECORD_TEXT = (): Record<RemoteApplication["status"], string> => ({
  pending: tr("审核中", "Under review"),
  ready: tr("已通过", "Approved"),
  rejected: tr("未通过", "Turned down"),
});

/** Every PC answers under this domain on port 443. The server says so too; this covers an older server. */
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ACCESS_MIN = 6;

type Failure = { code?: string; detail?: string };

function errorText(failure: Failure | undefined): string {
  const code = failure?.code;
  if (failure?.detail) return failure.detail;
  if (code === "bad_subdomain") return tr("域名标识只能用小写字母、数字和中间的短横线，最长 63 个字符。", "The subdomain can use lowercase letters, digits and inner hyphens, up to 63 characters.");
  if (code === "bad_domain") return tr("域名格式不对，应类似 one.example.com，不带端口。", "That is not a domain. It should look like one.example.com, without a port.");
  if (code === "bad_access_password") return tr(`访问密码至少 ${ACCESS_MIN} 位。`, `The access password needs at least ${ACCESS_MIN} characters.`);
  if (code === "access_password_required") return tr("开启外网访问前要先设置访问密码。", "Set an access password before turning on remote access.");
  if (code === "api_unreachable") return tr("连不上地址服务器，稍后再试。", "Cannot reach the address server. Try again later.");
  if (code === "application_not_found") return tr("这条申请记录已不存在。", "This application record is gone.");
  return tr("没有完成。确认 MirrorMixCloud 还在运行，再试一次。", "Not done. Check that MirrorMixCloud is still running and try again.");
}

/** The image DNSMgr sends is WeChat's: JPEG as a rule, PNG in local testing. */
function imageUrl(base64: string): string {
  return `data:${base64.startsWith("/9j/") ? "image/jpeg" : "image/png"};base64,${base64}`;
}

/** Checks a subdomain before sending it; returns what is wrong, or "". */
function slugProblem(slug: string): string {
  return SUBDOMAIN.test(slug.trim().toLowerCase()) ? "" : errorText({ code: "bad_subdomain" });
}

function ConnectionTokenNotice({ application }: { application: string }) {
  const storageKey = `mirrormix.remoteTokenNotice.${application}`;
  const [show] = useState(() => {
    try {
      return localStorage.getItem(storageKey) !== "seen";
    } catch {
      return true;
    }
  });

  useEffect(() => {
    if (!show) return;
    try {
      localStorage.setItem(storageKey, "seen");
    } catch {
      // The reminder can still be shown when browser storage is unavailable.
    }
  }, [show, storageKey]);

  return show ? (
    <p className="remote-keep">
      {tr(
        "请妥善保管连接口令：换电脑、重装 MirrorMixCloud 后要用域名标识和它重新绑定。不要发给别人，拿到它的人能把这个地址绑到自己电脑上。",
        "Keep this token safe: you need it with the subdomain to bind again on another computer or after reinstalling. Do not share it; whoever has it can bind this address to their computer.",
      )}
    </p>
  ) : null;
}

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;


/**
 * How this computer gets its address (2026-12-24): 负载, where OneMgr's 负载服务器 at the 负载域名 picks the
 * forwarding server, or 直连, straight to one forwarding server named by its suffix. Neither takes a port: the
 * servers say which ports they use.
 */
function DomainRow({ view, onSaved }: { view: RemoteView; onSaved: (view: RemoteView) => void }) {
  const fallback = view.defaultLbDomain ?? "";
  const mode = view.entryMode === "direct" ? "direct" : "lb";
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<"lb" | "direct">(mode);
  const [lbValue, setLbValue] = useState("");
  const [directValue, setDirectValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const open = () => {
    setChoice(mode);
    setLbValue(view.lbDomain && view.lbDomain !== fallback ? view.lbDomain : "");
    setDirectValue(view.directDomain ?? "");
    setProblem("");
    setEditing(true);
  };
  const typed = choice === "lb" ? lbValue : directValue;
  const save = async () => {
    const domain = typed.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "").replace(/^\.+|\.+$/g, "");
    // An empty 负载域名 is the config's; 直连 needs a domain.
    if ((domain || choice === "direct") && !DOMAIN.test(domain)) return setProblem(errorText({ code: "bad_domain" }));
    setSaving(true);
    try {
      onSaved(await api.saveRemote({ entryMode: choice, customDomain: domain }));
      setEditing(false);
    } catch (failure) {
      setProblem(errorText(failure as Failure));
    } finally {
      setSaving(false);
    }
  };
  const field = (value: string, setValue: (value: string) => void, placeholder: string, label: string) => (
    <input
      type="text"
      value={value}
      placeholder={placeholder}
      autoComplete="off"
      spellCheck={false}
      aria-label={label}
      aria-invalid={Boolean(problem)}
      onChange={(event) => { setProblem(""); setValue(event.target.value); }}
      onKeyDown={(event) => {
        // The row sits inside the access password's form: Enter saves the domain, not that form.
        if (event.key === "Enter") { event.preventDefault(); void save(); }
        if (event.key === "Escape") setEditing(false);
      }}
    />
  );
  if (!editing) {
    return (
      <div className="remote-access remote-domain">
        <span className="remote-access-label">{tr("接入", "Via")}</span>
        <span className="remote-access-value">
          <code>{view.customDomain || fallback}</code>
          {mode === "direct" ? tr("直连", "Direct") : tr("负载", "Balancer")}
        </span>
        <button type="button" className="link-button" onClick={open}>{tr("更换", "Change")}</button>
      </div>
    );
  }
  return (
    <div className="remote-access remote-domain is-editing">
      <div className="remote-access-field" role="radiogroup" aria-label={tr("接入", "Via")}>
        <span>{tr("接入", "Via")}</span>
        <label className="remote-domain-choice">
          <input type="radio" name="remote-domain" checked={choice === "lb"} onChange={() => { setChoice("lb"); setProblem(""); }} />
          <span>{tr("负载", "Balancer")}</span>
        </label>
        {choice === "lb" && field(lbValue, setLbValue, fallback || "one.example.com", tr("负载域名", "Balancer domain"))}
        <label className="remote-domain-choice">
          <input type="radio" name="remote-domain" checked={choice === "direct"} onChange={() => { setChoice("direct"); setProblem(""); }} />
          <span>{tr("直连", "Direct")}</span>
        </label>
        {choice === "direct" && field(directValue, setDirectValue, "xjp.example.com", tr("执行/转发服务器的域名", "Forwarding server's domain"))}
      </div>
      <div className="remote-access-actions">
        <button type="button" className="quiet-button is-primary" disabled={saving || (choice === "direct" && !directValue.trim())} onClick={() => void save()}>
          {saving && <Spinner />}
          {tr("保存", "Save")}
        </button>
        <button type="button" className="link-button" onClick={() => setEditing(false)}>{tr("取消", "Cancel")}</button>
      </div>
      <p className={`remote-access-note${problem ? " is-error" : ""}`} role={problem ? "alert" : undefined}>
        {problem || (choice === "lb"
          ? tr(
            `负载：填 OneMgr 的负载域名，不带端口，留空就用 ${fallback}。申请时由负载分到某台执行/转发服务器，审核通过后自动绑定，地址以那台返回的为准。各个域名的申请记录和绑定分开保存，换回来时自动恢复。`,
            `Balancer: OneMgr's balancer domain, without a port; empty means ${fallback}. It picks a forwarding server for the application; once approved it binds by itself, at the address that server gives. Each domain keeps its own applications and binding, restored when you switch back.`,
          )
          : tr(
            "直连：填某台执行/转发服务器的域名，不带端口，例如 xjp.example.com。直接向 api.域名 申请，不经负载；那台的申请入口要在 443 上开着。各个域名的申请记录和绑定分开保存，换回来时自动恢复。",
            "Direct: a forwarding server's domain, without a port (xjp.example.com). The application goes straight to api.<domain>, not through a balancer; that server's application entry must answer on 443. Each domain keeps its own applications and binding, restored when you switch back.",
          ))}
      </p>
    </div>
  );
}

/** The subdomain field: the same for binding and for applying. */
function SlugField({
  slug,
  domain,
  disabled,
  onSlug,
  onEnter,
}: {
  slug: string;
  domain: string;
  disabled: boolean;
  onSlug: (value: string) => void;
  onEnter: () => void;
}) {
  return (
    <label className="remote-slug">
      <span>{tr("域名标识", "Subdomain")}</span>
      <div className="remote-suffix">
        <input
          value={slug}
          placeholder={tr("例如 office", "e.g. office")}
          autoComplete="off"
          spellCheck={false}
          maxLength={63}
          disabled={disabled}
          onChange={(event) => onSlug(event.target.value.toLowerCase())}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onEnter();
            }
          }}
        />
        <span>.{domain}</span>
      </div>
    </label>
  );
}

/**
 * Settings for reaching this PC from outside through the shared server.
 * 绑定: an approved address is bound to this PC by its subdomain, which gives it the connection token.
 * 申请: a subdomain goes to DNSMgr for review; the 申请记录 below follow it until approved.
 * 绑定微信 shows a mini program code: whoever scans it opens this PC from the MirrorMixCloud mini program.
 */
export function RemotePanel() {
  const [view, setView] = useState<RemoteView | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [access, setAccess] = useState("");
  const [showAccess, setShowAccess] = useState(false);
  /** The password row is open for typing: to set it, change it, or because switching on needs one first. */
  const [editingAccess, setEditingAccess] = useState(false);
  /** The switch was turned on with no password set: the row asks for one and switching on waits for it. */
  const [enableAfterAccess, setEnableAfterAccess] = useState(false);
  const [accessError, setAccessError] = useState("");
  const accessInput = useRef<HTMLInputElement>(null);
  // 绑定
  const [unbindOpen, setUnbindOpen] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [unbindError, setUnbindError] = useState("");
  const [bindSlug, setBindSlug] = useState<string | null>(null);
  const [bindToken, setBindToken] = useState("");
  const [showBindToken, setShowBindToken] = useState(false);
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState("");
  // 申请
  const [applyOpen, setApplyOpen] = useState(false);
  const [applySlug, setApplySlug] = useState("");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState("");
  const [applied, setApplied] = useState("");
  const [checking, setChecking] = useState(false);
  const [wechatOpen, setWechatOpen] = useState(false);
  /** Tokens shown in the application records (eye button), by subdomain. */
  const [shownTokens, setShownTokens] = useState<Record<string, string>>({});
  const [copiedSlug, setCopiedSlug] = useState("");
  const [deleteRecord, setDeleteRecord] = useState<RemoteApplication | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const revision = useRef(0);

  const load = useCallback(async () => {
    const before = revision.current;
    const unreadable = tr("读不到外网访问的设置。确认 MirrorMixCloud 还在运行。", "Cannot read the remote access settings. Check that MirrorMixCloud is still running.");
    try {
      const next = await api.remote();
      if (before !== revision.current) return;
      setView(next);
      // Read again after a restart: the warning from the missed read no longer holds.
      setError((current) => (current === unreadable ? "" : current));
    } catch {
      if (before === revision.current) setError(unreadable);
    }
  }, []);

  const [retrying, setRetrying] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const retryAt = view?.status.retryAt;
  useEffect(() => {
    if (!retryAt) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [retryAt]);

  /** Connects again at once instead of waiting for the next automatic try. */
  const retryNow = async () => {
    setRetrying(true);
    setError("");
    try {
      setView(await api.retryRemote());
    } catch (failure) {
      setError(errorText(failure as Failure));
    } finally {
      setRetrying(false);
    }
  };

  // The connection state changes on its own, so it is read again every two seconds while this is open.
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [load]);

  const closeAccess = () => {
    setEditingAccess(false);
    setEnableAfterAccess(false);
    setAccess("");
    setShowAccess(false);
    setAccessError("");
  };

  const toggle = async (enabled: boolean) => {
    // Switching on puts this computer on the internet: ask for the access password first when none is set.
    if (enabled && view && !view.hasAccessPassword) {
      setEnableAfterAccess(true);
      setEditingAccess(true);
      setAccessError("");
      window.setTimeout(() => accessInput.current?.focus(), 0);
      return;
    }
    setSaving(true);
    setError("");
    try {
      setView(await api.saveRemote({ enabled }));
      if (!enabled) closeAccess();
    } catch (failure) {
      setError(errorText(failure as Failure));
    } finally {
      setSaving(false);
    }
  };

  const saveAccess = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!editingAccess) return;
    if (access.length < ACCESS_MIN) {
      setAccessError(errorText({ code: "bad_access_password" }));
      accessInput.current?.focus();
      return;
    }
    setSaving(true);
    setAccessError("");
    try {
      setView(await api.saveRemote({ accessPassword: access, ...(enableAfterAccess ? { enabled: true } : {}) }));
      closeAccess();
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch (failure) {
      setAccessError(errorText(failure as Failure));
    } finally {
      setSaving(false);
    }
  };

  /** `token` empty: the record's own token (an application from this PC). */
  const bindWith = async (slug: string, token: string) => {
    const problem = slugProblem(slug);
    if (problem) {
      setBindError(problem);
      return;
    }
    setBinding(true);
    setBindError("");
    try {
      const key = token.trim() || (await api.remoteToken(slug)).token;
      if (!key) {
        setBindError(tr("请填写连接口令。", "Enter the connection token."));
        return;
      }
      setView(await api.bindRemote(slug.trim().toLowerCase(), key));
      setBindSlug(null);
      setBindToken("");
      setShowBindToken(false);
    } catch (failure) {
      setBindError(errorText(failure as Failure));
    } finally {
      setBinding(false);
    }
  };

  const apply = async () => {
    const problem = slugProblem(applySlug);
    if (problem) {
      setApplyError(problem);
      return;
    }
    setApplying(true);
    setApplyError("");
    try {
      setView(await api.applyRemote(applySlug.trim().toLowerCase()));
      setApplied(tr("已提交，等待审核。通过后连接口令会显示在下面的申请记录里，这台电脑也会自动绑定。", "Sent for review. Once approved, the connection token shows in the record below and this computer binds by itself."));
      setApplyOpen(false);
      setApplySlug("");
    } catch (failure) {
      setApplyError(errorText(failure as Failure));
    } finally {
      setApplying(false);
    }
  };

  const check = async () => {
    setChecking(true);
    setError("");
    try {
      setView(await api.refreshRemote());
    } catch (failure) {
      setError(errorText(failure as Failure));
    } finally {
      setChecking(false);
    }
  };

  const toggleToken = async (slug: string) => {
    if (shownTokens[slug] !== undefined) {
      setShownTokens(({ [slug]: _gone, ...rest }) => rest);
      return;
    }
    try {
      const { token } = await api.remoteToken(slug);
      setShownTokens((current) => ({ ...current, [slug]: token }));
    } catch {
      setError(tr("读不到保存的口令。", "Cannot read the saved token."));
    }
  };

  const copyToken = async (slug: string) => {
    try {
      const token = shownTokens[slug] ?? (await api.remoteToken(slug)).token;
      await navigator.clipboard.writeText(token);
      setCopiedSlug(slug);
      window.setTimeout(() => setCopiedSlug(""), 1500);
    } catch {
      setError(tr("没能复制，点「显示」后手动复制。", "Could not copy; show it and copy by hand."));
    }
  };

  /** 解绑: frpc stops and the token is forgotten; the form comes back with the subdomain filled in. */
  const unbind = async () => {
    setUnbinding(true);
    setUnbindError("");
    try {
      const next = await api.unbindRemote();
      revision.current += 1;
      setView(next);
      setBindSlug(null);
      setBindToken("");
      setBindError("");
      setUnbindOpen(false);
    } catch (failure) {
      setUnbindError(errorText(failure as Failure));
    } finally {
      setUnbinding(false);
    }
  };

  const removeApplication = async () => {
    if (!deleteRecord) return;
    const { slug } = deleteRecord;
    setDeleting(true);
    setDeleteError("");
    try {
      const next = await api.deleteRemoteApplication(slug);
      revision.current += 1;
      setView(next);
      setShownTokens(({ [slug]: _removed, ...rest }) => rest);
      setApplied("");
      setDeleteRecord(null);
    } catch (failure) {
      setDeleteError(errorText(failure as Failure));
    } finally {
      setDeleting(false);
    }
  };

  const unbindWechat = async (account: WechatAccount) => {
    const next = await api.unbindRemoteWechat(account.id);
    // A read of the view already on its way still has the account in it.
    revision.current += 1;
    setView(next);
  };

  if (!view) {
    return (
      <div className="remote-loading">
        {error ? <p className="banner is-warning">{error}</p> : <Spinner />}
      </div>
    );
  }

  const { state, message } = view.status;
  const domain = view.domain;
  // Where one applies and binds: the address itself may end up under a forwarding server's own suffix.
  const entry = view.customDomain || view.domain;
  const bindingInfo = view.binding ?? { bound: false, slug: "", wechat: false, wechats: [], nickname: "" };
  const records = (view.applications ?? []).filter((record) => !record.forUser);
  // The server's own: under a 指定域名 it is the forwarding server's suffix and port, as its DNSMgr said.
  const url = bindingInfo.bound ? view.status.url : "";
  const showBindForm = !bindingInfo.bound;
  // The form starts from the last binding (a token that stopped working is one click from binding again).
  const formSlug = bindSlug ?? bindingInfo.slug;

  const copyUrl = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the address is on screen to copy by hand */
    }
  };

  return (
    <form className="remote" onSubmit={(event) => void saveAccess(event)}>
      <div className={`remote-status is-${state}`} role="status" aria-live="polite">
        <div className="remote-status-line">
          {state === "starting" ? <Spinner /> : <span className="dot" aria-hidden="true" />}
          <strong>{state === "unbound" && bindingInfo.rebind ? tr("需要重新绑定", "Bind again") : STATE_TEXT()[state]}</strong>
          <button
            type="button"
            role="switch"
            aria-checked={view.enabled}
            aria-label={tr("开启外网访问", "Turn on remote access")}
            className="switch"
            disabled={saving || enableAfterAccess}
            onClick={() => void toggle(!view.enabled)}
          >
            <span />
          </button>
        </div>
        {view.enabled && url && (
          <div className="remote-url">
            {state === "connected" ? (
              <a href={url} target="_blank" rel="noreferrer">
                {url}
              </a>
            ) : (
              <span>{url}</span>
            )}
            <button type="button" className="link-button" onClick={() => void copyUrl()}>
              {copied ? tr("已复制", "Copied") : tr("复制地址", "Copy address")}
            </button>
          </div>
        )}
        {view.enabled && message && <p className="remote-message">{message}</p>}
        {/* Not connected: it tries again by itself after a growing wait, and can be told to try now. */}
        {view.enabled && state === "error" && view.hasToken && bindingInfo.bound && (
          <div className="remote-retry">
            <span>
              {view.status.retryAt && view.status.retryAt > now
                ? tr(`${Math.max(1, Math.ceil((view.status.retryAt - now) / 1000))} 秒后自动重试`, `Retrying in ${Math.max(1, Math.ceil((view.status.retryAt - now) / 1000))} s`)
                : tr("可以手动重试", "You can retry now")}
            </span>
            <button type="button" className="quiet-button" disabled={retrying || saving} onClick={() => void retryNow()}>
              {retrying ? <Spinner /> : null}
              {retrying ? tr("正在重试", "Retrying") : tr("立即重试", "Retry now")}
            </button>
          </div>
        )}
        {!view.enabled && !enableAfterAccess && (
          <p className="remote-message">
            {tr(
              `打开后用域名标识和连接口令绑定这台电脑，就能从外网打开 子域名.${domain}。还没有地址的，在下面申请。MirrorMixCloud 会在后台运行 frpc，退出时一起停止。`,
              `Once on, bind this computer with its subdomain and connection token, and open it at subdomain.${domain} from outside. No address yet? Apply below. MirrorMixCloud runs frpc in the background and stops it when it exits.`,
            )}
          </p>
        )}

        {/* 域名：默认的，或自己指定的。放在访问密码上面，访问密码缺失时的提示条仍是卡片的最后一行 */}
        <DomainRow view={view} onSaved={setView} />
        {/* 访问密码：从外网打开时登录用。开启外网访问必须先有它 */}
        <div className={`remote-access${editingAccess ? " is-editing" : ""}${!view.hasAccessPassword && view.enabled ? " is-missing" : ""}`}>
          {editingAccess ? (
            <>
              <label className="remote-access-field">
                <span>{enableAfterAccess ? tr("先设置访问密码", "Set an access password first") : view.hasAccessPassword ? tr("新的访问密码", "New access password") : tr("访问密码", "Access password")}</span>
                <div className="remote-secret">
                  <input
                    ref={accessInput}
                    type={showAccess ? "text" : "password"}
                    value={access}
                    placeholder={tr(`至少 ${ACCESS_MIN} 位`, `At least ${ACCESS_MIN} characters`)}
                    autoComplete="new-password"
                    spellCheck={false}
                    aria-invalid={Boolean(accessError)}
                    onChange={(event) => {
                      setAccessError("");
                      setAccess(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && !enableAfterAccess) closeAccess();
                    }}
                  />
                  <button
                    type="button"
                    className="remote-eye"
                    aria-label={showAccess ? tr("隐藏密码", "Hide password") : tr("显示密码", "Show password")}
                    aria-pressed={showAccess}
                    title={showAccess ? tr("隐藏密码", "Hide password") : tr("显示密码", "Show password")}
                    disabled={!access}
                    onClick={() => setShowAccess((shown) => !shown)}
                  >
                    {showAccess ? <EyeOffIcon /> : <EyeIcon />}
                  </button>
                </div>
              </label>
              <div className="remote-access-actions">
                <button type="submit" className="quiet-button is-primary" disabled={saving || !access}>
                  {saving && <Spinner />}
                  {enableAfterAccess ? tr("设置密码并开启", "Set password and turn on") : tr("保存密码", "Save password")}
                </button>
                <button type="button" className="link-button" onClick={closeAccess}>
                  {tr("取消", "Cancel")}
                </button>
              </div>
              <p className={`remote-access-note${accessError ? " is-error" : ""}`} role={accessError ? "alert" : undefined}>
                {accessError ||
                  tr(
                    "从外网打开这台电脑时要输入它。外网地址谁都能访问，密码请设得长一些，不要和别处的密码相同。",
                    "Asked for whenever this computer is opened from outside. Anyone can reach the address, so make it long and not one you use elsewhere.",
                  )}
              </p>
            </>
          ) : (
            <>
              <span className="remote-access-label">{tr("访问密码", "Access password")}</span>
              {view.hasAccessPassword ? (
                <span className="remote-access-value">
                  <span className="remote-access-dots" aria-hidden="true">••••••</span>
                  {saved ? tr("已保存", "Saved") : tr("已设置", "Set")}
                </span>
              ) : (
                <span className="remote-access-value is-missing">
                  {view.enabled
                    ? tr("还没设置，从外网打开时无法登录", "Not set: nobody can sign in from outside")
                    : tr("开启前要先设置", "Needed before turning on")}
                </span>
              )}
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setEditingAccess(true);
                  window.setTimeout(() => accessInput.current?.focus(), 0);
                }}
              >
                {view.hasAccessPassword ? tr("更换", "Change") : tr("设置", "Set")}
              </button>
            </>
          )}
        </div>
      </div>

      {error && <p className="banner is-warning">{error}</p>}

      {view.enabled && (
        <>
          {/* 绑定：域名标识 + 连接口令 */}
          <section className="remote-app" aria-labelledby="remote-bind-head">
            <div className="remote-app-head">
              <span className="remote-app-label" id="remote-bind-head">{tr("绑定", "Binding")}</span>
              <span className={`remote-badge is-${bindingInfo.bound ? "ready" : "none"}`}>{bindingInfo.bound ? tr("已绑定", "Bound") : tr("未绑定", "Not bound")}</span>
            </div>

            {showBindForm ? (
              <>
                <div className="remote-pair">
                  <SlugField
                    slug={formSlug}
                    domain={entry}
                    disabled={binding}
                    onSlug={(value) => {
                      setBindError("");
                      setBindSlug(value);
                    }}
                    onEnter={() => void bindWith(formSlug, bindToken)}
                  />
                  <label className="remote-slug">
                    <span>{tr("连接口令", "Connection token")}</span>
                    <div className="remote-secret">
                      <input
                        type={showBindToken ? "text" : "password"}
                        value={bindToken}
                        placeholder={tr("申请通过后得到的口令", "The token you got when approved")}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={binding}
                        onChange={(event) => {
                          setBindError("");
                          setBindToken(event.target.value);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void bindWith(formSlug, bindToken);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="remote-eye"
                        aria-label={showBindToken ? tr("隐藏口令", "Hide token") : tr("显示口令", "Show token")}
                        aria-pressed={showBindToken}
                        disabled={!bindToken}
                        onClick={() => setShowBindToken((shown) => !shown)}
                      >
                        {showBindToken ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </label>
                </div>
                {bindingInfo.error && !bindError && <p className="remote-message is-warning">{bindingInfo.error}</p>}
                {bindError && <p className="remote-message is-warning">{bindError}</p>}
                <div className="remote-row">
                  <button type="button" className="quiet-button is-primary" disabled={binding || !formSlug || !bindToken.trim()} onClick={() => void bindWith(formSlug, bindToken)}>
                    {binding && <Spinner />}
                    {tr("绑定", "Bind")}
                  </button>
                  <span className="remote-hint">{tr("填申请的域名标识和申请通过后得到的连接口令。这个地址正有电脑连着时绑不了。", "Enter the subdomain and the connection token you got when it was approved. Not possible while another computer is connected to it.")}</span>
                </div>
              </>
            ) : (
              <>
                <div className="remote-app-line">
                  <code>{bindingInfo.slug}.{domain}</code>
                  <button type="button" className="link-button" onClick={() => { setUnbindError(""); setUnbindOpen(true); }}>
                    {tr("解绑", "Unbind")}
                  </button>
                </div>
                {bindingInfo.error && <p className="remote-message is-warning">{bindingInfo.error}</p>}
                {/* 地址所在的服务器装了微信绑定才有：指定域名时是那台执行机（OneMgr 配好小程序密钥后装） */}
                {bindingInfo.wechatAvailable && <div className="remote-wechat">
                  {bindingInfo.wechats.length > 0 && <WechatAccounts accounts={bindingInfo.wechats} unbind={unbindWechat} />}
                  <div className="wechat-more">
                    <button type="button" className="remote-wechat-button" onClick={() => setWechatOpen(true)}>
                      <WeChatIcon size={18} />
                      <span>{bindLabel(bindingInfo.wechats)}</span>
                    </button>
                    {!bindingInfo.wechats.length ? (
                      <p>{tr("还没绑定微信。绑定后，在 MirrorMixCloud 小程序首页点一下就进这台电脑。可以绑多个微信。", "Not bound yet. Once bound, tap this computer on the MirrorMixCloud mini program's home page to open it. You can bind several WeChat accounts.")}</p>
                    ) : !takesSeveral(bindingInfo.wechats) && <p>{replacesNote()}</p>}
                  </div>
                </div>}
              </>
            )}
          </section>

          {/* 申请入口和申请记录：只列当前域名下的。指定域名时申请发到 api.域名 */}
          <section className="remote-apply-block" aria-labelledby="remote-apply-head">
            <div className="remote-app-head">
              <span className="remote-app-label" id="remote-apply-head">{tr("申请记录", "Applications")}</span>
              {records.some((record) => record.status === "pending") && (
                <button type="button" className="link-button" disabled={checking} onClick={() => void check()}>
                  {checking ? tr("正在刷新", "Refreshing") : tr("刷新状态", "Refresh")}
                </button>
              )}
              {!applyOpen && (
                <button type="button" className="link-button" onClick={() => { setApplyOpen(true); setApplied(""); }}>
                  {tr("申请地址", "Apply for an address")}
                </button>
              )}
            </div>

            {applyOpen && (
              <div className="remote-app">
                <SlugField
                  slug={applySlug}
                  domain={entry}
                  disabled={applying}
                  onSlug={(value) => {
                    setApplyError("");
                    setApplySlug(value);
                  }}
                  onEnter={() => void apply()}
                />
                {applyError && <p className="remote-message is-warning">{applyError}</p>}
                <div className="remote-row">
                  <button type="button" className="quiet-button is-primary" disabled={applying || !applySlug} onClick={() => void apply()}>
                    {applying && <Spinner />}
                    {tr("提交申请", "Apply")}
                  </button>
                  <button type="button" className="link-button" onClick={() => { setApplyOpen(false); setApplyError(""); }}>
                    {tr("取消", "Cancel")}
                  </button>
                  <span className="remote-hint">{tr("域名标识就是你的地址，申请过的别人不能再用。提交后由管理员审核。", "The subdomain is your address; once applied for, nobody else can take it. An administrator reviews it.")}</span>
                </div>
              </div>
            )}
            {applied && <p className="remote-message">{applied}</p>}

            {records.length ? (
              <ul className="remote-records">
                {records.map((record) => (
                  <li className="remote-application-record" key={record.slug}>
                    <div className="remote-record-main">
                      <code>{record.slug}.{record.site || domain}</code>
                    </div>
                    <span className={`remote-badge is-${record.status}`}>{RECORD_TEXT()[record.status]}</span>
                    {record.status === "rejected" && record.message && <p className="remote-message is-warning">{tr(`原因：${record.message}`, `Reason: ${record.message}`)}</p>}
                    {record.status === "ready" && record.hasToken && (
                      <div className="remote-record-token">
                        <span>{tr("连接口令", "Connection token")}</span>
                        <code>{shownTokens[record.slug] ?? "••••••••••••"}</code>
                        <button type="button" className="link-button" onClick={() => void toggleToken(record.slug)}>
                          {shownTokens[record.slug] !== undefined ? tr("隐藏", "Hide") : tr("显示", "Show")}
                        </button>
                        <button type="button" className="link-button" onClick={() => void copyToken(record.slug)}>
                          {copiedSlug === record.slug ? tr("已复制", "Copied") : tr("复制", "Copy")}
                        </button>
                        <ConnectionTokenNotice
                          key={`${record.slug}:${record.submittedAt}`}
                          application={`${record.slug}:${record.submittedAt}`}
                        />
                      </div>
                    )}
                    {record.status === "ready" && !record.current && (
                      <div className="remote-record-token">
                        {record.bindError && <span className="remote-message is-warning">{record.bindError}</span>}
                        {record.hasToken && (
                          <button type="button" className="quiet-button" disabled={binding} onClick={() => void bindWith(record.slug, "")}>
                            {tr("绑定到这台电脑", "Bind to this computer")}
                          </button>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      className="icon-button remote-record-delete"
                      title={tr("删除申请记录", "Delete application record")}
                      aria-label={tr(`删除 ${record.slug} 的申请记录`, `Delete the application record for ${record.slug}`)}
                      disabled={applying || binding || checking || deleting}
                      onClick={() => {
                        setDeleteError("");
                        setDeleteRecord(record);
                      }}
                    >
                      <TrashIcon />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              !applyOpen && <p className="remote-message">{tr("还没有从这台电脑申请过地址。", "No applications from this computer yet.")}</p>
            )}
          </section>
        </>
      )}

      {unbindOpen && (
        <ConfirmDialog
          title={tr(`解绑 ${bindingInfo.slug}.${domain}？`, `Unbind ${bindingInfo.slug}.${domain}?`)}
          confirmLabel={tr("解绑", "Unbind")}
          busyLabel={tr("正在解绑", "Unbinding")}
          danger
          centered
          busy={unbinding}
          error={unbindError}
          onConfirm={() => void unbind()}
          onCancel={() => setUnbindOpen(false)}
        >
          <p>{tr("解绑后外网连接会断开，这台电脑不再保存这个地址的连接口令。之后要用，填域名标识和连接口令重新绑定。", "The remote connection stops and this computer forgets the address's connection token. To use it again, bind with the subdomain and token.")}</p>
          {!records.some((record) => record.slug === bindingInfo.slug && record.hasToken) && (
            <p>{tr("这个地址不是从这台电脑申请的，申请记录里没有它的口令，请先保存好连接口令。", "This address was not applied for from this computer, so no record keeps its token: save the token first.")}</p>
          )}
        </ConfirmDialog>
      )}

      {deleteRecord && (
        <ConfirmDialog
          title={tr(`删除 ${deleteRecord.slug} 的申请记录？`, `Delete the application record for ${deleteRecord.slug}?`)}
          confirmLabel={tr("删除记录", "Delete record")}
          busyLabel={tr("正在删除", "Deleting")}
          danger
          centered
          busy={deleting}
          error={deleteError}
          onConfirm={() => void removeApplication()}
          onCancel={() => setDeleteRecord(null)}
        >
          <p>{tr("删除后，这台电脑会停止跟踪这条申请。地址服务器仍会保留原申请。", "This computer will stop tracking the application. The address server will keep the original application.")}</p>
          {deleteRecord.current ? (
            <p>{tr("当前绑定和外网连接会继续使用。", "The current binding and remote connection will stay active.")}</p>
          ) : deleteRecord.hasToken && (
            <p>{tr("如需以后绑定这个地址，请先复制并保存连接口令。", "Copy and save the connection token first if you plan to bind this address later.")}</p>
          )}
        </ConfirmDialog>
      )}

      {wechatOpen && (
        <BindDialog
          start={view.binding.wechats}
          loadCode={api.remoteBindCode}
          check={async () => {
            const next = await api.refreshRemote();
            setView(next);
            return next.binding.wechats;
          }}
          onClose={() => setWechatOpen(false)}
        />
      )}
    </form>
  );
}

/**
 * 绑定微信: a mini program code that lasts 10 minutes. Scanning it with WeChat opens the mini program, which asks
 * for the avatar and nickname and adds that WeChat account to this PC's address. The dialog notices and closes.
 */
export function BindDialog({
  start,
  loadCode,
  check,
  hint,
  onClose,
}: {
  /** The accounts bound when the dialog opened: a newer one means someone just scanned and confirmed. */
  start: WechatAccount[];
  loadCode: () => Promise<RemoteBindCode>;
  /** The accounts bound now. */
  check: () => Promise<WechatAccount[]>;
  /** What binding does, in place of the line for this PC's own address. */
  hint?: string;
  onClose: () => void;
}) {
  const [code, setCode] = useState<RemoteBindCode | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [expiresAt, setExpiresAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [done, setDone] = useState("");
  // The accounts as they were when the dialog opened, not as the page underneath reads them since.
  const before = useRef(start);
  // The page underneath reads the connection state every 2 s and renders again, with a new `check` and `onClose` each
  // time. The timers below must not start over for that: the 3 s one then never ran out, so nobody asked whether the
  // code had been scanned, and it stayed up after the binding. They take the latest ones from here instead.
  const latest = useRef({ check, onClose });
  latest.current = { check, onClose };
  /** Closed by hand, maybe right after the scan: ask once more, so the page underneath shows the binding at once. */
  const dismiss = useCallback(() => {
    latest.current.check().catch(() => undefined);
    latest.current.onClose();
  }, []);

  const fetchCode = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await loadCode();
      const at = Date.now();
      setCode(next);
      setNow(at);
      setExpiresAt(at + next.expiresIn * 1000);
    } catch (failure) {
      setError(errorText(failure as Failure));
    } finally {
      setLoading(false);
    }
  }, [loadCode]);

  useEffect(() => {
    void fetchCode();
  }, [fetchCode]);

  // Ask DNSMgr whether the code was scanned and confirmed, 3 s after the last answer, so slow answers do not pile up.
  useEffect(() => {
    if (done) return;
    let timer = 0;
    let stopped = false;
    const ask = async () => {
      try {
        const added = newlyBound(before.current, await latest.current.check());
        if (!stopped && added) return setDone(added.nickname || tr("微信", "WeChat"));
      } catch {
        /* keep showing the code; the next time tries again */
      }
      if (!stopped) timer = window.setTimeout(ask, 3000);
    };
    timer = window.setTimeout(ask, 3000);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [done]);

  // The time left on the code.
  useEffect(() => {
    if (done) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [done]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => latest.current.onClose(), 1600);
    return () => window.clearTimeout(timer);
  }, [done]);

  useEffect(() => {
    // Escape closes this dialog only, not the settings underneath: handle it first and stop it there.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dismiss]);

  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const expired = Boolean(code?.image) && left === 0;

  return (
    <div className="modal-backdrop remote-bind-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
      <section className="remote-bind" role="dialog" aria-modal="true" aria-labelledby="remote-bind-title">
        <header>
          <h3 id="remote-bind-title">{tr("用微信扫码绑定", "Scan with WeChat to bind")}</h3>
          <button type="button" className="remote-eye" aria-label={tr("关闭", "Close")} onClick={dismiss}>
            <CloseIcon />
          </button>
        </header>
        <p>{hint ?? tr("用微信扫，或在 MirrorMixCloud 小程序的「我的」里点「扫一扫」。绑定后这台电脑会出现在小程序首页。一个微信可以绑多台，一台也可以绑多个微信。管理员也会看到你的微信头像和昵称。", "Scan with WeChat, or with 扫一扫 under 我的 in the MirrorMixCloud mini program. This computer then appears on the mini program's home page. One WeChat can bind several computers, and one computer several WeChat accounts. The administrator sees the avatar and nickname.")}</p>
        {(done || loading || code) && (
          <div className={`remote-bind-code${expired ? " is-expired" : ""}`}>
            {done ? (
              <div className="remote-bind-done">
                <WeChatIcon size={28} />
                <strong>{tr(`已绑定：${done}`, `Bound: ${done}`)}</strong>
              </div>
            ) : loading && !code ? (
              <Spinner />
            ) : code?.image ? (
              <img src={imageUrl(code.image)} alt={tr("绑定微信的小程序码", "Mini program code for binding WeChat")} width={220} height={220} />
            ) : code ? (
              <div className="remote-bind-fallback">
                <span>{code.imageError || tr("没有生成小程序码。", "No mini program code.")}</span>
                <button type="button" className="quiet-button" disabled={loading} onClick={() => void fetchCode()}>
                  {loading && <Spinner />}
                  {tr("再试一次", "Try again")}
                </button>
              </div>
            ) : null}
            {expired && !done && (
              <button type="button" className="quiet-button" onClick={() => void fetchCode()}>
                {tr("二维码已过期，点这里刷新", "Expired. Get a new code")}
              </button>
            )}
          </div>
        )}
        {error && <p className="banner is-warning">{error}</p>}
        {error && !code && (
          <div className="remote-bind-foot">
            <span />
            <button type="button" className="quiet-button" disabled={loading} onClick={() => void fetchCode()}>
              {loading && <Spinner />}
              {tr("再试一次", "Try again")}
            </button>
          </div>
        )}
        {!done && code?.image && !expired && (
          <p className="remote-bind-foot">
            <span>{tr(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 后过期`, `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`)}</span>
            <button type="button" className="link-button" disabled={loading} onClick={() => void fetchCode()}>
              {tr("换一个", "New code")}
            </button>
          </p>
        )}
      </section>
    </div>
  );
}
