/** Talks to `agentsql studio`: named reads (/api/q), named actions (/api/a), SQL, and live thread events (/v1). */
const KEY = 'agentsql.studio.token';
const store = { get: () => { try { return localStorage.getItem(KEY); } catch { return null; } }, set: (v: string | null) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch { /* storage unavailable */ } } };

let token: string | null = (() => {
  if (typeof location === 'undefined') return null;   // rendered on the server (tests render Studio's Markdown there)
  const fromUrl = new URLSearchParams(location.search).get('token');
  if (fromUrl) { store.set(fromUrl); history.replaceState(null, '', location.pathname + location.hash); return fromUrl; }
  return store.get();
})();
export const auth = { get: () => token, set: (t: string | null) => { token = t; store.set(t); } };

export class ApiError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error ?? res.statusText, res.status, data.code);
  return data as T;
}

export const api = {
  info: () => call<any>('GET', '/api/info'),
  q: <T = any>(name: string, args: Record<string, unknown> = {}) => {
    const qs = new URLSearchParams(Object.entries(args).filter(([, v]) => v !== undefined && v !== '' && v !== null).map(([k, v]) => [k, String(v)]));
    return call<T>('GET', `/api/q/${name}${qs.size ? `?${qs}` : ''}`);
  },
  a: <T = any>(name: string, body: Record<string, unknown> = {}) => call<T>('POST', `/api/a/${name}`, body),
  sql: (sql: string) => call<{ rows: any[]; ms: number; native: boolean }>('POST', '/api/sql', { sql }),
  /** A workspace file's bytes (whole, or streamed in ranges by a <video>): usable as a link or a src. */
  fileUrl: (workspace: string, path: string) => `/api/file?${new URLSearchParams({ workspace, path, ...(token ? { token } : {}) })}`,
  /** Attach a file to a conversation: its raw bytes, no base64. */
  upload: async (thread_id: string, file: File) => {
    const res = await fetch(`/api/upload?${new URLSearchParams({ thread_id, name: file.name })}`, { method: 'POST', body: file,
      headers: { 'content-type': file.type || 'application/octet-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error ?? res.statusText, res.status, data.code);
    return data as { path: string; bytes: number; text_path?: string };
  },
  events: (threadId: string, after = 0) => new EventSource(`/v1/threads/${threadId}/events?after=${after}${token ? `&token=${encodeURIComponent(token)}` : ''}`),
};
