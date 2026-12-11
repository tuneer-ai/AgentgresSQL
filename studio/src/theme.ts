import { useEffect, useState } from 'react';

// Light, dark or follow the system, plus a background colour for each theme. Kept per browser.
export type ThemeChoice = 'light' | 'dark' | 'system';
export type Theme = 'light' | 'dark';

/** Background options per theme: the first is the default. `bg` and `side` are only for the swatches. */
export const BACKGROUNDS: Record<Theme, { id: string; label: string; bg: string; side: string }[]> = {
  dark: [
    { id: 'ink', label: 'Ink', bg: '#0f1116', side: '#171b23' },
    { id: 'graphite', label: 'Graphite', bg: '#09090b', side: '#111114' },
    { id: 'midnight', label: 'Midnight', bg: '#0a0e1a', side: '#172033' },
    { id: 'slate', label: 'Slate', bg: '#121418', side: '#20242b' },
    { id: 'aubergine', label: 'Plum', bg: '#110c17', side: '#221a2c' },
    { id: 'forest', label: 'Forest', bg: '#0b1210', side: '#17241f' },
  ],
  light: [
    { id: 'snow', label: 'Snow', bg: '#fbfbfc', side: '#f0f0f3' },
    { id: 'paper', label: 'Paper', bg: '#faf8f4', side: '#ece7dd' },
    { id: 'mist', label: 'Mist', bg: '#f6f8fb', side: '#e2e8f0' },
    { id: 'lilac', label: 'Lilac', bg: '#f9f8fd', side: '#e6e2f4' },
    { id: 'sage', label: 'Sage', bg: '#f6f8f5', side: '#e1e8de' },
  ],
};

const KEY = 'agentsql-studio-theme';
const BG_KEY = (t: Theme) => `agentsql-studio-bg-${t}`;
const media = () => window.matchMedia('(prefers-color-scheme: light)');
const get = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const put = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

export function readChoice(): ThemeChoice {
  const v = get(KEY);
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'dark';   // dark by default, like the docs
}
export const readBg = (t: Theme) => { const v = get(BG_KEY(t)); return BACKGROUNDS[t].some((b) => b.id === v) ? v! : BACKGROUNDS[t][0].id; };

export function applyTheme(choice: ThemeChoice = readChoice()): Theme {
  const theme: Theme = choice === 'system' ? (media().matches ? 'light' : 'dark') : choice;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.bg = readBg(theme);
  return theme;
}

export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(readChoice);
  const [theme, setTheme] = useState<Theme>(() => applyTheme(choice));
  const [bg, setBgState] = useState(() => readBg(theme));
  useEffect(() => {
    const t = applyTheme(choice); setTheme(t); setBgState(readBg(t));
    put(KEY, choice);
    if (choice !== 'system') return;
    const m = media(); const f = () => { const t2 = applyTheme('system'); setTheme(t2); setBgState(readBg(t2)); };
    m.addEventListener('change', f); return () => m.removeEventListener('change', f);
  }, [choice]);
  const setBg = (id: string) => { put(BG_KEY(theme), id); setBgState(id); document.documentElement.dataset.bg = id; };
  return { choice, theme, bg, set: setChoice, setBg };
}
