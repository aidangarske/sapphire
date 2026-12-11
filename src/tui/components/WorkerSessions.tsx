import { Text } from "ink";
import { useEffect, useState } from "react";
import type { WorkerRun } from "../../services/top.ts";
import { TabButton } from "./TabBar.tsx";
import { WatcherToolbar } from "./WatcherToolbar.tsx";
import { wrapSegments } from "../editor.ts";
import { Button, MouseBox, useBindings, useMouseNavigation } from "../mouse.tsx";
import { useListWindow } from "../useListWindow.ts";
import { useTheme } from "../useTheme.tsx";

export function workerTiming(run: WorkerRun, now = Date.now() / 1000) {
  const elapsed = Math.max(0, Math.floor((run.finished ?? now) - run.started));
  if (run.state === "running") return elapsed > 95 ? "Response overdue · awaiting a saved outcome" :
    `Deciding whether to retry · ${elapsed}s elapsed · 90s worker timeout`;
  if (run.state === "starting") return "Starting worker";
  return run.finished ? `${run.state} in ${elapsed}s` : run.state;
}

export function useWorkerClock(active: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
}

export function WorkerSessions({runs, focus, height, width, active, onCopy, onClose}: {
  runs: WorkerRun[]; focus: string; height: number; width: number; active: boolean; onCopy?: (pr: string, sha: string) => void; onClose: () => void;
}) {
  const theme = useTheme();
  const [selected, select] = useState(() => (runs.find(r => r.pr === focus) ?? runs[0])?.id ?? "");
  const [detailId, open] = useState("");
  const [offset, scroll] = useState(0);
  const index = Math.max(0, runs.findIndex(r => r.id === selected));
  const detail = detailId ? runs.find(r => r.id === detailId) : undefined;
  const room = Math.max(1, height - 5);
  const window = useListWindow(runs.length, index, room);
  useWorkerClock(active && runs.some(r => r.state === "running"));
  const lines = detail ? [
    detail.job, `${detail.pr} · ${detail.sha.slice(0,8)}`, `${detail.backend} · ${detail.model} · run ${detail.id}`,
    `Started ${new Date(detail.started * 1000).toLocaleString()} · ${workerTiming(detail)}`,
    "", "Evidence sent to the worker", ...JSON.stringify(detail.evidence, null, 2).split("\n"),
    "", "Worker response", detail.reply ? [detail.verdict, detail.reply].filter(Boolean).join(" · ") :
      "Waiting for the worker to return a diagnosis.",
  ] : [];
  const wrapped = wrapSegments(lines, Math.max(8, width - 5))
    .map(({row, start, end}) => lines[row].slice(start, end));
  const move = (delta: number) => {
    if (detail) scroll(n => Math.max(0, Math.min(n + delta, wrapped.length - room)));
    else if (runs.length) select(runs[Math.max(0, Math.min(runs.length - 1, index + delta))].id);
  };
  const enter = (id: string) => { open(id); select(id); scroll(0); };
  const back = () => { if (detailId) open(""); else onClose(); };
  useMouseNavigation({back, forward: () => { if (!detail && runs[index]) enter(runs[index].id); }}, 8, active);
  useBindings((input, key) => {
    const run = detail ?? (!detailId ? runs[index] : undefined);
    if (input === "c" && !key.ctrl && run) onCopy?.(run.pr, run.sha);
    else if (key.escape || key.leftArrow) back();
    else if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if (!detail && runs[index] && (key.return || key.rightArrow)) enter(runs[index].id);
  }, {isActive: active});
  return <MouseBox flexDirection="column" flexGrow={1} borderStyle="round" borderColor={theme.border} onScroll={active ? move : undefined}>
    <WatcherToolbar title="Agent sessions">
      <TabButton label="Back" selected={false} onClick={active ? back : undefined} />
    </WatcherToolbar>
    {detail ? wrapped.slice(offset, offset + room).map((s, i) => <Text key={i}>{s || " "}</Text>) :
      detailId ? <Text>Session is outside the recent history.</Text> :
      !runs.length ? <Text>No recorded sessions{focus ? ` for ${focus}` : ""} yet. The next worker run will appear here.</Text> :
      runs.slice(window.start, window.start + room).map(r => <Button key={r.id} onClick={active ? () => enter(r.id) : undefined}
        color={runs[index]?.id === r.id ? theme.accentHi : theme.text} wrap="truncate">
        {runs[index]?.id === r.id ? "› " : "  "}{r.backend} · {r.pr} · {r.job} · {workerTiming(r)}
      </Button>)}
  </MouseBox>;
}
