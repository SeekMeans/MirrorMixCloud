import { useEffect, useMemo, useState } from "react";
import { apiRequest, type ToolId } from "./api";
import { Spinner } from "./icons";
import { tr, uiLocale, useLanguage } from "./i18n";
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
const TOOLS: ToolId[] = ["claude", "codex", "cursor", "deepseek", "antigravity"];
/** How many days are asked for: enough for a month at a glance and for a range picked by hand. */
const HISTORY = 366;
/** How many colours the charts cycle through, matching --chart-1 … in the stylesheet. */
const TINTS = 8;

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

/** Short enough for an axis or a bar: 1.2万 in Chinese, 1.2M in English. */
export function compact(value: number): string {
  try {
    return value.toLocaleString(uiLocale(), { notation: "compact", maximumFractionDigits: 1 });
  } catch {
    return number(value);
  }
}

/** The round number just above the tallest bar, so the gridlines read as 0 / half / top. */
export function niceTop(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) {
    if (max <= step * power) return step * power;
  }
  return 10 * power;
}

/** "2026-11-26" as the axis shows it. */
const shortDate = (date: string) => date.slice(5).replace("-", "/");

export type Preset = "day" | "week" | "month" | "custom";
const SPAN: Record<Exclude<Preset, "custom">, number> = { day: 1, week: 7, month: 30 };

/**
 * The days a chart shows: the last day, week or month of what was counted, or the period picked by hand
 * (either way round, both ends included).
 */
export function daysInRange<T extends { date: string }>(history: T[], preset: Preset, custom: { from: string; to: string } | null): T[] {
  if (!history.length) return [];
  if (preset === "custom") {
    if (!custom) return history.slice(-SPAN.week);
    const [from, to] = custom.from <= custom.to ? [custom.from, custom.to] : [custom.to, custom.from];
    return history.filter((day) => day.date >= from && day.date <= to);
  }
  return history.slice(-SPAN[preset]);
}

export interface Person {
  slug: string;
  name: string;
  /** Its place in the colour cycle, the same in both charts. */
  tint: number;
}

const personName = (person: { slug: string; name: string }) =>
  person.slug === OTHERS ? tr("其他", "Others") : person.name || person.slug;

/** One user's tokens over the whole range: a bar each, tallest first. */
export function TokensByUser({ bars }: { bars: Array<Person & { tokens: number }> }) {
  const width = 720;
  const height = 190;
  const left = 54;
  const bottom = 34;
  const top = 14;
  const plotWidth = width - left - 12;
  const plotHeight = height - top - bottom;
  const peak = niceTop(Math.max(...bars.map((bar) => bar.tokens)));
  const slot = plotWidth / bars.length;
  const barWidth = Math.min(slot * 0.6, 48);

  return (
    <svg className="usage-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={tr("各用户 token 使用量", "Tokens by user")}>
      {[0, 0.5, 1].map((part) => {
        const y = top + plotHeight * (1 - part);
        return (
          <g key={part}>
            <line className="usage-grid" x1={left} y1={y} x2={width - 12} y2={y} />
            <text className="usage-axis" x={left - 8} y={y + 4} textAnchor="end">
              {part === 0 ? "0" : compact(peak * part)}
            </text>
          </g>
        );
      })}
      {bars.map((bar, index) => {
        const barHeight = Math.max((bar.tokens / peak) * plotHeight, bar.tokens > 0 ? 2 : 0);
        const x = left + slot * index + (slot - barWidth) / 2;
        const y = top + plotHeight - barHeight;
        return (
          <g key={bar.slug}>
            <rect className={`usage-bar t${bar.tint % TINTS}`} x={x} y={y} width={barWidth} height={barHeight} rx={3}>
              <title>{`${personName(bar)}: ${number(bar.tokens)}`}</title>
            </rect>
            <text className="usage-value" x={x + barWidth / 2} y={y - 5} textAnchor="middle">
              {compact(bar.tokens)}
            </text>
            <text className="usage-axis" x={left + slot * index + slot / 2} y={height - 12} textAnchor="middle">
              {personName(bar).slice(0, 10)}
            </text>
          </g>
        );
      })}
      <line className="usage-base" x1={left} y1={top + plotHeight} x2={width - 12} y2={top + plotHeight} />
    </svg>
  );
}

