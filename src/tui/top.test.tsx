import { describe, expect, it, spyOn } from "bun:test";
import * as gh from "../platform/gh.ts";
import * as prs from "../services/prs.ts";
import * as top from "../services/top.ts";
import { usePrPanel, type PrPanel } from "./usePrPanel.ts";
import { render } from "ink-testing-library";
import { ThemeProvider } from "./useTheme.tsx";
import { TopScreen } from "./screens/TopScreen.tsx";
import { codexOwners, relatedPrs, panelPrs, type Session } from "../services/top.ts";
import { prKey, type Pr } from "../core/github/types.ts";
import { groupPrs } from "./components/PrList.tsx";
import { prMembership, parseCatalog, linkedPrQuery, parseLinkedGraph } from "../core/github/query.ts";

describe("Top", () => {
  it("lists only Codex-held thread files and ignores other descriptors", () => {
    const id = "01a25195-4f1a-7190-a241-df22e7610fa7";
    const file = `n/home/u/.codex/thread-writer-locks/${id}.lock`;
    const output = ["p42", "ccodex", "f15", file, "n/tmp/.coordinator.lock", "p18", "clsof", file].join("\n");
    expect([...codexOwners(output)]).toEqual([[id, 42]]);
  });

  const pr: Pr = { repo: "Org/R", number: 1, headRepo: "alice/r", branch: "fix", ci: "passing", title: "Fix the build",
    url: "https://github.com/Org/R/pull/1", author: "", assignees: [], authored: true, assigned: false,
    review_requested_of_me: false, draft: true, conflict: true, review: "changes_requested", updated_at: "" };
  const session: Session = { id: "id", provider: "Claude", name: "Repair the build", pid: 9, cwd: "/tmp/r",
    state: "busy", branch: "fix", repos: ["alice/r"], ownerPrs: [], taskContext: "Working on build scripts" };

  it("prefers explicit session links and uses an unambiguous fork and branch as a fallback", () => {
    const other = { ...session, id: "other" };
    expect(relatedPrs(session, [session], [pr])).toEqual([pr]);
    expect(relatedPrs(session, [session, other], [pr])).toEqual([]);
    expect(relatedPrs({ ...session, repos: ["bob/r"] }, [], [pr])).toEqual([]);
    expect(relatedPrs(session, [session, { ...other, branch: "old", ownerPrs: ["org/r#1"] }], [pr])).toEqual([]);
    expect(relatedPrs({ ...session, ownerPrs: ["org/r#1"] }, [other], [pr])).toEqual([pr]);
  });

  it("merges router and GitHub rows case-insensitively and groups the related PRs with the same glyphs", () => {
    const extra = { ...pr, repo: "org/r", number: 2, title: "Second PR" };
    const merged = panelPrs([pr], [{ ...pr, repo: "org/r", title: "Older" }, extra]);
    expect(merged).toEqual([pr, extra]);
    expect(groupPrs(merged)[0]).toEqual({ kind: "header", repo: "Org/R", count: 2 });
  });

  it("keeps all authored pages and the assigned and review flags for overlapping records", () => {
    const node = { repository: { nameWithOwner: "Org/R" }, number: 1, title: "First", url: pr.url, isDraft: true,
      headRefName: "fix", headRepository: { nameWithOwner: "Alice/R" }, reviewDecision: "CHANGES_REQUESTED",
      mergeable: "CONFLICTING", commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };
    const page = (id: string) => ({ data: { viewer: { pullRequests: { nodes: [{id}] } },
      assigned: { nodes: [{id: "one"}] }, review: { nodes: [{id: "one"}] } } });
    const membership = prMembership([page("one"), page("two"), page("closed")]);
    expect([...membership.keys()]).toEqual(["one", "two", "closed"]);
    const all = parseCatalog([{...node, id: "one", state: "OPEN"},
      {...node, id: "two", state: "OPEN", number: 2, url: pr.url + "2"}, null,
      {...node, id: "closed", state: "MERGED"}], membership);
    expect(all.map(prKey)).toEqual(["Org/R#1", "Org/R#2"]);
    expect(all[0]).toMatchObject({ authored: true, assigned: true, review_requested_of_me: true, branch: "fix",
      headRepo: "alice/r", ci: "passing", draft: true, conflict: true, review: "changes_requested" });
  });

  it("refreshes session-only rows from GitHub and coalesces repeated requests", async () => {
    const routed = { ...pr, number: 2, title: "Cached session PR" };
    const current = { ...routed, title: "Live session PR" };
    const primary = spyOn(prs, "fetchPrs").mockResolvedValue([pr]);
    const cached = spyOn(prs, "cachedPrs").mockReturnValue([]);
    const local = spyOn(top, "liveSessions").mockResolvedValue({ sessions: [], sessionPrs: [routed], errors: [] });
    const linked = spyOn(gh, "sessionPullRequests").mockResolvedValue([current]);
    let panel!: PrPanel;
    function Probe() { panel = usePrPanel(true); return null; }
    const ui = render(<Probe />);
    const tick = () => new Promise(resolve => setTimeout(resolve, 30));
    try {
      await tick();
      expect(linked).toHaveBeenCalledWith(["org/r#2"]);
      expect(panel.prs).toContainEqual(current);
      let finish!: (result: Pr[]) => void;
      primary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      linked.mockResolvedValue([]);
      panel.refresh();
      panel.refresh();
      await tick();
      expect(panel.prStatus).toBe("Refreshing PRs…");
      expect(primary).toHaveBeenCalledTimes(2);
      finish([{ ...pr, ci: "pending" }]);
      await tick();
      expect(panel.prStatus).toBe("");
      expect(local).toHaveBeenCalledTimes(1);
      expect(panel.prs).toEqual([{ ...pr, ci: "pending" }]);
    } finally {
      ui.unmount();
      for (const mock of [primary, cached, local, linked]) mock.mockRestore();
    }
  });

  it("resolves explicit open links outside the workspace and skips closed and unavailable PRs", () => {
    const q = linkedPrQuery(["peer/widget#24", "invalid repo#3", "peer/other#9"]);
    expect(q).toContain('repository(owner:"peer",name:"widget")');
    expect(q).not.toContain("invalid repo");
    const record = { number: 24, state: "OPEN", url: "https://github.com/peer/widget/pull/24",
      title: "Linked work", repository: { nameWithOwner: "peer/widget" }, viewerDidAuthor: false };
    const linked = parseLinkedGraph({ data: { r0: { pullRequest: record }, r1: null,
      r2: { pullRequest: { ...record, state: "MERGED" } } } });
    expect(linked.map(prKey)).toEqual(["peer/widget#24"]);
    expect(linked[0]).toMatchObject({ authored: false, review_requested_of_me: false, assigned: false });
  });

  it("drills into a Claude session and opens its selected PR from the shared catalog", async () => {
    let sessionId = "", opened = "";
    const props = { watched: new Set(["org/r#1"]), width: 110, height: 20, active: true, setHints: () => {},
      panel: { prs: [pr, { ...pr, repo: "Other/R", headRepo: "other/r", title: "Unrelated change" }],
        prStatus: "", refreshSessions: () => {}, sessions: [{ ...session, id: "local", provider: "Codex" as const, name: "Local note", branch: "", repos: [] }, session], conversations: new Map([["org/r#1", [{ session, evidence: "Matching checkout" as const, live: true }]]]), conversationsLoaded: true, sessionsLoaded: true, sessionError: "", refresh: () => {} },
      onSession: (id: string) => { sessionId = id; }, onPr: (p: Pr) => { opened = prKey(p); } };
    const renderView = () => <ThemeProvider id="sapphire"><TopScreen {...props} sessionId={sessionId}/></ThemeProvider>;
    const ui = render(renderView());
    const tick = () => new Promise((r) => setTimeout(r, 30));
    try {
      await tick();
      expect(ui.lastFrame()).toContain("Live sessions");
      expect(ui.lastFrame()).not.toContain("Fix the build");
      expect(ui.lastFrame()).toContain("Org/R (1)");
      expect(ui.lastFrame()).toContain("Codex");
      expect(ui.lastFrame()).toContain("Claude");
      expect(ui.lastFrame()).toContain("Local sessions (1)");
      ui.stdin.write("\r"); await tick();
      expect(sessionId).toBe("local");
      ui.rerender(renderView()); await tick();
      expect(ui.lastFrame()).toContain("Codex · busy · PID 9");
      ui.stdin.write("\x1b[D"); await tick();
      ui.rerender(renderView()); await tick();
      ui.stdin.write("\x1b[B"); await tick();
      ui.stdin.write("\x1b[C"); await tick();
      expect(sessionId).toBe(session.id);
      ui.rerender(renderView()); await tick();
      expect(ui.lastFrame()).toContain("Working on build scripts");
      expect(ui.lastFrame()).toContain("Related PRs (1)");
      expect(ui.lastFrame()).toContain("[w] #1");
      expect(ui.lastFrame()).toContain("Fix the build (draft) ⚠");
      expect(ui.lastFrame()).not.toContain("Unrelated change");
      ui.stdin.write("\r"); await tick();
      expect(opened).toBe("Org/R#1");
      ui.stdin.write("\x1b[D"); await tick();
      expect(sessionId).toBe("");
    } finally { ui.unmount(); }
  });
});
