import { useState } from "react";
import type { WechatAccount } from "../../src/shared/types";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { WeChatIcon } from "./icons";
import { errorText } from "./text";

/** Why reading, binding or unlinking did not work, in the server's own words when it has some. */
export function wechatError(failure: unknown) {
  const { code, detail } = failure as { code?: string; detail?: string };
  if (code === "wechat_unbind_unavailable") {
    return tr("地址服务器暂不支持解绑微信，请联系管理员。", "The address server does not yet support unlinking WeChat. Contact your administrator.");
  }
  return detail || errorText(code);
}

/**
 * The account that was bound since `before` was read, if any. Binding makes an account the latest one, also when the
 * same person scans again; one that was unlinked meanwhile leaves only older ones, which are not news.
 */
export function newlyBound(before: WechatAccount[], now: WechatAccount[]): WechatAccount | null {
  const last = now.at(-1);
  if (!last) return null;
  if (!before.length) return last;
  return (last.boundAt ?? 0) > Math.max(...before.map((item) => item.boundAt ?? 0)) ? last : null;
}

/** The address's server takes several accounts: it names each one. An older one keeps a single account, without a name. */
export const takesSeveral = (accounts: WechatAccount[]) => accounts.every((item) => item.id);

/** What the button that shows a code says, with these accounts bound already. */
export function bindLabel(accounts: WechatAccount[]) {
  if (!accounts.length) return tr("绑定微信", "Bind WeChat");
  return takesSeveral(accounts) ? tr("再绑一个微信", "Bind another WeChat") : tr("换一个微信", "Bind a different WeChat");
}

/** Said beside that button when binding another account would replace the one there is. */
export const replacesNote = () =>
  tr("这个地址所在的服务器还只能绑一个微信，再绑会换掉现在的。管理员在 OneMgr 里更新这台服务器后，就能绑多个。", "The server this address is on keeps one WeChat only: binding another replaces it. Once the administrator updates that server in OneMgr, it takes several.");

function WechatProfile({ account }: { account: WechatAccount }) {
  return (
    <span className="wechat-profile">
      <span className="wechat-avatar" aria-hidden="true">
        <WeChatIcon size={18} />
        {account.avatarUrl && (
          <img
            key={account.avatarUrl}
            src={account.avatarUrl}
            alt=""
            referrerPolicy="no-referrer"
            onError={(event) => { event.currentTarget.hidden = true; }}
          />
        )}
      </span>
      <span className="wechat-profile-text">
        <strong>{account.nickname || tr("没有昵称的微信", "WeChat without a nickname")}</strong>
        {account.boundAt ? <small>{tr(`${new Date(account.boundAt * 1000).toLocaleDateString("zh-CN")} 绑定`, `Bound ${new Date(account.boundAt * 1000).toLocaleDateString("en")}`)}</small> : null}
      </span>
    </span>
  );
}

/** The WeChat accounts bound to one address, each with its own 解绑. `row` is the class of a line on the page it is in. */
export function WechatAccounts({ accounts, unbind, row = "" }: {
  accounts: WechatAccount[];
  /** Unlinks this one and updates what the page shows; throws when it did not work. */
  unbind: (account: WechatAccount) => Promise<void>;
  row?: string;
}) {
  const [asked, setAsked] = useState<WechatAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm(account: WechatAccount) {
    setBusy(true);
    setError("");
    try {
      await unbind(account);
      setAsked(null);
    } catch (failure) {
      setError(wechatError(failure));
    } finally {
      setBusy(false);
    }
  }

  const name = (account: WechatAccount) => account.nickname || tr("这个微信", "this WeChat");
  return (
    <>
      <ul className="wechat-accounts" aria-label={tr("已绑定的微信", "Bound WeChat accounts")}>
        {accounts.map((account, index) => (
          <li key={account.id ?? index} className={`wechat-account ${row}`.trim()}>
            <WechatProfile account={account} />
            <button
              type="button"
              className="link-button danger"
              aria-label={tr(`解绑 ${name(account)}`, `Unlink ${name(account)}`)}
              onClick={() => { setError(""); setAsked(account); }}
            >
              {tr("解绑", "Unlink")}
            </button>
          </li>
        ))}
      </ul>
      {asked && (
        <ConfirmDialog
          title={tr(`解绑 ${name(asked)}？`, `Unlink ${name(asked)}?`)}
          confirmLabel={tr("解绑", "Unlink")}
          busyLabel={tr("正在解绑", "Unlinking")}
          danger
          busy={busy}
          error={error}
          onConfirm={() => void confirm(asked)}
          onCancel={() => setAsked(null)}
        >
          <p>
            {accounts.length > 1
              ? tr("它的小程序首页不再有这个入口，别的微信不受影响。要再用，重新扫码绑定。", "Its mini program home page no longer has this entry. The other accounts stay bound. Scan a code to bind it again.")
              : tr("它的小程序首页不再有这个入口。要再用，重新扫码绑定。", "Its mini program home page no longer has this entry. Scan a code to bind it again.")}
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
