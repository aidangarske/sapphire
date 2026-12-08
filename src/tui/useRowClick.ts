import { useEffect, useRef } from "react";
import { useStdin, useStdout, type DOMElement } from "ink";
import { loadConfig } from "../platform/config.ts";

// Hit-test the actual list box so wrapping the tab bar or resizing the
// terminal cannot turn a click on one row into an action on another.
export function useRowClick(active: boolean, onRow: (row: number) => void) {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const box = useRef<DOMElement>(null);
  const handle = useRef(onRow);
  handle.current = onRow;
  useEffect(() => {
    if (!active || !stdin) return;
    const local = stdout.isTTY && !loadConfig().mouse;
    if (local) stdout.write("\x1b[?1000h\x1b[?1006h");
    const click = (chunk: Buffer | string) => {
      const node = box.current;
      if (!node?.yogaNode) return;
      const hit = /\x1b\[<0;(\d+);(\d+)M/.exec(chunk.toString());
      if (!hit) return;
      let x = Number(hit[1]) - 1, y = Number(hit[2]) - 1;
      for (let el: DOMElement | undefined = node; el; el = el.parentNode) {
        x -= el.yogaNode?.getComputedLeft() ?? 0;
        y -= el.yogaNode?.getComputedTop() ?? 0;
      }
      if (x >= 0 && x < node.yogaNode.getComputedWidth() && y >= 0 && y < node.yogaNode.getComputedHeight()) handle.current(y);
    };
    stdin.on("data", click);
    return () => {
      stdin.off("data", click);
      if (local) stdout.write("\x1b[?1006l\x1b[?1000l");
    };
  }, [active, stdin, stdout]);
  return box;
}
