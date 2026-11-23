import type { AgentSQL } from '../../src/client.js';
import type { Script } from '../../src/models.js';
import type { DeltaHandler, ModelProvider, RunContext } from '../../src/types.js';

/** pipeline_agent: three SQL lookups in sequence, then an answer (4 model turns per run). */
export async function setupPipeline(client: AgentSQL) {
  await client.db.exec(`CREATE TABLE IF NOT EXISTS items (id int PRIMARY KEY, v int);
    INSERT INTO items SELECT g, g FROM generate_series(1, 1000) g ON CONFLICT DO NOTHING;`);
  await client.createModel('scripted', 'scripted', {});
  for (const t of ['a', 'b', 'c']) {
    await client.createTool({ name: `get_${t}`, kind: 'sql', description: t, params: [{ name: 'id', type: 'integer' }],
      body: 'SELECT id, v FROM items WHERE id = :id::int' } as any);
  }
  await client.createAgent({ name: 'pipeline_agent', model: 'scripted', tools: ['get_a', 'get_b', 'get_c'], instructions: 'bench',
    output_schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }, max_steps: 20 } as any);
}

export function pipelineScripts(): Record<string, Script> {
  return {
    pipeline_agent: (c) => {
      const id = Number(String(c.input).match(/\d+/)?.[0] ?? 1);
      for (const t of ['a', 'b', 'c']) if (!c.done(`get_${t}`)) return { toolCalls: [{ name: `get_${t}`, args: { id } }] };
      return { final: { answer: `done ${id}` } };
    },
  };
}

/** Adds a fixed delay to every model call, standing in for real model latency. */
export class SlowModel implements ModelProvider {
  constructor(private inner: ModelProvider, private ms: number) {}
  async call(ctx: RunContext, onDelta?: DeltaHandler) {
    if (this.ms) await new Promise((r) => setTimeout(r, this.ms));
    return this.inner.call(ctx, onDelta);
  }
  async complete(ctx: RunContext, p: any, i: string) { return this.inner.complete!(ctx, p, i); }
}
