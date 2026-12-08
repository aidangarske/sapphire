import type { Activity, ActAction } from "./types.ts";

export const DEFAULT_DAILY_NOTE = "Daily Notes";

function pad(n: number) {
  return String(n).padStart(2, "0");
}

export function dateStr(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const clean = (t: string) =>
  t
    // Board tags start with a letter/underscore. Keep numeric GitHub PR labels
    // such as "#11042" in the daily log.
    .replace(/#[A-Za-z_][\w-]*/g, "")
    .replace(/\s+/g, " ")
    .trim();

// Append `entry` to `all`, deduping same-day/same-action/same-title, and return
// the new list. Pure so both the CLI and TUI share the exact journal semantics.
export function addActivity(
  all: Activity[],
  action: ActAction,
  title: string,
  ts: number,
  note?: string,
  pr?: string,
): Activity[] {
  const date = dateStr(ts);
  const t = clean(title);
  if (!t) return all;
  const kept = all.filter((a) => !(a.date === date && a.action === action && a.title === t));
  kept.push({ ts, date, action, title: t, note: note ? clean(note) : undefined, pr: pr || undefined });
  return kept;
}

export function datesWithActivity(all: Activity[]): string[] {
  return Array.from(new Set(all.map((a) => a.date))).sort();
}

export function buildDaily(all: Activity[], date: string): string {
  const acts = all.filter((a) => a.date === date).sort((a, b) => a.ts - b.ts);
  if (acts.length === 0) return "";
  const d = new Date(`${date}T12:00:00`);
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
  const heading = `${weekday} ${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
  const githubActions = new Set<ActAction>(["opened", "reviewed", "merged", "closed", "reopened"]);

  interface Summary {
    ts: number;
    title: string;
    note?: string;
    pr?: string;
    actions: ActAction[];
  }

  const summaries = new Map<string, Summary>();
  for (const act of acts) {
    const key = act.pr && githubActions.has(act.action) ? `pr:${act.pr}` : `task:${act.title}`;
    const item = summaries.get(key);
    if (!item) {
      summaries.set(key, { ts: act.ts, title: act.title, note: act.note, pr: act.pr, actions: [act.action] });
      continue;
    }
    item.ts = Math.max(item.ts, act.ts);
    item.note = act.note ?? item.note;
    if (!item.actions.includes(act.action)) item.actions.push(act.action);
  }

  const actionOrder: ActAction[] = ["opened", "reviewed", "reopened", "merged", "closed"];
  const words = (actions: ActAction[]) => {
    const ordered = actionOrder.filter((action) => actions.includes(action));
    if (ordered.length === 1) return ordered[0];
    if (ordered.length === 2) return `${ordered[0]} and ${ordered[1]}`;
    return `${ordered.slice(0, -1).join(", ")}, and ${ordered.at(-1)}`;
  };
  const sentence = (item: Summary): string => {
    const github = item.actions.filter((action) => githubActions.has(action));
    let body: string;
    if (github.length) {
      const verb = words(github);
      body = `${verb[0].toUpperCase()}${verb.slice(1)} ${item.title}`;
    } else {
      const action = item.actions.includes("done")
        ? "done"
        : item.actions.includes("blocked")
          ? "blocked"
          : "inprogress";
      body = action === "done" ? item.title : `${action === "blocked" ? "Blocked on" : "Worked on"} ${item.title}`;
    }
    if (item.pr && !body.includes(item.pr)) body += ` ${item.pr}`;
    if (item.note) body += `: ${item.note}`;
    return `- ${body}`;
  };

  const sections = [
    { label: "8-10", items: [] as string[] },
    { label: "10-12", items: [] as string[] },
    { label: "1230-230", items: [] as string[] },
    { label: "230-430", items: [] as string[] },
  ];
  for (const item of [...summaries.values()].sort((a, b) => a.ts - b.ts)) {
    const when = new Date(item.ts);
    const hour = when.getHours() + when.getMinutes() / 60;
    const index = hour < 10 ? 0 : hour < 12 ? 1 : hour < 14.5 ? 2 : 3;
    sections[index].items.push(sentence(item));
  }

  return [
    heading,
    sections[0].label,
    ...sections[0].items,
    sections[1].label,
    ...sections[1].items,
    "12-1230",
    "- lunch",
    sections[2].label,
    ...sections[2].items,
    sections[3].label,
    ...sections[3].items,
    "",
  ].join("\n");
}
