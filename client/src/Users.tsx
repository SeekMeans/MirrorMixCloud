import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CLAUDE_ROLE_MODELS, MODEL_TOOLS, ROLE_TOOLS, type Role, type RoleTools } from "../../src/shared/roles";
import { api, apiRequest, type ToolId } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { EditIcon, PlusIcon, RefreshIcon, Spinner, TrashIcon } from "./icons";
import { tr } from "./i18n";
import { modelName } from "./modelName";
import { byServer } from "./platform";
import { Select } from "./Select";
import { toolName } from "./text";
import { ToolIcon } from "./ToolIcon";

/** One user as the server lists them. */
export interface UserRow {
  slug: string;
  name: string;
  createdAt: number;
  disabled: boolean;
  /** Reaches everything from their own address and sees the usage. */
  admin: boolean;
  /** The id of the role that says which AI tools and models they may use; empty for none. */
  role: string;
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
  /** Absent from a server older than roles. */
  roles?: Role[];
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
    case "bad_role":
      return tr("给角色起个名字。", "Give the role a name.");
    case "role_exists":
      return tr("已经有同名的角色了。", "A role with this name already exists.");
    case "role_in_use":
      return tr("还有用户绑定着这个角色，先给他们换一个角色。", "Users still have this role. Give them another one first.");
    case "unknown_role":
      return tr("这个角色已经不在了，刷新后再试。", "That role is gone. Refresh and try again.");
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

/** What a role allows, in a line: each tool, and its models where the role names any. */
export function roleSummary(tools: RoleTools): string {
  const parts = ROLE_TOOLS.filter((tool) => tools[tool]).map((tool) => {
    const models = tools[tool] ?? [];
    return toolName[tool] + (models.length ? tr(`（${models.map(modelName).join("、")}）`, ` (${models.map(modelName).join(", ")})`) : "");
  });
  return parts.length ? parts.join(tr("；", "; ")) : tr("没有可用的 AI 工具", "No AI tools");
}

/**
 * The tools of a role being edited: a switch for each, and under Claude Code and Codex the models to keep its users
 * to. None ticked means every model. The other tools choose their model in their own app, so they have no list.
 */
export function RoleToolsEditor({ tools, codexModels = [], onChange }: {
  tools: RoleTools;
  /** What the installed Codex offers, to tick; ids can be typed in as well. */
  codexModels?: string[];
  onChange: (tools: RoleTools) => void;
}) {
  const [typed, setTyped] = useState<Partial<Record<ToolId, string>>>({});
  const setModels = (tool: ToolId, models: string[]) => onChange({ ...tools, [tool]: models });
  return (
    <ul className="role-tools">
      {ROLE_TOOLS.map((tool) => {
        const models = tools[tool];
        const on = models !== undefined;
        const offered = tool === "claude" ? CLAUDE_ROLE_MODELS : tool === "codex" ? codexModels : [];
        const choices = [...new Set([...offered, ...(models ?? [])])];
        const draft = (typed[tool] ?? "").trim();
        const add = () => {
          if (!draft || /\s/.test(draft) || draft.startsWith("-")) return;
          if (!models?.includes(draft)) setModels(tool, [...(models ?? []), draft]);
          setTyped({ ...typed, [tool]: "" });
        };
        return (
          <li key={tool}>
            <div className="role-tool-head">
              <strong>{toolName[tool]}</strong>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={on}
                aria-label={toolName[tool]}
                onClick={() => {
                  const next = { ...tools };
                  if (on) delete next[tool];
                  else next[tool] = [];
                  onChange(next);
                }}
              >
                <span />
              </button>
            </div>
            {on && !MODEL_TOOLS.includes(tool) && (
              <p className="remote-hint">{tr("模型在这个工具自己的设置里选，这里只决定能不能用。", "Its model is chosen in the tool's own settings; this only decides whether it can be used.")}</p>
            )}
            {on && MODEL_TOOLS.includes(tool) && (
              <div className="role-models">
                <p className="remote-hint">
                  {models!.length
                    ? tool === "codex"
                      ? tr("只能用选中的模型；会话固定在第一个选中的模型上。", "Only the chosen models; sessions run on the first one chosen.")
                      : tr("只能用选中的模型。", "Only the chosen models can be used.")
                    : tr("全部模型都可以用。点选下面的模型可以只允许其中几个。", "Every model can be used. Pick models below to allow only those.")}
                </p>
                <div className="role-chips">
                  {choices.map((id) => {
                    const picked = models!.includes(id);
                    return (
                      <button key={id} type="button" className={picked ? "role-chip is-on" : "role-chip"} aria-pressed={picked} title={id}
                        onClick={() => setModels(tool, picked ? models!.filter((item) => item !== id) : [...models!, id])}>
                        {modelName(id)}
                      </button>
                    );
                  })}
                </div>
                <div className="role-model-add">
                  <input
                    value={typed[tool] ?? ""}
                    placeholder={tool === "codex" ? tr("其他模型 ID，如 gpt-6.2-sol", "Another model ID, e.g. gpt-6.2-sol") : tr("其他模型 ID，如 claude-opus-5-5", "Another model ID, e.g. claude-opus-5-5")}
                    aria-label={toolName[tool] + " · " + tr("模型 ID", "Model ID")}
                    spellCheck={false}
                    onChange={(event) => setTyped({ ...typed, [tool]: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                      // Enter adds the id; it must not confirm the dialog around it.
                      event.preventDefault();
                      event.stopPropagation();
                      add();
                    }}
                  />
                  <button type="button" className="quiet-button" disabled={!draft || /\s/.test(draft) || draft.startsWith("-")} onClick={add}>
                    {tr("添加", "Add")}
                  </button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The letter a person is drawn with where there is no picture of them: the first of their name. */
const initial = (name: string) => (Array.from(name.trim())[0] ?? "?").toUpperCase();

/**
 * What a role lets through, tool by tool: every tool is on the card, the ones the role leaves out dimmed, so two
 * roles can be told apart at a glance and nothing has to be read out of a sentence.
 */
function RoleGrants({ tools }: { tools: RoleTools }) {
  return (
    <ul className="role-grants">
      {ROLE_TOOLS.map((tool) => {
        const models = tools[tool];
        const on = models !== undefined;
        return (
          <li key={tool} className={on ? "is-on" : "is-off"}>
            <span className="role-grant-tool"><ToolIcon tool={tool} size={15} />{toolName[tool]}</span>
            <span className="role-grant-what">
              {!on ? tr("不可用", "Not allowed")
                : models.length ? models.map((id) => <span key={id} className="role-grant-model" title={id}>{modelName(id)}</span>)
                : MODEL_TOOLS.includes(tool) ? tr("全部模型", "Every model") : tr("可用", "Allowed")}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** One role: its name, how many users have it and who, and what it allows. */
export function RoleRow({ role, users, members = [], onEdit, onRemove }: {
  role: Role;
  users: number;
  /** The display names of the users who have the role, shown under what it allows. */
  members?: string[];
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <li className="role-card">
      <header className="role-card-head">
        <strong>{role.name}</strong>
        <span className={users ? "remote-badge is-ready" : "remote-badge"}>{tr(`${users} 个用户`, `${users} users`)}</span>
        <div className="role-card-actions">
          <button type="button" className="link-button" onClick={onEdit}><EditIcon />{tr("编辑", "Edit")}</button>
          <button type="button" className="link-button is-warning" disabled={users > 0}
            title={users > 0 ? tr("还有用户绑定着这个角色。", "Users still have this role.") : ""} onClick={onRemove}>
            <TrashIcon />{tr("删除", "Remove")}
          </button>
        </div>
      </header>
      <RoleGrants tools={role.tools} />
      {members.length > 0 && (
        <p className="role-members">
          {members.map((name) => <span key={name} className="role-member"><span className="user-mark" aria-hidden="true">{initial(name)}</span>{name}</span>)}
        </p>
      )}
    </li>
  );
}

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/**
 * The users and roles of this PC as the server gives them, read again every fifteen seconds (an address is
 * approved or connects by itself), and the one way either page changes them: `run` sends the change and takes the
 * list the server answers with.
 */
function useUsers() {
  const [data, setData] = useState<UsersPayload | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await apiRequest<UsersPayload>("/api/users"));
    } catch (failure) {
      setError(errorText(failure as Failure));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const run = async (key: string, work: () => Promise<UsersPayload>) => {
    setBusy(key);
    setError("");
    try {
      setData(await work());
      return true;
    } catch (failure) {
      setError(errorText(failure as Failure));
      return false;
    } finally {
      setBusy("");
    }
  };

  return { data, error, setError, busy, run, load };
}

/**
 * 用户管理, for this PC and for an admin at their own address. Each user signs in at <slug>.<domain> with their own password and
 * only sees the sessions of projects in <root>\<slug>. Adding a user makes that folder and its .claude/settings.json.
 */
export function UsersPanel() {
  const { data, error, setError, busy, run, load } = useUsers();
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
  /** The role a new user starts with. */
  const [role, setRole] = useState("");

  useEffect(() => {
    if (data) setRoot((current) => current || data.root);
  }, [data]);

  const saveRoot = (event: FormEvent) => {
    event.preventDefault();
    void run("root", () => apiRequest<UsersPayload>("/api/users/root", json("PUT", { root }))).then((ok) => ok && setEditingRoot(false));
  };

  const addUser = async () => {
    const ok = await run("add", () => apiRequest<UsersPayload>("/api/users", json("POST", { slug: slug.trim().toLowerCase(), name, password, ...(role ? { role } : {}) })));
    if (ok) setAdding(false);
  };

  const roles = data?.roles ?? [];
  const roleOptions = [{ value: "", label: tr("不限制", "No limit"), hint: tr("可以用全部 AI 工具和模型", "Every AI tool and model") }, ...roles.map((item) => ({ value: item.id, label: item.name, hint: roleSummary(item.tools) }))];

  // The server asks the address server again; if that fails the list is still read again, with the reason shown.
  const refresh = () => void run("refresh", () => apiRequest<UsersPayload>("/api/users/refresh", json("POST"))).then((ok) => (ok ? undefined : load()));

  const openAdd = () => {
    setSlug("");
    setName("");
    setPassword("");
    setRole("");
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
        <form className="users-rootbar is-editing" onSubmit={saveRoot}>
          <label className="remote-slug">
            {tr("根目录：每个用户的文件夹建在这里，名字就是域名标识", "Root folder: each user's folder is made here, named after their domain identifier")}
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
        <section className="users-rootbar" aria-label={tr("根目录", "Root folder")}>
          <span className="users-rootbar-label">{tr("根目录", "Root folder")}</span>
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
          <h3>{tr("用户", "Users")}<span className="users-count">{data.users.length}</span></h3>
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
              <PlusIcon />
              {tr("添加用户", "Add user")}
            </button>
          </div>
        </div>
        {data.users.length === 0 ? (
          <p className="users-empty">{data.root ? tr("还没有用户。添加一个，他就能在自己的地址上登录，只看到自己文件夹里的会话。", "No users yet. Add one and they can sign in at their own address, seeing only the sessions in their own folder.") : tr("先设置根目录，再添加用户。", "Set the root folder, then add users.")}</p>
        ) : (
          <ul className="user-roster">
            {data.users.map((user) => {
              const address = data.addresses[user.slug];
              const shown = addressText(address);
              const hasAddress = address && address.application !== "none";
              return (
                <li key={user.slug} className={user.disabled ? "user-card is-off" : "user-card"}>
                  <span className={user.admin ? "user-mark is-admin" : "user-mark"} aria-hidden="true">{initial(user.name || user.slug)}</span>
                  <div className="user-who">
                    <div className="user-name">
                      <strong>{user.name}</strong>
                      <code>{user.slug}</code>
                      {user.admin && <span className="remote-badge is-ready">{tr("管理员", "Admin")}</span>}
                      {user.disabled && <span className="remote-badge">{tr("已停用", "Turned off")}</span>}
                    </div>
                    <dl className="user-facts">
                      <div>
                        <dt>{tr("地址", "Address")}</dt>
                        <dd>
                          {hasAddress && address.application === "ready"
                            ? <a href={address.url} target="_blank" rel="noreferrer">{address.url.replace(/^https?:\/\//, "")}</a>
                            : hasAddress ? <code>{address.url.replace(/^https?:\/\//, "")}</code> : null}
                          <span className={`user-state ${shown.tone}`}>{shown.label}</span>
                        </dd>
                      </div>
                      <div>
                        <dt>{tr("文件夹", "Folder")}</dt>
                        <dd><code>{user.folder}</code>{!user.folderExists && <span className="user-state is-pending">{tr("不存在", "Missing")}</span>}</dd>
                      </div>
                    </dl>
                  </div>
                  {roles.length > 0 && (
                    <div className="users-role">
                      <span>{tr("角色", "Role")}</span>
                      <Select ariaLabel={user.name + " · " + tr("角色", "Role")} value={user.role} options={roleOptions} disabled={busy === `role:${user.slug}`}
                        onChange={(value) => void run(`role:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}`, json("PUT", { role: value || null })))} />
                      {user.admin && user.role && <span className="remote-hint">{tr("管理员不受角色限制", "Admins are not limited by their role")}</span>}
                    </div>
                  )}
                  {address && (address.message || address.stateMessage) && <p className="remote-message">{address.message || address.stateMessage}</p>}
                  <div className="users-actions">
                    {(!address || address.application === "none" || address.application === "rejected") && (
                      <button type="button" className="link-button" disabled={busy === `apply:${user.slug}`} onClick={() => void run(`apply:${user.slug}`, () => apiRequest<UsersPayload>(`/api/users/${user.slug}/apply`, json("POST")))}>
                        {busy === `apply:${user.slug}` ? tr("正在申请", "Applying") : tr("申请地址", "Apply for address")}
                      </button>
                    )}
                    <button type="button" className="link-button" aria-expanded={resetFor === user.slug} onClick={() => { setResetFor(resetFor === user.slug ? null : user.slug); setResetPassword(""); }}>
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
                    <button type="button" className="link-button is-warning users-remove" onClick={() => setRemoving(user)}>
                      {tr("删除", "Remove")}
                    </button>
                  </div>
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
            {roles.length > 0 && (
              <div className="remote-slug">
                {tr("角色", "Role")}
                <Select ariaLabel={tr("角色", "Role")} value={role} options={roleOptions} onChange={setRole} />
              </div>
            )}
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

/**
 * 角色管理, beside 用户管理 in 管理员's menu. A role says which AI tools its users may use and, for Claude Code and
 * Codex, which models; a user with no role is not limited. Which role a user has is chosen on 用户管理.
 */
export function RolesPanel() {
  const { data, error, setError, busy, run } = useUsers();
  /** The role in the dialog: a new one, or an existing one by its id. */
  const [roleEdit, setRoleEdit] = useState<{ id?: string; name: string; tools: RoleTools } | null>(null);
  const [removingRole, setRemovingRole] = useState<Role | null>(null);
  const [codexModels, setCodexModels] = useState<string[]>([]);

  const openRole = (existing?: Role) => {
    setError("");
    setRoleEdit(existing ? { id: existing.id, name: existing.name, tools: existing.tools } : { name: "", tools: { claude: [], codex: [] } });
    // What the installed Codex offers, to tick. A server that cannot say leaves the ids to be typed in.
    if (!codexModels.length) void api.codexModels().then((result) => setCodexModels(result.models.map((item) => item.id)), () => undefined);
  };
  const saveRole = async () => {
    if (!roleEdit) return;
    const { id, name: roleName, tools } = roleEdit;
    const ok = await run("role", () => apiRequest<UsersPayload>(id ? `/api/users/roles/${id}` : "/api/users/roles", json(id ? "PUT" : "POST", { name: roleName, tools })));
    if (ok) setRoleEdit(null);
  };

  if (!data) {
    return (
      <div className="users">
        {error ? <p className="banner is-warning">{error}</p> : <Spinner />}
      </div>
    );
  }

  const roles = data.roles ?? [];
  const known = new Set(roles.map((item) => item.id));
  const free = data.users.filter((user) => !user.role || !known.has(user.role));

  return (
    <div className="users">
      {error && !roleEdit && !removingRole && <p className="banner is-warning">{error}</p>}

      <section className="users-block">
        <div className="users-block-head">
          <h3>{tr("角色", "Roles")}<span className="users-count">{roles.length}</span></h3>
          <button type="button" className="quiet-button is-primary" onClick={() => openRole()}><PlusIcon />{tr("添加角色", "Add role")}</button>
        </div>
        <p className="users-lede">{tr("角色决定用户能用哪些 AI 工具和模型。给用户选角色在「用户管理」里；管理员不受角色限制。", "A role decides which AI tools and models its users can use. Choose a user's role under Users; admins are not limited by theirs.")}</p>
        <ul className="role-cards">
          {roles.map((item) => {
            const members = data.users.filter((user) => user.role === item.id);
            return <RoleRow key={item.id} role={item} users={members.length} members={members.map((user) => user.name || user.slug)}
              onEdit={() => openRole(item)} onRemove={() => setRemovingRole(item)} />;
          })}
          {/* Not a role, but where everyone without one stands: said here so that "no role" is not read as "no access". */}
          <li className="role-card is-free">
            <header className="role-card-head">
              <strong>{tr("不限制", "No limit")}</strong>
              <span className={free.length ? "remote-badge is-ready" : "remote-badge"}>{tr(`${free.length} 个用户`, `${free.length} users`)}</span>
            </header>
            <p className="remote-hint">{tr("没有绑定角色的用户，可以用全部 AI 工具和模型。", "Users with no role can use every AI tool and model.")}</p>
            {free.length > 0 && (
              <p className="role-members">
                {free.map((user) => <span key={user.slug} className="role-member"><span className="user-mark" aria-hidden="true">{initial(user.name || user.slug)}</span>{user.name || user.slug}</span>)}
              </p>
            )}
          </li>
        </ul>
      </section>

      {roleEdit && (
        <ConfirmDialog
          title={roleEdit.id ? tr("编辑角色", "Edit role") : tr("添加角色", "Add a role")}
          confirmLabel={tr("保存", "Save")}
          busyLabel={tr("正在保存", "Saving")}
          focusField
          busy={busy === "role"}
          error={error}
          confirmDisabled={!roleEdit.name.trim()}
          onCancel={() => setRoleEdit(null)}
          onConfirm={() => void saveRole()}
        >
          <div className="users-fields is-stacked">
            <label className="remote-slug">
              {tr("角色名称", "Role name")}
              <input value={roleEdit.name} maxLength={64} placeholder={tr("例如：开发、实习生", "For example: Developers, Interns")} autoComplete="off"
                onChange={(event) => setRoleEdit({ ...roleEdit, name: event.target.value })} />
            </label>
          </div>
          <RoleToolsEditor tools={roleEdit.tools} codexModels={codexModels} onChange={(tools) => setRoleEdit({ ...roleEdit, tools })} />
          <p className="remote-hint">{tr("保存后马上生效；已经在运行的会话要重新接入后，模型限制才会用上。", "Takes effect once saved; a session already running picks up a model limit when it is reconnected.")}</p>
        </ConfirmDialog>
      )}

      {removingRole && (
        <ConfirmDialog
          title={tr(`删除角色“${removingRole.name}”？`, `Remove the role "${removingRole.name}"?`)}
          confirmLabel={tr("删除", "Remove")}
          busyLabel={tr("正在删除", "Removing")}
          danger
          busy={busy === "role-remove"}
          error={error}
          onCancel={() => setRemovingRole(null)}
          onConfirm={() => void run("role-remove", () => apiRequest<UsersPayload>(`/api/users/roles/${removingRole.id}`, json("DELETE"))).then((ok) => ok && setRemovingRole(null))}
        />
      )}
    </div>
  );
}
