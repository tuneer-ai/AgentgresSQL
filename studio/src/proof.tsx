/** What follows from the facts, for people: a verdict, the proof behind it, and the claims an answer makes. */
import { useState, type ReactNode } from 'react';
import { CircleHelp, CircleX, ShieldCheck, TriangleAlert } from 'lucide-react';
import { ClaimContext, type ClaimVerdict } from './rich';
import { Badge, ErrorBox, Modal, Spinner, ago, href, useQuery } from './ui';

interface ProofNode { claim: string; trust?: string; rule?: string; premises?: string[]; absent?: string[]; redacted?: boolean;
  fact?: { from?: string; source?: string; run_id?: string; at?: string } }
export interface ProofTree { root: string; nodes: Record<string, ProofNode> }

const VERDICT: Record<ClaimVerdict, { label: string; kind: string; icon: ReactNode }> = {
  proven: { label: 'proven', kind: 'good', icon: <ShieldCheck size={12} /> },
  supported: { label: 'not verified', kind: 'warn', icon: <TriangleAlert size={12} /> },
  contradicted: { label: 'contradicted', kind: 'bad', icon: <CircleX size={12} /> },
  unknown: { label: 'not known', kind: '', icon: <CircleHelp size={12} /> },
  invalid: { label: 'can\'t be checked', kind: '', icon: <CircleHelp size={12} /> },
};
export const Verdict = ({ v }: { v: ClaimVerdict }) => <Badge kind={VERDICT[v]?.kind}>{VERDICT[v]?.icon}{VERDICT[v]?.label ?? v}</Badge>;

/** "Follows from 3 verified facts": how much a proof rests on, since a proof is only as good as its facts. */
function restsOn(t: ProofTree): string {
  const facts = Object.values(t.nodes).filter((n) => !n.premises?.length);
  const n = facts.length; const trusts = [...new Set(facts.map((f) => f.trust).filter(Boolean))];
  return `Follows from ${n} ${trusts.length === 1 ? `${trusts[0]} ` : ''}fact${n === 1 ? '' : 's'}`;
}

function Node({ t, id, seen }: { t: ProofTree; id: string; seen: Set<string> }) {
  const n = t.nodes[id];
  if (!n) return null;
  const again = seen.has(id) && !!n.premises?.length;
  const next = new Set(seen).add(id);
  return <li>
    <div className="proof-line"><code>{n.claim}</code>
      {n.fact ? <span className="muted small">{n.trust} fact{n.fact.from ? <> from {n.fact.from}</> : null}{n.fact.at ? <>, {ago(n.fact.at)}</> : null}
        {n.fact.run_id && <> · <a href={href(`runs/${n.fact.run_id}`)}>run</a></>}</span>
        : <span className="muted small">{again ? 'shown above' : n.rule ? <>by rule {n.rule}</> : n.premises?.length ? 'two values where there can be one' : n.trust}</span>}</div>
    {!again && n.absent?.map((a) => <div key={a} className="proof-line muted small">nothing says <code>{a}</code></div>)}
    {!again && !!n.premises?.length && <ul>{n.premises.map((p) => <Node key={p} t={t} id={p} seen={next} />)}</ul>}
  </li>;
}
export function ProofView({ tree, missing }: { tree?: ProofTree | null; missing?: string | null }) {
  return <div className="proof">
    {tree?.nodes && <><div className="muted small mb">{restsOn(tree)}</div><ul className="proof-tree"><Node t={tree} id={tree.root} seen={new Set()} /></ul></>}
    {missing && <div className="small"><span className="muted">Missing:</span> {missing}</div>}
    {!tree?.nodes && !missing && <div className="muted small">Nothing is recorded about it.</div>}
  </div>;
}

/** One kept proof, by its id. */
export function ProofDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const p = useQuery<any>('proof', { id });
  return <Modal title={p.data ? <span className="row"><code>{p.data.claim}</code><Verdict v={p.data.verdict} /></span> : 'Proof'} onClose={onClose}>
    <ErrorBox error={p.error} />{p.loading && !p.data ? <Spinner /> : p.data && <ProofView tree={p.data.tree} missing={p.data.missing} />}
  </Modal>;
}

export interface CheckedClaim { id: string; claim: string; verdict: ClaimVerdict; trust?: string; missing?: string; proof_id?: string }

/** An answer with its claims marked where they are made ([c1]), and listed under it. Only these were checked, not the rest. */
export function WithClaims({ runId, children }: { runId: string; children: ReactNode }) {
  const claims = useQuery<CheckedClaim[]>('run_claims', { run_id: runId }).data ?? [];
  const [open, setOpen] = useState<CheckedClaim>();
  const byId = Object.fromEntries(claims.map((c) => [c.id, c.verdict]));
  return <ClaimContext.Provider value={{ verdicts: byId, open: (id) => setOpen(claims.find((c) => c.id === id)) }}>
    {children}
    {claims.length > 0 && <details className="claims small"><summary>{claims.length} statement{claims.length === 1 ? '' : 's'} checked against what is known</summary>
      {claims.map((c) => <button key={c.id} className="claim-row" onClick={() => setOpen(c)}><span className="muted">{c.id}</span><code>{c.claim}</code><Verdict v={c.verdict} /></button>)}</details>}
    {open && (open.proof_id ? <ProofDialog id={open.proof_id} onClose={() => setOpen(undefined)} />
      : <Modal title={<span className="row"><code>{open.claim}</code><Verdict v={open.verdict} /></span>} onClose={() => setOpen(undefined)}><ProofView missing={open.missing} /></Modal>)}
  </ClaimContext.Provider>;
}
