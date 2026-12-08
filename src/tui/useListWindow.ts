import { useState } from "react";

// Keep visible rows in place when selection changes so a second click lands
// on the same item. The wheel advances the viewport as well as the selection.
export function useListWindow(length: number, selected: number, room: number) {
  const [first, setFirst] = useState(0);
  const last = Math.max(0, length - room);
  const start = Math.max(0, Math.min(last, selected, Math.max(first, selected - room + 1)));
  if (start !== first) setFirst(start);
  const scroll = (delta: number) => setFirst(Math.min(last, Math.max(0, start + delta)));
  return { start, scroll };
}
