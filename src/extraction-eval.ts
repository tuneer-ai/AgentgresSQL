/**
 * Extraction eval: how faithfully a model turns finished runs into Gherkin memory.
 *
 * Each case is a finished run as the extractor sees it, plus what a good extraction must and must
 * not contain. A model's reply goes through the same pipeline as in production (parse, then
 * placeholders), then is scored on:
 *   valid        the reply parsed as JSON with a scenarios array
 *   coverage     share of plan nodes with a complete scenario (name, given, when, then)
 *   tool_named   share of tool nodes whose When names the tool (what the database checks)
 *   no_leaks     1 if no run value (IDs, amounts, emails…) survived into the text, else 0
 *   placeholders share of expected placeholders present (e.g. <ORDER_ID>)
 *   rules        share of expected mentions present in the right node (e.g. the 0.3 risk threshold
 *                from a policy in the refund step) — wording the template cannot produce
 * The case score is the mean of these; a case passes when valid, coverage, tool_named and
 * no_leaks are all 1 (what the database would accept).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractionInput, parseExtraction, placeholderize } from './memory.js';
import type { ModelProvider, RunContext } from './types.js';
import { errorMessage } from './errors.js';

export interface ExtractionCase { id: string; job: any; expect: { forbidden?: string[]; placeholders?: string[]; mentions?: Record<string, string[]> } }
export interface CaseScore {
  id: string; score: number; accepted: boolean; error?: string;
  metrics: { valid: number; coverage: number; tool_named: number; no_leaks: number; placeholders: number; rules: number };
  usd: number; ms: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export function defaultExtractionCases(): ExtractionCase[] {
  for (const c of [path.join(here, '..', 'evals', 'extraction', 'cases.json'), path.join(here, '..', '..', 'evals', 'extraction', 'cases.json')]) {
    if (fs.existsSync(c)) return JSON.parse(fs.readFileSync(c, 'utf8')).cases;
  }
  throw new Error('evals/extraction/cases.json not found');
}

const textOf = (sc: any) => [sc?.name, sc?.given, sc?.when, sc?.then].filter(Boolean).join(' ');

/** Score one (already placeholdered) extraction against a case. */
export function scoreExtraction(c: ExtractionCase, result: any): CaseScore['metrics'] {
  const nodes: any[] = c.job.plan?.nodes ?? [];
  const byNode = new Map<string, any>((result?.scenarios ?? []).map((s: any) => [s.node, s]));
  const complete = nodes.filter((n) => ['name', 'given', 'when', 'then'].every((k) => String(byNode.get(n.id)?.[k] ?? '').trim()));
  const tools = nodes.filter((n) => n.kind === 'tool' || n.kind === 'subagent');
  const named = tools.filter((n) => String(byNode.get(n.id)?.when ?? '').toLowerCase().includes(String(n.tool).toLowerCase()));
  const all = [result?.title ?? '', ...nodes.map((n) => textOf(byNode.get(n.id)))].join('\n');
  const leaked = (c.expect.forbidden ?? []).filter((v) => {
    const re = /^\d+(\.\d+)?$/.test(v) ? new RegExp(`(?<![\\d.<A-Z_])${v.replace('.', '\\.')}(?![\\d])`) : new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    return re.test(all);
  });
  const ph = c.expect.placeholders ?? [];
  const mentions = Object.entries(c.expect.mentions ?? {}).flatMap(([node, words]) => words.map((w) => ({ node, w })));
  const hit = mentions.filter(({ node, w }) => textOf(byNode.get(node)).toLowerCase().includes(w.toLowerCase()));
  return {
    valid: Array.isArray(result?.scenarios) ? 1 : 0,
    coverage: nodes.length ? complete.length / nodes.length : 1,
    tool_named: tools.length ? named.length / tools.length : 1,
    no_leaks: leaked.length ? 0 : 1,
    placeholders: ph.length ? ph.filter((p) => all.includes(p)).length / ph.length : 1,
    rules: mentions.length ? hit.length / mentions.length : 1,
  };
}

function context(c: ExtractionCase, model: any): RunContext {
  return {
    run: { run_id: c.id, input: c.job.request, summary: null, summary_upto_seq: 0 } as any,
    agent: { name: c.job.agent ?? 'memory_extractor', version: 1, model: model?.name, instructions: '', tools: [], skills: [], output_schema: null,
             memory_scope: null, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} },
    tools: [], steps: [], plan: null, skills: [], model,
  };
}

/** Run the extractor model over the cases and score each reply. */
export async function runExtractionEval(provider: ModelProvider, model: { name: string; provider: string; options?: any; secret_ref?: string | null },
                                        cases: ExtractionCase[] = defaultExtractionCases()) {
  const results: CaseScore[] = [];
  for (const c of cases) {
    const t0 = Date.now();
    let usd = 0;
    try {
      const ctx = context(c, { options: {}, secret_ref: null, ...model });
      const out = await provider.complete!(ctx, 'extract', extractionInput(c.job));
      usd = out.usage?.usd ?? 0;
      const metrics = scoreExtraction(c, placeholderize(parseExtraction(out.text), c.job));
      results.push(summarize(c.id, metrics, usd, Date.now() - t0));
    } catch (e) {
      results.push({ id: c.id, score: 0, accepted: false, error: errorMessage(e), usd, ms: Date.now() - t0,
                     metrics: { valid: 0, coverage: 0, tool_named: 0, no_leaks: 0, placeholders: 0, rules: 0 } });
    }
  }
  const mean = (f: (r: CaseScore) => number) => Math.round((results.reduce((a, r) => a + f(r), 0) / Math.max(results.length, 1)) * 1000) / 1000;
  return {
    model: model.name,
    cases: results,
    summary: {
      score: mean((r) => r.score), accepted: mean((r) => (r.accepted ? 1 : 0)),
      coverage: mean((r) => r.metrics.coverage), tool_named: mean((r) => r.metrics.tool_named), no_leaks: mean((r) => r.metrics.no_leaks),
      placeholders: mean((r) => r.metrics.placeholders), rules: mean((r) => r.metrics.rules),
      usd: Math.round(results.reduce((a, r) => a + r.usd, 0) * 1e6) / 1e6,
    },
  };
}

function summarize(id: string, m: CaseScore['metrics'], usd: number, ms: number): CaseScore {
  const vals = Object.values(m);
  return { id, metrics: m, usd, ms, score: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1000) / 1000,
           accepted: m.valid === 1 && m.coverage === 1 && m.tool_named === 1 && m.no_leaks === 1 };
}
