import { open, readdir, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

type Provider = "Claude" | "Codex";
interface Topic {
  summary: string;
  title: string;
  plan: string;
  intent: string;
  request: string;
  actions: string[];
  awaitingIntent: boolean;
  prs: string[];
}
const empty = (): Topic => ({ summary: "", title: "", plan: "", intent: "", request: "", actions: [], awaitingIntent: true, prs: [] });
const MAX_READ = 4 * 1024 * 1024;
const MAX_LINE = 128 * 1024;
interface Entry { inode: number; size: number; mtime: number; offset: number; topic: Topic }
const files = new Map<string, Entry>();
const alternate = new Map<string, string>();

function plain(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function cleanLine(value: unknown): string {
  if (typeof value !== "string") return "";
  const first = value.trim().split(/\r?\n/, 1)[0];
  if (!first || /<\/?[\w:-]+(?:\s|\/?>)|^\s*(?:[#>{\[│┌╭]|\x60\x60\x60|---|model-budget\b|https?:\/\/)/i.test(first)) return "";
  return plain(first).replace(/[\x60*]/g, "").slice(0, 500);
}

function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit - 1);
  const space = head.lastIndexOf(" ");
  return (space >= limit * 0.6 ? head.slice(0, space) : head).trimEnd() + "…";
}

function heading(text: string): string {
  let s = cleanLine(text).split(/(?:[.!?](?:\s|$)|;|:\s+(?:all|both|the|PRs?\s*\d)|,\s+(?:but|tested|with the results)\b)/i, 1)[0]
    .replace(/^(?:(?:goal|objective|task)(?:\s+(?:is|was))?\s*:\s*|(?:the )?goal (?:is|was) (?:to )?)/i, "")
    .replace(/^(?:all (?=\d)|(?:we(?:'re| are)|I(?:'m| am))\s+|(?:getting|preparing) (?:your|the) (?=.*\b(?:ready|past)\b))/i, "")
    .replace(/\s+(?:are|were) on (?:your |the )?fork as ([^,;.!?]+).*/i, " · $1")
    .replace(/\s+(?:are|were|have been) (?:on your fork|pushed|ready|merged|complete)\b.*/i, "")
    .replace(/\s+(?:in order )?to (?:see|confirm|determine) (?:if|whether)\b.*/i, "")
    .replace(/\b(?:your|our) (?=(?:new )?\w)/ig, "").trim();
  s = s.replace(/^(.+?) past (?:upstream['’]s )?(?:the |new )*(.+? gate)$/i, "$2 · $1")
    .replace(/^(?:I|we) (rewrote|updated|revised|prepared|reviewed|fixed|tested|built) (?:the )?/i, "$1 ")
    .replace(/\s+(?:in \S+ )?so (?:each|that|you)\b.*/i, "")
    .replace(/^give (.+?) (?:short|better|clearer|descriptive) (?:names|labels) (?:that distinguish|for) (?:the )?([\w-]+)\b.*/i, "Label $2 in $1");
  if (s.length < 4 || /^(?:okay|sure|thanks|done|yes|no|continue|go ahead|sounds good|got it|do it|keep going)[.! ]*$/i.test(s)) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function action(topic: Topic, text: unknown) {
  const s = cleanLine(text);
  if (s.length < 8 || /^(?:pwd|ls|git|cd|bash|sh|python3?|gh|bun|npm|curl)\s+[-./]/i.test(s)) return;
  topic.actions = [...topic.actions.filter((v) => v !== s), s].slice(-20);
}

function intention(text: unknown): string {
  const s = cleanLine(text);
  const lead = /^(?:I['’]ll|I will|I['’]m going to|Let me)\s+(.+)/i.exec(s);
  if (!lead || /^(?:use|start with|start by|check what|check whether|look at|first look|read the skill)\b/i.test(lead[1]) &&
      !/\bthen\b/i.test(lead[1])) return "";
  // If a plan starts by inspecting something, the second clause often names the deliverable.
  const parts = lead[1].split(/,?\s+(?:and )?then\s+/i);
  const goal = parts[parts.length - 1].replace(/^use (?:that|it|those) to\s+/i, "");
  return heading(goal);
}

function noteIntent(topic: Topic, text: unknown) {
  if (!topic.awaitingIntent) return;
  const goal = intention(text);
  if (goal) {
    topic.intent = goal;
    topic.awaitingIntent = false;
  }
}

function prompt(topic: Topic, text: unknown) {
  if (typeof text !== "string") return;
  // Some noninteractive clients wrap the actual request after long instructions.
  const wrapped = /^## System Prompt\s*\n/i.test(text) && /^## User Message\s*\n+([^\n]+)/im.exec(text);
  if (wrapped) text = wrapped[1];
  const s = cleanLine(text);
  if (!s || /^this session is being continued|^\s*(?:system reminder|base directory for this skill)\b/i.test(s)) return;
  if (heading(s)) topic.awaitingIntent = true;
  // Only a short, standalone request makes a suitable fallback label.
  if (/[│┌╭]|https?:\/\//.test(s)) return;
  const files = wrapped && /^review\b/i.test(s) && /\b(?:code|changes|files) (?:in|to):\s*([\w./-]+\.[a-z0-9]+)/i.exec(s);
  if (files) {
    topic.request = `Review changes to ${files[1]}`;
    topic.plan = topic.intent = "";
    return;
  }
  if (s.length > 140) return;
  const title = heading(s.replace(/^(?:please |(?:can|could|would) (?:you|we) (?:please )?)/i, ""));
  if (title && /^(?:add|audit|build|compare|debug|design|document|fix|implement|integrate|investigate|port|prepare|rename|review|test|update|verify|write)\b/i.test(title)) {
    topic.request = title;
    topic.intent = topic.plan = topic.summary = "";
    topic.actions = [];
  }
}

function plan(topic: Topic, steps: unknown, key: "step" | "content") {
  if (!Array.isArray(steps)) return;
  const active = steps.find((s) => s?.status === "in_progress");
  topic.plan = cleanLine(active?.[key]);
}

function addPr(topic: Topic, entry: any, id: string) {
  if (entry?.type !== "pr-link" || entry.sessionId !== id || !Number.isSafeInteger(entry.prNumber) ||
      entry.prNumber < 1 || typeof entry.prRepository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(entry.prRepository)) return;
  const key = `${entry.prRepository}#${entry.prNumber}`.toLowerCase();
  if (!topic.prs.includes(key)) topic.prs.push(key);
}

// Titles need recent activity, but a session's explicit PR links can be much older.
// Scan earlier bytes for the small metadata records once, without parsing chat history.
async function olderLinks(fh: FileHandle, from: number, to: number, topic: Topic, id: string) {
  const chunk = Buffer.alloc(256 * 1024);
  let carry = Buffer.alloc(0);
  while (from < to) {
    const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, to - from), from);
    if (!bytesRead) break;
    from += bytesRead;
    const bytes = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
    const last = bytes.lastIndexOf(10);
    for (let i = bytes.indexOf('"pr-link"'); i >= 0 && i < last; i = bytes.indexOf('"pr-link"', i + 9)) {
      const start = bytes.lastIndexOf(10, i) + 1, end = bytes.indexOf(10, i);
      if (end - start > 2048) continue;
      try { addPr(topic, JSON.parse(bytes.toString("utf8", start, end)), id); } catch { /* unrelated log text */ }
    }
    carry = Buffer.from(bytes.subarray(Math.max(last + 1, bytes.length - 2048)));
  }
}

function observe(topic: Topic, provider: Provider, entry: any, id: string) {
  if (!entry || typeof entry !== "object") return;
  if (provider === "Claude") {
    if (entry.isSidechain || (entry.sessionId && entry.sessionId !== id)) return;
    if (entry.type === "pr-link") addPr(topic, entry, id);
    else if (entry.type === "system" && entry.subtype === "away_summary") {
      const s = cleanLine(entry.content);
      if (s) Object.assign(topic, empty(), { summary: s, title: topic.title, prs: topic.prs });
    } else if (entry.type === "ai-title") {
      topic.title = cleanLine(entry.aiTitle);
    } else if (entry.type === "user" && !entry.isMeta) {
      const content = entry.message?.content;
      if (typeof content === "string") prompt(topic, content);
      else if (Array.isArray(content)) prompt(topic, content.find((x) => x?.type === "text")?.text);
    } else if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
      for (const block of entry.message.content) {
        if (block?.type === "text") noteIntent(topic, block.text);
        if (block?.type !== "tool_use") continue;
        if (block.name === "TodoWrite") plan(topic, block.input?.todos, "content");
        if (["Bash", "Agent", "Task"].includes(block.name)) action(topic, block.input?.description);
      }
    }
  } else {
    const payload = entry.payload;
    if (entry.type === "response_item" && payload?.type === "message" && Array.isArray(payload.content)) {
      if (payload.role === "user") prompt(topic, payload.content.find((x: any) => x?.type === "input_text")?.text);
      if (payload.role === "assistant" && payload.phase === "commentary") {
        const text = payload.content.find((x: any) => x?.type === "output_text")?.text;
        noteIntent(topic, text);
      }
    } else if (entry.type === "response_item" && payload?.type === "function_call" &&
        /^(?:functions\.)?update_plan$/.test(payload.name)) {
      try { plan(topic, JSON.parse(payload.arguments).plan, "step"); } catch { /* partial plan */ }
    } else if (entry.type === "event_msg" && payload?.type === "task_complete") {
      topic.plan = "";
    }
  }
}

async function transcript(path: string, provider: Provider, id: string): Promise<Topic> {
  const fh = await open(path, "r");
  try {
    const stat = await fh.stat();
    const prev = files.get(path);
    if (prev && prev.inode === stat.ino && prev.size === stat.size && prev.mtime === stat.mtimeMs) return prev.topic;
    const growing = prev && prev.inode === stat.ino && prev.size < stat.size;
    const append = growing && stat.size - prev.offset <= MAX_READ;
    const offset = append ? prev.offset : Math.max(0, stat.size - MAX_READ);
    const topic = append ? { ...prev.topic, actions: [...prev.topic.actions] } : empty();
    if (growing) topic.prs = [...prev.topic.prs];
    const buf = Buffer.alloc(stat.size - offset);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, offset + n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    const bytes = buf.subarray(0, n);
    let start = 0;
    if (!append && offset > 0) {
      const end = bytes.indexOf(10);
      start = end < 0 ? bytes.length : end + 1;
      if (provider === "Claude") await olderLinks(fh, growing ? prev.offset : 0, offset + start, topic, id);
    }
    for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
      if (end - start <= MAX_LINE) {
        try { observe(topic, provider, JSON.parse(bytes.toString("utf8", start, end)), id); }
        catch { /* Ignore an incomplete or incompatible record. */ }
      }
      start = end + 1;
    }
    files.set(path, { inode: stat.ino, size: stat.size, mtime: stat.mtimeMs, offset: offset + start, topic });
    return topic;
  } finally { await fh.close(); }
}

export function pruneSessionTopics(paths: Set<string>, ids: Set<string>) {
  for (const path of files.keys()) if (!paths.has(path)) files.delete(path);
  for (const id of alternate.keys()) if (!ids.has(id)) alternate.delete(id);
}

export async function loadSessionTopic(provider: Provider, id: string, path: string, projects?: string) {
  if (!path) return { path, topic: empty() };
  try {
    return { path, topic: await transcript(path, provider, id) };
  } catch (err) {
    if (projects && (err as NodeJS.ErrnoException).code === "ENOENT" && /^[\w-]+$/.test(id)) {
      // A resumed session can change cwd, and Claude shortens long project slugs.
      const cached = alternate.get(id);
      if (cached) {
        try { return { path: cached, topic: await transcript(cached, provider, id) }; } catch { alternate.delete(id); }
      }
      try {
        for (const dir of await readdir(projects, { withFileTypes: true })) {
          if (!dir.isDirectory()) continue;
          const candidate = join(projects, dir.name, id + ".jsonl");
          if (candidate === path) continue;
          try {
            const topic = await transcript(candidate, provider, id);
            alternate.set(id, candidate);
            return { path: candidate, topic };
          } catch { /* try the next project */ }
        }
      } catch { /* provider not installed or directory unavailable */ }
    }
    return { path, topic: empty() };
  }
}

function usefulTitle(title: string, cwd: string, id: string): string {
  const s = cleanLine(title);
  const repo = basename(cwd).toLowerCase();
  if (!s || s.includes(" · ") && (s.toLowerCase().startsWith(repo + " · ") || s.endsWith(id.slice(0, 8))) ||
      s.toLowerCase() === repo || s.toLowerCase().startsWith(repo + "-") && /^[\da-f]{1,8}$/i.test(s.slice(repo.length + 1)) ||
      s === id) return "";
  return s;
}

function keywords(s: string): string[] {
  const words = s.toLowerCase().match(/[a-z0-9][a-z0-9.+/-]{2,}/g) || [];
  return [...new Set(words.filter((w) => !/^(the|and|for|was|are|from|with|this|that|your|current|check|read|show|find|after|before|run|new|then|next|each|all|file|which|what|will|have|into)$/.test(w)))];
}

function representative(actions: string[]): string {
  const words = actions.map(keywords);
  let best = "", score = -1;
  actions.forEach((a, i) => {
    if (!words[i].length) return;
    const shared = words[i].reduce((n, w) => n + Math.min(3, words.filter((row) => row.includes(w)).length - 1), 0);
    const value = shared / Math.sqrt(words[i].length) + i / Math.max(1, actions.length);
    if (value > score) { best = a; score = value; }
  });
  return best;
}

export function sessionLabel(topic: Topic, native: string, cwd: string, id: string,
  explicit: boolean, prTitles: string[]) {
  const saved = usefulTitle(native, cwd, id);
  const recent = topic.actions.slice(-12);
  const actionTitle = representative(recent);
  const words = new Set(keywords(recent.join(" ") + " " + topic.intent + " " + topic.request));
  const summary = heading(topic.summary);
  const changed = recent.length >= 4 && !keywords(summary).some((w) => words.has(w));
  const choices = [topic.plan, changed ? "" : summary, topic.intent, topic.request, topic.title,
    changed ? actionTitle : "", saved, actionTitle, ...prTitles, summary, ...recent.slice(-3).reverse()];
  const labels = choices.map(heading).filter(Boolean);
  if (explicit && cleanLine(native)) labels.unshift(cleanLine(native));
  if (!labels.length) labels.push(heading(basename(cwd)) || "Session");
  return { choices: [...new Set(labels.map((s) => shorten(s, 64)))],
    context: (!changed && topic.summary) || topic.intent || topic.request || actionTitle || "" };
}

export function distinguishNames(rows: { id: string; choices: string[] }[]): Map<string, string> {
  const used = new Set<string>(), names = new Map<string, string>();
  for (const { id, choices } of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
    // A narrow Top pane may show only the first few words. Distinguish that portion too.
    const prefix = (s: string) => s.slice(0, 30).toLowerCase();
    let name = choices.find((s) => !used.has(prefix(s)));
    for (let len = 6; !name; len += 2) {
      const tagged = `${id.slice(-len)} · ${choices[0] || "Session"}`;
      if (!used.has(prefix(tagged)) || len >= id.length) name = tagged;
    }
    used.add(prefix(name)); names.set(id, name);
  }
  return names;
}
