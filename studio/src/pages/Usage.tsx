import { useState } from 'react';
import { BarChart, Empty, ErrorBox, PageHead, Seg, Spinner, go, money, pct, useQuery } from '../ui';

export function Usage() {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const u = useQuery<any>('usage', { days });
  const d = u.data;
  const tot = (d?.daily ?? []).reduce((a: any, r: any) => ({ runs: a.runs + r.runs, ok: a.ok + r.succeeded, cost: a.cost + Number(r.cost ?? 0), calls: a.calls + (r.model_calls ?? 0),
    tin: a.tin + Number(r.tokens_in ?? 0), tout: a.tout + Number(r.tokens_out ?? 0) }), { runs: 0, ok: 0, cost: 0, calls: 0, tin: 0, tout: 0 });
  return <div className="page wide">
    <PageHead title="Usage" sub="Runs, model calls and spend, from the runs table. Subagent runs count toward cost but not toward run totals by agent."
      actions={<Seg value={days} onChange={setDays} options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }]} />} />
    <ErrorBox error={u.error} />
    {u.loading && !d ? <Spinner /> : !d?.daily?.length ? <Empty title="No runs in this period" /> : <>
      <div className="grid g4 mb">
        <div className="stat"><div className="label">Spend</div><div className="value">{money(tot.cost, 2)}</div><div className="note">{money(tot.runs ? tot.cost / tot.runs : 0)} per run</div></div>
        <div className="stat"><div className="label">Runs</div><div className="value">{tot.runs}</div><div className="note">{pct(tot.runs ? tot.ok / tot.runs : null)} succeeded</div></div>
        <div className="stat"><div className="label">Model calls</div><div className="value">{tot.calls}</div><div className="note">{(tot.runs ? tot.calls / tot.runs : 0).toFixed(1)} per run</div></div>
        <div className="stat"><div className="label">Tokens</div><div className="value">{fmtK(tot.tin + tot.tout)}</div><div className="note">{fmtK(tot.tin)} in · {fmtK(tot.tout)} out</div></div>
      </div>
      <div className="grid g2 mb">
        <div className="card"><h3>Spend per day</h3><BarChart data={d.daily.map((r: any) => ({ ...r, cost: Number(r.cost ?? 0), label: r.day.slice(5) }))} x="label" y="cost" fmt={(v) => `$${v.toFixed(2)}`} /></div>
        <div className="card"><h3>Runs per day</h3><BarChart data={d.daily.map((r: any) => ({ ...r, label: r.day.slice(5) }))} x="label" y="runs" /></div>
      </div>
      <h2>By agent</h2>
      <div className="card flush mb"><table className="t"><thead><tr><th>Agent</th><th className="num">Runs</th><th className="num">Success</th><th className="num">Model calls</th><th className="num">Cost per success</th><th className="num">Spend</th></tr></thead><tbody>
        {d.agents.map((a: any) => <tr key={a.agent_name} className="click" onClick={() => go(`agents/${a.agent_name}`)}><td>{a.agent_name}</td><td className="num">{a.runs}</td><td className="num">{pct(a.success_rate)}</td>
          <td className="num">{a.model_calls}</td><td className="num">{money(a.cost_per_success)}</td><td className="num">{money(a.cost)}</td></tr>)}</tbody></table></div>
      {d.plan_sources.length > 0 && <><h2>What memory saved</h2>
        <p className="muted small">Live top-level runs by how they started: from a remembered plan (identical, closest, structural) or from scratch.</p>
        <div className="card flush"><table className="t"><thead><tr><th>Plan source</th><th className="num">Runs</th><th className="num">Avg model calls</th><th className="num">Cost per success</th></tr></thead><tbody>
          {d.plan_sources.map((p: any) => <tr key={p.plan_source}><td>{p.plan_source}</td><td className="num">{p.runs}</td><td className="num">{p.avg_calls}</td><td className="num">{money(p.cost_per_success)}</td></tr>)}</tbody></table></div></>}
    </>}
  </div>;
}
const fmtK = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
