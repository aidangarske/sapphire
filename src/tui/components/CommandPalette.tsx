import { useBindings as useInput, MouseBox, Button, useMouseNavigation } from "../mouse.tsx";
import { useState } from "react";
import { Box, Text, usePaste } from "ink";
import { useTheme } from "../useTheme.tsx";
import { deletionKind, applyDeletion, isPrintable } from "../textedit.ts";
import { useInputLock } from "../inputLock.ts";

export interface Command {
  id: string;
  label: string;
  run: () => void;
}

export function CommandPalette({ commands, onClose, height = 30 }: { height?: number; commands: Command[]; onClose: () => void }) {
  const c = useTheme();
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  useInputLock();
  useMouseNavigation({back:onClose, leave:onClose}, 10);

  const q = query.toLowerCase();
  const filtered = commands.filter((cmd) => cmd.label.toLowerCase().includes(q));
  const clamped = Math.min(sel, Math.max(0, filtered.length - 1));

  const room = Math.max(1, height - 3);
  const start = Math.max(0, Math.min(clamped - Math.floor(room / 2), filtered.length - room));

  usePaste((text) => { if (text && !/[\x00-\x1f\x7f]/.test(text)) { setQuery(v => v + text); setSel(0); } });
  useInput((input, key) => {
    if (key.escape) {
      onClose();
      return;
    }
    if (key.return) {
      const cmd = filtered[clamped];
      onClose();
      cmd?.run();
      return;
    }
    if (key.upArrow) {
      setSel((s) => Math.max(0, s - 1));
      return;
    }
    if (key.downArrow) {
      setSel((s) => Math.min(filtered.length - 1, s + 1));
      return;
    }
    const del = deletionKind(input, key);
    if (del) {
      setQuery((v) => applyDeletion(v, del));
      setSel(0);
      return;
    }
    if (isPrintable(input, key)) {
      setQuery((v) => v + input);
      setSel(0);
    }
  });

  return (
    <MouseBox onScroll={d => setSel(Math.max(0, Math.min(filtered.length - 1, clamped + d)))} flexDirection="column" borderStyle="round" borderColor={c.accent} paddingX={1} width={60}>
      <Box>
        <Text color={c.accent}>: </Text>
        <Text color={c.text}>{query}</Text>
        <Text color={c.accent}>▏ </Text><Button color={c.muted} onClick={onClose}>[Close]</Button>
      </Box>
      {filtered.length === 0 ? (
        <Text color={c.muted}>no matching command</Text>
      ) : (
        filtered.slice(start, start + room).map((cmd, i) => {
          const on = i + start === clamped;
          return (
            <MouseBox key={cmd.id} onClick={() => { onClose(); cmd.run(); }}><Text color={on ? c.bg0 : c.text} backgroundColor={on ? c.accent : undefined}>
              {on ? "▸ " : "  "}
              {cmd.label}
            </Text></MouseBox>
          );
        })
      )}
    </MouseBox>
  );
}
