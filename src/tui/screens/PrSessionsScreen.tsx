import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { PrConversation } from "../../services/prSessions.ts";
import { Button, MouseBox, useBindings, useMouseNavigation } from "../mouse.tsx";
import { useTheme } from "../useTheme.tsx";
import { useListWindow } from "../useListWindow.ts";

export function PrSessionsScreen({pr, matches, height, onPick, onBack, setHints}: {
  pr: string; matches: PrConversation[]; height: number; onPick: (match: PrConversation) => void;
  onBack: () => void; setHints: (s: string) => void;
}) {
  const c = useTheme();
  const [selected, setSelected] = useState("");
  const index = Math.max(0, matches.findIndex(m => m.session.id === selected));
  const room = Math.max(1, height - 4);
  const {start, scroll} = useListWindow(matches.length, index, room);
  const move = (n: number) => setSelected(matches[Math.max(0, Math.min(matches.length - 1, index + n))]?.session.id || "");
  const pick = () => { if (matches[index]) onPick(matches[index]); };
  useEffect(() => { setHints("prSessions"); }, [setHints]);
  useMouseNavigation({forward: pick}, 1);
  useBindings((input,key) => {
    if (key.escape || key.leftArrow) onBack();
    else if (key.return || key.rightArrow) pick();
    else if (key.downArrow || input === "j") move(1);
    else if (key.upArrow || input === "k") move(-1);
  });
  return <Box flexDirection="column" flexGrow={1} height={height}>
    <Text color={c.accentHi} bold>Conversations · {pr}</Text>
    <MouseBox flexGrow={1} flexDirection="column" borderStyle="round" borderColor={c.border} paddingX={1}
      onScroll={n => {scroll(n); move(n);}}>
      {matches.slice(start, start + room).map((m,i) => <Button key={m.session.provider + m.session.id}
        color={c.text} backgroundColor={i + start === index ? c.bg3 : undefined} onClick={() => onPick(m)} wrap="truncate">
        {i + start === index ? "› " : "  "}{m.session.provider} {m.session.id.slice(0,8)} · {m.live ? "live" : "saved"} · {m.evidence} · {m.session.name}
      </Button>)}
      {!matches.length && <Text color={c.muted}>No matching local conversation.</Text>}
    </MouseBox>
  </Box>;
}
