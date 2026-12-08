import { describe, expect, it } from "bun:test";
import { buildDaily } from "./journal.ts";
import type { Activity } from "./types.ts";

const ts = (hour: number) => new Date(2026, 9, 12, hour, 0, 0).getTime();

describe("buildDaily", () => {
  it("builds the normal time-blocked day and summarizes repeated PR actions", () => {
    const pr = "https://github.com/wolfSSL/wolfTPM/pull/626";
    const activity: Activity[] = [
      { ts: ts(9), date: "2026-10-12", action: "opened", title: "wolfTPM PR #626: Add manual", pr },
      { ts: ts(11), date: "2026-10-12", action: "reviewed", title: "wolfTPM PR #626: Add manual", pr },
      { ts: ts(15), date: "2026-10-12", action: "merged", title: "wolfTPM PR #626: Add manual", pr },
      { ts: ts(13), date: "2026-10-12", action: "done", title: "Write release notes" },
    ];

    const result = buildDaily(activity, "2026-10-12");
    expect(result).toStartWith("Monday 10/12/26\n8-10\n");
    expect(result).toContain("12-1230\n- lunch\n1230-230\n- Write release notes");
    expect(result).toContain(`- Opened, reviewed, and merged wolfTPM PR #626: Add manual ${pr}`);
    expect(result.match(/wolfTPM PR #626/g)).toHaveLength(1);
  });

  it("does not produce a block when the day has no activity", () => {
    expect(buildDaily([], "2026-10-12")).toBe("");
  });
});
