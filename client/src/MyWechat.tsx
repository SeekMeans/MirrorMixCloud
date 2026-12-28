import { useCallback, useEffect, useState } from "react";
import type { WechatBinding } from "../../src/shared/types";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { ChevronIcon, WeChatIcon } from "./icons";
import { BindDialog } from "./Remote";
import { errorText } from "./text";

function wechatError(failure: unknown) {
  const { code, detail } = failure as { code?: string; detail?: string };
  if (code === "wechat_unbind_unavailable") {
    return tr("地址服务器暂不支持解绑微信，请联系管理员。", "The address server does not yet support unlinking WeChat. Contact your administrator.");
  }
  return detail || errorText(code);
}

/** How a 用户管理 user's own address stands with WeChat, and the dialog that binds one. */
function useMyWechat() {
  const [state, setState] = useState<WechatBinding | null>(null);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"bind" | "unbind" | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [unlinkError, setUnlinkError] = useState("");
  const close = useCallback(() => setDialog(null), []);
  const read = useCallback(async () => {
    try {
      const next = await api.myWechat();
      setState(next);
      setError("");
      return next;
    } catch (failure) {
      setError(wechatError(failure));
      throw failure;
    }
  }, []);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);
  const summary = state ? tr("未绑定", "Not bound") : error ? tr("暂时读不到", "Unavailable") : tr("正在读取", "Reading");

  async function unlink() {
    setUnlinking(true);
    setUnlinkError("");
    try {
      setState(await api.unbindMyWechat());
      setError("");
      close();
    } catch (failure) {
      setUnlinkError(wechatError(failure));
    } finally {
      setUnlinking(false);
    }
  }

  const overlay = dialog === "bind" ? (
    <BindDialog
      start={`${state?.bound ?? false}:${state?.boundAt ?? ""}`}
      loadCode={api.myWechatCode}
      check={read}
      hint={tr(
        "绑定后，你的账号会出现在这个微信的 MirrorMixCloud 小程序首页，点一下进入，不用再输入密码。",
        "Once bound, your account is on the home page of the MirrorMixCloud mini program in this WeChat. Tap it to enter, without the password.",
      )}
      onClose={close}
    />
  ) : dialog === "unbind" ? (
    <ConfirmDialog
      title={tr("解绑微信？", "Unlink WeChat?")}
      confirmLabel={tr("解绑", "Unlink")}
      busyLabel={tr("正在解绑", "Unlinking")}
      danger
      busy={unlinking}
      error={unlinkError}
      onConfirm={() => void unlink()}
      onCancel={close}
    >
      <p>{tr("解绑后，需要重新绑定才能用这个微信直接打开你的账号。", "After unlinking, link WeChat again to open your account directly from the mini program.")}</p>
    </ConfirmDialog>
  ) : null;
  return {
    binding: state?.bound ? state : null,
    error,
    summary,
    overlay,
    loading: !state && !error,
    /** The server this user's address is on cannot bind WeChat: nothing is offered. */
    hidden: state?.available === false,
    bind: () => setDialog("bind"),
    unbind: () => {
      setUnlinkError("");
      setDialog("unbind");
    },
  };
}

function WechatProfile({ binding }: { binding: WechatBinding }) {
  return (
    <span className="wechat-profile">
      <span className="wechat-avatar" aria-hidden="true">
        <WeChatIcon size={18} />
        {binding.avatarUrl && (
          <img
            key={binding.avatarUrl}
            src={binding.avatarUrl}
            alt=""
            referrerPolicy="no-referrer"
            onError={(event) => { event.currentTarget.hidden = true; }}
          />
        )}
      </span>
      <span className="wechat-profile-text">
        <strong>{binding.nickname || tr("微信", "WeChat")}</strong>
        <small>{tr("已绑定微信", "WeChat linked")}</small>
      </span>
    </span>
  );
}

/** 绑定微信 as a row of the mobile settings page. */
export function MyWechatRow() {
  const wechat = useMyWechat();
  if (wechat.hidden) return null;
  return (
    <>
      {wechat.binding ? (
        <div className="pref-row is-static wechat-setting">
          <WechatProfile binding={wechat.binding} />
          <button type="button" className="link-button danger" onClick={wechat.unbind}>{tr("解绑", "Unlink")}</button>
        </div>
      ) : (
        <button type="button" className="pref-row" disabled={wechat.loading} onClick={wechat.bind} title={wechat.error || undefined}>
          <span className="pref-icon"><WeChatIcon size={18} /></span>
          <span className="pref-title">{tr("绑定微信", "Bind WeChat")}</span>
          <span className="pref-value">{wechat.summary}</span>
          <span className="pref-caret"><ChevronIcon /></span>
        </button>
      )}
      {wechat.overlay}
    </>
  );
}

/** The desktop WeChat settings section. */
export function MyWechatSetting() {
  const wechat = useMyWechat();
  // Reached from the settings list, so say why there is nothing to do rather than show an empty page.
  if (wechat.hidden) {
    return <p className="remote-hint">{tr("你的地址所在的服务器还不能绑定微信，请联系管理员。", "The server your address is on cannot link WeChat yet. Contact your administrator.")}</p>;
  }
  return (
    <div className="setting is-inline-control">
      <div className="setting-label">
        {wechat.binding ? <WechatProfile binding={wechat.binding} /> : (
          <p>{wechat.error || tr(`绑定后，在 MirrorMixCloud 小程序首页点一下就进入你的账号。现在：${wechat.summary}`, `Once bound, tap your account on the MirrorMixCloud mini program's home page to open it. Now: ${wechat.summary}`)}</p>
        )}
      </div>
      <div className="setting-control">
        {wechat.binding ? (
          <button type="button" className="quiet-button danger" onClick={wechat.unbind}>{tr("解绑", "Unlink")}</button>
        ) : (
          <button type="button" className="quiet-button" disabled={wechat.loading} onClick={wechat.bind}>
            <WeChatIcon />
            {tr("绑定微信", "Bind WeChat")}
          </button>
        )}
      </div>
      {wechat.overlay}
    </div>
  );
}
