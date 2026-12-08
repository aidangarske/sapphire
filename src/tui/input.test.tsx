import { describe, it, expect, afterEach } from "bun:test";
import { render } from "ink-testing-library";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs";
import { setWorkspaceRoot } from "../platform/fs.ts";
import { App } from "./App.tsx";

setWorkspaceRoot(resolve("fixtures/demo"));
const WS = resolve("fixtures/demo");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  setWorkspaceRoot(WS);
});

const tick = () => new Promise((r) => setTimeout(r, 30));

/* work on a throwaway copy so the fixture stays clean */
function tmpWorkspace(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), "sapphire-test-"));
  fs.cpSync(WS, dir, { recursive: true });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("TUI input routing", () => {
  it("opens on PRs and cycles through Watcher, Top and Notes in shortcut order", async () => {
    const r = render(<App ws={WS} suspendAndEdit={async () => {}} />);
    cleanups.push(r.unmount);
    await tick();
    expect(r.lastFrame()).toContain("Needs attention");

    for (const expected of ["Watcher station", "Claude sessions", "Daily Notes", "Needs attention"]) {
      r.stdin.write("\t");
      await tick();
      expect(r.lastFrame()).toContain(expected);
    }
    r.stdin.write("\x1b[Z"); // Shift-Tab wraps back to Notes
    await tick();
    expect(r.lastFrame()).toContain("Daily Notes");

    for (const [key, expected] of [["2","Watcher station"], ["1","Needs attention"], ["3","Claude sessions"], ["4","Daily Notes"]]) {
      r.stdin.write(key);
      await tick();
      expect(r.lastFrame()).toContain(expected);
    }

    r.stdin.write("?"); // help overlay
    await tick();
    expect(r.lastFrame()).toContain("keybindings");

    r.stdin.write("\x1b"); // esc closes help
    await tick();
    expect(r.lastFrame()).not.toContain("keybindings");

    r.stdin.write(":"); // command palette
    await tick();
    expect(r.lastFrame()).toContain("Go to Notes");
    expect(r.lastFrame()).not.toContain("Go to Board");
    r.stdin.write("Pull"); // filter
    await tick();
    expect(r.lastFrame()).toContain("Go to Pull Requests");
    expect(r.lastFrame()).not.toContain("Go to Board");
    r.stdin.write("\r"); // run -> switches to PRs
    await tick();
    expect(r.lastFrame()).toContain("Created");
  });

  it("updates Daily Notes from a staged nightly log with u", async () => {
    const tmp = tmpWorkspace();
    fs.rmSync(join(tmp, "tasks"), { recursive: true });
    const stage = fs.mkdtempSync(join(tmpdir(), "sapphire-stage-test-"));
    const oldStageDir = process.env.SAPPHIRE_DAILY_LOG_DIR;
    process.env.SAPPHIRE_DAILY_LOG_DIR = stage;
    cleanups.push(() => {
      if (oldStageDir === undefined) delete process.env.SAPPHIRE_DAILY_LOG_DIR;
      else process.env.SAPPHIRE_DAILY_LOG_DIR = oldStageDir;
      fs.rmSync(stage, { recursive: true, force: true });
    });
    fs.writeFileSync(
      join(stage, "daily-log-2026-09-02.md"),
      "Wednesday 9/2/26\n8-430\n- Finished the importer\n",
    );
    setWorkspaceRoot(tmp);

    const r = render(<App ws={tmp} suspendAndEdit={async () => {}} />);
    cleanups.push(r.unmount);
    r.stdin.write("u");
    await tick();

    const daily = fs.readFileSync(`${tmp}/notes/Daily Notes.md`, "utf8");
    expect(daily).toContain("Wednesday 9/2/26");
    expect(daily).toContain("- Finished the importer");
    expect(r.lastFrame()).toContain("daily notes updated:");
    expect(r.lastFrame()).toContain("9/2/26");
    setWorkspaceRoot(WS);
  });

  it("typing in a new note title does not fire global shortcuts (t/theme, etc.)", async () => {
    const r = render(<App ws={WS} suspendAndEdit={async () => {}} />);
    cleanups.push(r.unmount);
    r.stdin.write("4"); // Notes
    await tick();
    r.stdin.write("n"); // open the new-note input
    await tick();
    expect(r.lastFrame()).toContain("new note:");
    r.stdin.write("test note"); // contains 't' which used to cycle the theme
    await tick();
    const f = r.lastFrame() ?? "";
    expect(f).toContain("test note"); // typed literally into the box
    expect(f).not.toContain("theme:"); // 't' did NOT trigger the theme toast
    setWorkspaceRoot(WS);
  });
});
