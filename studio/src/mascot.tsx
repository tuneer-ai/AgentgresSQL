import { useEffect, useState } from 'react';

/** The chat's mascot: an animated WebP with a transparent background for each state, in studio/public/mascot/
 *  (idle.webp, thinking.webp, working.webp, done.webp: done plays once and holds its last frame, the others loop),
 *  and a still of each (<state>-still.webp). To change the mascot, replace those files and the name below. */
export type MascotState = 'idle' | 'thinking' | 'working' | 'done';
export const MASCOT_NAME = 'Pingu';
const LABEL: Record<MascotState, string> = { idle: MASCOT_NAME, thinking: `${MASCOT_NAME} is thinking`, working: `${MASCOT_NAME} is working`, done: `${MASCOT_NAME} is done` };
const url = (f: string) => `${import.meta.env.BASE_URL}mascot/${f}`;

function useReducedMotion() {
  const q = typeof window !== 'undefined' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const [r, setR] = useState(!!q?.matches);
  useEffect(() => { if (!q) return; const f = () => setR(q.matches); q.addEventListener('change', f); return () => q.removeEventListener('change', f); }, []);
  return r;
}

/** Each state animates (done once, the others in a loop); `animate` false, or reduced motion, shows a still. */
export function Mascot({ state, size = 32, animate = true }: { state: MascotState; size?: number; animate?: boolean }) {
  const reduced = useReducedMotion();
  const style = { width: size, height: size, borderRadius: Math.round(size * 0.3) };
  return <span className={`mascot ${state}`} style={style} title={LABEL[state]} role="img" aria-label={LABEL[state]}>
    <img key={state} src={url(animate && !reduced ? `${state}.webp` : `${state}-still.webp`)} alt="" decoding="async" />
  </span>;
}
