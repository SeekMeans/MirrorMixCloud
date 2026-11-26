import { useEffect, useMemo, useState } from "react";
import { apiRequest, type ToolId } from "./api";
import { Spinner } from "./icons";
import { tr } from "./i18n";
import { toolName } from "./text";

interface ToolDay {
  messages: number;
  conversations: number;
  started: number;
  busyMs: number;
  tokens: number;
}

interface UsageDay {
  total: number;
  conversations: number;
  started: number;
  busyMs: number;
  tokens: number;
  byTool: Record<ToolId, ToolDay>;
}

interface UsageReport {
  users: Array<{ slug: string; name: string }>;
  days: Array<{ date: string; final: boolean; at: number; users: Record<string, UsageDay> }>;
}

const OTHERS = "_others";
const TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek"];

const emptyDay = (): UsageDay => ({
  total: 0,
  conversations: 0,
  started: 0,
  busyMs: 0,
  tokens: 0,
  byTool: Object.fromEntries(TOOLS.map((tool) => [tool, { messages: 0, conversations: 0, started: 0, busyMs: 0, tokens: 0 }])) as Record<ToolId, ToolDay>,
});

function add(into: UsageDay, day: UsageDay | undefined): UsageDay {
  if (!day) return into;
  into.total += day.total;
  into.conversations += day.conversations;
  into.started += day.started;
  into.busyMs += day.busyMs;
  into.tokens += day.tokens;
  for (const tool of TOOLS) into.byTool[tool].messages += day.byTool?.[tool]?.messages ?? 0;
  return into;
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return tr(`${minutes} 分钟`, `${minutes} min`);
  const hours = Math.floor(minutes / 60);
  return tr(`${hours} 小时 ${minutes % 60} 分`, `${hours} h ${minutes % 60} min`);
}

const number = (value: number) => value.toLocaleString();

/** Each user's use of the AI tools, day by day. Only this PC and admins get here; the server refuses everyone else. */
export function UsagePanel() {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [range, setRange] = useState<"day" | "7" | "30">("day");
  const [date, setDate] = useState("");

  useEffect(() => {
    let live = true;
    const load = () =>
      apiRequest<UsageReport>("/api/usage?days=60").then(
        (next) => {
          if (!live) return;
          setReport(next);
          setFailed(false);
        },
        () => live && setFailed(true),
      );
    void load();
    const timer = window.setInterval(load, 60_000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, []);

  const shownDate = date || report?.days[0]?.date || "";
  const rows = useMemo(() => {
    if (!report) return [];
    const days = range === "day" ? report.days.filter((day) => day.date === shownDate) : report.days.slice(0, Number(range));
    const people = [...report.users];
    // A user removed since still shows under their identifier.
    for (const day of days) for (const slug of Object.keys(day.users)) if (!people.some((person) => person.slug === slug)) people.push({ slug, name: "" });
    return people
      .map((person) => ({ ...person, day: days.reduce((sum, day) => add(sum, day.users[person.slug]), emptyDay()) }))
      .filter((row) => row.slug !== OTHERS || row.day.total || row.day.conversations);
  }, [report, range, shownDate]);

  if (!report) {
    return failed ? (
      <p className="banner is-warning">{tr("读取用量没有成功，稍后会再试。", "Could not read the usage. Trying again shortly.")}</p>
    ) : (
      <p className="remote-hint"><Spinner /> {tr("正在统计", "Counting")}</p>
    );
  }
  const total = rows.reduce((sum, row) => add(sum, row.day), emptyDay());
  const today = report.days[0];

  return (
    <div className="usage">
      <p className="remote-hint">
        {tr(
          "按会话所在的文件夹归属到用户，从各 AI 工具的对话记录里统计每天发出的消息。每 10 分钟统计一次并保存；已经过去的日子统计后不再改动，对话记录之后被删也不影响。",
          "Sessions belong to a user by the folder they are in. Messages sent each day are counted from the AI tools' transcripts every 10 minutes and saved; a day that is over is kept as counted, even if transcripts are deleted later.",
        )}
      </p>
      <div className="usage-controls">
        <div className="usage-range" role="group" aria-label={tr("统计范围", "Range")}>
          {([["day", tr("按天", "One day")], ["7", tr("近 7 天", "Last 7 days")], ["30", tr("近 30 天", "Last 30 days")]] as const).map(([key, label]) => (
            <button key={key} type="button" className={range === key ? "active" : ""} aria-pressed={range === key} onClick={() => setRange(key)}>
              {label}
            </button>
          ))}
        </div>
        {range === "day" && (
          <select className="usage-date" value={shownDate} onChange={(event) => setDate(event.target.value)} aria-label={tr("日期", "Date")}>
            {report.days.map((day) => (
              <option key={day.date} value={day.date}>
                {day.date}
                {day === today ? tr("（今天）", " (today)") : ""}
              </option>
            ))}
          </select>
        )}
        {today && (
          <span className="usage-stamp">
            {tr("最近统计：", "Last counted: ")}
            {new Date(today.at).toLocaleTimeString()}
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="remote-hint">{tr("还没有用户。", "No users yet.")}</p>
      ) : (
        <div className="usage-scroll">
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">{tr("用户", "User")}</th>
                <th scope="col">{tr("消息", "Messages")}</th>
                {TOOLS.map((tool) => (
                  <th key={tool} scope="col">{toolName[tool]}</th>
                ))}
                <th scope="col">{tr("会话", "Conversations")}</th>
                <th scope="col">{tr("新会话", "New")}</th>
                <th scope="col">{tr("AI 用时", "AI time")}</th>
                <th scope="col">{tr("输出 token", "Output tokens")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.slug} className={row.day.total ? "" : "is-idle"}>
                  <th scope="row">
                    {row.slug === OTHERS ? (
                      tr("其他（不在任何用户文件夹里）", "Others (outside every user folder)")
                    ) : (
                      <>
                        {row.name || row.slug} <code>{row.slug}</code>
                      </>
                    )}
                  </th>
                  <td>{number(row.day.total)}</td>
                  {TOOLS.map((tool) => (
                    <td key={tool}>{row.day.byTool[tool].messages ? number(row.day.byTool[tool].messages) : "–"}</td>
                  ))}
                  <td>{number(row.day.conversations)}</td>
                  <td>{number(row.day.started)}</td>
                  <td>{duration(row.day.busyMs)}</td>
                  <td>{row.day.tokens ? number(row.day.tokens) : "–"}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{tr("合计", "Total")}</th>
                <td>{number(total.total)}</td>
                {TOOLS.map((tool) => (
                  <td key={tool}>{total.byTool[tool].messages ? number(total.byTool[tool].messages) : "–"}</td>
                ))}
                <td>{number(total.conversations)}</td>
                <td>{number(total.started)}</td>
                <td>{duration(total.busyMs)}</td>
                <td>{total.tokens ? number(total.tokens) : "–"}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
