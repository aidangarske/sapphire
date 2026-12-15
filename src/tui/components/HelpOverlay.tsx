import { useState } from "react";
import { wrapSegments } from "../editor.ts";
import { Button, MouseBox, useBindings } from "../mouse.tsx";
import { Box, Text } from "ink";
import { useTheme } from "../useTheme.tsx";

import { TABS } from "./TabBar.tsx";

const SECTIONS: [string, string[]][] = [
  ["Mouse", ["Click a tab, filter or footer action", "Click selects a PR or note", "Double-click opens it", "Wheel scrolls the list under the pointer", "Use ‹ / › to go back and forward"]],
  ["Global", [TABS.map(t => `${t.key} ${t.label}`).join(" · "), "Tab    cycle views", "u      update Daily Notes", "t      cycle theme", "?      this help", "q      quit"]],
  ["Notes", ["j / k      switch note", "e or ⏎     edit (Daily Notes opens externally)", "Cmd-click  Daily Notes path opens in Zed", "E          edit in $EDITOR", "n new · r rename · d delete", "/          search (name + text)"]],
  ["Editor", ["type to edit · ↑↓←→ move", "Ctrl+S     save", "Esc        save & close", "Ctrl+Q     discard changes", "Ctrl+A/E   line start / end", "Ctrl+W     delete word"]],
  ["Top", ["↑↓ choose a live Codex or Claude session", "→ / Enter  session overview", "→ / Enter  open selected PR", "← / Esc  back · r refresh"]],
  ["PRs", ["↑↓ select · click or Enter on a repo to expand/collapse", "←→ filter by category", "a/s/d/f/g  created · attention · review · assigned · ready", "h open comments · Enter reads feedback · o opens the GitHub thread", "Enter opens PR in browser · o opens its conversation in Top", "w watch/unwatch selected PR · l retry limit", "i CI report · c copy reviewer feedback", "v open Watcher tab · r refresh", "← / Esc  return to session after a jump"]],
  ["Watcher", ["c copy CI details for your AI", "s inspect CI agent sessions", "b switch Codex / Claude", "↑↓ select a PR for its CI summary", "Enter full report · o open PR on GitHub · a watchlist/activity", "w remove PR · p pause/resume · l retry limit", "Esc PRs · r refresh"]],
];

export function HelpOverlay({onClose, height = 30, width = 100}: {onClose?: () => void; height?: number; width?: number} = {}) {
  const c = useTheme();
  const [offset, setOffset] = useState(0);
  const sections = SECTIONS.flatMap(([label, entries]) => [label, ...entries.map(e => "  " + e), ""]);
  const wrapped = wrapSegments(sections, Math.max(10, width - 6));
  const room = Math.max(1, height - 4);
  const max = Math.max(0, wrapped.length - room), start = Math.min(offset, max);
  const scroll = (n: number) => setOffset(o => Math.min(max, Math.max(0, o + n)));
  useBindings((_, k) => { if (k.downArrow) scroll(1); else if (k.upArrow) scroll(-1); });
  return <MouseBox onScroll={scroll} flexDirection="column" width={width} height={height} borderStyle="round" borderColor={c.accent} paddingX={1}>
    <Text color={c.accent} bold>Sapphire — keybindings and mouse</Text>
    {wrapped.slice(start, start + room).map(({row,start:s,end},i) => <Text key={i} wrap="truncate">{sections[row].slice(s,end) || " "}</Text>)}
    <Box><Button onClick={() => scroll(-room)}> [Up] </Button><Button onClick={() => scroll(room)}> [Down] </Button>
      <Button onClick={onClose} color={c.muted}> [Close help] </Button></Box>
  </MouseBox>;
}
