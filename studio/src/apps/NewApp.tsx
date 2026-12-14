// #/apps/new: pick connections and say what you want; Pingu makes it as an app (build-ui skill, define_app) in a new
// conversation, and the app appears there as it's made.
import { useState } from 'react';
import { ArrowUp, Plug, Sparkles } from 'lucide-react';
import { api } from '../api';
import { go, useAction, useQuery } from '../ui';
import { MASCOT_NAME } from '../mascot';

const PINGU = 'super_agent';
const IDEAS = [
  'A board of my open issues by state; drag a card to move it',
  'Revenue this month next to failed payments I can retry',
  'A triage inbox: newest first, assign and label in one click',
  'Pull requests waiting on me, oldest first, with their checks',
];

/** What Pingu is asked: the person's words, the connections to use, and the skill to follow. */
export function appRequest(text: string, connections: { name: string; title: string }[]): string {
  const over = connections.length ? ` Use ${connections.map((c) => `${c.title} (${c.name})`).join(' and ')}.` : '';
  const said = text.trim().replace(/([^.!?])$/, '$1.');
  return `Make me an app: ${said}${over} Load the build-ui skill and make it with define_app.`;
}

export function NewApp() {
  const conns = (useQuery<any>('connections').data?.connections ?? []).filter((c: any) => c.status === 'connected');
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  const { busy, run } = useAction();
  const toggle = (n: string) => setPicked((p) => (p.includes(n) ? p.filter((x) => x !== n) : [...p, n]));
  const make = async () => {
    if (!text.trim()) return;
    const chosen = conns.filter((c: any) => picked.includes(c.name));
    const t = await run(async () => {
      const { thread_id } = await api.a('start_thread', { agent: PINGU, title: text.trim().slice(0, 80) });
      await api.a('send_message', { thread_id, text: appRequest(text, chosen) });
      return thread_id;
    });
    if (t) go(`chat/${t}`);
  };
  return <div className="home new-app">
    <div className="new-app-mark"><Sparkles size={22} /></div>
    <h1><span>What should the app do?</span></h1>
    <p className="muted new-app-sub">Pick what it works with and describe it. {MASCOT_NAME} builds it, and every change it makes runs as you, through your grants and approvals.</p>
    <div className="new-app-conns">
      {conns.length ? conns.map((c: any) => <button key={c.name} className={`conn-chip ${picked.includes(c.name) ? 'on' : ''}`} onClick={() => toggle(c.name)}>
        <span className="conn-dot" />{c.title}<span className="muted small">{c.tools?.length ?? 0} tools</span></button>)
        : <a className="conn-chip" href="#/connections"><Plug size={14} />Connect a service first</a>}
    </div>
    <div className="composer">
      <textarea autoFocus value={text} placeholder="A board of my open Linear issues by state, drag to move…" onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void make(); }} />
      <div className="composer-bar">
        <span className="muted small">{picked.length ? `Uses ${picked.length} connection${picked.length > 1 ? 's' : ''}` : 'Pick one or more connections, or let it choose'}</span>
        <div className="grow" />
        <button className="send" disabled={busy || !text.trim()} onClick={() => void make()} aria-label="Make the app"><ArrowUp size={18} /></button>
      </div>
    </div>
    <div className="next-steps new-app-ideas">{IDEAS.map((s) => <button key={s} className="next-step" onClick={() => setText(s)}>{s}</button>)}</div>
  </div>;
}
