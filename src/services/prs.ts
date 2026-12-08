import * as gh from "../platform/gh.ts";
import { loadPrCache, savePrCache } from "../platform/cache.ts";
import { isWolfsslRepo, type Pr } from "../core/github/types.ts";

// Fetch PRs from gh and refresh the global cache. Throws gh.GhError on
// missing/unauthenticated gh so callers can render the right hint.
export async function fetchPrs(allAuthored = false): Promise<Pr[]> {
  const prs = allAuthored ? await gh.panelPullRequests() : await gh.pullRequests();
  const cache = loadPrCache();
  cache.prs = prs;
  cache.fetchedAt = Date.now();
  try {
    cache.account = await gh.account();
  } catch {
    /* keep previous account on transient error */
  }
  savePrCache(cache);
  return prs;
}

export function cachedPrs(allAuthored = false): Pr[] {
  // Backfill fields absent from caches written before author/assignees existed.
  return (loadPrCache().prs ?? [])
    .map((p) => ({
      ...p,
      author: p.author ?? "",
      assignees: p.assignees ?? [],
    }))
    .filter((p) => allAuthored || isWolfsslRepo(p.repo));
}

export function cachedLogin(): string {
  return loadPrCache().account?.login ?? "";
}
