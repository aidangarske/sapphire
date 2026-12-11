import { useBindings as useInput, MouseBox, useMouseNavigation } from "../mouse.tsx";
import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { prKey, type Pr } from "../../core/github/types.ts";
import { resumeCommand, type PrConversation } from "../../services/prSessions.ts";
import { copyText } from "../../platform/clipboard.ts";
import type { Session } from "../../services/top.ts";
import { groupPrs, PrRow, rowKey, type PrListRow } from "../components/PrList.tsx";
import { wrapSegments } from "../editor.ts";
import type { PrPanel } from "../usePrPanel.ts";
import { useTheme } from "../useTheme.tsx";

type Row = PrListRow | { kind: "text"; text: string } | { kind: "session"; id: string; name: string; state: string; provider: Session["provider"] };

function sessionPrs(session: Pick<Session, "provider" | "id">, panel: PrPanel) {
  return panel.prs.filter(pr => panel.conversations.get(prKey(pr).toLowerCase())?.some(
    match => match.session.id === session.id && match.session.provider === session.provider));
}

function groupSessions(panel: PrPanel): Row[] {
  const { sessions, prs } = panel;
  const groups = new Map<string, { label: string; rows: Row[] }>();
  const canonical = new Map(prs.map((p) => [p.repo.toLowerCase(), p.repo]));
  for (const session of sessions) {
    const related = sessionPrs(session, panel);
    const remote = session.repo || session.repos[0];
    // Prefer the base repository when the checkout is a fork for a linked PR.
    const base = remote && related.find((p) => p.headRepo?.toLowerCase() === remote.toLowerCase())?.repo;
    const repo = base || remote || related[0]?.repo || session.ownerPrs[0]?.split("#")[0];
    const label = repo ? canonical.get(repo.toLowerCase()) || repo : "Local sessions";
    const key = label.toLowerCase();
    const group = groups.get(key) || { label, rows: [] };
    group.rows.push({ kind: "session", id: session.id, name: session.name, state: session.state, provider: session.provider });
    groups.set(key, group);
  }
  return [...groups.values()].sort((a,b) => a.label.localeCompare(b.label)).flatMap(({ label, rows }) =>
    [{ kind: "header" as const, repo: label, count: rows.length }, ...rows]);
}

