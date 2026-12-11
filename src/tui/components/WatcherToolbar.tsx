import type { ReactNode } from "react";
import { Box, Text } from "ink";
import { useTheme } from "../useTheme.tsx";

export function WatcherToolbar({title, children}: {title: string; children: ReactNode}) {
  const c = useTheme();
  return <Box flexWrap="wrap" justifyContent="flex-end" flexShrink={0}>
    <Box flexGrow={1} flexShrink={0} maxWidth="100%">
      <Text bold color={c.accentHi} wrap="truncate">{title}</Text>
    </Box>
    <Box flexShrink={0} maxWidth="100%" flexWrap="wrap" justifyContent="flex-end">{children}</Box>
  </Box>;
}
