import { expect, it, spyOn } from "bun:test";
import { render } from "ink-testing-library";
import { resolve } from "node:path";
import { App } from "./App.tsx";
import * as prs from "../services/prs.ts";
import * as top from "../services/top.ts";
import * as origins from "../services/prSessions.ts";
import * as clipboard from "../platform/clipboard.ts";
import * as github from "../platform/gh.ts";
import * as opener from "../platform/opener.ts";
import type { Pr } from "../core/github/types.ts";

const pr: Pr = {repo:"Org/R", headRepo:"Alice/Fork", branch:"fix/CI", number:7, url:"https://github.com/Org/R/pull/7",
  title:"Fix CI", author:"alice", assigned:false, authored:true, draft:false, conflict:false,
  review:"none", review_requested_of_me:false, assignees:[], ci:"passing", updated_at:""};
const id = "aaaabbbb-cccc-dddd-eeee-000000000001";
const live: top.Session = {provider:"Codex", id, cwd:"/tmp/dev's project", name:"Build work", pid:50, state:"idle",
  repos:["alice/fork"], branch:"fix/CI", ownerPrs:[]};
const compare = origins.compareBranches("Open [PR](https://github.com/org/r/compare/main...Alice:Fork:fix%2FCI?expand=1)");
const saved: origins.SavedConversation = {provider:"Claude", id:"12345678-abcd-abcd-abcd-0123456789ab", cwd:"/tmp/work",
  name:"Fix CI in fork", branches:compare, linked:[], feedback:[]};

