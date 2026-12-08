import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import { Box, Text, useInput, type DOMElement, type Key } from "ink";

type Click = { x: number; y: number; double: boolean };
type Hit = { click?: (at: Click) => void; scroll?: (delta: number) => void };
type Binding = (input: string, key: Key) => void;
type Navigation = { leave?: () => void; back?: () => void; forward?: () => void };
const report = /^\[<(\d+);(\d+);(\d+)([Mm])$/;

function localPoint(node: DOMElement, x: number, y: number) {
  const chain: DOMElement[] = [];
  for (let el: DOMElement | undefined = node; el; el = el.parentNode) chain.push(el);
  for (const el of chain.reverse()) {
    const layout = el.yogaNode;
    if (!layout) return;
    x -= layout.getComputedLeft();
    y -= layout.getComputedTop();
    if (x < 0 || y < 0 || x >= layout.getComputedWidth() || y >= layout.getComputedHeight()) return;
  }
  return { x, y, depth: chain.length };
}

function controller() {
  const targets = new Map<DOMElement, Hit>();
  const bindings = new Set<Binding>();
  const navigation = new Map<Navigation, number>();
  let previous: { node: DOMElement; x: number; y: number; time: number } | undefined;
  const navigate = (dir: keyof Navigation) => {
    const entry = [...navigation].filter(([n]) => n[dir]).sort((a,b) => b[1] - a[1])[0];
    entry?.[0][dir]?.();
  };
  return {
    targets, bindings, navigation, navigate,
    shortcut(code: string) {
      const special: Record<string,keyof Omit<Key, "eventType">> = { "↑":"upArrow", "↓":"downArrow", "←":"leftArrow", "→":"rightArrow", "Enter":"return", "Esc":"escape", "Tab":"tab" };
      const key: Key = {upArrow:false, downArrow:false, leftArrow:false, rightArrow:false,
        pageUp:false, pageDown:false, home:false, end:false, return:false, escape:false,
        ctrl:false, shift:code.length === 1 && /[A-Z]/.test(code), tab:false, backspace:false,
        delete:false, meta:false, super:false, hyper:false, capsLock:false, numLock:false};
      if (special[code]) key[special[code]] = true;
      for (const handle of [...bindings]) handle(special[code] ? "" : code, key);
    },
    pointer(input: string) {
      const match = report.exec(input);
      if (!match || match[4] === "m") return;
      const button = Number(match[1]), x = Number(match[2]) - 1, y = Number(match[3]) - 1;
      if (button === 128 || button === 129) { previous = undefined; navigate(button === 128 ? "back" : "forward"); return; }
      const wheel = button === 64 || button === 65;
      if (!wheel && button !== 0) return;
      let best: {node: DOMElement; target: Hit; x: number; y: number; depth: number} | undefined;
      for (const [node,target] of targets) {
        if (!(wheel ? target.scroll : target.click)) continue;
        const p = localPoint(node, x, y);
        if (p && (!best || p.depth >= best.depth)) best = { ...p, node, target };
      }
      if (!best) { previous = undefined; return; }
      if (wheel) { previous = undefined; best.target.scroll?.(button === 64 ? -3 : 3); return; }
      const time = Date.now();
      const double = previous?.node === best.node && previous.x === x && previous.y === y && time - previous.time < 500;
      previous = double ? undefined : {node: best.node, x, y, time};
      best.target.click?.({x: best.x, y: best.y, double});
    },
  };
}

const Mouse = createContext<ReturnType<typeof controller> | null>(null);
export const usePointer = () => useContext(Mouse);
export function MouseProvider({ children }: {children: ReactNode}) {
  const mouse = useMemo(controller, []);
  useInput((input) => mouse.pointer(input));
  return <Mouse.Provider value={mouse}>{children}</Mouse.Provider>;
}

// Ink reassembles fragmented terminal reports and strips their leading Escape.
// Filter them before they can become editor text or ordinary keyboard shortcuts.
export function useBindings(handle: Binding, options: {isActive?: boolean} = {}) {
  const mouse = useContext(Mouse);
  const latest = useRef(handle);
  latest.current = handle;
  const active = options.isActive !== false;
  useInput((input, key) => { if (!report.test(input)) handle(input, key); }, options);
  useLayoutEffect(() => {
    if (!active || !mouse) return;
    const binding: Binding = (input, key) => latest.current(input, key);
    mouse.bindings.add(binding);
    return () => { mouse.bindings.delete(binding); };
  }, [active, mouse]);
}

export function useMouseNavigation(nav: Navigation, priority: number, active = true) {
  const mouse = useContext(Mouse);
  const latest = useRef(nav);
  latest.current = nav;
  const back = !!nav.back, forward = !!nav.forward, leave = !!nav.leave;
  useLayoutEffect(() => {
    if (!mouse || !active) return;
    const entry = { leave: leave ? () => latest.current.leave?.() : undefined, back: back ? () => latest.current.back?.() : undefined,
      forward: forward ? () => latest.current.forward?.() : undefined };
    mouse.navigation.set(entry, priority);
    return () => { mouse.navigation.delete(entry); };
  }, [mouse, active, priority, back, forward, leave]);
}

export function MouseBox({ onClick, onScroll, ...props }: ComponentProps<typeof Box> & {onClick?: Hit["click"]; onScroll?: Hit["scroll"]}) {
  const mouse = useContext(Mouse);
  const hit = useRef<Hit>({});
  hit.current.click = onClick;
  hit.current.scroll = onScroll;
  const ref = useCallback((node: DOMElement | null) => {
    if (!node || !mouse) return;
    mouse.targets.set(node, hit.current);
    return () => { mouse.targets.delete(node); };
  }, [mouse]);
  return <Box {...props} ref={ref} />;
}

export function Button({ children, onClick, shortcut, ...props }: ComponentProps<typeof Text> & {
  onClick?: () => void; shortcut?: string;
}) {
  const mouse = useContext(Mouse);
  const action = onClick ?? (shortcut ? () => mouse?.shortcut(shortcut) : undefined);
  return <MouseBox onClick={action} flexShrink={0}><Text {...props}>{children}</Text></MouseBox>;
}
