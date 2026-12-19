import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { byServer } from "./platform";

/**
 * What this PC's owner fills in to start a tool's first session: the full path of the folder it works in. A tool
 * with no sessions yet has no workspace to pick from the list, so without this nothing could be started from the
 * page. The server checks that the folder exists; a 用户管理 user never sees this (they pick inside their own folder).
 */
export function OpenFolderDialog({
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  error: string;
  onConfirm: (name: string, folder: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const ready = folder.trim() !== "" && !busy;
  const submit = () => {
    if (ready) onConfirm(name.trim(), folder.trim());
  };
  return (
    <ConfirmDialog
      title={tr("新建会话", "New conversation")}
      confirmLabel={tr("新建", "Create")}
      busyLabel={tr("正在新建", "Creating")}
      focusField
      centered
      busy={busy}
      error={error}
      confirmDisabled={!ready}
      onCancel={onCancel}
      onConfirm={submit}
    >
      {/* Enter in a text field creates the session. */}
      <div
        className="users-fields is-stacked new-session-fields"
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
          event.preventDefault();
          submit();
        }}
      >
        <label className="remote-slug">
          {tr("文件夹路径", "Folder path")}
          <input
            value={folder}
            placeholder={byServer("C:\\Users\\you\\project", "/Users/you/project")}
            onChange={(event) => setFolder(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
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
      </div>
    </ConfirmDialog>
  );
}
