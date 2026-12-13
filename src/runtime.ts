/**
 * The executor `agentsql` starts, configured from its flags (and the environment): the model providers, the embedding
 * model, MCP servers and the event log. The CLI and the desktop app both use it.
 */
import fs from 'node:fs';
import type { AgentSQL } from './client.js';
import { Executor } from './executor.js';
import { createEmbedder } from './embeddings.js';
import { AnthropicModel, BedrockModel, ScriptedModel, providerRegistry } from './models.js';
import type { McpServerConfig } from './tools.js';

function mcpConfig(flags: Record<string, string>): Record<string, McpServerConfig> | undefined {
  return flags.mcp ? JSON.parse(fs.readFileSync(flags.mcp, 'utf8')) : undefined;
}
/** The embedding model: --embedder or AGENTSQL_EMBEDDER; local by default (a small model run in-process). */
export function embedderFor(flags: Record<string, string>) {
  return createEmbedder(flags.embedder ?? process.env.AGENTSQL_EMBEDDER ?? 'local');
}

export function localExecutor(client: AgentSQL, flags: Record<string, string> = {}) {
  let warned = false;
  return new Executor({
    ...(flags.id ? { id: flags.id } : {}),   // a name for this executor (e.g. the server's), recorded on the runs it does
    embedder: embedderFor(flags),
    db: client.db,
    connectionWorker: flags.connection_worker !== 'off',   // Studio runs its own (its page is the sign-in callback)
    model: providerRegistry({ anthropic: new AnthropicModel(), bedrock: new BedrockModel(), scripted: new ScriptedModel({}) }),
    mcpServers: mcpConfig(flags),
    functions: { allowLocalCommands: !!flags['allow-local-functions'] || process.env.AGENTSQL_ALLOW_LOCAL_FUNCTIONS === '1' },
    concurrency: flags.concurrency ? Number(flags.concurrency) : 10,
    onEvent: (e) => {
      if (!flags.quiet) { console.log(JSON.stringify({ t: new Date().toISOString(), ...e })); return; }
      // even when quiet, say when the database is unreachable (first failure) and when it is back
      if (e.type === 'db_error' && e.failures === 1) console.error(`executor: database unavailable, retrying: ${e.error}`);
      if (e.type === 'db_recovered') console.error('executor: database reachable again');
      // say once if the embedding model can't be used; search then matches words only
      if (e.type === 'embedding_error' && !warned) { warned = true; console.error(`executor: embedding model ${e.model} unavailable, searching by words until it works: ${e.error}`); }
      if (e.type === 'embedded' && warned) { warned = false; console.error(`executor: embedding model ${e.model} working`); }
    },
  });
}
