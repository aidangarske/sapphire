import { Box, Text } from "ink";
import { Button } from "../mouse.tsx";
import { useTheme } from "../useTheme.tsx";

const menus: Record<string, [string,string][]> = {
  notes: [["Enter","Open"],["n","New"],["/","Search"],["r","Rename"],["d","Delete"],["E","Editor"],["u","Update log"]],
  prSessions: [["Esc","Back"],["Enter","Open session"],["↑","Up"],["↓","Down"]],
  prGroup: [["Enter","Toggle repo"],["v","Watcher"],["r","Refresh"]],
  prComments: [["e","Comments"],["Enter","Browser"],["o","Session"],["i","Report"],["w","Watch/unwatch"],["c","Copy review"],["v","Watcher"],["r","Refresh"]],
  openComments: [["Esc","Back to PRs"],["Enter","Read comment"],["o","GitHub thread"],["↑","Up"],["↓","Down"],["r","Refresh"]],
  commentThread: [["Esc","Back"],["o","GitHub thread"],["↑","Up"],["↓","Down"],["r","Refresh"]],
  prs: [["Enter","Browser"],["o","Session"],["i","Report"],["w","Watch/unwatch"],["c","Copy review"],["l","Limit"],["v","Watcher"],["r","Refresh"]],
  sessionPrs: [["Esc","Back"],["o","Session"],["Enter","Browser"],["i","Report"],["w","Watch/unwatch"],["c","Copy review"],["v","Watcher"],["r","Refresh"]],
  top: [["Enter","Overview"],["r","Refresh"]],
  session: [["Esc","Back"],["y","Copy resume"],["Enter","Open PR"],["r","Refresh"]],
  workers: [["Esc","Back"],["Enter","Open session"],["↑","Up"],["↓","Down"],["c","Copy CI"]],
  watcher: [["Enter","Details"],["o","Open PR"],["s","Agent sessions"],["a","List/activity"],["w","Unwatch"],["l","Limit"],["p","Pause/resume"],["c","Copy CI"],["r","Refresh"]],
  report: [["Esc","Back"],["↑","Up"],["↓","Down"],["c","Copy CI"]],
  palette: [["Esc","Close"],["↑","Up"],["↓","Down"],["Enter","Run"]],
  help: [["Esc","Close"]],
};

export function toolbarHeight(hints: string, width: number) {
  let used = 0, rows = 0;
  for (const [key, label] of menus[hints] || []) {
    const cells = (key === "Enter" ? 1 : key.length) + label.length + 3;
    if (!rows || used + cells > width - 2) { rows++; used = 0; }
    used += cells;
  }
  return rows;
}

export function StatusBar({ hints, toast }: {hints: string; toast?: string}) {
  const c = useTheme();
  const items = menus[hints] ?? [];
  return <Box flexDirection="column" paddingX={1}>
    <Text color={c.ok} wrap="truncate">{toast || " "}</Text>
    <Box flexWrap="wrap">{items.map(([key,label]) => <Button key={key} shortcut={key} color={c.muted}>
      {key === "Enter" ? "⏎" : key} {label}{"  "}
    </Button>)}</Box>
  </Box>;
}