it("groups PRs with open threads by repo and drills into one PR's comments", async () => {
  const comment = {id:"1", pr:"Org/R#7", title:"Fix CI", author:"@reviewer", body:"Check the return value.\nUse the checked result.",
    url:pr.url + "#discussion_r42", location:"src/test.c:8", replies:2, createdAt:"2026-01-01"};
  const catalog = [pr, {...pr, number:8, url:"https://github.com/Org/R/pull/8", title:"No feedback"},
    {...pr, repo:"Org/Tools", number:9, url:"https://github.com/Org/Tools/pull/9", title:"Update tooling"}];
  const other = {...comment, id:"3", pr:"Org/Tools#9", title:catalog[2].title,
    url:catalog[2].url + "#discussion_r71", body:"Tooling feedback"};
  const threads = spyOn(github, "openReviewComments").mockResolvedValue({comments:[comment,
    {...comment, id:"2", author:"@copilot", body:"Check the edge case."}, other], unavailable:0});
  const open = spyOn(opener, "openUrl").mockImplementation(() => {});
  const spies = [threads, open, spyOn(prs, "cachedPrs").mockReturnValue(catalog), spyOn(prs, "fetchPrs").mockResolvedValue(catalog),
    spyOn(top,"liveSessions").mockResolvedValue({sessions:[], sessionPrs:[], errors:[]}),
    spyOn(origins,"savedConversations").mockResolvedValue([])];
  const ui = render(<App ws={resolve("fixtures/demo")} suspendAndEdit={async () => {}}/>);
  const settle = () => new Promise(resolve => setTimeout(resolve,40));
  const send = async (input: string) => {ui.stdin.write(input); await settle();};
  const click = async (label: string) => {
    const lines = ui.lastFrame()!.split("\n");
    const y = lines.findIndex(line => line.includes(label));
    expect(y).toBeGreaterThan(-1);
    const x = lines[y].indexOf(label) + 2;
    await send(`\x1b[<0;${x};${y+1}M\x1b[<0;${x};${y+1}m`);
  };
  try {
    await settle();
    expect(threads).not.toHaveBeenCalled();
    await click("Open comments");
    expect(threads).toHaveBeenCalledWith(["Org/R#7","Org/R#8","Org/Tools#9"]);
    expect(ui.lastFrame()).toContain("Open comments 2");
    expect(ui.lastFrame()).toContain("▾ Org/R (1)");
    expect(ui.lastFrame()).toContain("▾ Org/Tools (1)");
    expect(ui.lastFrame()).toMatch(/#7\s+2 comments Fix CI/);
    expect(ui.lastFrame()).toMatch(/#9\s+1 comment Update tooling/);
    expect(ui.lastFrame()).not.toContain("No feedback");
    await click("Org/R (1)");
    expect(ui.lastFrame()).not.toContain("Fix CI");
    await click("Org/R (1)");
    await click("2 comments");
    expect(ui.lastFrame()).toContain("@reviewer · Check the return value.");
    expect(ui.lastFrame()).toContain("@copilot");
    expect(ui.lastFrame()).not.toContain(other.body);
    await send("\r");
    expect(ui.lastFrame()).toContain("@reviewer · src/test.c:8");
    expect(ui.lastFrame()).toContain("Use the checked result.");
    await send("o");
    expect(open).toHaveBeenCalledWith(comment.url);
    await send("\x1b");
    await send("\x1b");
    expect(ui.lastFrame()).toContain("▾ Org/R (1)");
    await send("\r");
    expect(open).toHaveBeenCalledWith(pr.url);
    await send("e");
    expect(ui.lastFrame()).toContain("@copilot");
    await send("2");
    await send("1");
    expect(ui.lastFrame()).toContain("Open comments 2");
    threads.mockResolvedValue({comments:[other], unavailable:0});
    await send("r");
    expect(ui.lastFrame()).toContain("Open comments 1");
    expect(ui.lastFrame()).toContain("Update tooling");
    expect(ui.lastFrame()).not.toContain("Org/R (1)");
    threads.mockResolvedValue({comments:[], unavailable:0});
    await send("r");
    expect(ui.lastFrame()).toContain("No unresolved review comments.");
  } finally {
    ui.unmount();
    for (const spy of spies) spy.mockRestore();
  }
});

it("matches exact handoffs and distinguishes a linked session from a checkout", () => {
  expect(compare).toHaveLength(1);
  expect(origins.prConversations(pr,[live],[saved]).map(m => [m.session.provider,m.evidence,m.live]))
    .toEqual([["Claude","Compare link",false]]);
  expect(origins.prConversations(pr,[{...live,ownerPrs:["org/r#7"]}],[saved]).map(m => m.evidence)).toEqual(["Compare link","PR link"]);
  expect(origins.prConversations(pr,[live])[0].evidence).toBe("Matching checkout");
  expect(origins.prConversations(pr,[live,{...live,id:"another"}])).toEqual([]);
  expect(origins.prConversations(pr,[{...live,automated:true}])).toEqual([]);
  expect(origins.prConversations({...pr,branch:"fix/ci"},[],[saved])).toEqual([]);
  expect(origins.prConversations({...pr,headRepo:"Other/Fork"},[],[saved])).toEqual([]);
  expect(origins.prConversations({...pr,repo:"Other/R"},[],[saved])).toEqual([]);
  expect(origins.resumeCommand(live)).toBe("cd -- '/tmp/dev'\\''s project' && codex resume " + id);
  expect(origins.resumeCommand({...live,id:"bad;command"})).toBeUndefined();
});

it("opens a PR badge by mouse, chooses a saved session, copies resume, and returns to the PR", async () => {
  const spies = [
    spyOn(prs,"cachedPrs").mockReturnValue([pr]), spyOn(prs,"fetchPrs").mockResolvedValue([pr]),
    spyOn(top,"liveSessions").mockResolvedValue({sessions:[{...live, ownerPrs:["org/r#7"]}], sessionPrs:[], errors:[]}),
    spyOn(origins,"savedConversations").mockResolvedValue([saved]),
  ];
  const copy = spyOn(clipboard,"copyText").mockResolvedValue();
  const ui = render(<App ws={resolve("fixtures/demo")} suspendAndEdit={async () => {}}/>);
  const settle = () => new Promise(resolve => setTimeout(resolve,40));
  const send = async (input: string) => {ui.stdin.write(input); await settle();};
  try {
    await settle();
    expect(ui.lastFrame()).toContain("▾ Org/R (1)");
    expect(ui.lastFrame()).toContain(pr.title);
    const lines = ui.lastFrame()!.split("\n");
    const y = lines.findIndex(line => line.includes("[Claude 12345678 +1]"));
    expect(y).toBeGreaterThan(-1);
    const x = lines[y].indexOf("[Claude") + 2;
    await send(`\x1b[<0;${x};${y+1}M\x1b[<0;${x};${y+1}m`);
    expect(ui.lastFrame()).toContain("Conversations · Org/R#7");
    expect(ui.lastFrame()).toContain("saved · Compare link");
    expect(ui.lastFrame()).toContain("live · PR link");
    await send("\r");
    expect(ui.lastFrame()).toContain("Claude · saved conversation");
    expect(ui.lastFrame()).toContain(saved.id);
    await send("y");
    expect(copy).toHaveBeenCalledWith("cd -- '/tmp/work' && claude --resume " + saved.id);
    await send("\x1b[D");
    await send("\x1b[D");
    expect(ui.lastFrame()).toContain("Needs attention");
    await send("o");
    await send("\x1b[B");
    await send("\r");
    expect(ui.lastFrame()).toContain("Codex · idle · PID 50");
    await send("y");
    expect(copy).toHaveBeenCalledWith(origins.resumeCommand(live)!);

    await send("1");
    await send("f"); // The linked PR is outside Assigned.
    expect(ui.lastFrame()).not.toContain(pr.title);
    await send("3");
    await send("\r"); // Open the live session, then its PR.
    await send("\r");
    expect(ui.lastFrame()).toContain("Needs attention");
    expect(ui.lastFrame()).toContain(pr.title);
    await send("2");
    await send("1");
    expect(ui.lastFrame()).not.toContain(pr.title);
  } finally {
    ui.unmount();
    for (const s of spies) s.mockRestore();
    copy.mockRestore();
  }
});

it("keeps PR filters and collapsed repos across tab switches and refreshes", async () => {
  const other = {...pr, repo:"Org/Tools", title:"Build tools", authored:false, assigned:true};
  const list = [pr, other];
  const fetch = spyOn(prs, "fetchPrs").mockResolvedValue(list);
  const spies = [fetch, spyOn(prs, "cachedPrs").mockReturnValue(list),
    spyOn(top, "liveSessions").mockResolvedValue({sessions:[], sessionPrs:[], errors:[]}),
    spyOn(origins, "savedConversations").mockResolvedValue([])];
  const ui = render(<App ws={resolve("fixtures/demo")} suspendAndEdit={async () => {}}/>);
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  const send = async (input: string) => { ui.stdin.write(input); await settle(); };
  async function click(label: string) {
    const lines = ui.lastFrame()!.split("\n");
    const row = lines.findIndex(line => line.includes(label));
    expect(row).toBeGreaterThan(-1);
    const x = lines[row].indexOf(label) + 1;
    await send(`\x1b[<0;${x};${row+1}M\x1b[<0;${x};${row+1}m`);
  }
  try {
    await settle();
    expect(ui.lastFrame()).toContain("› ▾ Org/R (1)");
    expect(ui.lastFrame()).toContain("▾ Org/Tools (1)");
    expect(ui.lastFrame()).toContain("Build tools");
    expect(ui.lastFrame()).toContain("Fix CI");
    await click("Created 1");
    await click("2 Watcher");
    expect(ui.lastFrame()).toContain("Watcher station");
    await click("1 PRs");
    expect(ui.lastFrame()).toContain("Fix CI");
    expect(ui.lastFrame()).not.toContain("Build tools");
    await send("f"); // Assigned
    await send("3");
    await send("1");
    expect(ui.lastFrame()).toContain("Build tools");
    expect(ui.lastFrame()).not.toContain("Fix CI");
    await click("All 2");
    await click("Org/Tools (1)");
    expect(ui.lastFrame()).toContain("› ▸ Org/Tools (1)");
    expect(ui.lastFrame()).not.toContain("Build tools");
    expect(ui.lastFrame()).toContain("Fix CI");
    await send(" ");
    expect(ui.lastFrame()).toContain("Build tools");
    await click("Org/Tools (1)");
    fetch.mockResolvedValue([...list, {...pr, number:8, title:"Another change"},
      {...pr, repo:"Org/New", title:"New repo change"}]);
    await send("r");
    expect(ui.lastFrame()).toContain("▾ Org/R (2)");
    expect(ui.lastFrame()).toContain("Another change");
    expect(ui.lastFrame()).toContain("New repo change");
    await send("3");
    await send("1");
    expect(ui.lastFrame()).toContain("▾ Org/R (2)");
    expect(ui.lastFrame()).toContain("▸ Org/Tools (1)");
    await click("Org/R (2)");
    expect(ui.lastFrame()).toContain("▸ Org/R (2)");
    await send("\r");
    expect(ui.lastFrame()).toContain("Another change");
    await send("\r");
    expect(ui.lastFrame()).not.toContain("Another change");
  } finally {
    ui.unmount();
    for (const spy of spies) spy.mockRestore();
  }
});
