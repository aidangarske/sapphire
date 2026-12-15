import {
  ACTIVITY_QUERY,
  PR_QUERY,
  PANEL_QUERY,
  PR_DETAILS_QUERY,
  parseCatalog,
  prMembership,
  linkedPrQuery,
  parseLinkedGraph,
  activitySearchQuery,
  parseActivityGraph,
  searchQueries,
} from "../core/github/query.ts";
import { isWolfsslRepo, type Pr, type Account, type GithubActivity } from "../core/github/types.ts";
import { loadOpenComments } from "../core/github/reviewThreads.ts";

export type GhStatus = "ok" | "not-authed" | "gh-missing";

const GH_CANDIDATES =
  process.platform === "win32"
    ? ["gh.exe", "gh"]
    : [
        "gh",
        "/opt/homebrew/bin/gh",
        "/usr/local/bin/gh",
        "/usr/bin/gh",
        "/home/linuxbrew/.linuxbrew/bin/gh",
      ];

export class GhError extends Error {
  constructor(public code: GhStatus | "gh-error" | "gh-timeout") {
    super(code);
  }
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function tryRun(bin: string, args: string[]): Promise<RunResult | "not-found"> {
  try {
    const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    return { ok: code === 0, stdout, stderr };
  } catch (e: any) {
    if (e?.code === "ENOENT" || /not found|no such file/i.test(String(e?.message))) {
      return "not-found";
    }
    throw e;
  }
}

// Try each candidate binary; ENOENT -> next; exhausted -> gh-missing. Auth
// failures in stderr map to not-authed so callers can prompt `gh auth login`.
async function runGh(args: string[], allowPartialGraph = false): Promise<string> {
  for (const bin of GH_CANDIDATES) {
    const res = await tryRun(bin, args);
    if (res === "not-found") continue;
    if (res.ok) return res.stdout;
    if (/HTTP (?:502|504)\b|timed? ?out|timeout|couldn.t respond to your request in time/i.test(res.stderr)) {
      throw new GhError("gh-timeout");
    }
    // A deleted or inaccessible linked repository can fail one GraphQL alias
    // while GitHub still returns complete results for the other PRs.
    if (allowPartialGraph && res.stdout) {
      try { if (JSON.parse(res.stdout)?.data) return res.stdout; } catch { /* map the CLI error below */ }
    }
    const err = res.stderr.toLowerCase();
    if (
      err.includes("not logged into") ||
      err.includes("gh auth login") ||
      err.includes("authentication")
    ) {
      throw new GhError("not-authed");
    }
    throw new GhError("gh-error");
  }
  throw new GhError("gh-missing");
}

export async function status(): Promise<GhStatus> {
  try {
    await runGh(["auth", "status"]);
    return "ok";
  } catch (e) {
    if (e instanceof GhError && e.code === "gh-missing") return "gh-missing";
    return "not-authed";
  }
}

export async function account(): Promise<Account | null> {
  try {
    const out = await runGh(["api", "user"]);
    const j = JSON.parse(out);
    return { login: j.login ?? "", name: j.name ?? "", avatar_url: j.avatar_url ?? "" };
  } catch (e) {
    if (e instanceof GhError && e.code === "not-authed") return null;
    throw e;
  }
}

export async function pullRequests(): Promise<Pr[]> {
  return (await fetchCatalog(false)).filter(p => isWolfsslRepo(p.repo));
}

export async function dailyActivity(date: string): Promise<GithubActivity[]> {
  const login = (await runGh(["api", "user", "--jq", ".login"])).trim();
  if (!login) throw new GhError("not-authed");
  const out = await runGh([
    "api",
    "graphql",
    "-f",
    `query=${ACTIVITY_QUERY}`,
    "-f",
    `q=${activitySearchQuery(login, date)}`,
  ]);
  return parseActivityGraph(JSON.parse(out), login, date);
}

export async function merged(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const url of urls) {
    try {
      const s = await runGh(["pr", "view", url, "--json", "state", "--jq", ".state"]);
      if (s.trim() === "MERGED") out.push(url);
    } catch {
      /* skip */
    }
  }
  return out;
}

// CI rollups across a large PR queue can exceed GitHub’s per-query time limit.
const DETAIL_BATCH = 10;

async function fetchDetails(ids: string[], retry = true): Promise<any[]> {
  try {
    const out = await runGh(["api", "graphql", "-f", `query=${PR_DETAILS_QUERY}`,
      ...ids.flatMap(id => ["-f", `ids[]=${id}`])]);
    return JSON.parse(out).data.nodes;
  } catch (error) {
    if (!retry || ids.length < 2 || !(error instanceof GhError) || error.code !== "gh-timeout") throw error;
    const mid = Math.ceil(ids.length / 2);
    const first = await fetchDetails(ids.slice(0, mid), false);
    return first.concat(await fetchDetails(ids.slice(mid), false));
  }
}

async function fetchCatalog(allAuthored: boolean): Promise<Pr[]> {
  const login = (await runGh(["api", "user", "--jq", ".login"])).trim();
  if (!login) throw new GhError("not-authed");
  const {a, b, c} = searchQueries(login);
  const args = allAuthored ? ["--paginate", "--slurp", "-f", `query=${PANEL_QUERY}`] :
    ["-f", `query=${PR_QUERY}`, "-f", `a=${a}`];
  const raw = JSON.parse(await runGh(["api", "graphql", ...args, "-f", `b=${b}`, "-f", `c=${c}`]));
  const membership = prMembership(allAuthored ? raw : [raw]);
  const ids = [...membership.keys()];
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += DETAIL_BATCH) batches.push(ids.slice(i, i + DETAIL_BATCH));
  const nodes = [];
  for (let i = 0; i < batches.length; i += 2) {
    const results = await Promise.all(batches.slice(i, i + 2).map(batch => fetchDetails(batch)));
    nodes.push(...results.flat());
  }
  return parseCatalog(nodes, membership);
}

export function panelPullRequests(): Promise<Pr[]> {
  return fetchCatalog(true);
}

const commentRequests = new Map<string, ReturnType<typeof loadOpenComments>>();

export async function openReviewComments(keys: string[]) {
  const id = keys.join("\n");
  const pending = commentRequests.get(id);
  if (pending) return pending;
  const request = loadOpenComments(keys, async document =>
    JSON.parse(await runGh(["api", "graphql", "-f", `query=${document}`], true)));
  commentRequests.set(id, request);
  try { return await request; }
  finally { commentRequests.delete(id); }
}

export async function sessionPullRequests(keys: string[]): Promise<Pr[]> {
  const prs: Pr[] = [];
  for (let i = 0; i < keys.length; i += DETAIL_BATCH) {
    const query = linkedPrQuery(keys.slice(i, i + DETAIL_BATCH));
    if (query) {
      const output = await runGh(["api", "graphql", "-f", `query=${query}`], true);
      prs.push(...parseLinkedGraph(JSON.parse(output)));
    }
  }
  return prs;
}
