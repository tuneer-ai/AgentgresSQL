/**
 * "A new version of Pingu is available": shown when this Studio ships a newer version of a template that is
 * installed (its fingerprint differs from the last import's, or the import predates recorded versions). Update
 * imports it again on the model the agent uses now; Later hides it until the next version.
 */
import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { api } from './api';
import { Btn, useAction, useQuery } from './ui';
import { MASCOT_NAME } from './mascot';

/** Fired after an update, for pages that show versions (Templates). */
export const UPDATED = 'agentgres:templates-updated';

type Update = { file: string; name: string; agent: string; model: string; released: string | null; installed_released: string | null; fingerprint: string };

const later = {
  key: (u: Update) => `agentgres.update.later.${u.file}`,
  get(u: Update) { try { return localStorage.getItem(this.key(u)) === u.fingerprint; } catch { return false; } },
  set(u: Update) { try { localStorage.setItem(this.key(u), u.fingerprint); } catch { /* not kept: shown again next visit */ } },
};

/** The template's name for people: Pingu for the super agent, else the bundle's name without its "(…)". */
export const templateLabel = (u: { agent: string; name: string }) => (u.agent === 'super_agent' ? MASCOT_NAME : u.name.replace(/\s*\(.*\)\s*$/, ''));
const day = (d: string | null) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null);

export function UpdateBanner() {
  const q = useQuery<Update[]>('template_updates', {});
  const [hidden, setHidden] = useState<string[]>([]);
  const [done, setDone] = useState<string>();
  const { busy, run } = useAction();
  const u = (q.data ?? []).find((x) => !hidden.includes(x.file) && !later.get(x));
  if (done) return <div className="update-banner ok" role="status"><Sparkles size={16} /><span><b>{done}</b> is up to date. New conversations use the new version.</span>
    <Btn sm onClick={() => setDone(undefined)}>OK</Btn></div>;
  if (!u) return null;
  const label = templateLabel(u);
  const update = async () => {
    const r = await run(() => api.a('update_template', { file: u.file }), `${label} updated`);
    if (r) { setDone(label); void q.reload(); window.dispatchEvent(new Event(UPDATED)); }
  };
  return <div className="update-banner" role="status">
    <Sparkles size={16} />
    <span><b>A new version of {label} is available</b>{u.released ? <span className="muted"> · released {day(u.released)}</span> : null}
      {u.installed_released ? <span className="muted"> (you have {day(u.installed_released)})</span> : null}</span>
    <span className="spacer" />
    <Btn sm onClick={() => { later.set(u); setHidden((h) => [...h, u.file]); }}>Later</Btn>
    <Btn sm kind="primary" disabled={busy} onClick={() => void update()}>{busy ? 'Updating…' : `Update ${label}`}</Btn>
  </div>;
}
