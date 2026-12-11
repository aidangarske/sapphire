import { useBindings as useInput, MouseBox, useMouseNavigation } from "../mouse.tsx";
import { useMemo, useState } from "react";
import { Box, Text } from "ink";
import { useListWindow } from "../useListWindow.ts";
import { wrapSegments } from "../editor.ts";
import { prUrlFromKey } from "../../core/github/types.ts";
import { openUrl } from "../../platform/opener.ts";
import type { CiFinding, Notice, RetryRun, WatchedPr, Watcher } from "../../services/top.ts";
import { workerTiming, useWorkerClock } from "./WorkerSessions.tsx";
import { WatcherToolbar } from "./WatcherToolbar.tsx";
import { TabButton } from "./TabBar.tsx";
import { useTheme } from "../useTheme.tsx";

export function stamp(ts: number) {
  return new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
export function safe(text: string) { return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " "); }
export const inFlight = (r: RetryRun) => r.state === "requested" || r.state === "running";

export function watchLabel(p: WatchedPr, retries: RetryRun[]) {
  if (p.state === "MERGED" || p.state === "CLOSED") return p.state;
  const current = retries.filter((r) => r.pr === p.pr && r.sha === p.sha);
  const pending = current.find(inFlight);
  if (pending) return `RETRY ${pending.state.toUpperCase()} · ${safe(pending.name)}`;
  if (p.error) return "POLL ERROR";
  if (current.some((r) => r.state === "unconfirmed")) return "RETRY UNCONFIRMED";
  if (p.state === "QUEUED") return "AWAITING POLL";
  return p.ci;
}

export function retrySummary(totals: Record<string, number>) {
  const { requested = 0, running = 0, passed = 0, failed = 0, unconfirmed = 0, ...remaining } = totals;
  const other = Object.values(remaining).reduce((sum, n) => sum + n, 0);
  return `All-time retries   ${requested + running} active   ${passed} passed   ${failed} failed` +
    (unconfirmed ? `   ${unconfirmed} unconfirmed` : "") + (other ? `   ${other} other` : "");
}

const verdictLabel: Record<CiFinding["verdict"], string> = {
  regression: "Regression", upstream: "Upstream failure", infrastructure: "Infrastructure failure",
  flake: "Flaky check", uncertain: "Cause uncertain", manual: "Manual review",
};

function describeFinding(f: CiFinding) {
  const count = f.count === 1 ? "1 report" : `${f.count} reports`;
  const reason = safe(f.reason), evidence = safe(f.evidence);
  return `${verdictLabel[f.verdict]} (${count}) · ${reason}` +
    (evidence && evidence !== reason ? "\n" + evidence : "") + (f.decision ? "\n" + safe(f.decision) : "");
}

function retryCounts(runs: RetryRun[]) {
  const counts = new Map<string, number>();
  for (const r of runs) counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
  return [...counts].map(([state, n]) => `${n} ${state}`).join(", ");
}

function heldReason(findings: CiFinding[]) {
  if (!findings.length) return "";
  if (findings[0].decision && findings.every((f) => f.decision === findings[0].decision)) return safe(findings[0].decision);
  if (findings.every((f) => f.verdict === "regression")) return "code fix needed";
  if (findings.every((f) => f.verdict === "upstream")) return "matching failure on an independent commit";
  if (findings.every((f) => f.verdict === "manual")) return "external CI requires a manual retest";
  if (findings.every((f) => f.verdict === "uncertain")) return "insufficient evidence for an automatic retry";
  return "";
}

export function investigation(p: WatchedPr, snapshot: Watcher) {
  if (!["FAILURE", "ERROR"].includes(p.ci)) return "";
  const now = Date.now() / 1000;
  if (!snapshot.enabled) return "Investigation paused";
  const current = snapshot.worker_runs?.find(w => w.pr === p.pr && w.sha === p.sha);
  if (current?.state === "starting") return `Starting ${current.backend} for ${current.job}`;
  if (current?.state === "running") return `${current.backend} · ${current.job} · ${workerTiming(current, now)}`;
  if (p.retry_after && p.retry_after > now) return `Investigation delayed · eligible again at ${new Date(p.retry_after * 1000).toLocaleTimeString()}`;
  if (p.error) return "Investigation error · " + safe(p.error);
  const diagnosed = (p.findings ?? []).reduce((n, f) => n + f.count, 0);
  if (p.failed_checks && p.failing_jobs?.length === p.failed_checks && diagnosed >= p.failed_checks) return "Retry decision recorded";
  const stage = p.progress;
  if (current?.state === "interrupted" && (!stage || stage.updated <= current.started))
    return `Investigation interrupted · ${current.backend} did not save a decision`;
  if (stage && now - stage.updated > 180) return `Last investigation step · ${stage.phase} · ${new Date(stage.updated * 1000).toLocaleTimeString()}`;
  if (stage) return `${stage.phase} · last update ${new Date(stage.updated * 1000).toLocaleTimeString()}`;
  return "Queued for investigation · waiting for the watcher";
}

