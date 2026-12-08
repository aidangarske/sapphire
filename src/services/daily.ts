import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadActivity, saveActivity, loadState } from "../platform/wsState.ts";
import { addActivity, buildDaily, datesWithActivity, dateStr } from "../core/journal.ts";
import { mergeStagedDailyLog } from "../core/dailyImport.ts";
import { notePath } from "../core/workspacePaths.ts";
import { readNote, writeNote } from "./notes.ts";
import type { ActAction } from "../core/types.ts";

export interface StagedDailyImportResult {
  scanned: number;
  changed: number;
  added: number;
  dates: string[];
}

const STAGED_NAME = /^daily-log-\d{4}-\d{2}-\d{2}\.md$/;

export function stagedDailyLogPaths(): string[] {
  const paths = new Map<string, string>();
  const override = process.env.SAPPHIRE_DAILY_LOG_DIR;
  const dirs = override ? [override] : ["/tmp", tmpdir()];
  for (const dir of new Set(dirs)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!STAGED_NAME.test(name)) continue;
      const path = join(dir, name);
      try {
        const stat = fs.lstatSync(path);
        if (!stat.isFile()) continue;
        if (typeof process.getuid === "function" && stat.uid !== process.getuid()) continue;
        paths.set(fs.realpathSync(path), path);
      } catch {
        // The staging file disappeared between listing and resolution.
      }
    }
  }
  return [...paths.values()].sort();
}

// Apply every staged nightly-agent result in date order. Staging files remain
// in place; mergeStagedDailyLog makes repeated presses safe and idempotent.
export function importStagedDailyLogs(ws: string): StagedDailyImportResult {
  const paths = stagedDailyLogPaths();
  const dailyNoteName = loadState(ws).dailyNoteName;
  const dailyPath = notePath(ws, dailyNoteName);
  let note: string;
  try {
    note = readNote(dailyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    note = `# ${dailyNoteName}\n`;
  }

  let changed = 0;
  let added = 0;
  const dates: string[] = [];
  for (const path of paths) {
    let staged: string;
    try {
      staged = fs.readFileSync(path, "utf8");
    } catch {
      continue;
    }
    let result;
    try {
      result = mergeStagedDailyLog(note, staged);
    } catch {
      continue;
    }
    note = result.text;
    if (result.status === "unchanged") continue;
    changed++;
    added += result.added;
    dates.push(result.date);
  }

  if (changed > 0) writeNote(dailyPath, note);
  return { scanned: paths.length, changed, added, dates };
}

export function logActivity(
  ws: string,
  action: ActAction,
  title: string,
  note?: string,
  pr?: string,
  ts = Date.now(),
): void {
  const all = loadActivity(ws);
  const next = addActivity(all, action, title, ts, note, pr);
  saveActivity(ws, next);
}

export function loggedDates(ws: string): string[] {
  return datesWithActivity(loadActivity(ws));
}

// Build the normal time-blocked summary for `date`, merge it idempotently into
// Daily Notes, then drop that day's activity. Returns the generated block.
export function flushDailyToNote(ws: string, date = dateStr(Date.now())): string {
  const all = loadActivity(ws);
  const md = buildDaily(all, date);
  if (!md) return "";
  const noteName = loadState(ws).dailyNoteName;
  const path = notePath(ws, noteName);
  let note: string;
  try {
    note = readNote(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    note = `# ${noteName}\n`;
  }
  const merged = mergeStagedDailyLog(note, md);
  if (merged.status !== "unchanged") writeNote(path, merged.text);
  saveActivity(ws, all.filter((a) => a.date !== date));
  return md;
}
