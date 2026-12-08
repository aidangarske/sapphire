import { useCallback, useEffect, useRef, useState } from "react";

export function usePoll<T>(load: () => Promise<T>, active: boolean, interval: number, revision: number, trackProgress = false) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const tickRef = useRef<() => void>(undefined);
  const refresh = useCallback(() => tickRef.current?.(), []);
  useEffect(() => {
    if (!active) return;
    let closed = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      if (pending || closed) return;
      clearTimeout(timer);
      pending = true;
      if (trackProgress) setLoading(true);
      try {
        const result = await load();
        if (!closed) {
          setValue(result);
          setError("");
        }
      } catch (e) {
        if (!closed) setError(e instanceof Error ? e.message : String(e));
      } finally {
        pending = false;
        if (!closed) {
          if (trackProgress) setLoading(false);
          timer = setTimeout(tick, interval);
        }
      }
    }
    tickRef.current = tick;
    void tick();
    return () => {
      closed = true;
      tickRef.current = undefined;
      clearTimeout(timer);
    };
  }, [load, active, interval, revision, trackProgress]);
  return { value, error, setValue, refresh, loading: active && loading };
}
