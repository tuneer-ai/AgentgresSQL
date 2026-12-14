// Igloo's look, in the MCP Apps standard variables (hostContext.styles), so an app (ours or a vendor's that follows the
// standard) matches the console around it. Read from Igloo's own tokens, so a change to the theme reaches apps too.
import type { McpUiHostStyles } from '@modelcontextprotocol/ext-apps/app-bridge';

// standard variable ← Igloo token. An app sits on a panel, so that is its primary background.
const MAP: Record<string, string> = {
  '--color-background-primary': '--panel', '--color-background-secondary': '--panel-2', '--color-background-tertiary': '--raise',
  '--color-background-ghost': '--hover', '--color-background-inverse': '--text',
  '--color-background-info': '--info-bg', '--color-background-success': '--good-bg', '--color-background-warning': '--warn-bg', '--color-background-danger': '--bad-bg',
  '--color-text-primary': '--text', '--color-text-secondary': '--text-2', '--color-text-tertiary': '--muted', '--color-text-ghost': '--faint', '--color-text-inverse': '--panel',
  '--color-text-info': '--info', '--color-text-success': '--good', '--color-text-warning': '--warn', '--color-text-danger': '--bad',
  '--color-border-primary': '--border', '--color-border-secondary': '--border-2', '--color-border-info': '--info-line', '--color-border-success': '--good-line',
  '--color-border-warning': '--warn-line', '--color-border-danger': '--bad-line',
  '--color-ring-primary': '--accent', '--color-ring-secondary': '--accent-ring',
  '--font-sans': '--sans', '--font-mono': '--mono',
  '--border-radius-sm': '--r-sm', '--border-radius-md': '--r',
  '--shadow-sm': '--shadow-sm', '--shadow-md': '--shadow-md', '--shadow-lg': '--shadow-lg',
};
// not in the standard (whose schema refuses other keys in styles), so sent beside it: Igloo's kit uses them so its
// buttons, tints and headings match; other apps ignore them
const EXTRA: Record<string, string> = {
  '--igloo-accent-strong': '--accent-strong', '--igloo-accent-hover': '--accent-hover', '--igloo-accent-bg': '--accent-bg', '--igloo-serif': '--serif',
};
type Read = (token: string) => string;
const fromDocument: Read = (t) => getComputedStyle(document.documentElement).getPropertyValue(t);

function pick(map: Record<string, string>, read: Read): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, token] of Object.entries(map)) {
    const v = read(token).trim();
    if (v) out[name] = v;
  }
  return out;
}

/** Igloo's current theme for an app's host context: the standard styles, and Igloo's own extras under 'igloo/variables'. */
export function iglooTheme(read: Read = fromDocument): { styles: McpUiHostStyles; 'igloo/variables': Record<string, string> } {
  return { styles: { variables: pick(MAP, read) as McpUiHostStyles['variables'] }, 'igloo/variables': pick(EXTRA, read) };
}
