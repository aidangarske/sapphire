import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Database } from "bun:sqlite";
import { prKey, type Pr } from "../core/github/types.ts";
import type { Session } from "./top.ts";

export type Conversation = Pick<Session, "provider" | "id" | "cwd" | "name">;
export interface SavedConversation extends Conversation {
  branches: string[];
  linked: string[];
  feedback: string[];
}
export type PrConversation = { session: Conversation; evidence: "Compare link" | "PR link" | "Matching checkout" | "Received feedback" | "Router link"; live: boolean };

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
const branchKey = (base: string, head: string, branch: string) => JSON.stringify([base.toLowerCase(), head.toLowerCase(), branch]);

// Match the exact base repo, head fork, and case-sensitive branch in an assistant's PR handoff.
export function compareBranches(text: string): string[] {
  const branches = new Set<string>();
  for (const match of text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/compare\/[^\s?#<>\x22\x27\x60)\]]+/gi)) {
    try {
      const ref = decodeURIComponent(match[0].split("/compare/")[1]).split("...");
      if (ref.length !== 2) continue;
      const [, name] = match[1].split("/");
      const parts = ref[1].split(":");
      if (!ref[1] || parts.length > 3 || parts.some(p => !p)) continue;
      const head = parts.length === 1 ? match[1] : parts[0] + "/" + (parts.length === 3 ? parts[1] : name);
      branches.add(branchKey(match[1], head, parts.at(-1)!));
    } catch { /* malformed URL */ }
  }
  return [...branches];
}

export function prConversations(pr: Pr, live: Session[], saved: SavedConversation[] = []): PrConversation[] {
  const key = prKey(pr).toLowerCase();
  const branch = pr.headRepo && pr.branch && branchKey(pr.repo, pr.headRepo, pr.branch);
  const found = new Map<string, PrConversation>();
  const rank = { "Compare link": 0, "PR link": 1, "Received feedback": 2, "Router link": 3, "Matching checkout": 4 };
  const add = (s: Conversation, evidence: PrConversation["evidence"]) => {
    const k = s.provider + "/" + s.id, old = found.get(k);
    if (old && rank[old.evidence] <= rank[evidence]) return;
    const current = live.find(l => l.provider === s.provider && l.id === s.id);
    found.set(k, {session: current ?? s, live: !!current, evidence});
  };
  for (const s of saved) {
    if (branch && s.branches.includes(branch)) add(s, "Compare link");
    else if (s.linked.includes(key)) add(s, "PR link");
    else if (s.feedback.includes(key)) add(s, "Received feedback");
  }
  for (const s of live) {
    if (!s.automated && s.ownerPrs.some(k => k.toLowerCase() === key)) add(s, s.routedPrs?.includes(key) ? "Router link" : "PR link");
  }
  if (![...found.values()].some(m => m.evidence !== "Received feedback") && pr.headRepo && pr.branch) {
    const matches = live.filter(s => !s.automated && s.branch === pr.branch && s.repos.includes(pr.headRepo!.toLowerCase()));
    if (matches.length === 1) add(matches[0], "Matching checkout");
  }
  return [...found.values()].sort((a,b) => rank[a.evidence] - rank[b.evidence] || Number(b.live) - Number(a.live) || a.session.id.localeCompare(b.session.id));
}

export function resumeCommand(s: Conversation): string | undefined {
  if (!uuid.test(s.id)) return;
  const cmd = s.provider === "Claude" ? "claude --resume" : "codex resume";
  const cwd = s.cwd && !/[\x00-\x1f\x7f]/.test(s.cwd) ? s.cwd : "";
  return (cwd ? "cd -- '" + cwd.replaceAll("'", "'\\''") + "' && " : "") + cmd + " " + s.id;
}

// Read recent local records within a fixed I/O budget. Skip incomplete edge records.
async function tail(path: string, limit: number) {
  const f = await open(path, "r");
  try {
    const { size } = await f.stat();
    const start = Math.max(0, size - limit);
    const data = Buffer.alloc(size - start);
    const {bytesRead} = await f.read(data, 0, data.length, start);
    return data.toString("utf8", 0, bytesRead).split("\n").slice(start ? 1 : 0);
  } finally { await f.close(); }
}
function record(line: string) {
  try { return JSON.parse(line); } catch { return undefined; }
}

const claudeCache = new Map<string, { version: string; inode: number; size: number; branches: string[]; linked: string[] }>();
async function savedClaude(root: string, router: string): Promise<SavedConversation[]> {
  const [history, events] = await Promise.all([
    tail(join(root, "history.jsonl"), 512 * 1024).catch(() => []),
    tail(join(router, "events.jsonl"), 512 * 1024).catch(() => []),
  ]);
  const candidates = new Map<string, SavedConversation>();
  function candidate(id: string, cwd: string, name?: string) {
    if (typeof id !== "string" || !uuid.test(id) || typeof cwd !== "string" || !cwd.startsWith("/")) return;
    let s = candidates.get(id);
    if (!s && candidates.size < 48) {
      s = { id, provider: "Claude", cwd, name: clean(name || basename(cwd)).slice(0, 120), branches: [], linked: [], feedback: [] };
      candidates.set(id, s);
    }
    return s;
  }
  for (const line of events.reverse()) {
    const e = record(line);
    if (!e?.target || e.target.role !== "author" || typeof e.pr !== "string") continue;
    const s = candidate(e.target.sessionId, e.target.cwd, e.target.name);
    const k = e.pr.toLowerCase();
    if (s && !s.feedback.includes(k)) s.feedback.push(k);
  }
  for (const line of history.reverse()) {
    const e = record(line);
    if (e) candidate(e.sessionId, e.project);
  }
  const retained = new Set<string>();
  for (const [id, s] of candidates) {
    const file = join(root, "projects", s.cwd.replace(/[^a-zA-Z0-9-]/g, "-"), id + ".jsonl");
    try {
      const info = await stat(file);
      const version = [info.ino, info.mtimeMs, info.size].join("/");
      let cached = claudeCache.get(file);
      if (cached?.version !== version) {
        const append = cached && cached.inode === info.ino && info.size > cached.size;
        const linked = new Set<string>(append ? cached!.linked : []), branches = new Set<string>(append ? cached!.branches : []);
        const budget = 2 * 1024 * 1024;
        const limit = append ? Math.min(budget, info.size - cached!.size + 128 * 1024) : budget;
        for (const line of await tail(file, limit)) {
          if (!line.includes('"pr-link"') && !line.includes("/compare/")) continue;
          const e = record(line);
          if (e?.sessionId !== id || e.isSidechain) continue;
          if (e.type === "pr-link" && typeof e.prRepository === "string" && Number.isSafeInteger(e.prNumber)) linked.add(e.prRepository.toLowerCase() + "#" + e.prNumber);
          if (e.type === "assistant" && Array.isArray(e.message?.content)) {
            for (const b of e.message.content) if (b?.type === "text" && typeof b.text === "string") {
              for (const branch of compareBranches(b.text)) branches.add(branch);
            }
          }
        }
        cached = { version, inode: info.ino, size: info.size, branches: [...branches], linked: [...linked] };
        claudeCache.set(file, cached);
      }
      retained.add(file);
      Object.assign(s, { branches: cached.branches, linked: cached.linked });
    } catch { candidates.delete(id); } // A deleted transcript cannot be resumed.
  }
  for (const file of claudeCache.keys()) if (!retained.has(file)) claudeCache.delete(file);
  return [...candidates.values()].filter(s => s.branches.length || s.linked.length || s.feedback.length);
}

const codexCache = new Map<string, { version: number; branches: string[] }>();
async function savedCodex(root: string): Promise<SavedConversation[]> {
  const state = new Database(join(root, "state_5.sqlite"), {readonly: true});
  let history: Database | undefined;
  try {
    history = new Database(join(root, "thread_history_1.sqlite"), {readonly: true});
    // Automated exec/review sessions frequently share the working branch with the author.
    const threads = state.query<{id: string; cwd: string; name: string; version: number}, []>(
      "SELECT id, cwd, coalesce(nullif(name,''),substr(title,1,100)) AS name, updated_at AS version FROM threads WHERE source IN ('cli','vscode') ORDER BY updated_at DESC LIMIT 192").all();
    const finals = history.query<{text: string}, [string,string]>(
      `SELECT json_extract(i.item_json,'$.text') AS text FROM
        (SELECT turn_id,final_agent_item_id FROM thread_turns WHERE thread_id=? AND final_agent_item_id IS NOT NULL ORDER BY rollout_ordinal DESC LIMIT 32) t
        JOIN thread_items i ON i.thread_id=? AND i.turn_id=t.turn_id AND i.item_id=t.final_agent_item_id
        WHERE i.item_type='agentMessage' AND instr(i.item_json,'/compare/')>0`);
    const saved: SavedConversation[] = [];
    const retained = new Set<string>();
    for (const [index, t] of threads.entries()) {
      if (!uuid.test(t.id)) continue;
      const k = join(root, t.id);
      retained.add(k);
      let cached = codexCache.get(k);
      if (cached?.version !== t.version) {
        if (index % 8 === 0) await new Promise(resolve => setImmediate(resolve));
        const branches = finals.all(t.id, t.id).flatMap(r => compareBranches(r.text || ""));
        cached = {version: t.version, branches: [...new Set(branches)]};
        codexCache.set(k, cached);
      }
      if (cached.branches.length) saved.push({...t, provider: "Codex", name: clean(t.name || basename(t.cwd)), branches: cached.branches, linked: [], feedback: []});
    }
    for (const k of codexCache.keys()) if (!retained.has(k)) codexCache.delete(k);
    return saved;
  } finally { history?.close(); state.close(); }
}

export async function savedConversations(): Promise<SavedConversation[]> {
  const home = homedir();
  const result = await Promise.allSettled([
    savedClaude(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), process.env.PR_WATCHER_STATE || join(home, ".local/state/pr-router")),
    savedCodex(process.env.CODEX_HOME || join(home, ".codex")),
  ]);
  return result.flatMap(r => r.status === "fulfilled" ? r.value : []);
}