export function diagnosis(p: WatchedPr, snapshot: Watcher) {
  const findings = p.findings ?? [];
  const descriptions = findings.map(describeFinding);
  const runs = snapshot.retries.filter((r) => r.pr === p.pr);
  const current = runs.filter((r) => r.sha === p.sha);
  const failed = ["FAILURE", "ERROR"].includes(p.ci);
  const hold = failed && heldReason(findings);
  const retry = current.length ? "Watcher retries · " + retryCounts(current) :
    !snapshot.retry_limit ? "Report-only monitoring · retry limit 0" :
    !snapshot.enabled ? "0 watcher retries · monitoring paused" :
    hold ? "No automatic retry · " + hold :
    failed && !findings.length ? "0 watcher retries · pending diagnosis" : "0 watcher retries on this commit.";
  const previous = p.previous_failure;
  const previousRuns = previous ? runs.filter((r) => r.sha === previous.sha) : [];
  const previousFindings = previous?.findings ?? [];
  const previousRetry = previousRuns.length ? "Watcher retries · " + retryCounts(previousRuns) :
    ["0 watcher retries", heldReason(previousFindings)].filter(Boolean).join(" · ");
  const priorTitle = previous ? `Previous failure · ${previous.sha.slice(0, 8)} · ${previousRetry}` : "";
  const priorDetails = previousFindings.map(describeFinding);
  const first = previousFindings[0];
  const priorPreview = first ? `${verdictLabel[first.verdict]} (${first.count}) · ${safe(first.evidence || first.reason)}` :
    "Failure observed before a diagnosis was saved.";
  const checkCounts = p.failed_checks != null && p.pending_checks != null
    ? `${p.failed_checks} failed · ${p.pending_checks} pending` : "";
  let headline = "";
  if (p.state === "QUEUED") headline = "Awaiting the first poll.";
  else if (p.state === "MERGED" || p.state === "CLOSED") headline = p.state === "MERGED" ? "PR merged." : "PR closed.";
  else if (p.ci === "SUCCESS") headline = "CI passed on this commit.";
  else if (["PENDING", "EXPECTED"].includes(p.ci)) headline = "CI is pending.";
  else if (p.ci === "CANCELLED") headline = "CI finished with cancelled checks.";
  else if (p.ci === "NEUTRAL") headline = "All reported checks were skipped or neutral.";
  else if (p.ci === "NO CHECKS") headline = "No checks reported on this commit.";
  else if (!findings.length) headline = p.error ? "Watcher could not finish checking this PR." :
    failed ? "CI failed." : "Awaiting CI results.";
  if (failed && p.observed_failure) headline = "Observed failing check · " + safe(p.observed_failure) + (headline ? "\n" + headline : "");
  return { headline, descriptions, retry, checkCounts, priorTitle, priorDetails, priorPreview };
}

export function activityRows(events: Notice[]) {
  const rows: { event: Notice; entries: Notice[] }[] = [];
  const groups = new Map<string, Notice[]>();
  for (const event of events) {
    const f = event.finding;
    const key = event.sha && f?.evidence && JSON.stringify([event.pr, event.sha, f.verdict, f.evidence, f.decision]);
    const entries = key && groups.get(key);
    if (entries) entries.push(event);
    else {
      const row = { event, entries: [event] };
      rows.push(row);
      if (key) groups.set(key, row.entries);
    }
  }
  return rows;
}

const jenkinsLabels = {
  connected: "wolfSSL Jenkins connected",
  connecting: "Jenkins sign-in open",
  unavailable: "Reconnect Jenkins",
  signin: "Connect wolfSSL Jenkins",
} satisfies Record<NonNullable<Watcher["jenkins_connection"]>, string>;

