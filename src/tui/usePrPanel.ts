import { useCallback, useMemo, useState } from "react";
import { prKey } from "../core/github/types.ts";
import { sessionPullRequests } from "../platform/gh.ts";
import { cachedPrs, fetchPrs } from "../services/prs.ts";
import { liveSessions, panelPrs } from "../services/top.ts";
import { prConversations, savedConversations } from "../services/prSessions.ts";
import { usePoll } from "./usePoll.ts";

const fetchPanel = () => fetchPrs(true);

// Both tabs consume the same snapshots. Switching between them keeps the
// in-flight requests, selections and refresh intervals intact.
export function usePrPanel(active: boolean) {
  const [cached] = useState(() => cachedPrs(true));
  const github = usePoll(fetchPanel, active, 120_000, 0, true);
  const local = usePoll(liveSessions, active, 10_000, 0);
  const saved = usePoll(savedConversations, active, 120_000, 0);
  const primary = github.value ?? cached;
  // Router rows provide an offline preview. Resolve their keys against GitHub
  // as well, so a cached open row cannot hide a merge or a newer CI result.
  const missing = useMemo(() => {
    const known = new Set(primary.map(p => prKey(p).toLowerCase()));
    const keys = [
      ...(local.value?.sessions.flatMap(s => s.ownerPrs) ?? []),
      ...(local.value?.sessionPrs.map(prKey) ?? []),
    ];
    return [...new Set(keys.map(k => k.toLowerCase()).filter(k => !known.has(k)))].sort().join("\n");
  }, [primary, local.value]);
  const fetchLinked = useCallback(async () => ({ keys: missing, prs: await sessionPullRequests(missing.split("\n")) }), [missing]);
  const linked = usePoll(fetchLinked, active && !!github.value && !!missing, 600_000, 0, true);
  const verifiedLinks = linked.value?.keys === missing ? linked.value : undefined;
  const prs = useMemo(() => panelPrs(primary, verifiedLinks?.prs ?? local.value?.sessionPrs ?? []),
    [primary, verifiedLinks, local.value]);
  const prStatus = github.loading ? "Refreshing PRs…" :
    github.error === "not-authed" ? "Sign in with gh auth login" :
    github.error === "gh-timeout" ? "GitHub timed out · press r to retry" :
    github.error === "gh-missing" ? "GitHub CLI missing" : github.error ? "GitHub refresh failed" :
    !github.value ? "Refreshing PRs…" : missing && linked.loading ? "Checking session-linked PRs…" :
    missing && linked.error === "gh-timeout" ? "GitHub timed out checking session PRs · press r to retry" :
    missing && linked.error ? "Could not refresh session-linked PRs" :
    missing && !verifiedLinks ? "Checking session-linked PRs…" : "";
  const refresh = () => {
    github.refresh();
    linked.refresh();
  };
  const conversations = useMemo(() => new Map(prs.map(pr =>
    [prKey(pr).toLowerCase(), prConversations(pr, local.value?.sessions ?? [], saved.value)])), [prs, local.value, saved.value]);
  return { prs, conversations, conversationsLoaded: !!saved.value && !!local.value, prStatus, refreshSessions: local.refresh, sessions: local.value?.sessions ?? [], sessionsLoaded: !!local.value,
    sessionError: local.error || local.value?.errors.join(" · ") || "", refresh };
}
export type PrPanel = ReturnType<typeof usePrPanel>;
