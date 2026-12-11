import { expect, it, spyOn } from "bun:test";
import { render } from "ink-testing-library";
import { resolve } from "node:path";
import { App } from "./App.tsx";
import * as prs from "../services/prs.ts";
import * as top from "../services/top.ts";
import * as origins from "../services/prSessions.ts";
import * as clipboard from "../platform/clipboard.ts";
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
  } finally {
    ui.unmount();
    for (const s of spies) s.mockRestore();
    copy.mockRestore();
  }
});
