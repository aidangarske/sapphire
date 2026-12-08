import { describe, expect, it } from "bun:test";
import { parseBoard, tasksIn } from "./board.ts";
import { dailyBoardFromLegacy, nextDailyBoard } from "../services/dailyBoard.ts";

const titles = (board: ReturnType<typeof parseBoard>, column: string) =>
  tasksIn(board.columns.find((item) => item.key === column)!).map((task) => task.title);

describe("daily board lifecycle", () => {
  it("migrates manual work but drops the old automatic PR queue and completed cards", () => {
    const old = parseBoard(`## Todo
- [ ] Manual task
- [ ] PR school: coursework
  - pr: https://github.com/example/widget/pull/1
## Done
- [x] Old completed task
## Want To Do
- [ ] Future task
`);
    const board = dailyBoardFromLegacy(old);
    expect(board.columns.map((column) => column.key)).toEqual([
      "Today",
      "In Progress",
      "GitHub Activity",
      "Done",
      "Backlog",
    ]);
    expect(titles(board, "Backlog")).toEqual(["Manual task", "Future task"]);
  });

  it("starts a new day with unfinished work in Backlog and clears the daily log", () => {
    const current = parseBoard(`## Today
- [ ] Keep me
- [x] Finished
## In Progress
- [ ] Also keep me
## GitHub Activity
- [ ] Merged wolfssl PR 1: Fix
  - pr: https://github.com/wolfSSL/wolfssl/pull/1
## Done
- [x] Done task
## Backlog
- [ ] Existing backlog
`);
    const next = nextDailyBoard(current);
    expect(titles(next, "Backlog")).toEqual(["Keep me", "Also keep me", "Existing backlog"]);
    expect(titles(next, "GitHub Activity")).toEqual([]);
    expect(titles(next, "Done")).toEqual([]);
  });
});
