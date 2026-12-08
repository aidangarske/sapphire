import { useBindings as useInput, Button, useMouseNavigation } from "../mouse.tsx";
import { useState } from "react";
import { Box, Text, usePaste } from "ink";
import { useTheme } from "../useTheme.tsx";
import { deletionKind, applyDeletion, isPrintable } from "../textedit.ts";
import { useInputLock } from "../inputLock.ts";

export function Prompt({
  label,
  initial = "",
  onSubmit,
  onCancel,
}: {
  label: string;
  initial?: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const c = useTheme();
  const [value, setValue] = useState(initial);
  useInputLock();
  useMouseNavigation({back:onCancel, leave:onCancel, forward:() => {}}, 10);

  usePaste((text) => { if (text && !/[\x00-\x1f\x7f]/.test(text)) setValue(v => v + text); });
  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.return) {
      onSubmit(value);
      return;
    }
    const del = deletionKind(input, key);
    if (del) {
      setValue((v) => applyDeletion(v, del));
      return;
    }
    if (isPrintable(input, key)) setValue((v) => v + input);
  });

  return (
    <Box>
      <Text color={c.accent}>{label} </Text>
      <Text color={c.text}>{value}</Text>
      <Text color={c.accent}>▏ </Text>
      <Button color={c.accentHi} onClick={() => onSubmit(value)}>[OK] </Button><Button color={c.muted} onClick={onCancel}>[Cancel]</Button>
    </Box>
  );
}
