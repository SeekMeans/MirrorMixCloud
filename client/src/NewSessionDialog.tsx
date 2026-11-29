import { useEffect, useState } from "react";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { Select, type SelectOption } from "./Select";
import { cleanFolderName } from "../../src/shared/sessionFolder";

/** The first choice of the folder list: type the name of a folder to make. Not a name a folder can have. */
const NEW_FOLDER = "\u0000new";

/**
 * What a 用户管理 user fills in before a new session starts: what to call it, and the folder it works in. The folder
 * is one of those directly inside their own folder, picked from a list, or a new one named here, which is made
 * when the session starts. A user never types or sees a full path.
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
  /** The user's folders, or null while they are being read. */
  const [folders, setFolders] = useState<string[] | null>(null);
  const [choice, setChoice] = useState(startFolder || "");
  const [typed, setTyped] = useState("");

  useEffect(() => {
    let stopped = false;
    api.sessionFolders().then(
      (result) => !stopped && setFolders(result.folders),
      () => !stopped && setFolders([]),
    );
    return () => void (stopped = true);
  }, []);

  // Once the list is in: keep the folder asked for, else the first one; with none yet, a new folder is the only way.
  useEffect(() => {
    if (!folders) return;
    setChoice((current) => (current && current !== NEW_FOLDER && folders.includes(current) ? current : folders.length ? (startFolder && folders.includes(startFolder) ? startFolder : folders[0]) : NEW_FOLDER));
  }, [folders, startFolder]);

  const making = choice === NEW_FOLDER;
  const cleaned = making ? cleanFolderName(typed) : cleanFolderName(choice);
  const taken = making && Boolean(cleaned) && Boolean(folders?.some((item) => item.toLowerCase() === cleaned?.toLowerCase()));
  // The folder is required: a session always lives in a folder of its own, never loose in the user's folder.
  const ready = Boolean(cleaned) && folders !== null && !busy;
  const submit = () => {
    if (ready && cleaned) onConfirm(name.trim(), cleaned);
  };

  const options: SelectOption[] = [
    { value: NEW_FOLDER, label: tr("＋ 新建文件夹", "+ New folder") },
    ...(folders ?? []).map((item) => ({ value: item, label: item })),
  ];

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
          {tr("会话名称（可选）", "Conversation name (optional)")}
          <input
            value={name}
            maxLength={80}
            placeholder={tr("例如：修复登录页", "e.g. Fix the login page")}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
          />
        </label>
        <div className="remote-slug">
          <span>{tr("文件夹", "Folder")}</span>
          <Select
            value={folders === null ? "" : choice}
            options={options}
            onChange={(value) => setChoice(value)}
            placeholder={folders === null ? tr("正在读取文件夹…", "Reading folders…") : tr("选择文件夹", "Choose a folder")}
            ariaLabel={tr("文件夹", "Folder")}
            searchHint={tr("搜索文件夹", "Search folders")}
            disabled={folders === null || busy}
            sheet={false}
          />
        </div>
        {making && (
          <label className="remote-slug">
            {tr("新文件夹名称", "New folder name")}
            <input
              value={typed}
              maxLength={64}
              placeholder={tr("例如：my-project", "e.g. my-project")}
              onChange={(event) => setTyped(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              autoFocus={Boolean(folders?.length)}
              aria-invalid={typed.trim() !== "" && cleaned === null}
            />
          </label>
        )}
      </div>
      <p className="remote-hint">
        {making && typed.trim() && cleaned === null
          ? tr("文件夹名称不能包含 \\ / : * ? \" < > |，也不能以点或空格结尾。", "A folder name cannot contain \\ / : * ? \" < > | or end with a dot or a space.")
          : taken
            ? tr("已经有这个文件夹了，会话会建在里面。", "This folder already exists; the conversation is created in it.")
            : making
              ? tr("新建会话时会一起建好这个文件夹。", "The folder is made when the conversation starts.")
              : tr("会话会建在这个文件夹里。", "The conversation is created in this folder.")}
      </p>
    </ConfirmDialog>
  );
}
