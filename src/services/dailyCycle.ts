import * as gh from "../platform/gh.ts";
import { loadState, patchState } from "../platform/wsState.ts";
import { dateStr } from "../core/journal.ts";
import type { GithubActivity } from "../core/github/types.ts";
import { flushDailyToNote, logActivity } from "./daily.ts";

export interface DailyCycleResult {
  date: string;
  added: number;
  rolled: boolean;
  flushed: string[];
  githubAvailable: boolean;
}

function eventBase(event: GithubActivity): string {
  const repo = event.repo.split("/").pop() ?? event.repo;
  return `${repo} PR #${event.number}: ${event.title}`;
}

function eventKey(date: string, event: GithubActivity): string {
  return `${date}:${event.kind}:${event.url}`;
}

async function syncGithubDay(ws: string, date: string): Promise<number> {
  const events = await gh.dailyActivity(date);
  const state = loadState(ws);
  const seen = new Set(state.dailyGithubSeen);
  let added = 0;

  for (const event of events) {
    const key = eventKey(date, event);
    if (seen.has(key)) continue;
    seen.add(key);
    added++;
    logActivity(
      ws,
      event.kind,
      eventBase(event),
      undefined,
      event.url,
      new Date(event.occurredAt).getTime(),
    );
  }

  patchState(ws, { dailyGithubSeen: [...seen] });
  return added;
}

function datesBefore(today: string, since: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${since}T12:00:00`);
  const end = new Date(`${today}T12:00:00`);
  while (cursor < end) {
    out.push(dateStr(cursor.getTime()));
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

// Refresh today's GitHub log and perform any missed midnight rollovers. Failed
// GitHub days stay pending so a transient network/auth problem cannot lose a log.
export async function runDailyCycle(ws: string, now = Date.now()): Promise<DailyCycleResult> {
  const today = dateStr(now);
  const state = loadState(ws);
  let rolled = false;

  if (!state.dailyActivityDate) {
    patchState(ws, { dailyActivityDate: today });
  } else if (state.dailyActivityDate !== today) {
    const pending = new Set([...state.pendingDailyDates, ...datesBefore(today, state.dailyActivityDate)]);
    patchState(ws, { dailyActivityDate: today, pendingDailyDates: [...pending].sort() });
    rolled = true;
  }

  const flushed: string[] = [];
  let githubAvailable = true;
  for (const date of [...loadState(ws).pendingDailyDates]) {
    try {
      await syncGithubDay(ws, date);
      flushDailyToNote(ws, date);
      const fresh = loadState(ws);
      patchState(ws, {
        pendingDailyDates: fresh.pendingDailyDates.filter((item) => item !== date),
        dailyGithubSeen: fresh.dailyGithubSeen.filter((item) => !item.startsWith(`${date}:`)),
      });
      flushed.push(date);
    } catch {
      githubAvailable = false;
    }
  }

  let added = 0;
  try {
    added = await syncGithubDay(ws, today);
  } catch {
    githubAvailable = false;
  }
  return { date: today, added, rolled, flushed, githubAvailable };
}
