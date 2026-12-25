import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiRequest } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { RefreshIcon, Spinner } from "./icons";
import { tr } from "./i18n";
import { byServer } from "./platform";

/** One user as the server lists them. */
export interface UserRow {
  slug: string;
  name: string;
  createdAt: number;
  disabled: boolean;
  /** Reaches everything from their own address and sees the usage. */
  admin: boolean;
  folder: string;
  folderExists: boolean;
}

/** A user's address: its application with DNSMgr and its own frpc. */
export interface UserAddress {
  url: string;
  application: "none" | "pending" | "ready" | "rejected";
  message: string;
  state: "off" | "starting" | "connected" | "error";
  stateMessage: string;
}

export interface UsersPayload {
  root: string;
  users: UserRow[];
  domain: string;
  addresses: Record<string, UserAddress>;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PASSWORD_MIN = 6;

type Failure = { code?: string; detail?: string };

function errorText(failure: Failure | undefined): string {
  if (failure?.detail) return failure.detail;
  switch (failure?.code) {
    case "bad_root":
      return tr(`根目录要写完整路径，例如 ${byServer("D:\\workspaces", "/Users/me/workspaces")}。`, `Give the root as a full path, for example ${byServer("D:\\workspaces", "/Users/me/workspaces")}.`);
    case "no_root":
      return tr("先设置根目录，再添加用户。", "Set the root folder before adding users.");
    case "bad_slug":
      return tr("域名标识只能用小写字母、数字和中间的短横线，不能以 -preview 结尾。", "The domain identifier can use lowercase letters, digits and inner hyphens, and cannot end in -preview.");
    case "user_exists":
      return tr("已经有这个域名标识的用户了。", "A user with this domain identifier already exists.");
    case "slug_reserved":
      return tr("这是这台电脑自己的域名标识，换一个。", "That is this computer's own domain identifier. Pick another.");
    case "bad_password":
      return tr(`密码至少 ${PASSWORD_MIN} 位。`, `The password needs at least ${PASSWORD_MIN} characters.`);
    case "bad_settings_file":
      return tr("用户文件夹里的 .claude/settings.json 不是有效的 JSON，没有改动它。修好或删掉后再试。", "The user folder's .claude/settings.json is not valid JSON and was left alone. Fix or remove it, then try again.");
    case "local_only":
      return tr("这台 MirrorMixCloud 只允许在本机打开用户管理。", "This MirrorMixCloud only opens user management on the computer itself.");
    case "api_unreachable":
      return tr("连不上地址服务器，稍后再试。", "Cannot reach the address server. Try again later.");
    default:
      return tr("没有完成。确认 MirrorMixCloud 还在运行，再试一次。", "Not done. Check that MirrorMixCloud is still running and try again.");
  }
}

function addressText(address: UserAddress | undefined): { label: string; tone: "" | "is-pending" | "is-ready" } {
  if (!address || address.application === "none") return { label: tr("未申请地址", "No address yet"), tone: "" };
  if (address.application === "pending") return { label: tr("地址审核中", "Address under review"), tone: "is-pending" };
  if (address.application === "rejected") return { label: tr("地址未通过", "Address turned down"), tone: "" };
  if (address.state === "connected") return { label: tr("已连接", "Connected"), tone: "is-ready" };
  if (address.state === "starting") return { label: tr("正在连接", "Connecting"), tone: "is-pending" };
  if (address.state === "error") return { label: tr("没有连上", "Not connected"), tone: "is-pending" };
  return { label: tr("已通过，外网访问未开启", "Approved; remote access is off"), tone: "" };
}

/**
 * 用户管理, for this PC and for an admin at their own address. Each user signs in at <slug>.<domain> with their own password and
 * only sees the sessions of projects in <root>\<slug>. Adding a user makes that folder and its .claude/settings.json.
 */
export function UsersPanel() {
  const [data, setData] = useState<UsersPayload | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [root, setRoot] = useState("");
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  /** The root folder is read until 编辑 is pressed; adding a user happens in a dialog of its own. */
  const [editingRoot, setEditingRoot] = useState(false);
  const [adding, setAdding] = useState(false);
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [removing, setRemoving] = useState<UserRow | null>(null);

  const take = useCallback((next: UsersPayload) => {
    setData(next);
    setRoot((current) => current || next.root);
  }, []);

  const load = useCallback(async () => {
    try {
      take(await apiRequest<UsersPayload>("/api/users"));
    } catch (failure) {
      setError(errorText(failure as Failure));
    }
  }, [take]);

  useEffect(() => {
    void load();
    // The addresses' state changes on its own (approved, connected): look again now and then.
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const run = async (key: string, work: () => Promise<UsersPayload>) => {
    setBusy(key);
    setError("");
    try {
      take(await work());
      return true;
    } catch (failure) {
      setError(errorText(failure as Failure));
      return false;
    } finally {
      setBusy("");
    }
  };

  const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  const saveRoot = (event: FormEvent) => {
    event.preventDefault();
    void run("root", () => apiRequest<UsersPayload>("/api/users/root", json("PUT", { root }))).then((ok) => ok && setEditingRoot(false));
  };

  const addUser = async () => {
    const ok = await run("add", () => apiRequest<UsersPayload>("/api/users", json("POST", { slug: slug.trim().toLowerCase(), name, password })));
    if (ok) setAdding(false);
  };

  // The server asks the address server again; if that fails the list is still read again, with the reason shown.
  const refresh = () => void run("refresh", () => apiRequest<UsersPayload>("/api/users/refresh", json("POST"))).then((ok) => (ok ? undefined : load()));

  const openAdd = () => {
    setSlug("");
    setName("");
    setPassword("");
    setError("");
    setAdding(true);
  };

  const slugValid = SLUG.test(slug.trim().toLowerCase()) && !slug.trim().toLowerCase().endsWith("-preview");
  const domain = data?.domain || "";

  if (!data) {
    return (
      <div className="users">
        {error ? <p className="banner is-warning">{error}</p> : <Spinner />}
      </div>
    );
  }

  return (
    <div className="users">
      {error && <p className="banner is-warning">{error}</p>}

      {editingRoot ? (
        <form className="users-block" onSubmit={saveRoot}>
          <h3>{tr("根目录", "Root folder")}</h3>
          <label className="remote-slug">
            {tr("每个用户的文件夹建在这里，名字就是域名标识", "Each user's folder is made here, named after their domain identifier")}
            <input value={root} autoFocus placeholder={byServer("D:\\workspaces", "/Users/me/workspaces")} onChange={(event) => setRoot(event.target.value)} spellCheck={false} />
          </label>
          <div className="remote-row">
            <button type="submit" className="quiet-button is-primary" disabled={!root.trim() || busy === "root" || root.trim() === data.root}>
              {busy === "root" ? tr("正在保存", "Saving") : tr("保存", "Save")}
            </button>
            <button
              type="button"
              className="quiet-button"
              disabled={busy === "root"}
              onClick={() => {
                setRoot(data.root);
                setEditingRoot(false);
              }}
            >
              {tr("取消", "Cancel")}
            </button>
          </div>
        </form>
      ) : (
        <section className="users-block">
          <h3>{tr("根目录", "Root folder")}</h3>
          {/* Read as a line of text; the field only appears once 编辑 is pressed. */}
          <div className="users-root">
            {data.root ? (
              <code>{data.root}</code>
            ) : (
              <span className="remote-hint">{tr("还没有设置。每个用户的文件夹建在这里。", "Not set yet. Each user's folder is made here.")}</span>
            )}
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setRoot(data.root);
                setEditingRoot(true);
              }}
            >
              {data.root ? tr("编辑", "Edit") : tr("设置", "Set")}
            </button>
          </div>
        </section>
      )}

      <section className="users-block">
        <div className="users-block-head">
          <h3>{tr(`用户（${data.users.length}）`, `Users (${data.users.length})`)}</h3>
          <div className="users-head-actions">
            <button type="button" className="quiet-button" disabled={busy === "refresh"} title={tr("重新查询地址的审核和连接状态", "Check the addresses' review and connection state again")} onClick={refresh}>
              {busy === "refresh" ? <Spinner /> : <RefreshIcon />}
              {tr("刷新", "Refresh")}
            </button>
            <button
              type="button"
              className="quiet-button is-primary"
              disabled={!data.root}
              title={data.root ? "" : tr("先设置根目录。", "Set the root folder first.")}
              onClick={openAdd}
            >
              {tr("添加用户", "Add user")}
            </button>
          </div>
        </div>
        {data.users.length === 0 ? (
          <p className="remote-hint">{tr("还没有用户。", "No users yet.")}</p>
        ) : (
          <ul className="remote-records users-list">
            {data.users.map((user) => {
              const address = data.addresses[user.slug];
              const shown = addressText(address);
              return (
                <li key={user.slug}>
                  <div className="remote-record-main">
                    <strong>{user.name}</strong>
                    <code>{user.slug}</code>
                    {user.admin && <span className="remote-badge is-ready">{tr("管理员", "Admin")}</span>}
                    {user.disabled && <span className="remote-badge">{tr("已停用", "Turned off")}</span>}
                    <span className={`remote-badge ${shown.tone}`}>{shown.label}</span>
                  </div>
                  <div className="users-actions">
                    {(!address || address.application === "none" || address.application === "rejected") && (
                      <button type="button" className="link-button" disabled={busy === `apply:${user.slug}`} onClick={() => void run(`apply:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}/apply`, json("POST")))}>
                        {busy === `apply:${user.slug}` ? tr("正在申请", "Applying") : tr("申请地址", "Apply for address")}
                      </button>
                    )}
                    <button type="button" className="link-button" onClick={() => { setResetFor(resetFor === user.slug ? null : user.slug); setResetPassword(""); }}>
                      {tr("重设密码", "Reset password")}
                    </button>
                    <button
                      type="button"
                      className="link-button"
                      title={user.admin ? "" : tr("管理员可以管理用户和查看用量统计，工作区仍按账号隔离。", "Admins can manage accounts and view usage. Each account has its own workspace.")}
                      disabled={busy === `admin:${user.slug}`}
                      onClick={() => void run(`admin:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}`, json("PUT", { admin: !user.admin })))}
                    >
                      {user.admin ? tr("取消管理员", "Remove admin") : tr("设为管理员", "Make admin")}
                    </button>
                    <button type="button" className="link-button" disabled={busy === `toggle:${user.slug}`} onClick={() => void run(`toggle:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}`, json("PUT", { disabled: !user.disabled })))}>
                      {user.disabled ? tr("启用", "Turn on") : tr("停用", "Turn off")}
                    </button>
                    <button type="button" className="link-button is-warning" onClick={() => setRemoving(user)}>
                      {tr("删除", "Remove")}
                    </button>
                  </div>
                  <div className="remote-record-token">
                    <span>{tr("文件夹：", "Folder: ")}<code>{user.folder}</code>{!user.folderExists && tr("（不存在）", " (missing)")}</span>
                    {address && address.application !== "none" && <span>{tr("地址：", "Address: ")}<code>{address.url}</code></span>}
                  </div>
                  {address && (address.message || address.stateMessage) && <p className="remote-message">{address.message || address.stateMessage}</p>}
                  {resetFor === user.slug && (
                    <form
                      className="remote-row users-reset"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void run(`reset:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}`, json("PUT", { password: resetPassword }))).then((ok) => ok && setResetFor(null));
                      }}
                    >
                      <label className="remote-slug">
                        {tr("新密码（改完后该用户需要重新登录）", "New password (the user signs in again afterwards)")}
                        <input type="password" value={resetPassword} autoFocus autoComplete="new-password" onChange={(event) => setResetPassword(event.target.value)} />
                      </label>
                      <button type="submit" className="quiet-button" disabled={resetPassword.length < PASSWORD_MIN || busy === `reset:${user.slug}`}>
                        {tr("保存", "Save")}
                      </button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {adding && (
        <ConfirmDialog
          title={tr("添加用户", "Add a user")}
          confirmLabel={tr("添加", "Add")}
          busyLabel={tr("正在添加", "Adding")}
          focusField
          busy={busy === "add"}
          error={error}
          confirmDisabled={!data.root || !slugValid || password.length < PASSWORD_MIN}
          onCancel={() => setAdding(false)}
          onConfirm={() => void addUser()}
        >
          {/* Enter in any field adds the user, as it did when this stood in the page as a form. */}
          <div
            className="users-fields is-stacked"
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (data.root && slugValid && password.length >= PASSWORD_MIN && busy !== "add") void addUser();
            }}
          >
            <label className="remote-slug">
              {tr("域名标识", "Domain identifier")}
              <input value={slug} placeholder="alice" onChange={(event) => setSlug(event.target.value)} spellCheck={false} autoComplete="off" />
            </label>
            <label className="remote-slug">
              {tr("显示名（可选）", "Display name (optional)")}
              <input value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />
            </label>
            <label className="remote-slug">
              {tr("密码", "Password")}
              <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />
            </label>
          </div>
          {slug.trim() && (
            <p className="remote-hint">
              {tr("地址：", "Address: ")}
              <code>{`https://${slug.trim().toLowerCase()}.${domain}`}</code>
              {data.root && (
                <>
                  {tr("　文件夹：", "  Folder: ")}
                  <code>{`${data.root.replace(/[\\/]+$/, "")}\\${slug.trim().toLowerCase()}`}</code>
                </>
              )}
            </p>
          )}
        </ConfirmDialog>
      )}

      {removing && (
        <ConfirmDialog
          title={tr(`删除用户“${removing.name}”？`, `Remove the user "${removing.name}"?`)}
          confirmLabel={tr("删除", "Remove")}
          busyLabel={tr("正在删除", "Removing")}
          danger
          busy={busy === `remove:${removing.slug}`}
          onCancel={() => setRemoving(null)}
          onConfirm={() =>
            void run(`remove:${removing.slug}`, () => apiRequest<UsersPayload>(`/api/users/${removing.slug}`, json("DELETE"))).then((ok) => ok && setRemoving(null))
          }
        >
          <p>
            {tr(
              `该用户会立刻退出登录，也不能再登录。文件夹 ${removing.folder} 和里面的文件会保留，需要时自己删除。已申请的地址不会自动注销。`,
              `They are signed out at once and can no longer sign in. The folder ${removing.folder} and its files stay; delete them yourself if needed. An address already applied for is not given back automatically.`,
            )}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
