import { useListWindow } from "../useListWindow.ts";
import { useBindings as useInput, MouseBox, Button, useMouseNavigation } from "../mouse.tsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text } from "ink";
import { useTheme } from "../useTheme.tsx";
import * as prsvc from "../../services/prs.ts";
import { needsAttention, readyForReview, prKey } from "../../core/github/types.ts";
import { openUrl } from "../../platform/opener.ts";
import type { Pr } from "../../core/github/types.ts";
import { PrRow, groupPrs, rowKey } from "../components/PrList.tsx";
import { usePrWatcher } from "../components/PrWatcher.tsx";
import type { PrPanel } from "../usePrPanel.ts";
import type { ThemeTokens } from "../theme.ts";
import { openReviewComments } from "../../platform/gh.ts";
import type { OpenComment } from "../../core/github/reviewThreads.ts";
import { OpenComments } from "../components/OpenComments.tsx";
import { usePoll } from "../usePoll.ts";

export type PrCategory = "all" | "created" | "attention" | "review" | "assigned" | "ready" | "comments";
const CATS: { id: PrCategory; label: string; key: string }[] = [
  { id: "all", label: "All", key: "" },
  { id: "created", label: "Created", key: "a" },
  { id: "attention", label: "Needs attention", key: "s" },
  { id: "review", label: "Review requested", key: "d" },
  { id: "assigned", label: "Assigned", key: "f" },
  { id: "ready", label: "Ready for review", key: "g" },
  { id: "comments", label: "Open comments", key: "h" },
];

function reviewWord(review: Pr["review"]): { label: string; tone: "ok" | "bad" | "warn" | "muted" } {
  switch (review) {
    case "approved":
      return { label: "approved", tone: "ok" };
    case "changes_requested":
      return { label: "changes requested", tone: "bad" };
    case "review_required":
      return { label: "needs review", tone: "warn" };
    default:
      return { label: "no review", tone: "muted" };
  }
}

const CI_WORD: Record<Pr["ci"], string> = {
  failing: "failing",
  cancelled: "cancelled",
  pending: "pending",
  passing: "passing",
  "no-checks": "no checks",
  unknown: "unknown",
};

function relTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return "just now";
  const m = s / 60;
  if (m < 60) return `${Math.round(m)}m ago`;
  const h = m / 60;
  if (h < 24) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function inCat(p: Pr, cat: PrCategory, commentsByPr: Map<string, OpenComment[]>): boolean {
  switch (cat) {
    case "comments":
      return commentsByPr.has(prKey(p).toLowerCase());
    case "created":
      return p.authored;
    case "attention":
      return needsAttention(p);
    case "review":
      return p.review_requested_of_me;
    case "assigned":
      return p.assigned;
    case "ready":
      return readyForReview(p);
    default:
      return true;
  }
}

