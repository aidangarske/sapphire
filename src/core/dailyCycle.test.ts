import { expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gh from "../platform/gh.ts";
import { ensureWorkspace, isWorkspace } from "../platform/fs.ts";
import { loadState } from "../platform/wsState.ts";
import { logActivity } from "../services/daily.ts";
import { runDailyCycle } from "../services/dailyCycle.ts";

it("finishes a pending workday from legacy state without a task board", async () => {
  const ws = ensureWorkspace(mkdtempSync(join(tmpdir(), "sapphire-rollover-")));
  const fetch = spyOn(gh, "dailyActivity").mockResolvedValue([]);
  try {
    expect(isWorkspace(ws)).toBe(true);
    writeFileSync(join(ws, "config/state.json"), JSON.stringify({ boardDate: "2026-12-03" }));
    logActivity(ws, "done", "Verified the nightly report", undefined, undefined,
      new Date("2026-12-03T15:30:00").getTime());
    const now = new Date("2026-12-04T08:00:00").getTime();
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect((await runDailyCycle(ws, now)).githubAvailable).toBe(false);
    expect(loadState(ws).pendingDailyDates).toEqual(["2026-12-03"]);
    expect((await runDailyCycle(ws, now)).flushed).toEqual(["2026-12-03"]);
    expect((await runDailyCycle(ws, now)).flushed).toEqual([]);
    const note = readFileSync(join(ws, "notes/Daily Notes.md"), "utf8");
    expect(note.match(/Thursday 12\/3\/26/g)).toHaveLength(1);
    expect(note).toContain("- Verified the nightly report");
    expect(existsSync(join(ws, "tasks"))).toBe(false);
  } finally {
    fetch.mockRestore();
    rmSync(ws, { recursive: true, force: true });
  }
});
