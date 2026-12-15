import { useEffect, useState } from "react";
import { api } from "./api";
import { Spinner } from "./icons";
import { ModelManager } from "./Models";
import { tr, useLanguage } from "./i18n";
import { byServer } from "./platform";

/** Sent when the root changes, so a workflow page already open (behind the settings dialog) reads it again. */
export const ROOT_CHANGED = "mirrormix:workflow-root";

const ROOT_ERRORS: Record<string, () => string> = {
  root_invalid: () => tr(`要填完整的路径，比如 ${byServer("D:\\Workflows", "/Users/me/Workflows")}`, `Use a full path, such as ${byServer("D:\\Workflows", "/Users/me/Workflows")}`),
  root_unusable: () => tr("这个文件夹建不了，检查路径和权限", "That folder cannot be created. Check the path and permissions."),
};

/**
 * 设置 → 工作流: where workflows keep their files, and the models their 模型 steps call. A workflow only has a name;
 * it works in `<root>\<name>`, so the root is the one place that is set.
 */
export function WorkflowSettings() {
  useLanguage();
  const [saved, setSaved] = useState<string | null>(null);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api.workflowSettings().then(
      (result) => {
        setSaved(result.root);
        setRoot(result.root);
      },
      () => setSaved(""),
    );
  }, []);

  const save = async () => {
    setBusy(true);
    setNote(null);
    try {
      const result = await api.setWorkflowSettings(root);
      setSaved(result.root);
      setRoot(result.root);
      window.dispatchEvent(new CustomEvent(ROOT_CHANGED, { detail: result.root }));
      setNote({ ok: true, text: result.root ? tr("已保存", "Saved") : tr("已清空", "Cleared") });
    } catch (failure) {
      const code = (failure as { code?: string }).code ?? "";
      setNote({ ok: false, text: ROOT_ERRORS[code]?.() ?? tr("没有保存成功，请再试一次", "Could not save. Try again.") });
    } finally {
      setBusy(false);
    }
  };

  const changed = saved !== null && root.trim() !== saved;
  return (
    <div className="flow-settings-page">
      <section className="flow-root-card" aria-labelledby="flow-root-title">
        <h3 id="flow-root-title">{tr("根目录", "Root folder")}</h3>
        <p className="flow-root-lead">
          {tr(
            "每个工作流在这里用自己的名字建一个文件夹，运行时 AI 工具和命令都在那个文件夹里工作，产生的文件也都放在里面。",
            "Each workflow gets a folder named after it here. Its AI tools and commands work in that folder, and everything a run makes is kept there.",
          )}
        </p>
        <div className="flow-root-row">
          <input
            value={root}
            placeholder={saved === null ? tr("正在读取…", "Loading…") : byServer("D:\\Workflows", "/Users/me/Workflows")}
            disabled={saved === null}
            spellCheck={false}
            aria-label={tr("工作流根目录", "Workflow root folder")}
            onChange={(event) => {
              setRoot(event.target.value);
              setNote(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && changed && !busy) void save();
            }}
          />
          <button type="button" className="quiet-button is-primary" disabled={!changed || busy} onClick={() => void save()}>
            {busy && <Spinner />}
            {tr("保存", "Save")}
          </button>
        </div>
        {note ? (
          <em className={note.ok ? "flow-hint" : "flow-warn"}>{note.text}</em>
        ) : (
          saved && (
            <em className="flow-hint">
              {tr("例如名为“日报”的工作流在 ", "For example, a workflow called Daily works in ")}
              <code>{`${saved}\\${tr("日报", "Daily")}`}</code>
            </em>
          )
        )}
      </section>

      <section className="flow-models" aria-labelledby="flow-models-title">
        <h3 id="flow-models-title">{tr("模型管理", "Models")}</h3>
        <p className="flow-root-lead">{tr("工作流里的“模型”步骤通过 API 调用这里的模型。", "A workflow's Model steps call these models through their APIs.")}</p>
        <ModelManager />
      </section>
    </div>
  );
}