export function PrScreen({ active, height, width, setHints, toast, panel, initialKey = "", onBack, onWatcher, onSessions, collapsedRepos, onCollapseRepo, category, onCategoryChange }: {
  category: PrCategory; onCategoryChange: (category: PrCategory) => void;
  collapsedRepos: ReadonlySet<string>; onCollapseRepo: (repo: string, collapsed: boolean) => void;
  active: boolean; height: number; width: number;
  setHints: (h: string) => void; toast: (t: string) => void;
  onSessions?: (key: string) => void; panel: PrPanel; initialKey?: string; onBack?: () => void; onWatcher: (key: string) => void;
}) {
  const c = useTheme();
  const me = prsvc.cachedLogin();
  const { prs, prStatus: status } = panel;
  const [selected, setSelected] = useState(initialKey);
  const [revealKey, setRevealKey] = useState(initialKey);
  const [commentPr, setCommentPr] = useState("");
  const keys = useMemo(() => prs.map(prKey).sort().join("\n"), [prs]);
  const fetchComments = useCallback(async () => ({keys, ...await openReviewComments(keys.split("\n"))}), [keys]);
  const threads = usePoll(fetchComments, active && category === "comments" && !!keys, 120_000, 0, true);
  const snapshot = threads.value?.keys === keys ? threads.value : undefined;
  const commentsByPr = useMemo(() => {
    const groups = new Map<string, OpenComment[]>();
    for (const thread of snapshot?.comments ?? []) {
      const key = thread.pr.toLowerCase();
      const group = groups.get(key);
      if (group) group.push(thread);
      else groups.set(key, [thread]);
    }
    return groups;
  }, [snapshot]);
  const target = revealKey && prs.find(p => prKey(p).toLowerCase() === revealKey.toLowerCase());
  const cat = target && !inCat(target, category, commentsByPr) ? "all" : category;
  const showingComments = cat === "comments";
  const readingComments = showingComments && !!commentPr;
  const commentsStatus = threads.error === "not-authed" ? "Sign in with gh auth login to load review comments." :
    threads.error === "gh-missing" ? "Install the GitHub CLI to load review comments." :
    threads.error ? "Could not refresh review comments · press r to retry." :
    threads.loading ? "Loading review comments…" : snapshot?.unavailable ?
    `Comments unavailable on ${snapshot.unavailable} PR${snapshot.unavailable === 1 ? "" : "s"} · press r to retry.` : "";
  const listStatus = (showingComments && commentsStatus) || status;
  const openComments = (key: string) => { setSelected(key); setCommentPr(key); };
  const chooseCategory = (next: PrCategory) => {
    setCommentPr("");
    setRevealKey("");
    setSelected("");
    onCategoryChange(next);
  };
  const filtered = useMemo(() => prs.filter((p) => inCat(p, cat, commentsByPr)), [prs, cat, commentsByPr]);
  // A jump from Top or Watcher reveals the destination even on a fresh PRs tab.
  useEffect(() => {
    setRevealKey(initialKey);
    if (initialKey) {
      onCollapseRepo(initialKey.split("#")[0], false);
      setSelected(initialKey);
    }
  }, [initialKey, onCollapseRepo]);
  const items = useMemo(() => groupPrs(filtered, collapsedRepos), [filtered, collapsedRepos]);
  const key = selected.toLowerCase();
  const selectedIndex = items.findIndex(row => rowKey(row).toLowerCase() === key);
  const selIdx = selectedIndex >= 0 ? selectedIndex : Math.max(0,
    items.findIndex(row => row.kind === "header" && row.repo.toLowerCase() === key.split("#")[0]));
  const focused = items[selIdx];
  const heading = focused?.kind === "header" ? focused : undefined;
  const current = focused?.kind === "pr" ? focused.pr : undefined;
  const focusKey = current ? prKey(current) : "";
  const watcher = usePrWatcher(active && !readingComments, focusKey, width, height, prs, "prs", () => onWatcher(focusKey));
  const openSessions = (key: string) => {
    if (panel.conversations.get(key.toLowerCase())?.length) onSessions?.(key);
    else toast(panel.conversationsLoaded ? "No linked local conversation for " + key : "Checking local conversations…");
  };
  const toggleRepo = (repo: string) => {
    setSelected(repo);
    onCollapseRepo(repo, !collapsedRepos.has(repo.toLowerCase()));
  };
  const move = (n: number) => {
    if (items.length) setSelected(rowKey(items[(selIdx + n + items.length) % items.length]));
  };
  useMouseNavigation({forward: current ? () => openUrl(current.url) : undefined}, 1, active && !watcher.modal && !readingComments);
  useEffect(() => {
    if (active && !readingComments) setHints(watcher.modal ? watcher.hints : heading ? "prGroup" :
      showingComments ? "prComments" : onBack ? "sessionPrs" : "prs");
  }, [active, readingComments, showingComments, watcher.modal, watcher.hints, setHints, onBack, heading]);

  useInput(
    (input, key) => {
      if (input === "r") {
        panel.refresh();
        if (showingComments) threads.refresh();
        return;
      }
      if (readingComments) return;
      if ((key.escape || key.leftArrow) && onBack) { onBack(); return; }
      if (key.upArrow || input === "k") move(-1);
      else if (key.downArrow || input === "j") move(1);
      else if (key.leftArrow) {
        const i = CATS.findIndex((x) => x.id === cat);
        chooseCategory(CATS[(i - 1 + CATS.length) % CATS.length].id);
      } else if (key.rightArrow) {
        const i = CATS.findIndex((x) => x.id === cat);
        chooseCategory(CATS[(i + 1) % CATS.length].id);
      } else if (input && "asdfgh".includes(input)) {
        const hit = CATS.find((x) => x.key === input);
        if (hit) chooseCategory(hit.id);
      } else if ((key.return || input === " ") && heading) {
        toggleRepo(heading.repo);
      } else if (key.return && current) {
        openUrl(current.url);
        toast("opened in browser");
      } else if (input === "o" && current) openSessions(focusKey);
      else if (input === "e" && showingComments && current) openComments(focusKey);
    },
    { isActive: active && !watcher.modal },
  );

  const rows = Math.max(1, height - 6);
  const {start, scroll} = useListWindow(items.length, selIdx, rows);
  const shown = items.slice(start, start + rows);

  return (
    <Box flexDirection="column" height={height} width={width}>
      {watcher.header}
      {watcher.overlay ?? <>
      <Box flexWrap="wrap" flexShrink={0}>
        {CATS.map((x) => {
          const on = x.id === cat;
          const count = x.id === "comments" ? (snapshot && commentsByPr.size) : prs.filter((p) => inCat(p, x.id, commentsByPr)).length;
          return (
            <Button key={x.id} onClick={watcher.modal ? undefined : () => chooseCategory(x.id)} color={on ? c.bg0 : c.muted} backgroundColor={on ? c.accent : undefined} bold={on}>
              {" "}
              {x.label}{count === undefined ? "" : " " + count}{" "}
              <Text> </Text>
            </Button>
          );
        })}
        {listStatus && <Text color={c.warn}>  {listStatus}</Text>}
      </Box>
      {readingComments ? <OpenComments pr={commentPr} comments={commentsByPr.get(commentPr.toLowerCase()) ?? []}
        status={listStatus} onBack={() => setCommentPr("")} active={active}
        width={width} height={height} setHints={setHints}/> : <MouseBox onScroll={watcher.modal ? undefined : (d) => {
        scroll(d);
        if (items.length) setSelected(rowKey(items[Math.max(0, Math.min(selIdx + d, items.length - 1))]));
      }} flexDirection="column" borderStyle="round" borderColor={c.border} paddingX={1} flexGrow={1}>
        {items.length === 0 ? (
          <Text color={c.muted}>{listStatus || (showingComments ? "No unresolved review comments." : "no PRs in this category")}</Text>
        ) : (
          shown.map((row) => {
            if (row.kind === "header") {
              const open = !collapsedRepos.has(row.repo.toLowerCase());
              const selected = row === focused;
              return <MouseBox key={row.repo} onClick={watcher.modal ? undefined : () => toggleRepo(row.repo)}>
                <Text bold color={c.accent} backgroundColor={selected ? c.bg3 : undefined} wrap="truncate">
                  {selected ? "› " : "  "}{open ? "▾ " : "▸ "}{row.repo} ({row.count})
                </Text>
              </MouseBox>;
            }
            const key = prKey(row.pr);
            const matches = panel.conversations.get(key.toLowerCase()) ?? [];
            const first = matches[0];
            const badge = first && `[${first.evidence === "Matching checkout" ? "~" : ""}${first.session.provider} ${first.session.id.slice(0, 8)}${matches.length > 1 ? " +" + (matches.length - 1) : ""}]`;
            return <PrRow sessionBadge={badge} onSession={() => openSessions(key)} key={rowKey(row)} row={row} c={c} selected={row === focused}
              commentCount={showingComments ? commentsByPr.get(key.toLowerCase())?.length : undefined} onComments={() => openComments(key)}
              watched={watcher.watched.has(key.toLowerCase())}
              onToggle={watcher.toggle && !watcher.modal ? () => { setSelected(key); watcher.toggle?.(key); } : undefined}
              onClick={!watcher.modal ? (double) => { setSelected(key); if (double) openUrl(row.pr.url); } : undefined} />;
          })
        )}
      </MouseBox>}
      </>}
      {watcher.footer || (!readingComments && !watcher.overlay && current ? <DetailLine pr={current} me={me} c={c} /> : null)}
    </Box>
  );
}

