import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { InstalledSkill, LibrarySkill, LibraryState, SkillInstallResult, SkillOrigin, SkillOverview, SkillRepo, SkillSource, SkillTool } from "../../src/shared/skills";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { CheckIcon, ChevronIcon, PlusIcon, RefreshIcon, SearchIcon, Spinner, TrashIcon } from "./icons";
import { MarkdownMessage } from "./MarkdownMessage";
import { toolName } from "./text";
import { ToolIcon } from "./ToolIcon";
import { tr, useLanguage } from "./i18n";

type Tab = "library" | "installed" | "repo";

/** What went wrong, in words that say what to do about it. */
export function skillProblem(code: string | undefined): string {
  switch (code) {
    case "bad_repo":
      return tr("地址不对。填 GitHub 仓库，如 anthropics/skills，或仓库网页的地址。", "That is not a GitHub repository. Enter one like anthropics/skills, or its web address.");
    case "repo_not_found":
      return tr("找不到这个仓库或分支。私有仓库读不到。", "No such repository or branch. Private ones cannot be read.");
    case "github_limit":
      return tr("GitHub 限制了这台电脑的访问次数，过一小时再试。", "GitHub is limiting requests from this computer. Try again in an hour.");
    case "github_unreachable":
      return tr("连不上 GitHub，或中途断了。已经重试过几次，稍后再试一次。", "GitHub did not answer, or the connection kept dropping. Several attempts were made; try again later.");
    case "skill_too_large":
      return tr("这个 skill 太大了（超过 20 MB 或 500 个文件），没有安装。", "This skill is too large (over 20 MB or 500 files), so it was not installed.");
    case "skill_bad_path":
      return tr("这个 skill 里有不能放到这台电脑上的文件名，没有安装。", "This skill has file names this computer cannot hold, so it was not installed.");
    case "skill_not_found":
      return tr("这个 skill 已经不在了，刷新看看。", "This skill is no longer there. Refresh to see what is.");
    default:
      return tr("没有成功，再试一次。", "That did not work. Try again.");
  }
}
const codeOf = (failure: unknown) => (failure as { code?: string }).code;

const ORIGIN = (): Record<SkillOrigin, string> => ({
  own: tr("自己装的", "Installed by you"),
  plugin: tr("插件带来的", "From plugins"),
  account: tr("Claude 账号的", "From your Claude account"),
  builtin: tr("工具自带的", "Built into the tool"),
});
const ORIGINS: SkillOrigin[] = ["own", "plugin", "account", "builtin"];

const sizeOf = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** A SKILL.md without its front matter: the name and description are already on the row. */
export const bodyOf = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

/** One tool on a skill's row: whether the skill is in it, and the button that puts it there. */
function ToolChip({ tool, state, busy, disabled, what, onClick }: { tool: SkillTool; state: LibraryState; busy: boolean; disabled: boolean; what: string; onClick: () => void }) {
  const name = toolName[tool];
  const label =
    state === "same"
      ? tr(`${what} 已装到 ${name}`, `${what} is in ${name}`)
      : state === "different"
        ? tr(`${name} 里有同名但内容不同的 ${what}，换成这个版本`, `${name} has a different ${what}; replace it with this one`)
        : tr(`把 ${what} 装到 ${name}`, `Install ${what} in ${name}`);
  return (
    <button type="button" className={`skill-chip is-${state}`} disabled={disabled || state === "same"} aria-label={label} title={label} onClick={onClick}>
      <ToolIcon tool={tool} size={14} />
      {name}
      {busy ? <Spinner /> : state === "same" ? <CheckIcon /> : state === "different" ? <RefreshIcon /> : <PlusIcon />}
    </button>
  );
}

