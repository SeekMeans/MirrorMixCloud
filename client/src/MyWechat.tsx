import { useCallback, useEffect, useState } from "react";
import type { WechatAccount, WechatBinding } from "../../src/shared/types";
import { api } from "./api";
import { tr } from "./i18n";
import { ChevronIcon, WeChatIcon } from "./icons";
import { BindDialog } from "./Remote";
import { WechatAccounts, bindLabel, replacesNote, takesSeveral, wechatError } from "./WechatAccounts";

/** How a 用户管理 user's own address stands with WeChat, and the dialog that binds one more account. */
function useMyWechat() {
  const [state, setState] = useState<WechatBinding | null>(null);
  const [error, setError] = useState("");
  const [binding, setBinding] = useState(false);
  const close = useCallback(() => setBinding(false), []);
  const read = useCallback(async () => {
    try {
      const next = await api.myWechat();
      setState(next);
      setError("");
      return next.accounts;
    } catch (failure) {
      setError(wechatError(failure));
      throw failure;
    }
  }, []);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);
  const accounts = state?.accounts ?? [];

  const overlay = binding ? (
    <BindDialog
      start={accounts}
      loadCode={api.myWechatCode}
      check={read}
      hint={tr(
        "绑定后，你的账号会出现在这个微信的 MirrorMixCloud 小程序首页，点一下进入，不用再输入密码。",
        "Once bound, your account is on the home page of the MirrorMixCloud mini program in this WeChat. Tap it to enter, without the password.",
      )}
      onClose={close}
    />
  ) : null;
  return {
    accounts,
    error,
    summary: state ? tr("未绑定", "Not bound") : error ? tr("暂时读不到", "Unavailable") : tr("正在读取", "Reading"),
    overlay,
    loading: !state && !error,
    /** The server this user's address is on cannot bind WeChat: nothing is offered. */
    hidden: state?.available === false,
    bind: () => setBinding(true),
    unbind: async (account: WechatAccount) => {
      setState(await api.unbindMyWechat(account.id));
      setError("");
    },
  };
}

/** 绑定微信 as rows of the mobile settings page: the accounts bound, then the one that binds another. */
export function MyWechatRow() {
  const wechat = useMyWechat();
  if (wechat.hidden) return null;
  const { accounts } = wechat;
  return (
    <>
      {accounts.length > 0 && <WechatAccounts accounts={accounts} unbind={wechat.unbind} row="pref-row is-static" />}
      <button type="button" className="pref-row" disabled={wechat.loading} onClick={wechat.bind} title={wechat.error || undefined}>
        <span className="pref-icon"><WeChatIcon size={18} /></span>
        <span className="pref-title">{bindLabel(accounts)}</span>
        {!accounts.length && <span className="pref-value">{wechat.summary}</span>}
        <span className="pref-caret"><ChevronIcon /></span>
      </button>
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
  const { accounts } = wechat;
  const button = (
    <button type="button" className="quiet-button" disabled={wechat.loading} onClick={wechat.bind}>
      <WeChatIcon />
      {bindLabel(accounts)}
    </button>
  );
  if (accounts.length) {
    return (
      <div className="wechat-bound">
        <WechatAccounts accounts={accounts} unbind={wechat.unbind} />
        <div className="wechat-more">
          {button}
          {!takesSeveral(accounts) && <p>{replacesNote()}</p>}
        </div>
        {wechat.overlay}
      </div>
    );
  }
  return (
    <div className="setting is-inline-control">
      <div className="setting-label">
        <p>{wechat.error || tr(`绑定后，在 MirrorMixCloud 小程序首页点一下就进入你的账号。可以绑多个微信。现在：${wechat.summary}`, `Once bound, tap your account on the MirrorMixCloud mini program's home page to open it. You can bind several WeChat accounts. Now: ${wechat.summary}`)}</p>
      </div>
      <div className="setting-control">{button}</div>
      {wechat.overlay}
    </div>
  );
}