export function TopScreen({ active, width, height, setHints, panel, sessionId, initialPr, watched, onSession, onPr, origin, toast }: {
  active: boolean; width: number; height: number; setHints: (s: string) => void; panel: PrPanel;
  origin?: PrConversation; toast?: (message: string) => void;
  sessionId: string; initialPr?: string; watched: ReadonlySet<string>; onSession: (id: string) => void; onPr: (pr: Pr) => void;
}) {
  const c = useTheme();
  const [focus, setFocus] = useState("");
  const [detailRow, setDetailRow] = useState(0);
  const [focusPr, setFocusPr] = useState(origin ? "" : initialPr || "");
  const { sessions } = panel;
  const live = sessions.find(s => s.id === sessionId);
  const session = live ?? (origin?.session.id === sessionId ? origin.session : undefined);
  const resume = session && resumeCommand(session);
  const related = session ? sessionPrs(session, panel) : [];
  const rows: Row[] = [];
  if (!sessionId) {
    rows.push(...groupSessions(panel));
  } else if (session) {
    const summary = [live ? `${session.provider} · ${live.state} · PID ${live.pid}` : `${session.provider} · saved conversation`,
      `Session ID · ${session.id}`, origin && `${initialPr} · ${origin.evidence}`, live?.taskContext,
      live?.activity && `Activity · ${live.activity}`, [session.cwd, live?.branch].filter(Boolean).join(" · "),
      resume && `Resume · ${resume}`]
      .filter((s): s is string => !!s).map((s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
    for (const { row, start, end } of wrapSegments(summary, width - 5)) {
      rows.push({ kind: "text", text: summary[row].slice(start, end) });
    }
    rows.push({ kind: "text", text: `Related PRs (${related.length})` }, ...groupPrs(related));
    if (!related.length) rows.push({ kind: "text", text: panel.prStatus || "No open PR linked to this session." });
  }

  const room = Math.max(1, height - 4);
  const sessionRows = rows.flatMap((r, i) => r.kind === "session" ? [i] : []);
  const prIndex = rows.findIndex((r) => r.kind === "pr" && prKey(r.pr) === focusPr);
  const index = sessionId ? prIndex >= 0 ? prIndex : Math.min(detailRow, Math.max(0, rows.length - 1)) :
    sessionRows.find((i) => rows[i].kind === "session" && rows[i].id === focus) ?? sessionRows[0] ?? 0;
  const offset = Math.max(0, Math.min(index - Math.floor(room / 2), rows.length - room));
  const selectDetail = (i: number) => {
    const r = rows[i];
    setDetailRow(i);
    setFocusPr(r?.kind === "pr" ? prKey(r.pr) : "");
  };
  const scroll = (delta: number) => {
    if (sessionId) selectDetail(Math.max(0, Math.min(index + delta, rows.length - 1)));
    else if (sessionRows.length) {
      const i = Math.max(0, Math.min(sessionRows.indexOf(index) + delta, sessionRows.length - 1));
      const r = rows[sessionRows[i]];
      if (r.kind === "session") setFocus(r.id);
    }
  };
  const open = (row: Row | undefined) => {
    if (row?.kind === "session") {
      setFocus(row.id); setFocusPr(""); setDetailRow(0); onSession(row.id);
    } else if (row?.kind === "pr") onPr(row.pr);
  };
  const move = (dir: -1 | 1) => {
    // Skip non-interactive headings when navigating visible PRs, while letting
    // long summaries scroll line by line until a PR comes into view.
    if (session && related.length) {
      const next = rows.findIndex((r, i) => r.kind === "pr" && i > index);
      if (dir === 1 && next >= 0 && next < offset + room + 1) { selectDetail(next); return; }
      if (dir === -1 && rows[index]?.kind === "pr") {
        const previous = rows.slice(0, index).findLastIndex((r) => r.kind === "pr");
        selectDetail(previous < 0 ? Math.max(0, index - room) : previous); return;
      }
    }
    scroll(dir);
  };
  const openSelected = () => open(session && rows[index]?.kind !== "pr" ? rows.find((r) => r.kind === "pr") : rows[index]);
  useMouseNavigation({forward: openSelected}, 1, active);
  useEffect(() => {
    if (active) setHints(sessionId ? "session" : "top");
  }, [active, sessionId, setHints]);
  useInput((input, key) => {
    if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if ((key.escape || key.leftArrow) && sessionId) { setFocus(sessionId); onSession(""); }
    else if (input === "y" && resume) void copyText(resume).then(() => toast?.("Resume command copied"), () => toast?.("Clipboard unavailable · use the displayed resume command"));
    else if (input === "r") { panel.refreshSessions(); panel.refresh(); }
    else if (key.return || key.rightArrow) {
      openSelected();
    }
  }, { isActive: active });
  const focused = rows[index];
  const empty = sessionId ? panel.sessionsLoaded ? "This session has ended. Press Esc for live sessions." : "Loading session…" :
    panel.sessionsLoaded ? "No live Codex or Claude sessions." : "Checking for live sessions…";
  return <Box flexDirection="column" width={width} height={height}>
    <Text bold color={c.accentHi} wrap="truncate">{sessionId ? session?.name || "Session overview" : `Live sessions · ${sessions.length}`}</Text>
    <MouseBox onScroll={scroll} flexDirection="column" borderStyle="round" borderColor={c.border} paddingX={1} flexGrow={1}>
      <Box flexDirection="column">
        {!rows.length && <Text color={c.muted}>{empty}</Text>}
        {rows.slice(offset, offset + room).map((row, i) => {
          const selected = i + offset === index;
          if (row.kind === "pr" || row.kind === "header") return <PrRow key={rowKey(row)} row={row} selected={selected} c={c}
            onClick={row.kind === "pr" ? () => open(row) : undefined} watched={row.kind === "pr" && watched.has(prKey(row.pr).toLowerCase())} />;
          if (row.kind === "text") return <Text key={i + offset} wrap="truncate" color={row.text.startsWith("Related PRs (") ? c.accentHi : c.text}>{row.text}</Text>;
          const glyph = row.state === "busy" ? "●" : row.state === "waiting" ? "!" : row.state === "failed" ? "✗" : "○";
          const color = row.state === "busy" ? c.warn : row.state === "waiting" || row.state === "failed" ? c.bad : c.muted;
          return <MouseBox key={row.id} onClick={() => open(row)} flexDirection="column"><Text wrap="truncate" backgroundColor={selected ? c.bg3 : undefined}>
            {selected ? "› " : "  "}<Text color={color}>{glyph} {row.state.padEnd(9)}</Text><Text color={c.accent}>{row.provider.padEnd(7)}</Text><Text color={c.text}>{row.name}</Text>
          </Text></MouseBox>;
        })}
      </Box>
    </MouseBox>
    <Text color={c.muted} wrap="truncate">{panel.sessionError || (sessionId && panel.prStatus) ||
      (focused?.kind === "pr" ? prKey(focused.pr) : "")}</Text>
  </Box>;
}
