import { expect, it } from "bun:test";
import { loadOpenComments } from "./reviewThreads.ts";

function thread(id: string, resolved: boolean) {
  return {id, isResolved: resolved, path: "src/test.c", line: null, originalLine: 42,
    comments: {totalCount: 2, nodes: [{author: {login: "reviewer"}, bodyText: "\x1b[31mPlease check this.\x1b[0m",
      createdAt: "2026-01-01", url: "https://github.com/org/repo/pull/7#discussion_r9"}]}};
}
function repo(nodes: ReturnType<typeof thread>[], cursor: string | null = null, state = "OPEN") {
  return {pullRequest: {state, title: "Fix tests", reviewThreads: {nodes,
    pageInfo: {hasNextPage: cursor !== null, endCursor: cursor}}}};
}

it("pages beyond resolved threads, showing each open thread with its original author and PR", async () => {
  const calls: string[] = [];
  const result = await loadOpenComments(["org/repo#7", "org/repo#8", "org/repo#9"], async query => {
    calls.push(query);
    if (calls.length === 1) return {data: {r0: repo([thread("old", true)], "next"),
      r1: repo([thread("closed-pr", false)], null, "CLOSED"), r2: null}, errors: [{path: ["r2"]}]};
    return {data: {r0: repo([thread("open", false)]), r1: null, r2: null}};
  });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain('after:"next"');
  expect(calls[1]).not.toContain("pullRequest(number:8)");
  expect(result.unavailable).toBe(1);
  expect(result.comments).toEqual([{id:"open", pr:"org/repo#7", title:"Fix tests", author:"@reviewer",
    body:"Please check this.", location:"src/test.c:42", replies:1, createdAt:"2026-01-01",
    url:"https://github.com/org/repo/pull/7#discussion_r9"}]);
});
