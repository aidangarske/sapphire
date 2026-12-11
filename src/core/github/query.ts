import { isWolfsslRepo, type GithubActivity, type GithubActivityKind, type Pr } from "./types.ts";

const PR_FRAGMENT = `fragment F on PullRequest {
  headRefName headRepository { nameWithOwner }
  number title url isDraft updatedAt mergeable reviewDecision
  author{ login }
  assignees(first:10){ nodes{ login } }
  repository{ nameWithOwner }
  commits(last:1){ nodes{ commit{ statusCheckRollup{
    state contexts(first:1){ checkRunCountsByState{state count} statusContextCountsByState{state count} }
  } } } }
}`;

export const PR_QUERY = `
query($a:String!,$b:String!,$c:String!){
  authored: search(query:$a, type:ISSUE, first:50){ nodes{ ... on PullRequest { id } } }
  assigned: search(query:$b, type:ISSUE, first:50){ nodes{ ... on PullRequest { id } } }
  review:   search(query:$c, type:ISSUE, first:50){ nodes{ ... on PullRequest { id } } }
}
`;

// The session view and the grouped PR view share this paginated catalog.
// Assignment and review queues keep their workspace scope.
export const PANEL_QUERY = `
query($b:String!, $c:String!, $endCursor:String) {
  viewer { pullRequests(states:OPEN, first:50, after:$endCursor, orderBy:{field:UPDATED_AT,direction:DESC}) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id } }
  } }
  assigned: search(query:$b, type:ISSUE, first:50){ nodes{ ... on PullRequest { id } } }
  review: search(query:$c, type:ISSUE, first:50){ nodes{ ... on PullRequest { id } } }
}
`;

export const PR_DETAILS_QUERY = `query($ids:[ID!]!) {
  nodes(ids:$ids) { ... on PullRequest { id state ...F } }
}
${PR_FRAGMENT}`;

type Slot = 0 | 1 | 2;
type Connection = { nodes: Array<{id: string} | null> };
interface CatalogPage {
  data: { viewer?: {pullRequests: Connection}; authored?: Connection; assigned: Connection; review: Connection };
}

export function prMembership(pages: CatalogPage[]) {
  const membership = new Map<string, Set<Slot>>();
  for (const {data} of pages) {
    const authored = data.viewer?.pullRequests ?? data.authored;
    if (!authored) throw new Error("GitHub returned an incomplete PR list");
    const queues = [authored, data.assigned, data.review];
    for (const slot of [0, 1, 2] as const) {
      for (const node of queues[slot].nodes) {
        if (!node?.id) continue;
        const slots = membership.get(node.id) ?? new Set<Slot>();
        slots.add(slot);
        membership.set(node.id, slots);
      }
    }
  }
  return membership;
}

