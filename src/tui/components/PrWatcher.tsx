import { useBindings as useInput, MouseBox, useMouseNavigation } from "../mouse.tsx";
import { useEffect, useRef, useState } from "react";
import { Text } from "ink";
import { prKey, prUrlFromKey, type Pr } from "../../core/github/types.ts";
import { watcherAvailable, watcherCommand, watcherState } from "../../services/top.ts";
import { wrapSegments } from "../editor.ts";
import { usePoll } from "../usePoll.ts";
import { useTheme } from "../useTheme.tsx";
import { openUrl } from "../../platform/opener.ts";
import { WatcherToolbar } from "./WatcherToolbar.tsx";
import { TabButton } from "./TabBar.tsx";
import { Prompt } from "./Prompt.tsx";
import { WorkerSessions, useWorkerClock } from "./WorkerSessions.tsx";
import { investigation, diagnosis, safe, stamp, WatchStation } from "./WatchStation.tsx";

type PromptFor = { limit: true } | { pr: string };
interface Report { title: string; body: string; pr?: string; sha?: string; action?: "sessions" | "copy" | "open" }

export function usePrWatcher(active: boolean, currentKey: string, width: number, height: number, prs: Pr[],
  mode: "prs" | "station", switchView: () => void) {
  const c = useTheme();
  const available = watcherAvailable();
  const [revision, setRevision] = useState(0);
  const station = mode === "station";
  const [showWorkers, setShowWorkers] = useState(false);
  const [workerFocus, setWorkerFocus] = useState("");
  const [report, setReport] = useState<Report>();
  const watcher = usePoll(watcherState, active && available, station || report || showWorkers ? 1_000 : 10_000, revision);
  const [offset, setOffset] = useState(0);
  const [prompt, setPrompt] = useState<PromptFor>();
  const [operation, setOperation] = useState("");
  const [stationAction, setStationAction] = useState("");
  const busy = !!operation;
  const [notice, setNotice] = useState("");
  const flight = useRef(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const config = watcher.value;
  const watched = new Set(config?.prs.map((p) => p.pr));
  const titles = new Map(prs.map((p) => [prKey(p).toLowerCase(),p.title]));
  const room = Math.max(1, height - 5);
  const detail = report?.pr ? config?.prs.find((p) => p.pr === report.pr) : undefined;
  useWorkerClock(active && !!report && !showWorkers && !!config?.worker_runs?.some(w => w.state === "running"));
  const body = [];
  if (detail && config) {
    body.push(detail.title || titles.get(detail.pr), `${detail.state} · CI ${detail.ci}` +
      (detail.checked ? ` · checked ${stamp(detail.checked)}` : ""), detail.error);
    const summary = diagnosis(detail, config);
    body.push("Current CI · " + detail.sha.slice(0, 8), summary.checkCounts, investigation(detail, config), summary.headline, summary.retry);
    if (detail.failing_jobs?.length) body.push(`Failing jobs (${detail.failing_jobs.length})`, ...detail.failing_jobs.map((job) => "✗ " + safe(job.name) + " · " + safe(job.url || job.id)));
    body.push(...summary.descriptions);
    if (summary.priorTitle) body.push(summary.priorTitle, ...(summary.priorDetails.length ? summary.priorDetails : [summary.priorPreview]));
    const runs = config.retries.filter((r) => r.pr === detail.pr);
    body.push(`Retry history (${runs.length})`);
    for (const run of runs) body.push(`${stamp(run.updated)}  ${run.state.toUpperCase()}  ${run.name}  ·  ${run.sha.slice(0,8)}`,
      `https://github.com/${run.pr.split("#")[0]}/actions/runs/${run.run_id}/attempts/${run.attempt + 1}`);
    body.push("Recent activity", ...config.activity.filter((e) => e.pr === detail.pr).map((e) => stamp(e.ts) + "  " + e.message), "CI report");
  }
  if (report) body.push(report.body);
  const scrollText = body.filter((s): s is string => !!s).flatMap((s) => s.split(/\r?\n/).map(safe));
  const lines = wrapSegments(scrollText, width - 5);
  const scroll = (delta: number) => setOffset(Math.max(0, Math.min(offset + delta, lines.length - room)));


  const run = async (args: string[], done: (output: string) => void) => {
    if (flight.current) return;
    if (station) setStationAction(args[0]);
    flight.current = true; setOperation(args[0]); setNotice("");
    const seq = ++request.current;
    try {
      const result = await watcherCommand(args);
      if (request.current === seq) done(result);
    } catch (err) {
      if (request.current === seq) setNotice(err instanceof Error ? err.message : String(err));
    } finally { flight.current = false; setOperation(""); }
  };
  const copies = useRef(Promise.resolve());
  const copyCi = (pr: string, sha?: string) => {
    copies.current = copies.current.then(() => watcherCommand(["report", pr, "--copy", ...(sha ? ["--sha", sha] : [])]))
      .then(setNotice, err => setNotice(err instanceof Error ? err.message : String(err)));
  };
  const connectJenkins = () => void run(["jenkins-connect"], (message) => { setNotice(message); setRevision(n => n + 1); });
  const configure = (args: string[]) => void run(args, () => {
    if (args[0] === "watch") setNotice("Added " + args[1] + " to the watchlist.");
    if (args[0] === "unwatch") setNotice("Removed " + args[1] + " from the watchlist.");
    setRevision((n) => n + 1);
  });
  const lastReport = useRef<Report | undefined>(undefined);
  const reportKey = report?.pr;
  const reportUrl = report && prUrlFromKey(report.pr ?? report.title);
  const reportHead = detail?.sha;
  const findings = JSON.stringify(detail?.findings ?? []);
  useEffect(() => {
    if (!reportKey) return;
    let live = true;
    const publish = (body: string) => {
      if (live) setReport(current => current?.pr === reportKey ? {...current, body} : current);
    };
    void watcherCommand(["report", reportKey]).then(publish, err => publish(String(err)));
    return () => { live = false; };
  }, [reportKey, reportHead, findings]);
  const closeReport = () => {
    lastReport.current = report;
    setReport(undefined);
  };
  const toggle = available && config ? (pr: string) => configure([watched.has(pr.toLowerCase()) ? "unwatch" : "watch", pr]) : undefined;
  const openReport = (pr: string) => {
    setOffset(0); setReport({title: pr, pr: pr.toLowerCase(), body: ""});
  };
  const showEvent = (title: string, body: string, sha?: string) => {
    setOffset(0); setReport({title, body, sha});
  };
  useMouseNavigation({back: closeReport, leave: closeReport, forward: () => {}}, 7, active && !!report && !prompt);
  useMouseNavigation({forward: () => {
    const last = lastReport.current;
    if (last?.pr) openReport(last.pr);
    else if (last) showEvent(last.title, last.body, last.sha);
  }}, 2, active && !report && !prompt && !!lastReport.current);
  useInput((input, key) => {
    if (prompt || showWorkers) return;
    if (input === "s" && config && (station || report)) {
      if (report) setReport({...report, action:"sessions"});
      setWorkerFocus(report?.pr || ""); setShowWorkers(true); return;
    }
    if (report) {
      if (key.upArrow || input === "k") scroll(-1);
      else if (key.downArrow || input === "j") scroll(1);
      else if (key.escape) closeReport();
      else if (input === "o" && reportUrl) {
        setReport({...report, action:"open"});
        openUrl(reportUrl);
      } else if (input === "c" && !key.ctrl && available) {
        setReport({...report, action:"copy"});
        copyCi(report.title, report.sha);
      }
      return;
    }
    if (station && input === "b" && config) {
      configure(["backend", config.backend === "claude" ? "codex" : "claude"]);
      return;
    }
    if (station && input === "J" && available) {
      connectJenkins();
      return;
    }
    if (station && input === "r") {
      if (available) {
        void run(["refresh"], (result) => {
          setNotice(result);
          setRevision((n) => n + 1);
        });
      } else {
        setRevision((n) => n + 1);
        setNotice("");
      }
      return;
    }
    if (input === "v" || (station && key.escape)) { switchView(); return; }
    if (!available || busy || !config) return;
    if (input === "l") setPrompt({ limit: true });
    else if (station) {
      if (input === "p" && watched.size) configure([config.enabled ? "off" : "on"]);
    } else if (input === "w" && currentKey) toggle?.(currentKey);
    else if (input === "c" && currentKey) setPrompt({ pr: currentKey });
    else if (input === "i" && currentKey) openReport(currentKey);
  }, { isActive: active });

  const header = <MouseBox flexDirection="column" onClick={!station && !report && !prompt ? switchView : undefined}><Text wrap="truncate" color={c.muted}>{config ?
    `${config.backend === "claude" ? "Claude" : "Codex"} watcher · ${watched.size} selected · ${!watched.size ? "idle" : config.enabled ? "on" : "paused"} · limit ${config.retry_limit}` +
      (config.last_poll && watched.size ? ` · full poll ${stamp(config.last_poll)}` : "") + (station ? "" : "   Open Watcher") :
    available ? watcher.error || "Loading PR watcher…" : "Install Python 3.9+ to use the PR watcher."}</Text></MouseBox>;
  const overlay = showWorkers && config ? <WorkerSessions active={active} runs={(config.worker_runs ?? []).filter(r => !workerFocus || r.pr === workerFocus)} focus={workerFocus} onCopy={copyCi} height={height} width={width} onClose={() => setShowWorkers(false)}/> : (station && config) || report ? <>
    {station && config && <WatchStation snapshot={config} selectedAction={stationAction} onConnect={connectJenkins} refreshing={operation === "refresh"} height={height} width={width} initialPr={currentKey} titles={titles} hidden={!!report}
      active={active && !report && !prompt} onReport={openReport} onRemove={(pr) => configure(["unwatch", pr])}
      onCopy={copyCi} onEvent={showEvent} />}
    {report && <MouseBox onScroll={prompt ? undefined : scroll} flexDirection="column" borderStyle="round" borderColor={c.border} paddingX={1} flexGrow={1}>
      <WatcherToolbar title={safe(report.title)}>
        {reportUrl && <TabButton label="o Open PR" selected={report.action === "open"} shortcut={active && !prompt ? "o" : undefined} />}
        <TabButton label="s Agent sessions" selected={report.action === "sessions"} shortcut={active && !prompt ? "s" : undefined} />
        <TabButton label="c Copy CI" selected={report.action === "copy"} shortcut={active && !prompt ? "c" : undefined} />
        <TabButton label="Back" selected={false} onClick={active && !prompt ? closeReport : undefined} />
      </WatcherToolbar>
      {lines.slice(offset, offset + room).map(({ row, start, end }, i) => {
        const line = scrollText[row];
        const url = line.match(/https?:\/\/[^\s<>]+/i)?.[0];
        const content = <Text color={url ? c.accent : undefined} wrap="truncate">{line.slice(start,end) || " "}</Text>;
        return <MouseBox key={offset + i} flexDirection="column" onClick={url && !prompt ? () => openUrl(url) : undefined}>{content}</MouseBox>;
      })}
    </MouseBox>}
  </> : undefined;
  const message = operation === "refresh" ? "Checking GitHub…" : busy ? "Working…" : notice || watcher.error || config?.error || config?.sample_error;
  const footer = prompt ? <Prompt label={"limit" in prompt ? "Retries per check [0–2]" : "Reviewer (Enter for latest, or copilot/fenrir/login)"}
    onCancel={() => setPrompt(undefined)} onSubmit={(input) => {
      setPrompt(undefined);
      if ("limit" in prompt) {
        if (/^[012]$/.test(input.trim())) configure(["limit",input.trim()]);
        else setNotice("Choose 0, 1 or 2 retries.");
      } else void run(["feedback", prompt.pr, "--latest", "--copy", ...(input.trim() ? ["--author", input.trim()] : [])], setNotice);
    }} /> : message ? <Text color={c.warn} wrap="truncate">{safe(message)}</Text> : undefined;
  const hints = prompt ? "" : showWorkers ? "workers" : report ? "report" : station ? "watcher" : "";
  return { watched, toggle, header, overlay, footer, hints, modal: !!(prompt || report || station || showWorkers) };
}
