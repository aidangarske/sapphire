export interface Pr {
  repo: string;
  number: number;
  headRepo?: string;
  branch?: string;
  title: string;
  url: string;
  ci: "cancelled" | "failing" | "pending" | "passing" | "no-checks" | "unknown";
  review: "approved" | "changes_requested" | "review_required" | "none";
  draft: boolean;
  conflict: boolean;
  authored: boolean;
  assigned: boolean;
  review_requested_of_me: boolean;
  author: string;
  assignees: string[];
  updated_at: string;
}

export function prKey(pr: Pr): string { return `${pr.repo}#${pr.number}`; }

export function prUrlFromKey(key: string): string | undefined {
  const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(key);
  return match && Number.isSafeInteger(Number(match[2])) ? `https://github.com/${match[1]}/pull/${match[2]}` : undefined;
}

export type GithubActivityKind = "opened" | "reviewed" | "merged" | "closed" | "reopened";

export interface GithubActivity {
  kind: GithubActivityKind;
  repo: string;
  number: number;
  title: string;
  url: string;
  occurredAt: string;
}

export function isWolfsslRepo(repo: string): boolean {
  return repo.toLowerCase().startsWith("wolfssl/");
}

export interface Account {
  login: string;
  name: string;
  avatar_url: string;
}

export function needsAttention(p: Pr): boolean {
  return (
    p.review_requested_of_me || p.ci === "failing" || p.ci === "cancelled" || p.conflict || p.review === "changes_requested"
  );
}

// A PR you authored that is ready for someone else to review: not a draft, no
// merge conflict, CI not failing, and not already approved or awaiting your fixes.
export function readyForReview(p: Pr): boolean {
  return (
    p.authored &&
    !p.draft &&
    !p.conflict &&
    p.ci !== "failing" && p.ci !== "cancelled" &&
    p.review !== "approved" &&
    p.review !== "changes_requested"
  );
}
