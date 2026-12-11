import { watcherArgs } from "../platform/watcher.ts";
export { watcherAvailable } from "../platform/watcher.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { prKey, type Pr } from "../core/github/types.ts";
import { distinguishNames, loadSessionTopic, pruneSessionTopics, sessionLabel } from "./sessionNames.ts";

const exec = promisify(execFile);
export interface Session {
  id: string; provider: "Claude" | "Codex"; pid: number; name: string;
  state: string; cwd: string; branch: string; repos: string[]; ownerPrs: string[];
  taskContext?: string; activity?: string; repo?: string; routedPrs?: string[]; automated?: boolean;
}
interface LocalSession extends Session { transcript: string; manual?: boolean }
export interface Notice { id: number; pr: string; message: string; ts: number; sha?: string; finding?: CiFinding }
export interface CiFinding {
  verdict: "regression" | "upstream" | "infrastructure" | "flake" | "uncertain" | "manual";
  reason: string; evidence: string; count: number; decision?: string;
}
export interface WatchedPr {
  progress?: {phase: string; updated: number}; retry_after?: number;
  failing_jobs?: { id: string; name: string; url: string }[]; observed_failure?: string; failed_checks?: number | null; pending_checks?: number | null;
  previous_failure?: { sha: string; findings: CiFinding[] } | null;
  findings?: CiFinding[]; pr: string; title: string; state: string; ci: string; sha: string; checked: number | null; error: string }
