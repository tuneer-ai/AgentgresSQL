import { useEffect, useRef } from 'react';

/** Calls `onEscape` when Escape is pressed anywhere on the page, while `active`. */
export function useEscape(onEscape: () => void, active = true): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const f = (e: KeyboardEvent) => { if (e.key === 'Escape') latest.current(); };
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, [active]);
}
