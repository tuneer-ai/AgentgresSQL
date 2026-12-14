import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, BookOpen, Workflow, ExternalLink, Hand, LayoutGrid, MessageCircle, Repeat2, ShieldAlert, ThumbsDown, ThumbsUp, Wrench, Zap } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, Markdown, PageHead, Seg, Spinner, ago, dur, go, href, money, useAction, useQuery, AgentAvatar } from '../ui';
import { Highlighted, answerText } from '../rich';

/**
 * The feed: one post per finished run, newest first, like a timeline. New posts collect behind a
 * "Show N new posts" button so the list doesn't jump while you read. A thumbs-up or -down is real
 * feedback (it scores the learned plans the run used); a reply is a feedback note on the run. A tool,
 * skill or agent an agent made shows on the post of the run that made it, with how it has been used
 * since; other runs find it in the feed with search_feed.
 */
type Post = Record<string, any>;
type Filter = 'all' | 'succeeded' | 'problems' | 'made';
const PAGE = 20;
const MADE: Record<string, { verb: string; link: (name: string) => string }> = {
  tool: { verb: 'Built tool', link: (n) => `tools/${n}` }, skill: { verb: 'Wrote skill', link: (n) => `skills/${n}` }, agent: { verb: 'Created agent', link: (n) => `agents/${n}` },
  app: { verb: 'Made app', link: (n) => `apps/app/${n}` }, surface: { verb: 'Made screen', link: (n) => `apps/${n}` },
  entity: { verb: 'Defined records', link: () => 'apps' }, action: { verb: 'Defined action', link: (n) => `tools/${n}` },
  automation: { verb: 'Defined automation', link: () => 'apps' }, connector: { verb: 'Defined connector', link: (n) => `tools/${n}` } };
// uses are counted for what runs call or load; an app, records, a screen or an automation isn't called that way
const CALLED = new Set(['tool', 'skill', 'agent', 'action', 'connector']);
const POLL_MS = 5000;

