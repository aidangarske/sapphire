import { stripVTControlCharacters } from "node:util";
import { prUrlFromKey } from "./types.ts";

export interface OpenComment {
  id: string;
  pr: string;
  title: string;
  author: string;
  body: string;
  url: string;
  location: string;
  replies: number;
  createdAt: string;
}

interface Thread {
  id: string;
  isResolved: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  comments: { totalCount: number; nodes: Array<{
    author: {login: string} | null; bodyText: string; url: string; createdAt: string;
  } | null> };
}

interface ThreadPage {
  data: Record<string, {pullRequest: {
    state: string; title: string;
    reviewThreads: {nodes: (Thread | null)[]; pageInfo: {hasNextPage: boolean; endCursor: string | null}};
  } | null} | null> | null;
  errors?: {path?: (string | number)[]}[];
}

const clean = (s: string) => stripVTControlCharacters(s).replace(/\r\n?/g, "\n")
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();

export async function loadOpenComments(keys: string[], query: (document: string) => Promise<ThreadPage>) {
  const pending = [...new Set(keys)].filter(key => prUrlFromKey(key)).map(key => ({key, after: ""}));
  const comments = new Map<string, OpenComment>();
  const unavailable = new Set<string>();
  while (pending.length) {
    const batch = pending.splice(0, 8);
    const fields = batch.map(({key, after}, i) => {
      const [owner, name, number] = key.split(/[/#]/);
      return `r${i}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) {
        pullRequest(number:${number}) { state title reviewThreads(first:50, after:${JSON.stringify(after || null)}) {
          pageInfo { hasNextPage endCursor }
          nodes { id isResolved path line originalLine comments(first:1) {
            totalCount nodes { author { login } bodyText url createdAt }
          } }
        } }
      }`;
    });
    const page = await query(`query { ${fields.join("\n")} }`);
    batch.forEach(({key, after}, i) => {
      const alias = `r${i}`;
      const pr = page.data?.[alias]?.pullRequest;
      if (page.errors?.some(e => !e.path || e.path[0] === alias)) unavailable.add(key);
      if (!pr || !pr.reviewThreads) { unavailable.add(key); return; }
      if (pr.state !== "OPEN") return;
      for (const thread of pr.reviewThreads.nodes) {
        if (!thread || thread.isResolved) continue;
        const root = thread.comments.nodes[0];
        if (!root) { unavailable.add(key); continue; }
        const line = thread.line ?? thread.originalLine;
        comments.set(thread.id, {id: thread.id, pr: key, title: clean(pr.title),
          author: root.author ? "@" + clean(root.author.login) : "Deleted user",
          body: clean(root.bodyText), url: root.url, createdAt: root.createdAt,
          location: clean(thread.path) + (line ? `:${line}` : ""), replies: Math.max(0, thread.comments.totalCount - 1)});
      }
      const {hasNextPage, endCursor} = pr.reviewThreads.pageInfo;
      if (hasNextPage) {
        if (endCursor && endCursor !== after) pending.push({key, after: endCursor});
        else unavailable.add(key);
      }
    });
  }
  return {comments: [...comments.values()].sort((a,b) => b.createdAt.localeCompare(a.createdAt)
    || a.pr.localeCompare(b.pr) || a.id.localeCompare(b.id)), unavailable: unavailable.size};
}
