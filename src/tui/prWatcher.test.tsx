import { expect, it } from "bun:test";
import { render } from "ink-testing-library";
import type { RetryRun, WatchedPr, Watcher } from "../services/top.ts";
import { activityRows, diagnosis, retrySummary, watchLabel, WatchStation } from "./components/WatchStation.tsx";

const pr: WatchedPr = { pr: "wolfssl/test#7", title: "Repair CI", ci: "FAILURE", state: "OPEN", sha: "abc", error: "", checked: 123 };
const run: RetryRun = { pr: pr.pr, job: "1", sha: "abc", run_id: 7, attempt: 1, updated: 123, state: "running", name: "macOS build" };

it("counts each retry by its observed job outcome and labels the in-flight check", () => {
  const totals = { requested: 1, running: 1, passed: 1, failed: 1, unconfirmed: 1, superseded: 1 };
  expect(retrySummary(totals)).toBe("All-time retries   2 active   1 passed   1 failed   1 unconfirmed   1 other");
  expect(watchLabel(pr, [run])).toBe("RETRY RUNNING · macOS build");
  expect(watchLabel({ ...pr, sha: "new" }, [run])).toBe("FAILURE");
});

it("shows the watchlist and its recent activity together", () => {
  const snapshot: Watcher = { scope: "selected", enabled: true, retry_limit: 1, error: null, last_poll: 123,
    prs: [pr], retries: [run], retry_totals: {running: 1}, activity: [{ id: 1, pr: pr.pr, ts: 123, message: "Confirmed runner failure" }] };
  const noop = () => {};
  const ui = render(<WatchStation snapshot={snapshot} titles={new Map()} width={80} height={24} hidden={false} active={false}
    onCopy={noop} onRemove={noop} onReport={noop} onEvent={noop} />);
  try {
    expect(ui.lastFrame()).toContain("Watchlist (1) · Monitoring · Codex reviews new failures");
    expect(ui.lastFrame()).toContain("RETRY RUNNING");
    expect(ui.lastFrame()).toContain("Recent activity");
    expect(ui.lastFrame()).toContain("Confirmed runner failure");
  } finally { ui.unmount(); }
});

it("shows the saved diagnosis, shared compiler diagnostic and retry decision directly in the station", () => {
  const p = { ...pr, failing_jobs: [{id:"1",name:"Linux CI",url:""},{id:"2",name:"macOS CI",url:""}], findings: [{ verdict: "regression" as const, count: 6, reason: "Compilation failed.",
    evidence: "tests/api/example.c:12: local variable shadows a global" }] };
  const snapshot: Watcher = { scope: "selected", enabled: true, retry_limit: 1, error: null, last_poll: 123,
    prs: [p], retries: [], retry_totals: {}, activity: [] };
  const noop = () => {};
  const ui = render(<WatchStation snapshot={snapshot} titles={new Map()} width={100} height={26}
    hidden={false} active={false} onCopy={noop} onRemove={noop} onReport={noop} onEvent={noop} />);
  try {
    expect(ui.lastFrame()).toContain("Failing jobs (2) · Enter for list · Linux CI, macOS CI");
    expect(ui.lastFrame()).toContain("Regression (6 reports)");
    expect(ui.lastFrame()).toContain("Compilation failed.");
    expect(ui.lastFrame()).toContain("tests/api/example.c:12");
    expect(ui.lastFrame()).toContain("No automatic retry");
    expect(diagnosis({ ...p, ci: "SUCCESS" }, snapshot).headline).toContain("CI passed");
    expect(diagnosis({ ...p, findings: [] }, snapshot).headline).toContain("Diagnosing");
    for (const [ci, message] of [["CANCELLED", "cancelled checks"], ["NEUTRAL", "skipped or neutral"]]) {
      const summary = diagnosis({ ...p, ci }, snapshot);
      expect(summary.headline).toContain(message);
      expect(summary.retry).toBe("0 watcher retries on this commit.");
    }
  } finally { ui.unmount(); }
});

it("keeps a prior failure and its retry outcome visible while the next head runs", () => {
  const p = { ...pr, sha: "new-head", ci: "PENDING", failed_checks: 0, pending_checks: 3,
    previous_failure: { sha: "old-head", findings: [{ verdict: "regression" as const, count: 24,
      reason: "Compilation failed", evidence: "tls.c:12: shadowed variable" }] } };
  const snapshot: Watcher = { scope: "selected", enabled: true, retry_limit: 1, error: null, last_poll: 123,
    prs: [p], retries: [{ ...run, state: "failed", sha: "old-head" }], retry_totals: {failed: 1}, activity: [] };
  const noop = () => {};
  const ui = render(<WatchStation snapshot={snapshot} titles={new Map()} width={100} height={24} hidden={false}
    active={false} onCopy={noop} onRemove={noop} onReport={noop} onEvent={noop} />);
  try {
    const frame = ui.lastFrame();
    expect(frame).toContain("Current CI · new-head · 0 failed · 3 pending");
    expect(frame).toContain("0 watcher retries on this commit");
    expect(frame).toContain("Previous failure · old-head · Watcher retries · 1 failed");
    expect(frame).toContain("Regression (24) · tls.c:12: shadowed variable");
  } finally { ui.unmount(); }
});

it("groups matching job reports by commit and keeps reviews and individual job details", () => {
  const base = { pr: pr.pr, id: 4, ts: 30, sha: "abc", message: "build",
    finding: { verdict: "regression" as const, reason: "Compiler error", evidence: "test.c:12: error", count: 1 } };
  const rows = activityRows([base, {id: 3, ts: 24, pr: pr.pr, message: "Copilot: inline"},
    { ...base, id: 2, message: "make check" }, { ...base, id: 1, sha: "older" }]);
  expect(rows.map((r) => r.entries.map((e) => e.id))).toEqual([[4, 2], [3], [1]]);
});