type Props = {
  selectedAction?: string;
  snapshot: Watcher; onConnect?: () => void; refreshing?: boolean; height: number; width: number; initialPr?: string; active: boolean; hidden: boolean; titles: Map<string,string>;
  onReport: (pr: string) => void; onEvent: (title: string, body: string, sha?: string) => void;
  onCopy: (pr: string, sha?: string) => void; onRemove: (pr: string) => void;
};
export function WatchStation({ snapshot, onConnect, refreshing, selectedAction, height, width, initialPr = "", active, hidden, titles, onReport, onEvent, onCopy, onRemove }: Props) {
  const c = useTheme();
  const [feed, setFeed] = useState(false);
  const [key, setKey] = useState(initialPr.toLowerCase());
  const [eventId, setEventId] = useState(0);
  const { prs, retries, activity } = snapshot;
  const priority = (p: WatchedPr) => retries.some((r) => r.pr === p.pr && r.sha === p.sha && inFlight(r)) ? 0 :
    p.error || ["FAILURE","ERROR"].includes(p.ci) ? 1 : ["MERGED", "CLOSED"].includes(p.state) ? 3 : 2;
  const sorted = [...prs].sort((a,b) => priority(a) - priority(b) || a.pr.localeCompare(b.pr));
  const index = Math.max(0, sorted.findIndex((p) => p.pr === key));
  const events = useMemo(() => activityRows(activity), [activity]);
  const ei = Math.max(0, events.findIndex((row) => row.entries.some((e) => e.id === eventId)));
  const pr = sorted[index], entry = events[ei], event = entry?.event;
  useWorkerClock(active && !hidden && !!snapshot.worker_runs?.some(w => w.state === "running"));
  const summary = pr && diagnosis(pr, snapshot);
  const firstFinding = summary?.descriptions[0];
  const primary = summary && [pr && investigation(pr, snapshot), summary.headline, firstFinding && (pr && ["PENDING", "SUCCESS", "EXPECTED", "CANCELLED", "NEUTRAL"].includes(pr.ci) ? "Earlier on this commit · " : "") + firstFinding]
    .filter(Boolean).join("\n");
  const paragraphs = primary?.split("\n") ?? [];
  const diagnosisLines = wrapSegments(paragraphs, Math.max(10, width - 5))
    .map(({ row, start, end }) => paragraphs[row].slice(start, end));
  const preview = diagnosisLines.slice(0, height < 18 ? 2 : 4);
  if (preview.length < diagnosisLines.length) preview[preview.length - 1] += "…";
  const more = summary && summary.descriptions.length > 1
    ? ` · +${summary.descriptions.length - 1} more in details` : "";
  const room = Math.max(2, height - 8 - (pr?.failing_jobs?.length ? 1 : 0) - (summary ? preview.length + 2 + (summary.priorTitle ? 2 : 0) : 0));
  const listRows = Math.max(1, Math.min(Math.max(1, sorted.length), Math.floor(room / 2)));
  const eventRows = Math.max(1, room - listRows);
  const {start: ps, scroll: scrollPrs} = useListWindow(sorted.length, index, listRows);
  const {start: es, scroll: scrollEvents} = useListWindow(events.length, ei, eventRows);
  const move = (delta: number, inFeed = feed) => {
    if (inFeed && event) setEventId(events[Math.max(0, Math.min(ei + delta, events.length - 1))].event.id);
    else if (!inFeed && pr) setKey(sorted[Math.max(0, Math.min(index + delta, sorted.length - 1))].pr);
  };
  const openEvent = (row: (typeof events)[number]) => {
    setFeed(true); setEventId(row.event.id);
    onEvent(row.event.pr, (row.event.sha ? row.event.sha.slice(0, 8) + "\n" : "") +
      row.entries.map((e) => stamp(e.ts) + "\n" + e.message).join("\n\n"), row.event.sha);
  };
  const openSelected = () => {
    if (feed && entry) openEvent(entry);
    else if (!feed && pr) onReport(pr.pr);
  };
  useMouseNavigation({forward: openSelected}, 1, active);
  useInput((input, k) => {
    if (input === "a" || k.rightArrow || k.leftArrow) setFeed(!feed);
    else if (k.downArrow || input === "j") move(1);
    else if (k.upArrow || input === "k") move(-1);
    else if (k.return) {
      openSelected();
    } else if (input === "w" && !feed && pr) onRemove(pr.pr);
    else if (input === "o") {
      const url = prUrlFromKey((feed ? event?.pr : pr?.pr) ?? "");
      if (url) openUrl(url);
    } else if (input === "c" && !k.ctrl) {
      const target = feed ? event?.pr : pr?.pr;
      if (target) onCopy(target, feed ? event?.sha : undefined);
    }
  }, { isActive: active });
  if (hidden) return null;
  return <Box flexDirection="column" borderStyle="round" borderColor={c.border} paddingX={1} flexGrow={1}>
    <WatcherToolbar title="Watcher station">
      <TabButton label={snapshot.backend === "claude" ? "b Claude" : "b Codex"}
        selected={selectedAction === "backend"} shortcut={active ? "b" : undefined} />
      {snapshot.jenkins_connection && <TabButton selected={selectedAction === "jenkins-connect"}
        onClick={active ? onConnect : undefined} label={jenkinsLabels[snapshot.jenkins_connection]} />}
      <TabButton label={refreshing ? "Refreshing…" : "r Refresh"} selected={selectedAction === "refresh"}
        shortcut={active ? "r" : undefined} />
    </WatcherToolbar>
    <Text wrap="truncate" color={c.text}>{retrySummary(snapshot.retry_totals)}</Text>
    <MouseBox flexDirection="column" onScroll={active ? (d) => { setFeed(false); scrollPrs(d); move(d, false); } : undefined}>
    <MouseBox onClick={active ? () => setFeed(false) : undefined}><Text bold color={feed ? c.muted : c.accentHi}>Watchlist ({prs.length}){prs.length ? snapshot.enabled ? ` · Monitoring · ${snapshot.backend === "claude" ? "Claude" : "Codex"} reviews new failures` : " · Monitoring paused" : ""}</Text></MouseBox>
    {!pr && <Text color={c.muted} wrap="truncate">Open the PRs tab and select a PR to watch.</Text>}
    {sorted.slice(ps, ps + listRows).map((p, i) => {
      const focused = !feed && ps + i === index;
      const label = watchLabel(p, retries);
      const url = prUrlFromKey(p.pr);
      const bg = focused ? c.bg3 : undefined;
      const select = () => { setFeed(false); setKey(p.pr); };
      return <MouseBox key={p.pr} onClick={active ? ({double}) => { select(); if (double) onReport(p.pr); } : undefined}>
        <Text backgroundColor={bg}>{focused ? "› " : "  "}</Text>
        <MouseBox flexShrink={0} maxWidth="70%" onClick={active && url ? ({double}) => { select(); if (!double) openUrl(url); } : undefined}>
          <Text color={c.accent} backgroundColor={bg} underline={!!url} wrap="truncate">{p.pr}</Text>
        </MouseBox>
        <Text backgroundColor={bg} wrap="truncate">{"   "}
          <Text color={label === "SUCCESS" ? c.ok : p.error || label === "FAILURE" ? c.bad : c.warn}>{label}</Text>
          {"   "}{safe(p.title || titles.get(p.pr) || "")}
        </Text>
      </MouseBox>;
    })}
    </MouseBox>
    {summary && pr && <MouseBox flexDirection="column" onClick={active ? () => onReport(pr.pr) : undefined}>
      <Text bold color={c.accentHi} wrap="truncate">Current CI · {pr.sha.slice(0, 8) || pr.pr}{summary.checkCounts && " · " + summary.checkCounts}{pr.checked != null && ` · checked ${new Date(pr.checked * 1000).toLocaleTimeString()}`}{more}</Text>
      {pr.failing_jobs?.length ? <Text color={c.bad} wrap="truncate">Failing jobs ({pr.failing_jobs.length}) · Enter for list · {pr.failing_jobs.slice(0, 3).map((job) => safe(job.name)).join(", ")}</Text> : null}
      {preview.map((line, i) => <Text key={i} color={c.text} wrap="truncate">{line}</Text>)}
      <Text color={c.muted} wrap="truncate">{summary.retry}</Text>
      {summary.priorTitle && <>
        <Text color={c.accentHi} bold wrap="truncate">{summary.priorTitle}</Text>
        <Text color={c.text} wrap="truncate">{summary.priorPreview}</Text>
      </>}
    </MouseBox>}
    <MouseBox flexDirection="column" onScroll={active ? (d) => { setFeed(true); scrollEvents(d); move(d, true); } : undefined}>
    <MouseBox onClick={active ? () => setFeed(true) : undefined}><Text bold color={feed ? c.accentHi : c.muted}>Recent activity · all watched commits</Text></MouseBox>
    {!activity.length && <Text color={c.muted} wrap="truncate">No activity for the selected PRs yet.</Text>}
    {events.slice(es, es + eventRows).map(({ event: e, entries },i) => {
      const message = entries.length > 1 && e.finding
        ? `${verdictLabel[e.finding.verdict]} (${entries.length} reports) · ${safe(e.finding.evidence)}` : safe(e.message);
      const focused = feed && es + i === ei;
      return <MouseBox key={e.id} flexDirection="column" onClick={active ? () => openEvent({event:e, entries}) : undefined}><Text backgroundColor={focused ? c.bg3 : undefined} wrap="truncate">
        {focused ? "› " : "  "}<Text color={c.muted}>{stamp(e.ts)}</Text>  {e.pr}  {e.sha && e.sha.slice(0, 8) + " · "}{message}
      </Text></MouseBox>;
    })}
    </MouseBox>
  </Box>;
}