export interface RetryRun { pr: string; sha: string; job: string; name: string; state: string; attempt: number; run_id: number; updated: number }
export interface WorkerRun {
  id: string; pr: string; sha: string; job: string; backend: string; model: string;
  started: number; finished: number | null; state: string; evidence: Record<string,unknown>; verdict: string; reply: string;
}
export interface Watcher {
  worker_runs?: WorkerRun[];
  backend?: "codex" | "claude";
  jenkins_connection?: "connected" | "connecting" | "signin" | "unavailable";
  scope: "selected"; enabled: boolean; retry_limit: number; error: string | null; last_poll: number | null; sample_error?: string;
  prs: WatchedPr[]; retries: RetryRun[]; retry_totals: Record<string, number>; activity: Notice[];
}
interface CodexThread { name: string | null; cwd: string; source: string; rollout_path: string | null }

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function claudeRoot() { return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"); }

async function claudeSessions(): Promise<LocalSession[]> {
  const root = join(claudeRoot(), "sessions");
  if (!existsSync(root)) return [];
  const rows: LocalSession[] = [];
  const starts = new Map<number, string>();
  for (const file of await readdir(root)) {
    if (!file.endsWith(".json")) continue;
    try {
      const s = JSON.parse(await readFile(join(root, file), "utf8"));
      if (!Number.isInteger(s.pid) || s.pid <= 0 || typeof s.sessionId !== "string" ||
          !/^[\w-]+$/.test(s.sessionId) || s.name === "pr-router") continue;
      try { process.kill(s.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") continue;
      }
      if (s.procStart) starts.set(s.pid, s.procStart);
      rows.push({ id: s.sessionId, provider: "Claude", pid: s.pid, cwd: s.cwd ?? "",
        name: s.name || basename(s.cwd || "") || s.sessionId, state: s.status || "open",
        transcript: join(claudeRoot(), "projects", (s.cwd || "").replace(/[^a-zA-Z0-9-]/g, "-"), s.sessionId + ".jsonl"),
        manual: ["user", "manual", "cli", "explicit", "custom", "flag", "rename"].includes(s.nameSource),
        branch: "", repos: [], ownerPrs: [] });
    } catch { /* A session can exit or replace its registration during a scan. */ }
  }
  if (process.platform !== "darwin" || !starts.size) return rows;
  // Claude records procStart in UTC. Match it to the live process to reject reused PIDs.
  const { stdout } = await exec("/bin/ps", ["-p", [...starts.keys()].join(","), "-o", "pid=,lstart="],
    { timeout: 3000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).catch((err) => {
      if (err.code === 1 && !err.stderr?.trim()) return { stdout: "" };
      throw err;
    });
  const matched = new Set<number>();
  for (const line of stdout.trim().split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m && starts.get(Number(m[1]))?.trim().replace(/\s+/g, " ") === m[2].replace(/\s+/g, " ")) {
      matched.add(Number(m[1]));
    }
  }
  return rows.filter((s) => !starts.has(s.pid) || matched.has(s.pid));
}

// Writer-lock files can outlive a session. Only file descriptors held by a
// running Codex process establish liveness, including standalone CLI sessions.
export function codexOwners(output: string): Map<string, number> {
  const active = new Map<string, number>();
  let pid = 0, codex = false;
  for (const field of output.split("\n")) {
    if (field.startsWith("p")) { pid = Number(field.slice(1)); codex = false; }
    if (field.startsWith("c")) codex = /codex/i.test(field.slice(1));
    if (field.startsWith("n") && pid && codex) {
      const id = basename(field.slice(1)).match(/^([a-f0-9-]{36})\.lock$/i)?.[1];
      if (id) active.set(id, pid);
    }
  }
  return active;
}

async function codexSessions(): Promise<LocalSession[]> {
  const root = process.env.CODEX_HOME || join(homedir(), ".codex");
  const locks = join(root, "thread-writer-locks");
  if (!existsSync(locks)) return [];
  let output: string;
  try {
    output = (await exec(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-nP", "-a", "-c", "/codex/i", "-Fpcn", "+d", locks], { timeout: 9000 })).stdout;
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    if (e.stdout) output = e.stdout;
    else if (e.code === 1 && !e.stderr?.trim()) return [];
    else throw new Error("Cannot read live Codex writer locks (lsof).");
  }
  const owners = codexOwners(output);
  if (!owners.size) return [];
  const db = new Database(join(root, "state_5.sqlite"), { readonly: true });
  let history: Database | undefined;
  try {
    const historyPath = join(root, "thread_history_1.sqlite");
    if (existsSync(historyPath)) history = new Database(historyPath, { readonly: true });
    const thread = db.query<CodexThread, [string]>(
      `SELECT cwd, COALESCE(NULLIF(name,''), CASE WHEN length(title) <= 140 THEN title END) AS name,
        source, rollout_path FROM threads WHERE id=? AND archived=0`,
    );
    const turn = history?.query<{ status: string }, [string]>(
      "SELECT status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1",
    );
    const rows: LocalSession[] = [];
    for (const [id, pid] of owners) {
      const s = thread.get(id);
      if (!s || s.source.includes("subagent")) continue;
      const state = turn?.get(id)?.status;
      rows.push({ id, pid, provider: "Codex", automated: s.source === "exec", cwd: s.cwd, name: s.name || basename(s.cwd) || id,
        transcript: s.rollout_path || "",
        state: state === "inProgress" ? "busy" : state === "failed" ? "failed" : state ? "idle" : "open",
        branch: "", repos: [], ownerPrs: [] });
    }
    return rows;
  } finally { history?.close(); db.close(); }
}

function githubRepo(url: string): string {
  return url.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i)?.[1] ?? "";
}

async function checkout(cwd: string) {
  if (!cwd) return { branch: "", repos: [] as string[] };
  try {
    const opts = { cwd, timeout: 2500 };
    const [head, remotes] = await Promise.all([
      exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], opts).catch(() => ({stdout: ""})),
      exec("git", ["remote", "-v"], opts),
    ]);
    const fetch = new Map<string, string>();
    const push = new Set<string>();
    for (const line of remotes.stdout.split("\n")) {
      const [remote, url, direction] = line.split(/\s+/);
      const repo = githubRepo(url || "");
      if (!repo) continue;
      if (direction === "(fetch)") fetch.set(remote, repo);
      if (direction === "(push)") push.add(repo.toLowerCase());
    }
    return { branch: head.stdout.trim(), repos: [...push],
      repo: fetch.get("upstream") || fetch.get("origin") || fetch.values().next().value };
  } catch { return { branch: "", repos: [] as string[] }; }
}

export async function liveSessions() {
  const results = await Promise.allSettled([claudeSessions(), codexSessions()]);
  const sessions: LocalSession[] = [], errors: string[] = [];
  const sessionPrs: Pr[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") sessions.push(...result.value);
    else errors.push(`${i ? "Codex" : "Claude"}: ${message(result.reason)}`);
  });
  const dirs = [...new Set(sessions.map((s) => s.cwd))];
  const branches = new Map(await Promise.all(dirs.map(async (d) => [d, await checkout(d)] as const)));
  for (const session of sessions) Object.assign(session, branches.get(session.cwd));
  try {
    const router = JSON.parse(await readFile(join(homedir(), ".local/state/pr-router/state.json"), "utf8"));
    type RouterPr = { status?: { state?: string; title?: string; url?: string; author?: string; draft?: boolean; review?: string; updated?: string;
      ci_fail?: string[]; ci_pending?: number; ci_pass?: number }; sessions?: { sessionId: string }[] };
    for (const [key, pr] of Object.entries(router.prs ?? {}) as [string, RouterPr][]) {
      const status = pr.status;
      if (status?.state !== "open") continue;
      const owners = sessions.filter((s) => s.provider === "Claude" && pr.sessions?.some((r) => r.sessionId === s.id));
      if (!owners.length) continue;
      for (const s of owners) s.ownerPrs.push(key);
      const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
      if (!match) continue;
      const [, repo, number] = match;
      sessionPrs.push({ repo, number: Number(number), title: status.title || key,
        url: status.url || `https://github.com/${repo}/pull/${number}`, author: status.author || "",
        authored: !!router.me && status.author?.toLowerCase() === String(router.me).toLowerCase(),
        ci: status.ci_fail?.length ? "failing" : status.ci_pending ? "pending" : status.ci_pass ? "passing" : "no-checks",
        review: status.review === "APPROVED" ? "approved" : status.review === "CHANGES_REQUESTED" ? "changes_requested" :
          status.review === "REVIEW_REQUIRED" ? "review_required" : "none",
        draft: !!status.draft, updated_at: status.updated || "", assigned: false, assignees: [],
        review_requested_of_me: false, conflict: false });
    }
  } catch { /* The PR router is optional. Git checkout matching still works. */ }
  const topics = await Promise.all(sessions.map(async (s) => {
    const { path, topic } = await loadSessionTopic(s.provider, s.id, s.transcript,
      s.provider === "Claude" ? join(claudeRoot(), "projects") : undefined);
    s.routedPrs = s.ownerPrs.map(k => k.toLowerCase()).filter(k => !topic.prs.includes(k));
    s.ownerPrs = [...new Set([...s.ownerPrs.map((key) => key.toLowerCase()), ...topic.prs])];
    const titles = sessionPrs.filter((p) => s.ownerPrs.includes(prKey(p).toLowerCase())).map((p) => p.title);
    const label = sessionLabel(topic, s.name, s.cwd, s.id, !!s.manual, titles);
    s.taskContext = label.context;
    s.activity = topic.plan || topic.actions.at(-1);
    return { id: s.id, path, choices: label.choices };
  }));
  pruneSessionTopics(new Set(topics.map((t) => t.path)), new Set(topics.map((t) => t.id)));
  const names = distinguishNames(topics);
  for (const s of sessions) s.name = names.get(s.id) || s.name;
  const priority = (s: Session) => s.state === "waiting" || s.state === "failed" ? 0 : s.state === "busy" ? 1 : 2;
  sessions.sort((a, b) => priority(a) - priority(b) || a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
  return { sessions: sessions as Session[], sessionPrs, errors };
}

export function panelPrs(github: Pr[], routed: Pr[]): Pr[] {
  const rows = new Map(github.map((p) => [prKey(p).toLowerCase(), p]));
  for (const p of routed) {
    const k = prKey(p).toLowerCase();
    if (!rows.has(k)) rows.set(k, p);
  }
  return [...rows.values()];
}

export function relatedPrs(session: Session, sessions: Session[], prs: Pr[]): Pr[] {
  return prs.filter((pr) => {
    const key = prKey(pr).toLowerCase();
    const owns = (s: Session) => s.ownerPrs.some((k) => k.toLowerCase() === key);
    if (owns(session)) return true;
    const matches = (s: Session) => !!pr.branch && !!pr.headRepo &&
      s.branch === pr.branch && s.repos.includes(pr.headRepo.toLowerCase());
    return matches(session) && !sessions.some((s) => s.id !== session.id && (owns(s) || matches(s)));
  });
}

export async function watcherCommand(args: string[]): Promise<string> {
  try {
    const [python, ...params] = watcherArgs(args);
    const { stdout } = await exec(python, params, { timeout: 75000, maxBuffer: 4 * 1024 * 1024 });
    if (["refresh", "jenkins-connect", "backend", "watch", "unwatch", "limit", "on", "off"].includes(args[0])) watchCache = undefined;
    return stdout.trim();
  } catch (error) {
    const e = error as {stderr?: string};
    throw new Error(e.stderr?.trim() || message(error));
  }
}
// The daemon writes SQLite only when it has something to publish. Reuse its
// snapshot between writes, including when two Sapphire views request it.
let watchCache: { version: string; expires: number; snapshot: Promise<Watcher> } | undefined;

async function fileVersion(path: string): Promise<string> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return "missing";
  }
}

export async function watcherState(): Promise<Watcher> {
  const dir = process.env.PR_WATCHER_STATE || join(homedir(), ".local/state/pr-router");
  const path = join(dir, "watcher.sqlite3");
  const versions = await Promise.all([fileVersion(path), fileVersion(path + "-wal")]);
  const version = [path, ...versions].join("/");
  if (watchCache?.version === version && Date.now() < watchCache.expires) return watchCache.snapshot;
  const snapshot = loadWatcherState();
  watchCache = { version, expires: Date.now() + 120_000, snapshot };
  try { return await snapshot; }
  catch (err) {
    if (watchCache?.snapshot === snapshot) watchCache = undefined;
    throw err;
  }
}

async function loadWatcherState(): Promise<Watcher> {
  const state = JSON.parse(await watcherCommand(["status", "--json"]));
  if (state.scope !== "selected") throw new Error("Update pr-watcher to enable per-PR watching.");
  return state;
}
