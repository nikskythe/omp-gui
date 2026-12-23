import { useCallback, useState } from 'react';

/** Mount the owner with a key equal to the scope. Never write on mount or after switching sessions. */
export function useSaved<T>(key: string, fallback: T, storage: 'localStorage' | 'sessionStorage' = 'localStorage') {
  const name = 'relay.workbench.v1.' + key;
  const [value, setValue] = useState<T>(() => {
    try { return JSON.parse(window[storage].getItem(name) ?? 'null') ?? fallback; } catch { return fallback; }
  });
  const [volatile, setVolatile] = useState(false);
  const save = useCallback((next: T) => {
    setValue(next);
    try { window[storage].setItem(name, JSON.stringify(next)); setVolatile(false); return true; }
    catch { setVolatile(true); return false; }
  }, [name, storage]);
  return [value, save, volatile] as const;
}
