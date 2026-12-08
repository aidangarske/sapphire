import { describe, expect, it } from "bun:test";
import { activitySearchQuery, parseActivityGraph, parsePanelGraph, searchQueries } from "./query.ts";

const iso = (hour: number) => new Date(2026, 9, 12, hour, 0, 0).toISOString();

function node(owner: string, overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Fix the thing",
    url: `https://github.com/${owner}/repo/pull/12`,
    createdAt: iso(9),
    author: { login: "aidangarske" },
    repository: { nameWithOwner: `${owner}/repo` },
    reviews: { nodes: [] },
    timelineItems: { nodes: [] },
    ...overrides,
  };
}

describe("wolfSSL GitHub scope", () => {
  it("scopes every open-PR query to the wolfSSL organization", () => {
    const queries = Object.values(searchQueries("aidangarske"));
    expect(queries).toHaveLength(3);
    expect(queries.every((query) => query.includes("org:wolfSSL"))).toBe(true);
  });

  it("scopes daily activity and requests oldest updates first", () => {
    expect(activitySearchQuery("aidangarske", "2026-10-12")).toBe(
      "is:pr org:wolfSSL involves:aidangarske updated:>=2026-10-12 sort:updated-asc",
    );
  });
});

describe("current PR checks", () => {
  function ci(states: string[]) {
    const rollup = { state: "FAILURE", contexts: { checkRunCountsByState: states.map(state => ({state, count: 1})),
      statusContextCountsByState: [{state: "SUCCESS", count: 1}] } };
    const pr = node("wolfSSL", { commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } });
    return parsePanelGraph([{ data: { viewer: { pullRequests: { nodes: [pr] } }, assigned: {nodes: []}, review: {nodes: []} } }])[0]?.ci;
  }
  it("distinguishes cancellations, in-flight jobs and actual failures within a red rollup", () => {
    expect(ci(["SUCCESS", "CANCELLED", "SKIPPED"])).toBe("cancelled");
    expect(ci(["CANCELLED", "QUEUED"])).toBe("pending");
    expect(ci(["CANCELLED", "FAILURE", "IN_PROGRESS"])).toBe("failing");
  });
});

describe("parseActivityGraph", () => {
  it("records opened, reviewed, merged, and reopened wolfSSL PR activity", () => {
    const mine = node("wolfSSL", {
      reviews: { nodes: [{ submittedAt: iso(10), author: { login: "aidangarske" } }] },
      timelineItems: {
        nodes: [
          { __typename: "MergedEvent", createdAt: iso(11), actor: { login: "maintainer" } },
          { __typename: "ClosedEvent", createdAt: iso(11), actor: { login: "maintainer" } },
          { __typename: "ReopenedEvent", createdAt: iso(12), actor: { login: "aidangarske" } },
        ],
      },
    });
    const result = parseActivityGraph({ data: { search: { nodes: [mine] } } }, "aidangarske", "2026-10-12");
    expect(result.map((event) => event.kind)).toEqual(["opened", "reviewed", "merged", "reopened"]);
  });

  it("drops school and other non-wolfSSL repositories", () => {
    const result = parseActivityGraph(
      { data: { search: { nodes: [node("aidangarske"), node("wolfSSL")] } } },
      "aidangarske",
      "2026-10-12",
    );
    expect(result).toHaveLength(1);
    expect(result[0].repo).toBe("wolfSSL/repo");
  });

  it("ignores activity from another local day", () => {
    const result = parseActivityGraph(
      { data: { search: { nodes: [node("wolfSSL", { createdAt: iso(9) })] } } },
      "aidangarske",
      "2026-10-11",
    );
    expect(result).toEqual([]);
  });
});
