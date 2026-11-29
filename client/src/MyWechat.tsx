import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { tr } from "./i18n";
import { ChevronIcon, WeChatIcon } from "./icons";
import { BindDialog } from "./Remote";
import { errorText } from "./text";

type Wechat = { bound: boolean; nickname: string; boundAt?: number };

/** How a 用户管理 user's own address stands with WeChat, and the dialog that binds one. */
function useMyWechat() {
  const [state, setState] = useState<Wechat | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const read = useCallback(async () => {
    try {
      const next = await api.myWechat();
      setState(next);
      setError("");
      return next;
    } catch (failure) {
      const reason = failure as { code?: string; message?: string };
      setError(reason.message || errorText(reason.code));
      throw failure;
    }
  }, []);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);
  const summary = state
    ? state.bound
      ? tr(`已绑定${state.nickname ? `：${state.nickname}` : ""}`, `Bound${state.nickname ? `: ${state.nickname}` : ""}`)
      : tr("未绑定", "Not bound")
    : error
      ? tr("暂时读不到", "Unavailable")
      : tr("正在读取", "Reading");
  const dialog = open ? (
    <BindDialog
      start={`${state?.bound ?? false}:${state?.boundAt ?? ""}`}
      loadCode={api.myWechatCode}
      check={read}
      hint={tr(
        "绑定后，用这个微信打开 MirrorMixCloud 小程序就直接进入你的账号，不用再输入密码。",
        "Once bound, opening the MirrorMixCloud mini program with this WeChat goes straight to your account, without the password.",
      )}
      onClose={() => setOpen(false)}
    />
  ) : null;
  return { state, error, summary, dialog, open: () => setOpen(true) };
}

/** 绑定微信 as a row of a phone's 账号 page. */
export function MyWechatRow() {
  const wechat = useMyWechat();
  return (
    <>
      <button type="button" className="pref-row" onClick={wechat.open} title={wechat.error || undefined}>
        <span className="pref-icon"><WeChatIcon size={18} /></span>
        <span className="pref-title">{tr("绑定微信", "Bind WeChat")}</span>
        <span className="pref-value">{wechat.summary}</span>
        <span className="pref-caret"><ChevronIcon /></span>
      </button>
      {wechat.dialog}
    </>
  );
}

/** 绑定微信 as a setting of the desktop 账号 dialog. */
export function MyWechatSetting() {
  const wechat = useMyWechat();
  return (
    <div className="setting is-inline-control">
      <div className="setting-label">
        <h3>{tr("绑定微信", "Bind WeChat")}</h3>
        <p>{wechat.error || tr(`绑定后，用微信打开 MirrorMixCloud 小程序就直接进入你的账号。现在：${wechat.summary}`, `Once bound, the MirrorMixCloud mini program opens your account. Now: ${wechat.summary}`)}</p>
      </div>
      <div className="setting-control">
        <button type="button" className="quiet-button" onClick={wechat.open}>
          <WeChatIcon />
          {wechat.state?.bound ? tr("换一个微信", "Bind another") : tr("绑定微信", "Bind WeChat")}
        </button>
      </div>
      {wechat.dialog}
    </div>
  );
}