/** A skill as a row that opens to show what it tells the AI. */
function SkillRow({ name, lead, load, facts, children }: { name: string; lead: string; load: () => Promise<{ text: string; files: string[] }>; facts?: ReactNode; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<{ text: string; files: string[] } | null>(null);
  const [error, setError] = useState("");
  const toggle = () => {
    setOpen(!open);
    if (open || content) return;
    setError("");
    load().then(setContent, (failure) => setError(skillProblem(codeOf(failure))));
  };
  return (
    <li className={open ? "skill-row is-open" : "skill-row"}>
      <div className="skill-row-head">
        <button type="button" className="skill-row-main" aria-expanded={open} onClick={toggle}>
          <span className="skill-row-caret" aria-hidden="true">
            <ChevronIcon />
          </span>
          <span className="skill-row-text">
            <strong>{name}</strong>
            <span>{lead}</span>
          </span>
        </button>
        {children}
      </div>
      {open && (
        <div className="skill-detail">
          {facts}
          {error ? (
            <p className="banner is-warning">{error}</p>
          ) : content ? (
            <>
              <p className="skill-files">
                {tr(`${content.files.length} 个文件：`, `${content.files.length} files: `)}
                {content.files.slice(0, 12).join(tr("、", ", "))}
                {content.files.length > 12 ? "…" : ""}
              </p>
              <div className="skill-text">
                <MarkdownMessage text={bodyOf(content.text)} />
              </div>
            </>
          ) : (
            <p className="loading-note">{tr("正在读取…", "Loading…")}</p>
          )}
        </div>
      )}
    </li>
  );
}

/** The part of a source that was left alone, so replacing does not touch the others again. */
export function keptOnly(source: SkillSource, kept: string[]): SkillSource {
  const folders = new Set(kept.map((item) => item.slice(item.indexOf("/") + 1)));
  if (source.kind === "library") return { ...source, ids: source.ids.filter((id) => folders.has(id)) };
  if (source.kind === "repo") return { ...source, paths: source.paths.filter((at) => folders.has((at || source.repo).split("/").pop()!)) };
  return source;
}

/** A group in one tool: there once every skill is, and "different" only when nothing is left to add. */
export function groupState(skills: Pick<LibrarySkill, "state">[], tool: SkillTool): LibraryState {
  if (skills.some((skill) => skill.state[tool] === "none")) return "none";
  return skills.some((skill) => skill.state[tool] === "different") ? "different" : "same";
}

type Install = (key: string, source: SkillSource, tools: SkillTool[]) => Promise<SkillInstallResult | null>;

/** Skill 管理: open-source skills ready to install, what each AI tool has, and more from GitHub. */
export function SkillManager() {
  const english = useLanguage() === "en";
  const [view, setView] = useState<SkillOverview | null>(null);
  const [tab, setTab] = useState<Tab>("library");
  const [problem, setProblem] = useState("");
  /** The install under way: "what:tool". One at a time, as each rewrites the lists. */
  const [busy, setBusy] = useState("");
  const [replacing, setReplacing] = useState<{ source: SkillSource; tools: SkillTool[]; names: string[] } | null>(null);
  const [removing, setRemoving] = useState<InstalledSkill | null>(null);
  const [dialogError, setDialogError] = useState("");

  const top = useRef<HTMLDivElement>(null);
  const openTab = (id: Tab) => {
    setTab(id);
    // The lists are long: another one starts from its beginning, not from where this one was scrolled to.
    top.current?.scrollIntoView({ block: "nearest" });
  };

  const load = useCallback(async () => {
    try {
      setView(await api.skills());
    } catch {
      setProblem(tr("读取 skill 失败，刷新页面再试。", "Could not read the skills. Refresh the page and try again."));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const install: Install = async (key, source, tools) => {
    setBusy(key);
    setProblem("");
    try {
      const result = await api.installSkills(source, tools);
      // The rest is in place. These have another version there already, which only goes if the person says so.
      if (result.kept.length) {
        setDialogError("");
        setReplacing({ source: keptOnly(source, result.kept), tools, names: result.kept });
      }
      return result;
    } catch (failure) {
      setProblem(skillProblem(codeOf(failure)));
      return null;
    } finally {
      // After a failure too: some may have been put in place before it.
      await load();
      setBusy("");
    }
  };

  /** What a dialog confirms: it stays open with the reason when it fails. */
  const settle = async (key: string, work: () => Promise<unknown>, close: () => void) => {
    setBusy(key);
    try {
      await work();
      close();
    } catch (failure) {
      setDialogError(skillProblem(codeOf(failure)));
    } finally {
      await load();
      setBusy("");
    }
  };

  if (!view) return problem ? <p className="banner is-warning">{problem}</p> : <p className="blank loading-note">{tr("正在读取…", "Loading…")}</p>;
  if (!view.tools.length) return <p className="blank">{tr("这台电脑上还没有能装 skill 的 AI 工具（Claude、Codex、Cursor、Antigravity）。", "No AI tool that takes skills (Claude, Codex, Cursor, Antigravity) is on this computer yet.")}</p>;

  const tabs: [Tab, string, number | null][] = [
    ["library", tr("精选", "Library"), view.library.length],
    ["installed", tr("已安装", "Installed"), view.installed.length],
    ["repo", tr("从 GitHub 安装", "From GitHub"), null],
  ];
  return (
    <div className="skills">
      <div ref={top} className="svc-tabs" role="tablist" aria-label={tr("Skill 管理", "Skills")}>
        {tabs.map(([id, label, count]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "svc-tab is-active" : "svc-tab"} onClick={() => openTab(id)}>
            {label}
            {count !== null && <span className="svc-tab-count">{count}</span>}
          </button>
        ))}
      </div>
      {problem && (
        <p className="banner is-warning" role="alert">
          {problem}
        </p>
      )}

      {tab === "library" && <Library view={view} english={english} busy={busy} onInstall={install} />}
      {tab === "installed" && (
        <Installed
          view={view}
          busy={busy}
          onInstall={install}
          onRemove={(skill) => {
            setDialogError("");
            setRemoving(skill);
          }}
        />
      )}
      {/* Kept while another tab is looked at: a repository takes a while to read. */}
      <div hidden={tab !== "repo"}>
        <FromRepo tools={view.tools} busy={busy} onInstall={install} />
      </div>

      {replacing && (
        <ConfirmDialog
          title={tr("换成这个版本？", "Replace with this version?")}
          confirmLabel={tr("替换", "Replace")}
          busyLabel={tr("正在替换…", "Replacing…")}
          busy={busy === "replace"}
          error={dialogError}
          onConfirm={() => void settle("replace", () => api.installSkills(replacing.source, replacing.tools, true), () => setReplacing(null))}
          onCancel={() => setReplacing(null)}
        >
          <p>{tr("下面这些已经有同名的 skill，但内容不一样。原来的会移到回收站，可以找回。", "These already have a skill of that name with other contents. The old one goes to the Recycle Bin, where it can be restored.")}</p>
          <p className="skill-files">{replacing.names.map((name) => `${toolName[name.split("/")[0] as SkillTool]}: ${name.slice(name.indexOf("/") + 1)}`).join(tr("、", ", "))}</p>
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          title={tr(`从 ${toolName[removing.tool]} 删除 ${removing.name}？`, `Delete ${removing.name} from ${toolName[removing.tool]}?`)}
          confirmLabel={tr("删除", "Delete")}
          busyLabel={tr("正在删除…", "Deleting…")}
          danger
          busy={busy === "remove"}
          error={dialogError}
          onConfirm={() => void settle("remove", () => api.removeSkill(removing.tool, removing.folder), () => setRemoving(null))}
          onCancel={() => setRemoving(null)}
        >
          <p>{tr("它会移到回收站，可以找回。用到它的工作流步骤会停在那一步。", "It goes to the Recycle Bin, where it can be restored. Workflow steps that use it will stop there.")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function Library({ view, english, busy, onInstall }: { view: SkillOverview; english: boolean; busy: string; onInstall: Install }) {
  return (
    <>
      <p className="skill-note">{tr("挑选过的开源 skill，已随 MirrorMixCloud 带上，安装不用联网。点工具名就装到那个工具里，新开的会话就能用。", "Chosen open-source skills that come with MirrorMixCloud, so installing needs no network. Click a tool to install there; new sessions can use them.")}</p>
      {view.groups.map((group) => {
        const skills = view.library.filter((skill) => skill.group === group.id);
        if (!skills.length) return null;
        return (
          <section key={group.id} className="skill-group">
            <header>
              <div>
                <h3>{english ? group.en : group.zh}</h3>
                <p>{english ? group.enLead : group.zhLead}</p>
              </div>
              {skills.length > 1 && (
                <div className="skill-chips">
                  <span className="skill-chips-label">{tr("整组装到", "Install all in")}</span>
                  {view.tools.map((tool) => (
                    <ToolChip
                      key={tool}
                      tool={tool}
                      what={tr(`“${group.zh}”整组`, `the ${group.en} group`)}
                      state={groupState(skills, tool)}
                      busy={busy === `${group.id}/:${tool}`}
                      disabled={Boolean(busy)}
                      onClick={() => void onInstall(`${group.id}/:${tool}`, { kind: "library", ids: skills.map((skill) => skill.id) }, [tool])}
                    />
                  ))}
                </div>
              )}
            </header>
            <ul className="skill-list">
              {skills.map((skill) => (
                <SkillRow
                  key={skill.id}
                  name={skill.id}
                  lead={english ? skill.en : skill.zh}
                  load={() => api.skillContent({ library: skill.id })}
                  facts={
                    <p className="skill-files">
                      {tr("来自 ", "From ")}
                      <a href={`https://github.com/${skill.repo}/tree/${skill.commit}/${skill.path}`} target="_blank" rel="noreferrer">
                        {skill.repo}
                      </a>
                      {tr(`，${skill.license} 许可`, `, ${skill.license} licence`)}
                    </p>
                  }
                >
                  <div className="skill-chips">
                    {view.tools.map((tool) => (
                      <ToolChip
                        key={tool}
                        tool={tool}
                        what={skill.id}
                        state={skill.state[tool]}
                        busy={busy === `${skill.id}:${tool}`}
                        disabled={Boolean(busy)}
                        onClick={() => void onInstall(`${skill.id}:${tool}`, { kind: "library", ids: [skill.id] }, [tool])}
                      />
                    ))}
                  </div>
                </SkillRow>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function Installed({ view, busy, onInstall, onRemove }: { view: SkillOverview; busy: string; onInstall: Install; onRemove: (skill: InstalledSkill) => void }) {
  const [tool, setTool] = useState<SkillTool>(view.tools[0]);
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  const shown = useMemo(
    () => view.installed.filter((skill) => skill.tool === tool && (!words || `${skill.name} ${skill.description}`.toLowerCase().includes(words))),
    [view, tool, words],
  );
  const has = (other: SkillTool, folder: string) => view.installed.some((skill) => skill.tool === other && skill.origin === "own" && skill.folder === folder);
  return (
    <>
      <div className="skill-bar">
        <div className="skill-tools" role="group" aria-label={tr("AI 工具", "AI tool")}>
          {view.tools.map((id) => (
            <button key={id} type="button" className={tool === id ? "is-on" : ""} aria-pressed={tool === id} onClick={() => setTool(id)}>
              <ToolIcon tool={id} size={15} />
              {toolName[id]}
              <em>{view.installed.filter((skill) => skill.tool === id).length}</em>
            </button>
          ))}
        </div>
        <label className="skill-search">
          <SearchIcon />
          <input type="search" value={query} placeholder={tr("搜索名称或说明", "Search name or description")} aria-label={tr("搜索 skill", "Search skills")} onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>
      {!shown.length && (
        <p className="blank">{words ? tr("没有符合的 skill。", "No skill matches.") : tr(`${toolName[tool]} 还没有 skill。到“精选”里挑几个装上。`, `${toolName[tool]} has no skills yet. Pick a few in Library.`)}</p>
      )}
      {ORIGINS.map((origin) => {
        const skills = shown.filter((skill) => skill.origin === origin);
        if (!skills.length) return null;
        return (
          <section key={origin} className="skill-group">
            <header>
              <h3>{ORIGIN()[origin]}</h3>
            </header>
            <ul className="skill-list">
              {skills.map((skill) => (
                <SkillRow
                  key={`${tool}:${skill.name}`}
                  name={skill.name}
                  lead={skill.description}
                  load={() => api.skillContent({ tool, name: skill.name })}
                  facts={
                    <>
                      <p className="skill-files">{skill.path}</p>
                      {origin === "own" && view.tools.length > 1 && (
                        <div className="skill-chips">
                          <span className="skill-chips-label">{tr("也装到", "Also install in")}</span>
                          {view.tools
                            .filter((other) => other !== tool)
                            .map((other) => (
                              <ToolChip
                                key={other}
                                tool={other}
                                what={skill.name}
                                state={has(other, skill.folder) ? "same" : "none"}
                                busy={busy === `${tool}/${skill.folder}:${other}`}
                                disabled={Boolean(busy)}
                                onClick={() => void onInstall(`${tool}/${skill.folder}:${other}`, { kind: "installed", tool, folder: skill.folder }, [other])}
                              />
                            ))}
                        </div>
                      )}
                    </>
                  }
                >
                  {origin === "own" && (
                    <button type="button" className="icon-button" disabled={Boolean(busy)} aria-label={tr(`删除 ${skill.name}`, `Delete ${skill.name}`)} title={tr("删除", "Delete")} onClick={() => onRemove(skill)}>
                      <TrashIcon />
                    </button>
                  )}
                </SkillRow>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function FromRepo({ tools, busy, onInstall }: { tools: SkillTool[]; busy: string; onInstall: Install }) {
  const [address, setAddress] = useState("");
  const [finding, setFinding] = useState(false);
  const [error, setError] = useState("");
  const [found, setFound] = useState<SkillRepo | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [into, setInto] = useState<SkillTool[]>(tools.slice(0, 1));
  const [done, setDone] = useState("");
  const flip = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((other) => other !== item) : [...list, item]);

  const find = async () => {
    setFinding(true);
    setError("");
    setDone("");
    setFound(null);
    try {
      const repo = await api.findSkills(address);
      setFound(repo);
      setPicked(repo.skills.length === 1 ? [repo.skills[0].path] : []);
    } catch (failure) {
      setError(skillProblem(codeOf(failure)));
    } finally {
      setFinding(false);
    }
  };
  const install = async () => {
    if (!found) return;
    setDone("");
    const result = await onInstall("repo", { kind: "repo", repo: found.repo, commit: found.commit, paths: picked }, into);
    if (result?.done.length) setDone(tr(`装好了 ${result.done.length} 个，在“已安装”里能看到。`, `${result.done.length} installed. They are under Installed.`));
  };
  return (
    <div className="skill-repo">
      <form
        className="skill-find"
        onSubmit={(event) => {
          event.preventDefault();
          void find();
        }}
      >
        <input value={address} spellCheck={false} aria-label={tr("GitHub 仓库", "GitHub repository")} placeholder="mattpocock/skills" onChange={(event) => setAddress(event.target.value)} />
        <button type="submit" className="quiet-button is-primary" disabled={finding || !address.trim()}>
          {finding && <Spinner />}
          {finding ? tr("正在查找…", "Looking…") : tr("查找 skill", "Find skills")}
        </button>
      </form>
      <p className="skill-note">
        {tr(
          "填 GitHub 上的公开仓库，或仓库里某个文件夹的网页地址。skill 会指挥 AI 做事，还可能带着程序，只装你信得过的。",
          "Enter a public GitHub repository, or the web address of a folder in one. A skill directs what the AI does and may carry programs, so install only what you trust.",
        )}
      </p>
      {error && (
        <p className="banner is-warning" role="alert">
          {error}
        </p>
      )}
      {found && !found.skills.length && <p className="blank">{tr("这里没有 skill（没有找到 SKILL.md）。", "No skills here (no SKILL.md was found).")}</p>}
      {found && found.skills.length > 0 && (
        <>
          <ul className="skill-list">
            {found.skills.map((skill) => (
              <li key={skill.path} className="skill-row">
                <label className="skill-pick">
                  <input type="checkbox" checked={picked.includes(skill.path)} onChange={() => setPicked(flip(picked, skill.path))} />
                  <span className="skill-row-text">
                    <strong>{skill.folder}</strong>
                    <span>{skill.description}</span>
                    <small>
                      {tr(`${skill.files} 个文件，${sizeOf(skill.bytes)}`, `${skill.files} files, ${sizeOf(skill.bytes)}`)}
                      {skill.scripts > 0 && <b>{tr(`，其中 ${skill.scripts} 个是程序`, `, ${skill.scripts} of them programs`)}</b>}{" "}
                      <a href={`https://github.com/${found.repo}/tree/${found.commit}/${skill.path}`} target="_blank" rel="noreferrer">
                        {tr("在 GitHub 上看", "View on GitHub")}
                      </a>
                    </small>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="skill-repo-foot">
            <span className="skill-chips-label">{tr("装到", "Install in")}</span>
            {tools.map((tool) => (
              <label key={tool} className="skill-into">
                <input type="checkbox" checked={into.includes(tool)} onChange={() => setInto(flip(into, tool))} />
                {toolName[tool]}
              </label>
            ))}
            <button type="button" className="quiet-button is-primary" disabled={Boolean(busy) || !picked.length || !into.length} onClick={() => void install()}>
              {busy === "repo" && <Spinner />}
              {busy === "repo" ? tr("正在下载…", "Downloading…") : tr(`安装选中的 ${picked.length} 个`, `Install ${picked.length} selected`)}
            </button>
          </div>
        </>
      )}
      {done && (
        <p className="skill-done" role="status">
          {done}
        </p>
      )}
    </div>
  );
}