/** Every day in the range, each bar stacked by user. */
export function TokensByDay({
  days,
  people,
}: {
  days: Array<{ date: string; users: Record<string, UsageDay> }>;
  people: Person[];
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const width = 720;
  const height = 210;
  const left = 54;
  const bottom = 26;
  const top = 12;
  const plotWidth = width - left - 12;
  const plotHeight = height - top - bottom;
  const totals = days.map((day) => people.reduce((sum, person) => sum + (day.users[person.slug]?.tokens ?? 0), 0));
  const peak = niceTop(Math.max(...totals));
  const slot = plotWidth / days.length;
  const barWidth = Math.min(slot * 0.7, 30);
  // Four dates at most on the axis, so they never run into each other.
  const every = Math.max(1, Math.ceil(days.length / 4));
  const shown = hovered != null && hovered < days.length ? hovered : null;
  const at = shown == null ? 0 : left + slot * shown + slot / 2;

  return (
    <div className="usage-plot">
      <svg
        className="usage-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={tr("每天各用户的 token 使用量", "Tokens by user, day by day")}
        onMouseLeave={() => setHovered(null)}
      >
        {[0, 0.5, 1].map((part) => {
          const y = top + plotHeight * (1 - part);
          return (
            <g key={part}>
              <line className="usage-grid" x1={left} y1={y} x2={width - 12} y2={y} />
              <text className="usage-axis" x={left - 8} y={y + 4} textAnchor="end">
                {part === 0 ? "0" : compact(peak * part)}
              </text>
            </g>
          );
        })}
        {days.map((day, index) => {
          const x = left + slot * index + (slot - barWidth) / 2;
          let y = top + plotHeight;
          return (
            <g key={day.date} className={shown === index ? "usage-column is-on" : "usage-column"}>
              {/* Behind the bar, so the day under the pointer stands out without washing its colours out. */}
              {shown === index && <rect className="usage-glow" x={left + slot * index} y={top} width={slot} height={plotHeight} />}
              {people.map((person) => {
                const tokens = day.users[person.slug]?.tokens ?? 0;
                if (!tokens) return null;
                const segment = Math.max((tokens / peak) * plotHeight, 1);
                y -= segment;
                return <rect key={person.slug} className={`usage-seg t${person.tint % TINTS}`} x={x} y={y} width={barWidth} height={segment} />;
              })}
              {/* The whole column answers the pointer, so a thin day is as easy to read as a tall one. */}
              <rect
                className="usage-hit"
                x={left + slot * index}
                y={top}
                width={slot}
                height={plotHeight}
                onMouseEnter={() => setHovered(index)}
                onClick={() => setHovered(index)}
              />
            </g>
          );
        })}
        <line className="usage-base" x1={left} y1={top + plotHeight} x2={width - 12} y2={top + plotHeight} />
        {days.map((day, index) =>
          index % every === 0 || index === days.length - 1 ? (
            <text key={day.date} className="usage-axis" x={left + slot * index + slot / 2} y={height - 8} textAnchor="middle">
              {shortDate(day.date)}
            </text>
          ) : null,
        )}
      </svg>
      {shown != null && (
        <div className="usage-tip" style={{ left: `${Math.min(Math.max((at / width) * 100, 18), 82)}%` }} role="status">
          <div className="usage-tip-head">
            <strong>{days[shown].date}</strong>
            <span>{number(totals[shown])}</span>
          </div>
          {people
            .filter((person) => (days[shown].users[person.slug]?.tokens ?? 0) > 0)
            .map((person) => (
              <div key={person.slug} className="usage-tip-row">
                <span className={`usage-dot t${person.tint % TINTS}`} aria-hidden="true" />
                <span className="usage-tip-name">{personName(person)}</span>
                <span className="usage-tip-value">{number(days[shown].users[person.slug]?.tokens ?? 0)}</span>
              </div>
            ))}
          {totals[shown] === 0 && <div className="usage-tip-row">{tr("这天没有用量", "Nothing used that day")}</div>}
        </div>
      )}
    </div>
  );
}

/** Each user's use of the AI tools, day by day. Only this PC and admins get here; the server refuses everyone else. */
export function UsagePanel() {
  useLanguage();
  const [report, setReport] = useState<UsageReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [preset, setPreset] = useState<Preset>("week");
  /** Set once a date is picked by hand; the quick choices go back to deciding the range. */
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      apiRequest<UsageReport>(`/api/usage?days=${HISTORY}`).then(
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

  // Oldest first, the way both charts read.
  const history = useMemo(() => (report ? [...report.days].reverse() : []), [report]);
  const days = useMemo(() => daysInRange(history, preset, custom), [history, preset, custom]);

  const people = useMemo<Person[]>(() => {
    if (!report) return [];
    const list = report.users.map(({ slug, name }) => ({ slug, name }));
    // A user removed since still shows under their identifier.
    for (const day of days) for (const slug of Object.keys(day.users)) if (!list.some((person) => person.slug === slug)) list.push({ slug, name: "" });
    return list.map((person, index) => ({ ...person, tint: index }));
  }, [report, days]);

  const rows = useMemo(
    () =>
      people
        .map((person) => ({ ...person, day: days.reduce((sum, day) => add(sum, day.users[person.slug]), emptyDay()) }))
        .filter((row) => row.slug !== OTHERS || row.day.total || row.day.conversations),
    [people, days],
  );

  if (!report) {
    return failed ? (
      <p className="banner is-warning">{tr("读取用量没有成功，稍后会再试。", "Could not read the usage. Trying again shortly.")}</p>
    ) : (
      <p className="remote-hint"><Spinner /> {tr("正在统计", "Counting")}</p>
    );
  }

  const total = rows.reduce((sum, row) => add(sum, row.day), emptyDay());
  const counted = report.days[0];
  const first = history[0]?.date ?? "";
  const last = history[history.length - 1]?.date ?? "";
  const from = days[0]?.date ?? first;
  const to = days[days.length - 1]?.date ?? last;
  const bars = rows
    .filter((row) => row.day.tokens > 0)
    .map((row) => ({ slug: row.slug, name: row.name, tint: row.tint, tokens: row.day.tokens }))
    .sort((left, right) => right.tokens - left.tokens);
  const pick = (next: Preset) => () => {
    setPreset(next);
    if (next !== "custom") setCustom(null);
  };
  const pickDate = (edge: "from" | "to", value: string) => {
    if (!value) return;
    setCustom(edge === "from" ? { from: value, to } : { from, to: value });
    setPreset("custom");
  };

  return (
    <div className="usage">
      <div className="usage-controls">
        <div className="usage-range" role="group" aria-label={tr("统计范围", "Range")}>
          {([["day", tr("天", "Day")], ["week", tr("周", "Week")], ["month", tr("月", "Month")]] as const).map(([key, label]) => (
            <button key={key} type="button" className={preset === key ? "active" : ""} aria-pressed={preset === key} onClick={pick(key)}>
              {label}
            </button>
          ))}
        </div>
        <div className="usage-dates">
          <input
            type="date"
            className="usage-date"
            value={from}
            min={first}
            max={last}
            aria-label={tr("开始日期", "From")}
            onChange={(event) => pickDate("from", event.target.value)}
          />
          <span aria-hidden="true">–</span>
          <input
            type="date"
            className="usage-date"
            value={to}
            min={first}
            max={last}
            aria-label={tr("结束日期", "To")}
            onChange={(event) => pickDate("to", event.target.value)}
          />
        </div>
        {counted && (
          <span className="usage-stamp">
            {tr("最近统计：", "Last counted: ")}
            {new Date(counted.at).toLocaleTimeString()}
          </span>
        )}
      </div>

      <section className="usage-card">
        <header className="usage-card-head">
          <h3>{tr("各用户 token 使用量", "Tokens by user")}</h3>
          <strong>{number(total.tokens)}</strong>
        </header>
        {bars.length ? <TokensByUser bars={bars} /> : <p className="usage-blank">{tr("这段时间没有用量。", "Nothing used in this period.")}</p>}
      </section>

      <section className="usage-card">
        <header className="usage-card-head">
          <h3>{tr("每天各用户 token", "Tokens by day")}</h3>
          <span className="usage-card-note">{tr(`${days.length} 天`, `${days.length} ${days.length === 1 ? "day" : "days"}`)}</span>
        </header>
        {days.length ? <TokensByDay days={days} people={people} /> : <p className="usage-blank">{tr("这段时间没有数据。", "No data in this period.")}</p>}
        {bars.length > 0 && (
          <ul className="usage-legend">
            {bars.map((bar) => (
              <li key={bar.slug}>
                <span className={`usage-dot t${bar.tint % TINTS}`} aria-hidden="true" />
                {personName(bar)}
              </li>
            ))}
          </ul>
        )}
      </section>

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