export function Feed() {
  const [filter, setFilter] = useState<Filter>('all');
  const [agent, setAgent] = useState('');
  const [subagents, setSubagents] = useState(false);
  const agents = useQuery<any[]>('agents').data ?? [];
  const args = { filter: filter === 'all' ? undefined : filter, agent: agent || undefined, subagents: subagents ? '1' : undefined };
  const key = JSON.stringify(args);

  const [posts, setPosts] = useState<Post[]>([]);
  const [fresh, setFresh] = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(true);
  const [error, setError] = useState<string>();
  const gen = useRef(0);   // drops answers that arrive after the filters changed

  useEffect(() => {
    const g = ++gen.current;
    setPosts([]); setFresh([]); setMore(true); setLoading(true); setError(undefined);
    api.q<Post[]>('feed', { ...args, limit: PAGE })
      .then((p) => { if (g === gen.current) { setPosts(p); setMore(p.length === PAGE); } })
      .catch((e) => g === gen.current && setError(e.message))
      .finally(() => g === gen.current && setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // new posts: everything that ended after the newest one we have
  const newest = fresh[0]?.cursor ?? posts[0]?.cursor;
  useEffect(() => {
    if (loading) return;
    const g = gen.current;
    const t = setInterval(() => {
      api.q<Post[]>('feed', { ...args, after: newest, limit: 50 }).then((p) => {
        if (g !== gen.current || !p.length) return;
        if (!newest) { setPosts(p); return; }   // the first posts arrive newest first already
        setFresh((f) => [...p.slice().reverse(), ...f]);
      }).catch(() => { /* try again on the next tick */ });
    }, POLL_MS);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, newest, loading]);

  const showFresh = () => { setPosts((p) => [...fresh, ...p]); setFresh([]); scrollTo({ top: 0, behavior: 'smooth' }); };

  const loadMore = useCallback(async () => {
    const last = posts[posts.length - 1];
    if (!last || !more) return;
    const g = gen.current;
    const p = await api.q<Post[]>('feed', { ...args, before: last.cursor, limit: PAGE }).catch(() => []);
    if (g !== gen.current) return;
    setPosts((cur) => [...cur, ...p.filter((x) => !cur.some((c) => c.run_id === x.run_id))]);
    setMore(p.length === PAGE);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posts, more, key]);

  // load older posts as the end of the list scrolls into view
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = end.current;
    if (!el) return;
    const io = new IntersectionObserver((e) => { if (e[0].isIntersecting) void loadMore(); }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore]);

  const refresh = async (id: string) => {
    const [p] = await api.q<Post[]>('feed', { ids: id });
    if (p) setPosts((cur) => cur.map((x) => (x.run_id === id ? p : x)));
  };

  return <div className="page">
    <div className="feed">
      <PageHead title="Feed" sub="Every agent run, posted as it finishes." />
      <div className="feed-bar">
        <Seg value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'succeeded', label: 'Succeeded' }, { value: 'problems', label: 'Needs a look' }, { value: 'made', label: 'Made by agents' }]} />
        <select className="select feed-agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">All agents</option>
          {agents.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
        </select>
        <label className="feed-check"><input type="checkbox" checked={subagents} onChange={(e) => setSubagents(e.target.checked)} /> Subagents</label>
      </div>
      {fresh.length > 0 && <button className="new-pill" onClick={showFresh}><ArrowUp size={14} />Show {fresh.length} new post{fresh.length === 1 ? '' : 's'}</button>}
      <ErrorBox error={error} />
      {loading ? <Spinner /> : posts.length === 0 ? <Empty title="Nothing here yet">{filter === 'made'
        ? 'Runs where an agent made something show up here: a tool, skill or agent, or an app and its parts (records, actions, screens, automations, connectors).'
        : 'Runs show up here when they finish.'}{filter !== 'all' || agent ? ' Try clearing the filters.' : ''}</Empty>
        : <div className="feed-list">{posts.map((p) => <PostCard key={p.run_id} p={p} onChange={() => refresh(p.run_id)} />)}</div>}
      <div ref={end} />
      {!loading && posts.length > 0 && !more && <div className="feed-end muted small">You're all caught up.</div>}
    </div>
  </div>;
}


const PROBLEM: Record<string, string> = { failed: 'Failed', cancelled: 'Cancelled', budget_exceeded: 'Over budget', timed_out: 'Timed out' };

function PostCard({ p, onChange }: { p: Post; onChange: () => Promise<void> }) {
  const { busy, run } = useAction();
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState('');
  const [open, setOpen] = useState(false);
  const ans = answerText(p.output);
  const long = (ans?.text.length ?? 0) > 420 || (ans?.text.split('\n').length ?? 0) > 7;
  const vote = (success: boolean) => run(async () => { await api.a('record_outcome', { run_id: p.run_id, success, score: success ? 1 : 0 }); await onChange(); });
  const send = () => run(async () => {
    await api.a('record_outcome', { run_id: p.run_id, feedback: reply.trim() });
    setReply(''); setReplying(false); await onChange();
  });
  const replay = () => run(async () => { const r = await api.a<{ run_id: string }>('replay_run', { run_id: p.run_id }); go(`runs/${r.run_id}`); });
  const reused = p.plan_source === 'identical' ? 'Reused a learned plan' : p.plan_source === 'closest' ? 'Adapted a similar learned plan' : null;
  const subs = p.subagents > 0;

  return <article className="post">
    <AgentAvatar name={p.agent_name} size={38} />
    <div className="post-main">
      <div className="post-head">
        <a className="post-name" href={href(`agents/${p.agent_name}`)}>{p.agent_name}</a>
        <span className="muted">v{p.agent_version} · {p.model_name} ·</span>
        <a className="muted" href={href(`runs/${p.run_id}`)} title={new Date(p.ended_at).toLocaleString()}>{ago(p.ended_at)}</a>
        <span className="grow" />
        {p.parent_run_id && <Badge kind="info">subagent</Badge>}
        {p.replay_of && <Badge kind="info">replay</Badge>}
        {p.sandbox_mode !== 'live' && <Badge kind="warn">{p.sandbox_mode}</Badge>}
        {PROBLEM[p.status] && <Badge kind={p.status === 'cancelled' ? '' : 'bad'}>{PROBLEM[p.status]}</Badge>}
      </div>
      {p.input && <div className="post-ask"><span className="muted">{p.invoker} asked</span> {p.input}</div>}
      {ans && (ans.json ? <div className={`post-body json ${long && !open ? 'clamp' : ''}`}><Highlighted code={ans.text} lang="json" /></div>
        : <Markdown className={`post-body ${long && !open ? 'clamp' : ''}`} text={ans.text} />)}
      {long && <button className="link-btn" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</button>}
      {ans && ans.fields.length > 0 && <div className="post-fields">{ans.fields.map(([k, v]) => <span key={k}><span className="muted">{k}</span> {v}</span>)}</div>}
      {PROBLEM[p.status] && p.status_reason && <div className="post-reason">{p.status_reason}</div>}
      {(p.made ?? []).map((m: any) => <a key={m.kind + m.name} className="post-made" href={href(MADE[m.kind]?.link(m.name) ?? `tools/${m.name}`)}>
        {m.kind === 'skill' ? <BookOpen size={15} /> : m.kind === 'agent' ? <Workflow size={15} /> : m.kind === 'app' || m.kind === 'surface' ? <LayoutGrid size={15} /> : <Wrench size={15} />}
        <div>
          <div><span className="muted">{MADE[m.kind]?.verb ?? 'Made'}</span> <b className="mono">{m.name}</b>{m.version > 1 && <span className="muted"> v{m.version}</span>}
            {m.after_run && <span className="muted"> · on looking back at this run</span>}</div>
          <div className="small">{m.summary}</div>
          {CALLED.has(m.kind) && <div className="small muted">{m.uses ? `Used ${m.uses} time${m.uses === 1 ? '' : 's'}, ${m.worked} worked` : 'Not used yet'}
            {m.used_by.filter((a: string) => a !== m.made_by).length > 0 && ` · used by ${m.used_by.filter((a: string) => a !== m.made_by).join(', ')}`}</div>}
        </div>
      </a>)}
      {(reused || p.blocked > 0 || p.approvals > 0 || subs || p.tools?.length > 0) && <div className="post-chips">
        {reused && <span className="chip good"><Zap size={12} />{reused}</span>}
        {p.blocked > 0 && <span className="chip bad"><ShieldAlert size={12} />{p.blocked} action{p.blocked === 1 ? '' : 's'} blocked</span>}
        {p.approvals > 0 && <span className="chip warn"><Hand size={12} />{p.approvals} approval{p.approvals === 1 ? '' : 's'}</span>}
        {subs && <span className="chip"><Workflow size={12} />called {p.subagents} agent{p.subagents === 1 ? '' : 's'}</span>}
        {(p.tools ?? []).slice(0, 5).map((t: string) => <span key={t} className="chip mono">{t}</span>)}
        {(p.tools?.length ?? 0) > 5 && <span className="chip">+{p.tools.length - 5}</span>}
      </div>}
      <div className="post-meta muted">{dur(p.started_at ?? p.created_at, p.ended_at)} · {money(p.tree_cost_usd ?? p.cost_usd)} · {p.model_calls} model call{p.model_calls === 1 ? '' : 's'}</div>
      <div className="post-actions">
        <button className={`act ${replying ? 'on' : ''}`} onClick={() => setReplying(!replying)} title="Reply with a note on this run"><MessageCircle size={16} />{p.replies.length || ''}</button>
        <button className={`act up ${p.mine === true ? 'on' : ''}`} disabled={busy} onClick={() => vote(true)} title="Good outcome. Counts as a success for the learned plans this run used."><ThumbsUp size={16} />{p.up || ''}</button>
        <button className={`act down ${p.mine === false ? 'on' : ''}`} disabled={busy} onClick={() => vote(false)} title="Bad outcome. Counts as a failure for the learned plans this run used."><ThumbsDown size={16} />{p.down || ''}</button>
        <button className="act" disabled={busy} onClick={replay} title="Replay this run with its recorded tool results and compare"><Repeat2 size={16} /></button>
        <a className="act" href={href(`runs/${p.run_id}`)} title="Open the run"><ExternalLink size={16} /></a>
      </div>
      {p.replies.length > 0 && <div className="post-replies">{p.replies.map((r: any, i: number) => <div key={i} className="reply">
        <div className="reply-avatar">{String(r.by).slice(0, 1).toUpperCase()}</div>
        <div><div className="small"><b>{r.by}</b> <span className="muted">· {ago(r.at)}</span></div><Markdown className="reply-text" text={String(r.text ?? '')} /></div>
      </div>)}</div>}
      {replying && <div className="reply-box">
        <textarea className="textarea" autoFocus rows={2} value={reply} placeholder="Add a note on this run…" onChange={(e) => setReply(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && reply.trim()) void send(); }} />
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
          <Btn sm kind="ghost" onClick={() => { setReplying(false); setReply(''); }}>Cancel</Btn>
          <Btn sm kind="primary" disabled={busy || !reply.trim()} onClick={() => void send()}>Reply</Btn>
        </div>
      </div>}
    </div>
  </article>;
}
