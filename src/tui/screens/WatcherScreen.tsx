import { useEffect } from "react";
import { Box, Text } from "ink";
import type { Pr } from "../../core/github/types.ts";
import { usePrWatcher } from "../components/PrWatcher.tsx";

export function WatcherScreen({ active, width, height, prs, initialKey, setHints, onBack }: {
  active: boolean; width: number; height: number; prs: Pr[]; initialKey: string;
  setHints: (h: string) => void; onBack: () => void;
}) {
  const watcher = usePrWatcher(active, initialKey, width, height, prs, "station", onBack);
  useEffect(() => { if (active) setHints(watcher.hints); }, [active, setHints, watcher.hints]);
  return <Box flexDirection="column" width={width} height={height}>
    {watcher.header}
    {watcher.overlay ?? <Text>Watcher station</Text>}
    {watcher.footer}
  </Box>;
}