function DetailLine({ pr, me, c }: { pr: Pr; me: string; c: ThemeTokens }) {
  const tone = { ok: c.ok, bad: c.bad, warn: c.warn, muted: c.muted };
  const rw = reviewWord(pr.review);
  const who = (pr.assignees ?? []);
  const dot = <Text color={c.border}> · </Text>;
  return (
    <Box>
      <Text wrap="truncate">
        <Text color={c.muted}>#{pr.number} </Text>
        {pr.authored ? (
          <Text color={c.accent} bold>mine</Text>
        ) : (
          <Text color={c.muted}>by @{pr.author}</Text>
        )}
        {dot}
        <Text color={tone[rw.tone]}>{rw.label}</Text>
        {dot}
        <Text color={c.muted}>CI {CI_WORD[pr.ci]}</Text>
        {pr.conflict ? (
          <>
            {dot}
            <Text color={c.bad}>conflict</Text>
          </>
        ) : null}
        {dot}
        {who.length ? (
          <Text color={pr.assigned ? c.accentHi : c.muted}>
            {who.map((a) => (me && a === me ? `★${a}` : a)).join(", ")}
          </Text>
        ) : (
          <Text color={c.muted}>unassigned</Text>
        )}
        {dot}
        <Text color={c.muted}>{relTime(pr.updated_at)}</Text>
      </Text>
    </Box>
  );
}
