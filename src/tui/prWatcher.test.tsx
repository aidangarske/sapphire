import { expect, it, spyOn } from "bun:test";
import { render } from "ink-testing-library";
import { Box } from "ink";
import { MouseProvider } from "./mouse.tsx";
import type { RetryRun, WatchedPr, Watcher } from "../services/top.ts";
import * as opener from "../platform/opener.ts";
import * as service from "../services/top.ts";
import { usePrWatcher } from "./components/PrWatcher.tsx";
import { WorkerSessions } from "./components/WorkerSessions.tsx";
import { activityRows, diagnosis, investigation, retrySummary, watchLabel, WatchStation } from "./components/WatchStation.tsx";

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
    expect(investigation({ ...p, findings: [] }, snapshot)).toContain("Queued for investigation");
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

it("distinguishes running AI from a queued investigation and shows the worker timeout", () => {
  const started = Date.now() / 1000 - 12;
  const run = {id:"worker", pr:pr.pr, sha:pr.sha, job:"cmake", backend:"claude", model:"haiku",
    started, finished:null, state:"running", evidence:{group_size:3}, verdict:"", reply:""};
  const snap: Watcher = {scope:"selected", enabled:true, retry_limit:1, error:null, last_poll:null,
    prs:[pr], retries:[], retry_totals:{}, activity:[], worker_runs:[run]};
  expect(investigation(pr, snap)).toContain("claude · cmake · Deciding whether to retry");
  expect(investigation(pr, snap)).toContain("90s worker timeout");
  expect(investigation({...pr, sha:"next-head"}, snap)).toContain("Queued");
});

it("updates an open agent session when the worker returns its verdict", async () => {
  const run = {id:"worker", pr:pr.pr, sha:pr.sha, job:"cmake", backend:"codex", model:"fixture",
    started:Date.now()/1000 - 5, finished:null, state:"running", evidence:{group_size:4}, verdict:"", reply:""};
  const props = {focus:pr.pr, height:28, width:92, active:true, onClose:() => {}};
  const ui = render(<WorkerSessions {...props} runs={[run]} />);
  const settle = () => new Promise(resolve => setTimeout(resolve, 35));
  try {
    await settle();
    ui.stdin.write("\r"); await settle();
    expect(ui.lastFrame()).toContain("Deciding whether to retry");
    expect(ui.lastFrame()).toContain("group_size");
    ui.rerender(<WorkerSessions {...props} runs={[{...run, state:"completed", finished:run.started+8,
      verdict:"flake", reply:"Same commit passed on retry."}]} />);
    await settle();
    expect(ui.lastFrame()).toContain("completed in 8s");
    expect(ui.lastFrame()).toContain("flake · Same commit passed on retry.");
  } finally { ui.unmount(); }
});

it("copies CI with one c from the watchlist, report, and selected activity", async () => {
  const key = "other/repo#5", sha = "abcdef12";
  const snapshot: Watcher = {scope:"selected", enabled:true, retry_limit:1, error:null, last_poll:1,
    prs:[pr], activity:[{pr:key, sha, id:1, message:"Build failed", ts:1}], retries:[], retry_totals:{}};
  const state = spyOn(service, "watcherState").mockResolvedValue(snapshot);
  const command = spyOn(service, "watcherCommand").mockResolvedValue("Copied CI details");
  function Probe() {
    const view = usePrWatcher(true, "", 90, 30, [], "station", () => {});
    return <>{view.overlay}{view.footer}</>;
  }
  const ui = render(<Probe />);
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  const send = async (key: string) => { ui.stdin.write(key); await settle(); };
  try {
    for (let i = 0; i < 25 && !ui.lastFrame()?.includes("Watchlist (1)"); i++) await settle();
    expect(ui.lastFrame()).toContain("Watchlist (1)");
    await settle();
    await send("c");
    expect(command.mock.calls).toEqual([[["report", pr.pr, "--copy"]]]);
    expect(ui.lastFrame()).toContain("Copied CI details");
    await send("\r");
    await send("c");
    expect(command).toHaveBeenLastCalledWith(["report", pr.pr, "--copy"]);
    await send("\x1b");
    await send("a");
    await send("c");
    expect(command).toHaveBeenLastCalledWith(["report", key, "--copy", "--sha", sha]);
    await send("\r");
    await send("c");
    expect(command).toHaveBeenLastCalledWith(["report", key, "--copy", "--sha", sha]);
    expect(command.mock.calls.filter(([args]) => args.includes("--copy")).length).toBe(4);
  } finally { ui.unmount(); command.mockRestore(); state.mockRestore(); }
});