export function parseCatalog(nodes: any[], membership: Map<string, Set<Slot>>): Pr[] {
  const map = new Map<string, Pr>();
  for (const node of nodes) {
    if (node?.state !== "OPEN") continue;
    for (const slot of membership.get(node.id) ?? []) mergeNode(map, node, slot);
  }
  return [...map.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

// Resolve explicit session links outside the viewer's authored and workspace queues.
export function linkedPrQuery(keys: string[]): string {
  const fields: string[] = [];
  for (const key of keys) {
    const m = /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(key);
    if (m && Number.isSafeInteger(Number(m[3]))) fields.push(
      `r${fields.length}: repository(owner:${JSON.stringify(m[1])},name:${JSON.stringify(m[2])}) {
        pullRequest(number:${m[3]}) { state viewerDidAuthor ...F } }`);
  }
  return fields.length ? `query { ${fields.join("\n")} }
${PR_FRAGMENT}` : "";
}

export function parseLinkedGraph(page: { data?: Record<string, {pullRequest?: any} | null> }): Pr[] {
  const map = new Map<string, Pr>();
  for (const repo of Object.values(page.data ?? {})) {
    const pr = repo?.pullRequest;
    if (pr?.state === "OPEN") mergeNode(map, pr, pr.viewerDidAuthor ? 0 : null);
  }
  return [...map.values()];
}

export function searchQueries(login: string): { a: string; b: string; c: string } {
  const scope = "is:pr is:open org:wolfSSL";
  return {
    a: `${scope} author:${login}`,
    b: `${scope} assignee:${login}`,
    c: `${scope} review-requested:${login}`,
  };
}

export const ACTIVITY_QUERY = `
query($q:String!){
  search(query:$q, type:ISSUE, first:100){
    nodes{
      ... on PullRequest {
        number title url createdAt
        author{ login }
        repository{ nameWithOwner }
        reviews(first:100){ nodes{ submittedAt author{ login } } }
        timelineItems(first:100, itemTypes:[CLOSED_EVENT,MERGED_EVENT,REOPENED_EVENT]){
          nodes{
            __typename
            ... on ClosedEvent { createdAt actor{ login } }
            ... on MergedEvent { createdAt actor{ login } }
            ... on ReopenedEvent { createdAt actor{ login } }
          }
        }
      }
    }
  }
}
`;

export function activitySearchQuery(login: string, date: string): string {
  return `is:pr org:wolfSSL involves:${login} updated:>=${date} sort:updated-asc`;
}

function localDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timelineKind(type: string): GithubActivityKind | null {
  if (type === "MergedEvent") return "merged";
  if (type === "ClosedEvent") return "closed";
  if (type === "ReopenedEvent") return "reopened";
  return null;
}

// Convert the GitHub result into the user's actions and authored-PR outcomes on
// the requested local day. The repository check is repeated here as a defense
// in depth in case GitHub ever broadens the search result.
export function parseActivityGraph(json: any, login: string, date: string): GithubActivity[] {
  const events = new Map<string, GithubActivity>();
  const nodes: any[] = json?.data?.search?.nodes ?? [];

  const add = (node: any, kind: GithubActivityKind, occurredAt: string | undefined) => {
    const repo = node?.repository?.nameWithOwner ?? "";
    const url = node?.url ?? "";
    if (!isWolfsslRepo(repo) || !url || localDate(occurredAt) !== date) return;
    const event: GithubActivity = {
      kind,
      repo,
      number: Number(node?.number ?? 0),
      title: node?.title ?? "",
      url,
      occurredAt: occurredAt!,
    };
    // One card per action/PR/day. Keep the latest review if more than one was submitted.
    events.set(`${kind}:${url}`, event);
  };

  for (const node of nodes) {
    if (node?.author?.login === login) add(node, "opened", node?.createdAt);
    for (const review of node?.reviews?.nodes ?? []) {
      if (review?.author?.login === login) add(node, "reviewed", review?.submittedAt);
    }
    const timeline: any[] = node?.timelineItems?.nodes ?? [];
    const mergedToday = timeline.some(
      (item) => item?.__typename === "MergedEvent" && localDate(item?.createdAt) === date,
    );
    for (const item of timeline) {
      const kind = timelineKind(item?.__typename ?? "");
      if (kind === "closed" && mergedToday) continue;
      if (kind && (item?.actor?.login === login || node?.author?.login === login)) {
        add(node, kind, item?.createdAt);
      }
    }
  }

  return [...events.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

type StateCount = { state: string; count: number };
type Rollup = { state?: string; contexts?: {
  checkRunCountsByState?: StateCount[];
  statusContextCountsByState?: StateCount[];
} };

function ciFromRollup(rollup?: Rollup): Pr["ci"] {
  const state = rollup?.state;
  const checks = rollup?.contexts?.checkRunCountsByState;
  const statuses = rollup?.contexts?.statusContextCountsByState;
  const present = new Set([...(checks ?? []), ...(statuses ?? [])].filter(row => row.count > 0).map(row => row.state));
  const failed = ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"];
  const running = ["PENDING", "EXPECTED", "QUEUED", "REQUESTED", "IN_PROGRESS", "WAITING"];
  const known = new Set([...failed, ...running, "CANCELLED", "SUCCESS", "NEUTRAL", "SKIPPED"]);
  if (failed.some(s => present.has(s))) return "failing";
  // A cancelled check can make GitHub report FAILURE even when other jobs are still running.
  if (checks && statuses && [...present].every(s => known.has(s))) {
    if (running.some(s => present.has(s))) return "pending";
    if (present.has("CANCELLED") && !(present.has("SUCCESS") && state === "SUCCESS")) return "cancelled";
    return present.has("SUCCESS") ? "passing" : "no-checks";
  }
  switch (state) {
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    case "SUCCESS":
      return "passing";
    default:
      return "no-checks";
  }
}

function mergeNode(map: Map<string, Pr>, node: any, slot: 0 | 1 | 2 | null) {
  const url: string | undefined = node?.url;
  if (!url) return;
  const rollup: Rollup | undefined = node?.commits?.nodes?.[0]?.commit?.statusCheckRollup;

  let entry = map.get(url);
  if (!entry) {
    const reviewDecision: string = node?.reviewDecision ?? "";
    const assigneeNodes: any[] = node?.assignees?.nodes ?? [];
    entry = {
      branch: node?.headRefName ?? "",
      headRepo: node?.headRepository?.nameWithOwner?.toLowerCase() ?? "",
      repo: node?.repository?.nameWithOwner ?? "",
      number: Number(node?.number ?? 0),
      title: node?.title ?? "",
      url,
      ci: ciFromRollup(rollup),
      review:
        reviewDecision === "APPROVED"
          ? "approved"
          : reviewDecision === "CHANGES_REQUESTED"
            ? "changes_requested"
            : reviewDecision === "REVIEW_REQUIRED"
              ? "review_required"
              : "none",
      draft: Boolean(node?.isDraft),
      conflict: node?.mergeable === "CONFLICTING",
      authored: false,
      assigned: false,
      review_requested_of_me: false,
      author: node?.author?.login ?? "",
      assignees: assigneeNodes.map((n) => n?.login ?? "").filter(Boolean),
      updated_at: node?.updatedAt ?? "",
    };
    map.set(url, entry);
  }
  if (slot === 0) entry.authored = true;
  else if (slot === 1) entry.assigned = true;
  else if (slot === 2) entry.review_requested_of_me = true;
}
