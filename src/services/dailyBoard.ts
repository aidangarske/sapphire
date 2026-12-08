import { BOARD_TEMPLATE } from "../core/workspacePaths.ts";
import {
  addTask,
  parseBoard,
  tasksIn,
  type Board,
  type Task,
} from "../core/board.ts";

function addUnique(board: Board, column: string, task: Task, known: Set<string>): void {
  const key = `${task.title.trim().toLowerCase()}\n${task.pr ?? ""}`;
  if (known.has(key)) return;
  known.add(key);
  addTask(board, column, task.title, { pr: task.pr, due: task.due });
}

// One-time migration from the old persistent PR queue. Automated PR cards are
// intentionally dropped; unfinished manual work survives in Backlog.
export function dailyBoardFromLegacy(current: Board): Board {
  const next = parseBoard(BOARD_TEMPLATE);
  const known = new Set<string>();
  for (const column of current.columns) {
    for (const task of tasksIn(column)) {
      if (task.pr || task.checked) continue;
      addUnique(next, "Backlog", task, known);
    }
  }
  return next;
}

// Start a fresh board while carrying unfinished planned work into Backlog.
export function nextDailyBoard(current: Board): Board {
  const next = parseBoard(BOARD_TEMPLATE);
  const known = new Set<string>();
  for (const column of current.columns) {
    if (!["Today", "In Progress", "Backlog"].includes(column.key)) continue;
    for (const task of tasksIn(column)) {
      if (!task.checked) addUnique(next, "Backlog", task, known);
    }
  }
  return next;
}
