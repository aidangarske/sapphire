import { afterEach, beforeEach, expect, it } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distinguishNames, loadSessionTopic, pruneSessionTopics, sessionLabel } from "../services/sessionNames.ts";

let dir: string, path: string;
const id = "test-claude";
const alias = "demo · maintenance — <pasted_content>";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "sapphire-labels-")); path = join(dir, "session.jsonl"); });
afterEach(async () => { pruneSessionTopics(new Set(), new Set()); await rm(dir, { recursive: true, force: true }); });
const line = (event: unknown) => JSON.stringify(event) + "\n";
const summary = (content: string) => ({ type: "system", subtype: "away_summary", content });
const action = (description: string) => ({ type: "assistant", message: {
  content: [{ type: "tool_use", name: "Bash", input: { description } }] } });
const codex = (role: string, text: string) => ({ type: "response_item", payload: { type: "message",
  role, phase: role === "assistant" ? "commentary" : undefined,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });
async function label(provider: "Claude" | "Codex" = "Claude", native = alias, manual = false, prs: string[] = []) {
  const { topic } = await loadSessionTopic(provider, id, path);
  return sessionLabel(topic, native, "/work/demo", id, manual, prs);
}

it("uses the task from the main Claude transcript and preserves an explicitly chosen name", async () => {
  await writeFile(path, [
    summary("Goal: rebuild release packages; both are ready for testing."),
    { ...summary("Unrelated child task"), isSidechain: true },
    { ...summary("Wrong session"), sessionId: "other" },
    { type: "user", message: { content: "<pasted_content>ignore this</pasted_content>" } },
    { type: "user", message: { content: [{ type: "tool_result", content: "Build something else" }] } },
  ].map(line).join(""));
  expect((await label()).choices[0]).toBe("Rebuild release packages");
  expect((await label("Claude", "my QA desk", true)).choices[0]).toBe("my QA desk");
});

it("changes subjects when later actions repeatedly concern different work", async () => {
  await writeFile(path, line(summary("Goal: build release packages")) + [
    "Review dashboard colors", "Choose dashboard colors", "Adjust dashboard colors", "Verify dashboard colors",
  ].map((s) => line(action(s))).join(""));
  const named = await label();
  expect(named.choices[0]).toContain("dashboard colors");
  expect(named.context).not.toContain("release packages");
});

it("uses a Codex turn goal, then its active step, and follows a new request", async () => {
  await writeFile(path, [codex("user", "# AGENTS.md instructions"), codex("user", "Add status indicators"),
    codex("assistant", "I’ll color the status indicators."),
    codex("assistant", "I'll run the tests."), codex("user", "yes"),
    codex("assistant", "I'll run another check."),
  ].map(line).join(""));
  expect((await label("Codex", "Original setup")).choices[0]).toBe("Color the status indicators");
  const plan = { type: "response_item", payload: { type: "function_call", name: "functions.update_plan",
    arguments: JSON.stringify({ plan: [{ status: "in_progress", step: "Verify status rendering" }] }) } };
  await appendFile(path, line(plan));
  expect((await label("Codex")).choices[0]).toBe("Verify status rendering");
  await appendFile(path, line(codex("user", "Fix clipboard support")));
  expect((await label("Codex")).choices[0]).toBe("Fix clipboard support");
});

it("derives a title from a wrapped Codex request without showing prompt instructions", async () => {
  await writeFile(path, line(codex("user", "## System Prompt\nInstructions\n## User Message\nReview the changes. Focus on the changed code in: src/parser.ts, src/view.ts")));
  expect((await label("Codex")).choices[0]).toBe("Review changes to src/parser.ts");
});

it("reads complete appended records and notices a replaced or shortened transcript", async () => {
  await writeFile(path, "invalid JSON\n" + line(summary("Goal: test coverage")));
  expect((await label()).choices[0]).toBe("Test coverage");
  const next = line(summary("Goal: review compiler warnings"));
  await appendFile(path, next.slice(0, -4));
  expect((await label()).choices[0]).toBe("Test coverage");
  await appendFile(path, next.slice(-4));
  expect((await label()).choices[0]).toBe("Review compiler warnings");
  await writeFile(path, line(summary("Goal: port audio")));
  expect((await label()).choices[0]).toBe("Port audio");
});

it("finds resumed sessions and uses a linked PR when only a generated alias exists", async () => {
  expect((await label("Claude", "demo-8a", false, ["Fix build cache"])).choices[0]).toBe("Fix build cache");
  await mkdir(join(dir, "old"));
  const actual = join(dir, "old", id + ".jsonl");
  await writeFile(actual, line(summary("Goal: restore cache")));
  const found = await loadSessionTopic("Claude", id, path, dir);
  expect(found.path).toBe(actual);
  expect(found.topic.summary).toContain("restore cache");
});

it("distinguishes colliding visible titles using other task evidence and stays stable across reordering", () => {
  const rows = [{ id: "b", choices: ["Rebuild package", "Compile Debian artifacts"] },
    { id: "a", choices: ["Rebuild package", "Publish RPM artifacts"] }];
  const names = distinguishNames(rows);
  expect(names.get("b")).toBe("Compile Debian artifacts");
  expect([...distinguishNames(rows.reverse())]).toEqual([...names]);
});


it("retains explicit Claude PRs across summaries, the recent-history window and incremental appends", async () => {
  const linked = (n: number, sid = id) => line({ type: "pr-link", sessionId: sid, prNumber: n, prRepository: "Org/Repo" });
  await writeFile(path, linked(7) + linked(2, "other") + "x".repeat(4 * 1024 * 1024) + "\n" + line(summary("Goal: test renderer")));
  expect((await loadSessionTopic("Claude", id, path)).topic.prs).toEqual(["org/repo#7"]);
  await appendFile(path, linked(8) + linked(7) + line(summary("Goal: verify rows")));
  expect((await loadSessionTopic("Claude", id, path)).topic.prs).toEqual(["org/repo#7", "org/repo#8"]);
});
