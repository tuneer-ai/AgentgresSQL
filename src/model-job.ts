/**
 * What the background workers that ask a model one question share: entity checks, graph extraction, memory
 * extraction and reuse reviews each claim a job from the database, ask the model, and hand the answer back.
 */
import type { Completion, CompletionPurpose, ModelProvider, RunContext } from './types.js';

/** A worker's model: one provider, or one chosen per job. */
export type JobModel = ModelProvider | ((ctx: RunContext) => ModelProvider);

/** Who asks the model, for a job's one-turn run context. */
export interface JobAsker {
  run_id: string;
  tenant_id?: string;
  input: unknown;
  name: string;
  version?: number;
  instructions: string;
  memory_scope?: string | null;
  model: RunContext['model'] | undefined;
}

/** A one-turn run context, so any model provider (ScriptedModel too) can answer a background job. */
export function jobContext(a: JobAsker): RunContext {
  return {
    run: { run_id: a.run_id, input: a.input, tenant_id: a.tenant_id, summary: null, summary_upto_seq: 0 } as RunContext['run'],
    agent: { name: a.name, version: a.version as number, model: a.model?.name as string, instructions: a.instructions, tools: [], skills: [],
             output_schema: null, memory_scope: a.memory_scope ?? null, memory_mode: 'off', max_steps: 1, budget_usd: null, options: {} },
    tools: [], skills: [], steps: [], plan: null, model: a.model ?? null,
  };
}

/** Asks the job's model one question; `cannot` is the error when its provider has no single-turn requests. */
export function askModel(model: JobModel, ctx: RunContext, purpose: CompletionPurpose, input: string, cannot: string): Promise<Completion> {
  const m = typeof model === 'function' ? model(ctx) : model;
  if (!m.complete) throw new Error(cannot);
  return m.complete(ctx, purpose, input);
}

/** Runs jobs until none are waiting, or `max` have run; how many ran. */
export async function drainJobs(runOnce: () => Promise<unknown>, max: number): Promise<number> {
  let n = 0;
  while (n < max && (await runOnce()) !== null) n++;
  return n;
}

/** The JSON object in a model's reply, from its first `{` to its last `}`, so prose and code fences around it don't matter. */
export function replyObject(text: string): Record<string, any> | undefined {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return undefined;
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
