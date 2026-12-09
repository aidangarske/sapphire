import { Box, Text } from "ink";
import { Button, usePointer } from "../mouse.tsx";
import { useTheme } from "../useTheme.tsx";
export const TABS = [
  { id: "prs", key: "1", label: "PRs", command: "Go to Pull Requests" },
  { id: "watcher", key: "2", label: "Watcher", command: "Go to Watcher station" },
  { id: "top", key: "3", label: "Top", command: "Go to Top (Codex and Claude sessions)" },
  { id: "notes", key: "4", label: "Notes", command: "Go to Notes" },
] as const;
export type View = (typeof TABS)[number]["id"];

export function TabBar({ view, workspace, themeName, onView, onCommands, onHelp, onTheme, width = 100 }: {
  view: View; workspace: string; themeName: string; width?: number; onView?: (v: View) => void;
  onCommands?: () => void; onHelp?: () => void; onTheme?: () => void;
}) {
  const c = useTheme(), mouse = usePointer();
  return <Box justifyContent="space-between" paddingX={1} height={1} overflow="hidden">
    <Box flexShrink={0}>
      <Button onClick={onCommands} color={c.accent} bold>{width >= 76 ? "◈ Sapphire  " : "◈ "}</Button>
      {TABS.map(t => <Button key={t.id} onClick={() => onView?.(t.id)}
        color={t.id === view ? c.bg0 : c.muted} backgroundColor={t.id === view ? c.accent : undefined} bold={t.id === view}>
        {" "}{t.key} {t.label}{" "}
      </Button>)}
      <Button onClick={() => mouse?.navigate("back")} color={c.accentHi}>{" ‹ "}</Button>
      <Button onClick={() => mouse?.navigate("forward")} color={c.accentHi}>{" › "}</Button>
      <Button onClick={onHelp} color={c.muted}>{" ? "}</Button>
    </Box>
    {width >= 66 && <Button onClick={onTheme} color={c.muted}>{themeName}</Button>}
    {width >= 90 && <Text color={c.muted} wrap="truncate">{workspace.replace(process.env.HOME ?? "~~~", "~")}</Text>}
  </Box>;
}