it("groups station and PR detail buttons on the right and routes each click", async () => {
  const snapshot: Watcher = {scope:"selected", enabled:true, retry_limit:1, error:null, last_poll:null,
    prs:[pr], activity:[], retries:[], retry_totals:{}, backend:"codex", jenkins_connection:"signin"};
  const state = spyOn(service, "watcherState").mockResolvedValue(snapshot);
  const command = spyOn(service, "watcherCommand").mockResolvedValue("Done");
  const browser = spyOn(opener, "openUrl").mockImplementation(() => {});
  function Station({width}: {width: number}) {
    const view = usePrWatcher(true, "", width, 24, [], "station", () => {});
    return <Box width={width} flexDirection="column">{view.overlay}</Box>;
  }
  const view = (width: number) => <MouseProvider><Station width={width}/></MouseProvider>;
  const ui = render(view(90));
  const tick = () => new Promise(resolve => setTimeout(resolve, 35));
  const lines = () => Bun.stripANSI(ui.lastFrame() || "").split("\n");
  async function click(label: string) {
    const rows = lines();
    const y = rows.findIndex(line => line.includes(label));
    expect(y).toBeGreaterThan(-1);
    const x = rows[y].indexOf(label) + 2;
    ui.stdin.write(`\x1b[<0;${x};${y+1}M\x1b[<0;${x};${y+1}m`);
    await tick();
  }
  try {
    for (let i = 0; i < 25 && !lines().some(line => line.includes("r Refresh")); i++) await tick();
    const header = lines().find(line => line.includes("Watcher station"));
    expect(header).toMatch(/Watcher station\s{3,}b Codex  Connect wolfSSL Jenkins  r Refresh  │$/);
    await click("b Codex");
    await click("Connect wolfSSL Jenkins");
    await click("r Refresh");
    expect(command.mock.calls.map(([args]) => args)).toEqual([["backend","claude"],["jenkins-connect"],["refresh"]]);
    ui.rerender(view(44));
    await tick();
    expect(lines().some(line => line.includes("Watcher station"))).toBe(true);
    await click("Connect wolfSSL Jenkins");
    expect(command).toHaveBeenLastCalledWith(["jenkins-connect"]);
    ui.rerender(view(90));
    await tick();
    await click(pr.pr);
    expect(browser).toHaveBeenCalledWith("https://github.com/wolfssl/test/pull/7");
    expect(lines().some(line => line.includes("Watcher station"))).toBe(true);
    await click(pr.title);
    await click(pr.title);
    const reportHeader = lines().find(line => line.includes("s Agent sessions"));
    expect(reportHeader).toMatch(/wolfssl\/test#7\s{3,}o Open PR  s Agent sessions  c Copy CI  Back  │$/);
    await click("o Open PR");
    expect(browser).toHaveBeenCalledTimes(2);
    expect(browser).toHaveBeenLastCalledWith("https://github.com/wolfssl/test/pull/7");
    await click("c Copy CI");
    expect(command).toHaveBeenLastCalledWith(["report", pr.pr, "--copy"]);
    ui.rerender(view(40));
    await tick();
    expect(lines().some(line => line.includes(pr.pr))).toBe(true);
    await click("s Agent sessions");
    expect(lines().some(line => line.includes("No recorded sessions"))).toBe(true);
    await click("Back");
    expect(lines().some(line => line.includes("s Agent sessions"))).toBe(true);
    await click("Back");
    expect(lines().some(line => line.includes("Watcher station"))).toBe(true);
  } finally {
    ui.unmount();
    state.mockRestore();
    command.mockRestore();
    browser.mockRestore();
  }
});
