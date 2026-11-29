import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { cleanFolderName } from "../../src/shared/sessionFolder";

/**
 * What a 用户管理 user fills in before a new session starts: what to call it, and the folder it works in. The folder
 * is one level inside their own folder and is made when it is new, so a user never types or sees a full path.
 */
export function NewSessionDialog({
  folder: startFolder = "",
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  /** The folder to start from: the one whose + was pressed. Empty from 新建会话. */
  folder?: string;
  busy: boolean;
  error: string;
  onConfirm: (name: string, folder: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState(startFolder);
  const cleaned = cleanFolderName(folder);
  // The folder is required: a session always lives in a folder of its own, never loose in the user's folder.
  const ready = Boolean(cleaned) && !busy;
  const submit = () => {
    if (ready && cleaned) onConfirm(name.trim(), cleaned);
  };
  return (
    <ConfirmDialog
      title={tr("新建会话", "New conversation")}
      confirmLabel={tr("新建", "Create")}
      busyLabel={tr("正在新建", "Creating")}
      focusField
      busy={busy}
      error={error}
      confirmDisabled={!ready}
      onCancel={onCancel}
      onConfirm={submit}
    >
      {/* Enter in either field creates the session. */}
      <div
        className="users-fields is-stacked new-session-fields"
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          submit();
        }}
      >
        <label className="remote-slug">
          {tr("会话名称（可选）", "Conversation name (optional)")}
          <input
            value={name}
            maxLength={80}
            placeholder={tr("例如：修复登录页", "e.g. Fix the login page")}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="remote-slug">
          {tr("文件夹名称", "Folder name")}
          <input
            value={folder}
            maxLength={64}
            placeholder={tr("例如：my-project", "e.g. my-project")}
            onChange={(event) => setFolder(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={folder.trim() !== "" && cleaned === null}
          />
        </label>
      </div>
      <p className="remote-hint">
        {folder.trim() && cleaned === null
          ? tr("文件夹名称不能包含 \\ / : * ? \" < > |，也不能以点或空格结尾。", "A folder name cannot contain \\ / : * ? \" < > | or end with a dot or a space.")
          : tr("会话会建在这个文件夹里；文件夹不存在时会自动新建。", "The conversation is created in this folder, which is made if it does not exist yet.")}
      </p>
    </ConfirmDialog>
  );
}
