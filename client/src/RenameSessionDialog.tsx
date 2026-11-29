import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { tr } from "./i18n";
import { errorText } from "./text";

/**
 * Renames a session on this page: what the list, the conversation's header and 工作台 call it. The AI tool's own
 * title is left alone, so clearing the name goes back to it.
 */
export function RenameSessionDialog({
  title,
  onSave,
  onCancel,
}: {
  /** What the session is called now. */
  title: string;
  /** Saves the name; a rejection keeps the dialog open with the reason. */
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const unchanged = name.trim() === title.trim();
  const save = () => {
    if (busy || unchanged) return;
    setBusy(true);
    setError("");
    onSave(name.trim()).catch((reason: unknown) => {
      setBusy(false);
      setError(errorText((reason as { code?: string }).code));
    });
  };
  return (
    <ConfirmDialog
      title={tr("编辑会话名称", "Rename conversation")}
      confirmLabel={tr("保存", "Save")}
      busyLabel={tr("正在保存", "Saving")}
      focusField
      centered
      busy={busy}
      error={error}
      confirmDisabled={unchanged}
      onCancel={onCancel}
      onConfirm={save}
    >
      <div className="users-fields is-stacked">
        <label className="remote-slug">
          {tr("会话名称", "Conversation name")}
          <input
            value={name}
            maxLength={80}
            placeholder={tr("留空则用 AI 工具自己的标题", "Leave empty to use the AI tool's own title")}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              save();
            }}
            autoComplete="off"
          />
        </label>
      </div>
      <p className="remote-hint">{tr("只改这里显示的名称，AI 工具里的标题不变。", "Only the name shown here changes; the title in the AI tool stays as it is.")}</p>
    </ConfirmDialog>
  );
}
