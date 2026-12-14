// The page an app runs in. Apps load in an iframe sandboxed without allow-same-origin, so they get an opaque origin
// and can't reach Igloo's cookies, storage or API. The CSP below decides what else they may load or contact:
// nothing, unless a vendor's resource declares domains (MCP Apps _meta.ui.csp). No browser code here, so tests run it.

export interface AppCsp { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[]; baseUriDomains?: string[] }

/** Only plain https origins (or a wildcard subdomain of one): anything else in a declared list is dropped. */
const origins = (list: unknown): string[] => (Array.isArray(list) ? list : [])
  .filter((d): d is string => typeof d === 'string' && /^https:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(d.trim().replace(/\/$/, '')))
  .map((d) => d.trim().replace(/\/$/, ''));

/** `extraScripts`: origins every app may load scripts and styles from (Igloo's UI kit for generated apps). */
export function appCsp(csp: AppCsp | undefined, extraScripts: string[] = []): string {
  const res = [...origins(csp?.resourceDomains), ...extraScripts];
  const connect = origins(csp?.connectDomains);
  const frames = origins(csp?.frameDomains);
  const base = origins(csp?.baseUriDomains);
  const list = (xs: string[], fallback: string) => (xs.length ? xs.join(' ') : fallback);
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${list(res, '')}`.trim(),
    `style-src 'unsafe-inline' ${list(res, '')}`.trim(),
    `img-src data: blob: ${list(res, '')}`.trim(),
    `font-src data: ${list(res, '')}`.trim(),
    `media-src data: blob: ${list(res, '')}`.trim(),
    `connect-src ${list(connect, "'none'")}`,
    `frame-src ${list(frames, "'none'")}`,
    `base-uri ${list(base, "'none'")}`,
    "form-action 'none'",
  ].join('; ');
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** The CSP goes first in <head>, before anything the app wrote, so it governs every load. */
export function appDocument(html: string, csp: AppCsp | undefined, extraScripts: string[] = []): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${escAttr(appCsp(csp, extraScripts))}">`;
  const doc = /<!doctype/i.test(html.slice(0, 200)) ? html : `<!doctype html>${html}`;
  if (/<head[^>]*>/i.test(doc)) return doc.replace(/<head[^>]*>/i, (h) => `${h}${meta}`);
  if (/<html[^>]*>/i.test(doc)) return doc.replace(/<html[^>]*>/i, (h) => `${h}<head>${meta}</head>`);
  return doc.replace(/<!doctype[^>]*>/i, (d) => `${d}<head>${meta}</head>`);
}

/** The iframe's sandbox: scripts and forms, never same-origin, top navigation or popups (links go through the host). */
export const APP_SANDBOX = 'allow-scripts allow-forms';
