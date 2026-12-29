/**
 * `agentsql studio`: a web console for building and running agents.
 *
 *   GET  /                    the console (static files built from studio/)
 *   GET  /api/info            tenant, principal, whether an executor and the native SQL console are available
 *   GET  /api/q/:name?…       a named read (agents, runs, memory plans, eval runs, …)
 *   POST /api/a/:name         a named action (create_agent, run_agent, decide_approval, run_eval, …)
 *   POST /api/sql             {sql} → {rows} — through agentsql-proxy when --proxy is given, so native statements work
 *   /v1/*                     the conversation gateway (threads, live events, answers, approvals)
 *
 * Every read and action is a thin layer over the SQL functions or the TypeScript client, so the
 * console shows nothing the database doesn't hold and does nothing SQL can't. Auth is one bearer
 * token, like the gateway; the static files are public and hold no data.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSQL } from './client.js';
import type { Db } from './db.js';
import type { Executor } from './executor.js';
import { gatewayHandler } from './gateway.js';
import { parseSkillMd } from './skills.js';
import { runEval } from './evals.js';
import { exportBundle, importBundle } from './bundles.js';
import { bundleToSql, usesNativeSql } from './sql-export.js';
import { askApp, callAppTool, callSurfaceAction } from './apps.js';
import { CONNECTORS } from './connectors.js';
import { OAUTH_APPS, appCredentials } from './oauth-apps.js';
import { ConnectionWorker, disconnect, finishConnect, startConnect, syncTools } from './connections.js';
import { secretKey, secretKeyFile } from './secrets.js';

export interface StudioOptions {
  client: AgentSQL;
  token?: string;
  /** A connection through agentsql-proxy, used by the SQL console so native statements (CREATE AGENT …) work. */
  consoleDb?: Db;
  /** An executor running in this process (so runs started here make progress without another process). */
  executor?: Executor;
  /** Creates an executor for evals when none runs in this process. */
  makeExecutor?: () => Executor;
  /** Folder with the built console (index.html). */
  staticDir?: string;
  heartbeatMs?: number;
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > 15_000_000) throw new HttpError(413, 'body too large'); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body must be JSON'); }
}

const T = 'tenant_id = agentsql.tenant()';
const j = (v: unknown) => JSON.stringify(v ?? null);
const req = (a: Record<string, any>, k: string) => {
  if (a[k] === undefined || a[k] === null || a[k] === '') throw new HttpError(400, `${k} is required`);
  return a[k];
};
const int = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };

type Ctx = { client: AgentSQL; opts: StudioOptions };
type Handler = (a: Record<string, any>, c: Ctx) => Promise<unknown>;

const rows = async (c: Ctx, sql: string, params: unknown[] = []) => (await c.client.sql(sql, params)).rows;

/** Named reads. Arguments come from the query string. */
export const QUERIES: Record<string, Handler> = {
  // the Connections page: the catalog, what's connected (never the credentials), and how much each is used
  connections: async (_a, c) => {
    const list = await rows(c, `SELECT c.name, c.connector, c.title, c.url, c.transport, c.auth, c.header, c.status, c.error, c.tools, c.agents,
        c.created_by, c.created_at, c.updated_at,
        (SELECT count(*)::int FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.tenant_id = c.tenant_id
           AND s.tool_name = ANY (c.tools) AND s.created_at > now() - interval '30 days') AS calls_30d,
        (SELECT max(s.created_at) FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE r.tenant_id = c.tenant_id AND s.tool_name = ANY (c.tools)) AS last_used
      FROM agentsql.connections c WHERE c.tenant_id = agentsql.tenant() ORDER BY c.title`);
    // services that sign in with your own client (Google, Microsoft, Slack, HubSpot, Box, Dropbox): whether it's set up here, and how to set it up
    const catalog = CONNECTORS.map((k) => { const app = k.oauth_app ? OAUTH_APPS[k.oauth_app] : undefined;
      return app ? { ...k, app: { id: app.id, label: app.label, ready: !!appCredentials(app), env: app.env, console: app.console, docs: app.docs,
        redirect: process.env.AGENTSQL_OAUTH_REDIRECT || null, setup: app.setup } } : k; });
    return { catalog, connections: list, key: process.env.AGENTSQL_SECRET_KEY ? 'env' : fs.existsSync(secretKeyFile()) ? 'file' : 'none', key_file: secretKeyFile() };
  },
  connection: async (a, c) => {
    const conn = (await rows(c, `SELECT name, connector, title, url, transport, auth, header, status, error, tools, agents, created_by, created_at, updated_at
      FROM agentsql.connections WHERE tenant_id = agentsql.tenant() AND name = $1`, [req(a, 'name')]))[0];
    if (!conn) throw new HttpError(404, 'no such connection');
    const tools = await rows(c, `SELECT t.name, t.description, t.side_effect, t.target->>'tool' AS tool,
        (SELECT count(*)::int FROM agentsql.steps s WHERE s.tool_name = t.name AND s.created_at > now() - interval '30 days') AS calls_30d
      FROM agentsql.tools t WHERE t.tenant_id = agentsql.tenant() AND t.is_current AND t.name = ANY ($1) ORDER BY t.name`, [conn.tools]);
    return { ...conn, tool_list: tools };
  },
  // AgentSQL Apps: screens over actions (docs/apps.md)
  surfaces: (_a, c) => rows(c, `SELECT s.name, s.version, s.title, s.description, s.pinned, s.actions, s.made_by_agent, s.owner, s.created_at,
      (SELECT count(*) FROM agentsql.surfaces d WHERE d.tenant_id = s.tenant_id AND d.name = s.name AND d.status = 'draft')::int AS drafts
    FROM agentsql.surfaces s WHERE s.${T} AND s.is_current ORDER BY s.name`),
  surface: async (a, c) => (await rows(c, 'SELECT agentsql.get_surface($1, $2) AS s', [req(a, 'name'), a.version ? Number(a.version) : null]))[0].s,
  surface_versions: (a, c) => rows(c, `SELECT version, title, status, pinned, made_by_agent, created_at FROM agentsql.surfaces
    WHERE ${T} AND name = $1 ORDER BY version DESC`, [req(a, 'name')]),
  entities: (_a, c) => rows(c, `SELECT e.name, e.version, e.schema_name, e.table_name, e.description, e.columns, e.read_using, e.write_using, e.owner, e.made_by_agent,
      (SELECT coalesce(jsonb_agg(t.name ORDER BY t.name), '[]') FROM agentsql.tools t WHERE t.tenant_id = e.tenant_id AND t.is_current AND t.entity = e.name) AS actions
    FROM agentsql.entities e WHERE e.${T} AND e.is_current ORDER BY e.name`),
  // Whether an agent's web_search can reach its search server: when it can't (SearXNG not running), every
  // search fails, and the chat says so up front instead of the agent finding out call by call.
  web_search_status: async (a, c) => {
    const t = (await rows(c, `SELECT t.target FROM agentsql.tools t JOIN agentsql.agents g ON g.${T} AND g.is_current AND g.name = $1
      WHERE t.${T} AND t.is_current AND t.name = 'web_search' AND t.kind = 'http' AND t.name = ANY (g.tools)`, [req(a, 'agent')]))[0];
    if (!t?.target?.url) return { has_search: false };
    let origin = ''; try { origin = new URL(String(t.target.url).replace(/\{\{[^}]*\}\}/g, 'x')).origin; } catch { return { has_search: true, reachable: false, origin: null }; }
    const ok = await fetch(origin, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
    return { has_search: true, reachable: ok, origin };
  },
  overview: async (_a, c) => {
    const [counts] = await rows(c, `SELECT
      (SELECT count(*) FROM agentsql.agents WHERE ${T} AND is_current)::int AS agents,
      (SELECT count(*) FROM agentsql.tools WHERE ${T} AND is_current)::int AS tools,
      (SELECT count(*) FROM agentsql.models WHERE ${T})::int AS models,
      (SELECT count(*) FROM agentsql.policies WHERE ${T} AND is_current)::int AS policies,
      (SELECT count(*) FROM agentsql.skills WHERE ${T} AND is_current)::int AS skills,
      (SELECT count(*) FROM agentsql.approvals WHERE ${T} AND status = 'pending')::int AS pending_approvals,
      (SELECT count(*) FROM agentsql.runs WHERE ${T} AND status IN ('runnable', 'running'))::int AS active_runs,
      (SELECT count(*) FROM agentsql.runs WHERE ${T} AND status = 'waiting')::int AS waiting_runs`);
    const day = await rows(c, `SELECT status, count(*)::int AS n, round(sum(cost_usd), 4)::float8 AS cost
      FROM agentsql.runs WHERE ${T} AND parent_run_id IS NULL AND created_at > now() - interval '24 hours' GROUP BY status ORDER BY n DESC`);
    const series = await rows(c, `SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD"T"HH24:00') AS hour,
        count(*)::int AS runs, count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
        count(*) FILTER (WHERE status IN ('failed', 'budget_exceeded', 'timed_out'))::int AS failed, round(sum(cost_usd), 4)::float8 AS cost
      FROM agentsql.runs WHERE ${T} AND parent_run_id IS NULL AND created_at > now() - interval '24 hours' GROUP BY 1 ORDER BY 1`);
    const recent = await rows(c, `SELECT run_id, agent_name, status, status_reason, sandbox_mode, plan_source, model_calls,
        round(cost_usd, 4)::float8 AS cost_usd, created_at, ended_at, left(input::text, 160) AS input
      FROM agentsql.runs WHERE ${T} AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT 8`);
    const failures = await rows(c, `SELECT s.run_id, r.agent_name, s.tool_name, s.status, s.error->>'message' AS error,
        s.policy_result->-1->>'policy' AS policy, s.policy_result->-1->>'message' AS policy_message, s.created_at
      FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
      WHERE s.${T} AND s.status IN ('failed', 'blocked') AND s.created_at > now() - interval '24 hours'
      ORDER BY s.created_at DESC LIMIT 8`);
    return { counts, day, series, recent, failures };
  },

  models: (_a, c) => rows(c, `SELECT m.name, m.provider, m.options, m.secret_ref, m.created_at,
      (SELECT coalesce(jsonb_agg(a.name ORDER BY a.name), '[]') FROM agentsql.agents a WHERE a.tenant_id = m.tenant_id AND a.is_current AND a.model = m.name) AS used_by
    FROM agentsql.models m WHERE m.${T} ORDER BY m.name`),

  tools: (_a, c) => rows(c, `SELECT t.name, t.version, t.kind, t.description, t.params, t.params_schema, t.body, t.target, t.side_effect,
      t.idempotency, t.timeout_ms, t.retry, t.sandbox, t.max_result_bytes, t.created_at, t.built_by_agent, t.built_in_run,
      (SELECT coalesce(jsonb_agg(a.name ORDER BY a.name), '[]') FROM agentsql.agents a WHERE a.tenant_id = t.tenant_id AND a.is_current AND t.name = ANY (a.tools)) AS used_by,
      (SELECT coalesce(jsonb_agg(s.name ORDER BY s.name), '[]') FROM agentsql.skills s WHERE s.tenant_id = t.tenant_id AND s.is_current AND t.name = ANY (s.tools)) AS unlocked_by
    FROM agentsql.tools t WHERE t.${T} AND t.is_current ORDER BY t.name`),
  tool_versions: (a, c) => rows(c, `SELECT * FROM agentsql.tools WHERE ${T} AND name = $1 ORDER BY version DESC`, [req(a, 'name')]),

  agents: (_a, c) => rows(c, `SELECT a.name, a.version, a.model, a.instructions, a.tools, a.skills, a.output_schema, a.memory_scope, a.memory_mode,
      a.max_steps, a.max_depth, a.max_fanout, a.budget_usd, a.timeout::text AS timeout, a.options, a.required_eval, a.status, a.created_at,
      (SELECT count(*)::int FROM agentsql.runs r WHERE r.tenant_id = a.tenant_id AND r.agent_name = a.name AND r.parent_run_id IS NULL) AS runs,
      (SELECT round(avg((r.status = 'succeeded')::int), 3)::float8 FROM agentsql.runs r WHERE r.tenant_id = a.tenant_id AND r.agent_name = a.name
         AND r.parent_run_id IS NULL AND r.status IN ('succeeded', 'failed', 'budget_exceeded', 'timed_out')) AS success_rate,
      (SELECT round(avg(r.cost_usd), 4)::float8 FROM agentsql.runs r WHERE r.tenant_id = a.tenant_id AND r.agent_name = a.name AND r.status = 'succeeded') AS avg_cost,
      (SELECT max(r.created_at) FROM agentsql.runs r WHERE r.tenant_id = a.tenant_id AND r.agent_name = a.name) AS last_run_at
    FROM agentsql.agents a WHERE a.${T} AND a.is_current ORDER BY a.name`),
  agent_versions: (a, c) => rows(c, `SELECT version, model, tools, skills, options, status, is_current, created_at FROM agentsql.agents
    WHERE ${T} AND name = $1 ORDER BY version DESC`, [req(a, 'name')]),
  agent_policies: (a, c) => rows(c, `SELECT p.name, p.version, p.target_kind, p.target_name, p.phase, p.phase_tool, p.check_sql, p.on_fail, p.message
    FROM agentsql.policies p, agentsql.agents ag
    WHERE p.tenant_id = agentsql.tenant() AND p.is_current AND ag.tenant_id = p.tenant_id AND ag.name = $1 AND ag.is_current
      AND (p.target_kind = 'all_agents' OR (p.target_kind = 'agent' AND p.target_name = ag.name)
           OR (p.target_kind = 'tool' AND p.target_name = ANY (ag.tools)) OR (p.target_kind = 'skill' AND p.target_name = ANY (ag.skills)))
    ORDER BY p.priority, p.name`, [req(a, 'name')]),

  policies: (_a, c) => rows(c, `SELECT p.name, p.version, p.target_kind, p.target_name, p.phase, p.phase_tool, p.check_sql, p.on_fail, p.approver_role,
      p.approval_ttl::text AS approval_ttl, p.message, p.priority, p.inherit, p.enabled, p.created_at, p.rule_scope,
      (SELECT count(*)::int FROM agentsql.policy_tests t WHERE t.tenant_id = p.tenant_id AND t.policy_name = p.name) AS tests,
      (SELECT count(*)::int FROM agentsql.steps s WHERE s.tenant_id = p.tenant_id AND s.policy_result @> jsonb_build_array(jsonb_build_object('policy', p.name))
         AND s.created_at > now() - interval '7 days') AS decisions_7d
    FROM agentsql.policies p WHERE p.${T} AND p.is_current ORDER BY p.name`),
  policy_tests: (a, c) => rows(c, `SELECT test_id, policy_name, context, expected FROM agentsql.policy_tests WHERE ${T} AND policy_name = $1`, [req(a, 'name')]),

  skills: (_a, c) => rows(c, `SELECT s.name, s.version, s.description, s.status, s.source, s.tools, s.frontmatter,
      (SELECT coalesce(jsonb_agg(k ORDER BY k), '[]') FROM jsonb_object_keys(coalesce(s.files, '{}')) k) AS files,
      (SELECT coalesce(jsonb_agg(a.name ORDER BY a.name), '[]') FROM agentsql.agents a WHERE a.tenant_id = s.tenant_id AND a.is_current AND s.name = ANY (a.skills)) AS attached_to,
      s.created_at
    FROM agentsql.skills s WHERE s.${T} AND s.is_current ORDER BY s.name`),
  skill: async (a, c) => (await rows(c, `SELECT name, version, description, body, frontmatter, files, tools, status, source FROM agentsql.skills
    WHERE ${T} AND name = $1 ${a.version ? 'AND version = $2' : 'AND is_current'}`, a.version ? [req(a, 'name'), Number(a.version)] : [req(a, 'name')]))[0] ?? null,

  runs: (a, c) => {
    const where = [`${T}`]; const p: unknown[] = [];
    if (a.agent) { p.push(a.agent); where.push(`agent_name = $${p.length}`); }
    if (a.status) { p.push(a.status); where.push(`status = $${p.length}`); }
    if (a.sandbox) { p.push(a.sandbox); where.push(`sandbox_mode = $${p.length}`); }
    if (a.q) { p.push(`%${a.q}%`); where.push(`(input::text ILIKE $${p.length} OR output::text ILIKE $${p.length})`); }
    if (a.children !== 'true') where.push('parent_run_id IS NULL');
    p.push(int(a.limit, 50));
    return rows(c, `SELECT run_id, agent_name, agent_version, status, status_reason, sandbox_mode, memory_mode, plan_source, depth, parent_run_id, thread_id,
        step_count, model_calls, round(cost_usd, 4)::float8 AS cost_usd, created_at, ended_at, left(input::text, 200) AS input, left(output::text, 200) AS output
      FROM agentsql.runs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT $${p.length}`, p);
  },
  run: async (a, c) => {
    const id = req(a, 'id');
    const run = await c.client.getRun(id);
    if (!run) throw new HttpError(404, 'run not found');
    run.children = await rows(c, `SELECT run_id, agent_name, status, status_reason, round(cost_usd, 4)::float8 AS cost_usd, model_calls, created_at, ended_at, parent_step_id
      FROM agentsql.runs WHERE parent_run_id = $1 ORDER BY created_at`, [id]);
    run.tree_cost_usd = Number((await rows(c, 'SELECT coalesce(sum(cost_usd), 0) AS c FROM agentsql.runs WHERE root_run_id = $1', [run.root_run_id ?? id]))[0].c);
    return run;
  },

  /**
   * The feed: one post per finished run, newest first, with what the run made (tools it built, and how
   * they have been used since; `filter=made` shows only runs that made something). `before` / `after` take a post's cursor (when it
   * ended, to the microsecond); `ids` (comma-separated) refreshes chosen posts. Subagent runs are left
   * out unless `subagents=1`; their work shows on the parent's post.
   */
  feed: (a, c) => {
    const where = [`r.${T}`, 'r.ended_at IS NOT NULL']; const p: unknown[] = [];
    const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
    if (a.ids) add('r.run_id = ANY (?::uuid[])', String(a.ids).split(',').filter(Boolean));
    if (a.subagents !== '1' && !a.ids) where.push('r.parent_run_id IS NULL');
    if (a.agent) add('r.agent_name = ?', a.agent);
    if (a.filter === 'succeeded') where.push(`r.status = 'succeeded'`);
    if (a.filter === 'problems') where.push(`(r.status <> 'succeeded' OR EXISTS (SELECT 1 FROM agentsql.steps s JOIN agentsql.runs t USING (run_id)
      WHERE t.root_run_id = r.run_id AND s.status = 'blocked'))`);
    if (a.filter === 'made') where.push(`EXISTS (SELECT 1 FROM agentsql.feed_posts f JOIN agentsql.runs t ON t.run_id = f.made_in_run
      WHERE t.root_run_id = r.root_run_id AND (t.run_id = r.run_id OR t.root_run_id = r.run_id))`);
    if (a.before) add('r.ended_at < ?::timestamptz', a.before);
    if (a.after) add('r.ended_at > ?::timestamptz', a.after);
    const limit = Math.min(int(a.limit, 20), 100);
    return rows(c, `SELECT r.run_id, r.agent_name, r.agent_version, r.model_name, r.invoker, r.status, r.status_reason,
        r.plan_source, r.sandbox_mode, r.replay_of, r.thread_id, r.parent_run_id, r.model_calls, r.step_count,
        round(r.cost_usd, 4)::float8 AS cost_usd, r.created_at, r.started_at, r.ended_at,
        to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor,
        left(CASE WHEN jsonb_typeof(r.input) = 'string' THEN r.input #>> '{}' ELSE r.input::text END, 600) AS input,
        left(CASE WHEN r.output IS NULL THEN NULL WHEN jsonb_typeof(r.output) = 'string' THEN r.output #>> '{}' ELSE r.output::text END, 4000) AS output,
        tree.tree_cost_usd, tree.subagents, act.tools, act.blocked, appr.approvals,
        coalesce(votes.up, 0) AS up, coalesce(votes.down, 0) AS down, votes.mine,
        coalesce(replies.list, '[]') AS replies, coalesce(made.list, '[]') AS made
      FROM agentsql.runs r
      CROSS JOIN LATERAL (SELECT round(sum(t.cost_usd), 4)::float8 AS tree_cost_usd, (count(*) - 1)::int AS subagents
        FROM agentsql.runs t WHERE t.root_run_id = r.root_run_id AND (t.run_id = r.run_id OR t.root_run_id = r.run_id)) tree
      CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(DISTINCT s.tool_name) FILTER (WHERE s.kind IN ('tool', 'subagent') AND s.status = 'committed'
          AND s.tool_name NOT IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector')), '[]') AS tools,
          count(*) FILTER (WHERE s.status = 'blocked')::int AS blocked
        FROM agentsql.steps s WHERE s.run_id = r.run_id) act
      CROSS JOIN LATERAL (SELECT count(*)::int AS approvals FROM agentsql.approvals ap JOIN agentsql.runs t USING (run_id)
        WHERE t.root_run_id = r.root_run_id AND (t.run_id = r.run_id OR t.root_run_id = r.run_id)) appr
      LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE v.success)::int AS up, count(*) FILTER (WHERE NOT v.success)::int AS down,
          bool_or(v.success) FILTER (WHERE v.labeled_by = agentsql.principal()) AS mine
        FROM (SELECT DISTINCT ON (o.labeled_by) o.labeled_by, o.success FROM agentsql.outcomes o
              WHERE o.run_id = r.run_id AND o.success IS NOT NULL ORDER BY o.labeled_by, o.created_at DESC) v) votes ON true
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('text', o.feedback, 'by', o.labeled_by, 'at', o.created_at) ORDER BY o.created_at) AS list
        FROM agentsql.outcomes o WHERE o.run_id = r.run_id AND coalesce(o.feedback, '') <> '') replies ON true
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('kind', f.kind, 'name', f.name, 'version', f.version, 'summary', f.summary,
          'made_by', f.made_by_agent, 'uses', f.uses, 'worked', f.successes, 'after_run', f.made_after_run,
          'used_by', (SELECT coalesce(jsonb_agg(DISTINCT u.agent_name), '[]') FROM agentsql.feed_uses u WHERE u.post_id = f.post_id))
          ORDER BY f.created_at) AS list
        FROM agentsql.feed_posts f JOIN agentsql.runs t ON t.run_id = f.made_in_run
        WHERE t.root_run_id = r.root_run_id AND (t.run_id = r.run_id OR t.root_run_id = r.run_id)) made ON true
      WHERE ${where.join(' AND ')}
      ORDER BY r.ended_at ${a.after ? 'ASC' : 'DESC'}, r.run_id LIMIT ${limit}`, p);
  },

  approvals: (a, c) => rows(c, `SELECT ap.approval_id, ap.run_id, ap.step_id, ap.policy_name, ap.approver_role, ap.request, ap.status, ap.decided_by,
      ap.decision_reason, ap.expires_at, ap.created_at, ap.decided_at, r.agent_name, left(r.input::text, 200) AS input, s.tool_name, s.map_step_id, s.group_seq
    FROM agentsql.approvals ap JOIN agentsql.runs r USING (run_id) LEFT JOIN agentsql.steps s ON s.step_id = ap.step_id
    WHERE ap.${T} ${a.status === 'all' ? '' : a.status ? 'AND ap.status = $1' : "AND ap.status = 'pending'"}
    ORDER BY ap.created_at DESC LIMIT 100`, a.status && a.status !== 'all' ? [a.status] : []),

  questions: (_a, c) => rows(c, `SELECT s.run_id, s.step_id, s.args->>'question' AS question, s.args->'options' AS options, s.created_at,
      r.agent_name, r.thread_id, left(r.input::text, 200) AS input
    FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
    WHERE s.${T} AND s.tool_name = 'ask_user' AND s.status = 'running' AND r.status = 'waiting' ORDER BY s.created_at DESC LIMIT 100`),
  usage: (a, c) => {
    const days = Math.min(int(a.days, 30), 365);
    return Promise.all([
      rows(c, `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*) FILTER (WHERE parent_run_id IS NULL)::int AS runs,
          count(*) FILTER (WHERE status = 'succeeded' AND parent_run_id IS NULL)::int AS succeeded, round(sum(cost_usd), 4)::float8 AS cost,
          sum(model_calls)::int AS model_calls, sum(tokens_in)::bigint AS tokens_in, sum(tokens_out)::bigint AS tokens_out
        FROM agentsql.runs WHERE ${T} AND created_at > now() - make_interval(days => $1) GROUP BY 1 ORDER BY 1`, [days]),
      rows(c, `SELECT agent_name, count(*) FILTER (WHERE parent_run_id IS NULL)::int AS runs, round(sum(cost_usd), 4)::float8 AS cost,
          round(avg(cost_usd) FILTER (WHERE status = 'succeeded' AND parent_run_id IS NULL), 4)::float8 AS cost_per_success,
          round(avg((status = 'succeeded')::int) FILTER (WHERE parent_run_id IS NULL AND status IN ('succeeded', 'failed', 'budget_exceeded', 'timed_out')), 3)::float8 AS success_rate,
          sum(model_calls)::int AS model_calls
        FROM agentsql.runs WHERE ${T} AND created_at > now() - make_interval(days => $1) GROUP BY 1 ORDER BY cost DESC NULLS LAST`, [days]),
      rows(c, `SELECT coalesce(plan_source, 'memory off') AS plan_source, count(*)::int AS runs,
          round(avg(cost_usd) FILTER (WHERE status = 'succeeded'), 4)::float8 AS cost_per_success, round(avg(model_calls), 1)::float8 AS avg_calls
        FROM agentsql.runs WHERE ${T} AND parent_run_id IS NULL AND sandbox_mode = 'live' AND created_at > now() - make_interval(days => $1) GROUP BY 1 ORDER BY 2 DESC`, [days]),
    ]).then(([daily, agents, plan_sources]) => ({ daily, agents, plan_sources }));
  },
  threads: (_a, c) => rows(c, `SELECT t.thread_id, t.agent_name, t.title, t.status, t.created_by, t.created_at, t.updated_at,
      (SELECT left(m.content, 160) FROM agentsql.messages m WHERE m.thread_id = t.thread_id ORDER BY m.seq DESC LIMIT 1) AS last_message,
      (SELECT count(*)::int FROM agentsql.messages m WHERE m.thread_id = t.thread_id) AS messages
    FROM agentsql.threads t WHERE t.${T} ORDER BY t.updated_at DESC LIMIT 100`),
  // Files a run wrote: a workspace table if the database has one (Pingu's workspace.files), else the
  // latest content each committed write step passed (args with a path and a content).
  // the context graph (docs/design/19-context-graph.md): a node and its neighborhood, search, and lineage; the SQL
  // functions apply the caller's tenant and run access
  graph_search: async (a, c) => rows(c, `SELECT node_id, kind, ref, name, props, degree FROM memory.graph_search($1, NULL, 30)`, [String(a.q ?? '')]),
  graph_node: async (a, c) => {
    const id = a.id ? String(a.id) : (await rows(c, `SELECT memory.graph_node($1, $2) AS id`, [req(a, 'kind'), req(a, 'ref')]))[0]?.id;
    const node = id && (await rows(c, `SELECT node_id, kind, ref, name, props FROM memory.nodes n WHERE n.node_id = $1 AND memory.graph_visible(n)`, [id]))[0];
    if (!node) throw new HttpError(404, 'not in the graph (or not yours to see)');
    const depth = Math.min(Math.max(Number(a.depth ?? 1) || 1, 1), 3);
    const at = a.at ? String(a.at) : null;
    // the knowledge view (default): what's known and made around the node, steps folded into their runs; centered
    // on the run for a step or decision, on the subject for a fact. The activity view: every step, tool and
    // decision, without "informed by" (read in why). Tools, skills and agents have only the activity view.
    const centerId = a.view === 'activity' ? null : (await rows(c, `SELECT memory.view_center($1) AS id`, [id]))[0]?.id;
    const view = centerId ? 'knowledge' : 'activity';
    const center = (await rows(c, `SELECT node_id, kind, ref, name, props, memory.node_label(n) AS label FROM memory.nodes n WHERE n.node_id = $1`,
      [view === 'knowledge' ? centerId : id]))[0];
    const neighbors = view === 'knowledge'
      ? await rows(c, `SELECT depth, edge_id, src, rel, dst, node_id, kind, ref, name, props, confidence, source_run_id, valid_from, valid_to
          , noticed, owner FROM memory.graph_view($1, $2, $3::timestamptz, 80)`, [centerId, depth, at])
      : await rows(c, `SELECT g.depth, g.edge_id, g.src, g.rel, g.dst, g.node_id, g.kind, g.ref, memory.node_label(n) AS name, g.props, g.confidence,
          g.source_run_id, g.valid_from, g.valid_to, false AS noticed
          , (SELECT x.owner FROM memory.edges x WHERE x.edge_id = g.edge_id) AS owner
          FROM memory.neighbors($1, $2, NULL, 'both', $3::timestamptz, 120, ARRAY['informed_by']) g JOIN memory.nodes n ON n.node_id = g.node_id`, [id, depth, at]);
    const lineage = await rows(c, `SELECT l.depth, l.rel, l.node_id, l.kind, l.ref, memory.node_label(n) AS name FROM memory.lineage($1, 6) WITH ORDINALITY l
        JOIN memory.nodes n ON n.node_id = l.node_id ORDER BY l.ordinality`, [id]);
    // why it was done: the decisions behind a step, file, fact, run or decision, and what informed each
    const why = ['step', 'file', 'fact', 'run', 'decision'].includes(node.kind)
      ? await rows(c, `SELECT decision_id, decision, what, decided_by, made_at, informed_by, informed_kind, seq, detail, proof FROM memory.why($1, 20)`, [id]) : [];
    return { node: { ...node, label: (await rows(c, `SELECT memory.node_label(n) AS l FROM memory.nodes n WHERE n.node_id = $1`, [id]))[0]?.l ?? node.name },
             center: { ...center, name: center.label ?? center.name }, view, neighbors, lineage, why,
             viewer: (await rows(c, `SELECT agentsql.principal() AS p`))[0].p };
  },
  app: async (a, c) => (await rows(c, 'SELECT agentsql.get_app($1, $2) AS a', [req(a, 'name'), a.version ? Number(a.version) : null]))[0].a,
  apps: async (_a, c) => rows(c, 'SELECT * FROM agentsql.show_apps()'),
  run_app_views: async (a, c) => rows(c, 'SELECT * FROM agentsql.run_app_views($1)', [req(a, 'id')]),
  app_activity: async (a, c) => rows(c, 'SELECT * FROM agentsql.app_activity($1)', [req(a, 'name')]),
  // the vendor view a tool's calls show in, if the person asking can see it (an approval previews the pending call in it)
  tool_view: async (a, c) => (await rows(c, `SELECT v.name FROM agentsql.show_apps() v WHERE v.name = agentsql.app_for_tool(agentsql.tenant(), $1)`, [req(a, 'tool')]))[0] ?? null,
  graph_overview: async (_a, c) => (await rows(c, `SELECT memory.graph_overview(12) AS o`))[0].o,
  run_files: async (a, c) => {
    const run = (await rows(c, `SELECT coalesce(root_run_id, run_id) AS root, coalesce(thread_id, root_run_id, run_id) AS ws
      FROM agentsql.runs WHERE ${T} AND run_id = $1`, [req(a, 'id')]))[0];
    if (!run) throw new HttpError(404, 'run not found');
    const ws = (await rows(c, `SELECT to_regclass('workspace.files') IS NOT NULL AS ok`))[0].ok;
    if (ws) {
      try {
        // a conversation's files are shared by its messages: each message's run shows the ones it wrote last
        // binary files (base64) come whole, up to the workspace's 10 MB: a cut PDF or image is useless
        // a large file in the file store (blob_key) comes as its preview, marked stored: Studio downloads it whole
        // from /api/file when it's opened
        const bin = `coalesce(to_jsonb(f)->>'encoding', 'utf8') = 'base64'`, stored = `to_jsonb(f)->>'blob_key' IS NOT NULL`;
        const f = await rows(c, `SELECT path, CASE WHEN ${stored} THEN content WHEN ${bin} THEN content ELSE left(content, 400000) END AS content,
            CASE WHEN ${stored} THEN (to_jsonb(f)->>'blob_bytes')::int WHEN ${bin} THEN octet_length(decode(content, 'base64')) ELSE octet_length(content) END AS bytes,
            ${stored} OR (NOT ${bin} AND length(content) > 400000) AS truncated, ${stored} AS stored, f.root_run_id AS workspace,
            coalesce(to_jsonb(f)->>'encoding', 'utf8') AS encoding, updated_at
          FROM workspace.files f WHERE f.${T} AND (f.root_run_id = $2 OR (f.root_run_id = $1 AND EXISTS (
            SELECT 1 FROM agentsql.steps s JOIN agentsql.runs r USING (run_id) WHERE s.step_id = f.step_id AND r.root_run_id = $2)))
          ORDER BY path`, [run.ws, run.root]);
        // an agent that uses the workspace: what it shows is the answer, even none (an earlier message's file,
        // changed later, belongs to the later message). The steps are only for agents that never use it.
        if (f.length || (await rows(c, `SELECT 1 FROM workspace.files WHERE ${T} AND root_run_id IN ($1, $2) LIMIT 1`, [run.ws, run.root])).length) return f;
      } catch { /* a workspace table of another shape, or no access: use the steps */ }
    }
    return rows(c, `SELECT DISTINCT ON (s.args->>'path') s.args->>'path' AS path, left(s.args->>'content', 400000) AS content,
        octet_length(s.args->>'content') AS bytes, length(s.args->>'content') > 400000 AS truncated, s.created_at AS updated_at
      FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
      WHERE r.${T} AND r.root_run_id = $1 AND s.status = 'committed' AND jsonb_typeof(s.args->'path') = 'string' AND jsonb_typeof(s.args->'content') = 'string'
      ORDER BY s.args->>'path', s.created_at DESC`, [run.root]);
  },
  thread: async (a, c) => ({
    thread: (await rows(c, `SELECT * FROM agentsql.threads WHERE ${T} AND thread_id = $1`, [req(a, 'id')]))[0] ?? null,
    messages: await c.client.threadMessages(a.id),
    open_question: (await rows(c, `SELECT s.run_id, s.args->>'question' AS question, s.args->'options' AS options FROM agentsql.steps s
      JOIN agentsql.runs r USING (run_id) WHERE r.thread_id = $1 AND s.tool_name = 'ask_user' AND s.status = 'running' ORDER BY s.created_at DESC LIMIT 1`, [a.id]))[0] ?? null,
  }),

  // the Rules page: what a memory scope reasons with, and what needs a look
  reasoning: async (a, c) => {
    const s = [req(a, 'scope')];
    const problems = await rows(c, 'SELECT * FROM memory.show_problems($1)', s);   // first: it works out what follows, which the rest shows
    const [predicates, rules, mappings, state] = await Promise.all([
      rows(c, `SELECT s.*, p.object_type IS NOT NULL AS binary FROM memory.show_predicates($1) s JOIN memory.predicates p ON p.tenant_id = agentsql.tenant() AND p.scope = $1 AND p.name = s.name ORDER BY s.name`, s),
      rows(c, 'SELECT * FROM memory.show_rules($1)', s), rows(c, 'SELECT * FROM memory.show_mappings($1)', s),
      rows(c, `SELECT status, ms::float8 AS ms, rows, derived_at FROM memory.rules_state WHERE ${T} AND scope = $1`, s)]);
    return { predicates, rules, mappings, problems, state: state[0] };
  },
  proof: async (a, c) => {
    const proof = (await rows(c, 'SELECT s.*, p.tree FROM memory.show_proof($1) s JOIN memory.proofs p ON p.proof_id = $1', [req(a, 'id')]))[0];
    if (!proof) throw new HttpError(404, 'no such proof');
    return proof;
  },
  // the claims an accepted answer made, as they were checked before it went out
  run_claims: async (a, c) => (await rows(c, `SELECT s.args->'claims' AS claims FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
    WHERE r.${T} AND s.run_id = $1 AND s.kind = 'check' AND s.args ? 'claims' AND s.args->>'verdict' = 'approve' ORDER BY s.seq DESC LIMIT 1`, [req(a, 'run_id')]))[0]?.claims ?? [],
  memory_scopes: (_a, c) => rows(c, `SELECT x.name, x.options,
      (SELECT count(*)::int FROM memory.plans p WHERE p.tenant_id = x.tenant_id AND p.scope = x.name) AS plans,
      (SELECT count(*)::int FROM memory.plans p WHERE p.tenant_id = x.tenant_id AND p.scope = x.name AND p.status = 'active') AS active,
      (SELECT count(*)::int FROM memory.facts f WHERE f.tenant_id = x.tenant_id AND f.scope = x.name AND f.valid_to IS NULL
         AND memory.sees(f.owner, agentsql.principal())) AS facts,
      (SELECT count(*)::int FROM memory.plans p WHERE p.tenant_id = x.tenant_id AND p.scope = x.name AND p.status <> 'retired'
         AND coalesce(p.extracted_by, 'template') = 'template') AS template_plans,
      (SELECT count(*)::int FROM memory.extraction_jobs j WHERE j.tenant_id = x.tenant_id AND j.scope = x.name AND j.status IN ('pending', 'running')) AS pending_jobs,
      (SELECT coalesce(jsonb_agg(a.name ORDER BY a.name), '[]') FROM agentsql.agents a WHERE a.tenant_id = x.tenant_id AND a.is_current AND a.memory_scope = x.name) AS agents
    FROM memory.scopes x WHERE x.${T} ORDER BY x.name`),
  // semantic search: which embedding models have vectors here, and whether pgvector compares them
  memory_embeddings: async (_a, c) => ({
    pgvector: (await rows(c, 'SELECT memory.pgvector() AS v'))[0].v,
    models: await rows(c, 'SELECT model, kind, items::int AS items, dims FROM memory.embedding_status()'),
  }),
  memory_stats: async (a, c) => (await rows(c, 'SELECT memory.stats($1) AS s', [req(a, 'scope')]))[0].s,
  memory_series: (a, c) => rows(c, 'SELECT * FROM memory.stats_series($1, $2)', [req(a, 'scope'), int(a.batch, 10)]),
  memory_plans: (a, c) => rows(c, `SELECT plan_id, title, goal_text, status, uses, successes, round(score, 3)::float8 AS score, round(avg_cost_usd, 4)::float8 AS avg_cost_usd,
      round(avg_steps, 1)::float8 AS avg_steps, structure_sig, extracted_by, retired_reason, last_used_at, created_at
    FROM memory.plans WHERE ${T} AND scope = $1 ORDER BY uses DESC, last_used_at DESC NULLS LAST LIMIT 200`, [req(a, 'scope')]),
  memory_plan: async (a, c) => {
    const p = (await rows(c, 'SELECT memory.get_plan($1) AS p', [req(a, 'id')]))[0].p;
    if (!p) throw new HttpError(404, 'plan not found');
    p.provenance = await rows(c, `SELECT pp.run_id, pp.success, round(pp.cost_usd, 4)::float8 AS cost_usd, pp.steps, r.created_at
      FROM memory.plan_provenance pp LEFT JOIN agentsql.runs r USING (run_id) WHERE pp.plan_id = $1 ORDER BY r.created_at DESC NULLS LAST LIMIT 50`, [a.id]);
    return p;
  },
  memory_graphs: (a, c) => rows(c, `SELECT goal_hash, paths, gherkin, graph, updated_at,
      (SELECT goal_text FROM memory.plans p WHERE p.tenant_id = g.tenant_id AND p.scope = g.scope AND p.goal_hash = g.goal_hash LIMIT 1) AS goal_text
    FROM memory.goal_graphs g WHERE g.${T} AND g.scope = $1 ORDER BY paths DESC, updated_at DESC LIMIT 100`, [req(a, 'scope')]),
  // facts and files resting on something that changed since
  memory_outdated: (a, c) => rows(c, `SELECT o.*, CASE o.kind WHEN 'file' THEN memory.graph_node('file', o.id) END AS node_id FROM memory.show_outdated($1) o`, [req(a, 'scope')]),
  // shared facts and the viewer's own (marked personal); nobody else's
  memory_facts: (a, c) => rows(c, `SELECT fact_id, subject, predicate, object, confidence, source, source_run_id, valid_from, valid_to, owner IS NOT NULL AS personal,
      memory.owner_label(owner, agentsql.principal()) AS seen_by
    FROM memory.facts WHERE ${T} AND scope = $1 AND memory.sees(owner, agentsql.principal())
      ${a.subject ? 'AND subject ILIKE $2' : ''} ${a.history === 'true' ? '' : 'AND valid_to IS NULL'}
    ORDER BY valid_from DESC LIMIT 200`, a.subject ? [req(a, 'scope'), `%${a.subject}%`] : [req(a, 'scope')]),
  memory_jobs: (a, c) => rows(c, `SELECT job_id, run_id, plan_id, model, status, attempts, error, round(cost_usd, 5)::float8 AS cost_usd, created_at, finished_at
    FROM memory.extraction_jobs WHERE ${T} AND scope = $1 ORDER BY created_at DESC LIMIT 100`, [req(a, 'scope')]),
  memory_matches: (a, c) => rows(c, `SELECT match_id, run_id, mode, goal, match_kind, returned, created_at FROM memory.match_log
    WHERE ${T} AND scope = $1 ORDER BY created_at DESC LIMIT 100`, [req(a, 'scope')]),
  memory_match: (a, c) => rows(c, `SELECT plan_id, match_kind, round(similarity::numeric, 3)::float8 AS similarity, score, uses, gherkin, graph
    FROM memory.match_plan($1, $2, $3)`, [req(a, 'goal'), req(a, 'scope'), a.mode || 'auto']),
  memory_procedure: (a, c) => rows(c, 'SELECT * FROM memory.match_procedure($1, $2, $3)', [req(a, 'tool'), req(a, 'context'), req(a, 'scope')]),

  templates: async (_a, c) => {
    const dir = c.opts.staticDir ?? studioDir();
    const tdir = dir ? path.join(dir, 'templates') : undefined;
    if (!tdir || !fs.existsSync(tdir)) return [];
    return fs.readdirSync(tdir).filter((f) => f.endsWith('.json')).map((f) => {
      const b = JSON.parse(fs.readFileSync(path.join(tdir, f), 'utf8'));
      return { file: f, name: b.name, description: b.description, notes: b.notes, agents: (b.agents ?? []).map((x: any) => x.name),
        tools: (b.tools ?? []).map((x: any) => ({ name: x.name, kind: x.kind })), skills: (b.skills ?? []).map((x: any) => x.name),
        policies: (b.policies ?? []).length, has_setup: !!b.setup_sql };
    });
  },
  // Installed templates with a newer version shipped in this Studio (a new version of Pingu): a template counts as
  // installed when its main agent exists; it's out of date when the last import recorded another fingerprint, or
  // none (installed before versions were recorded).
  template_updates: async (_a, c) => {
    const dir = c.opts.staticDir ?? studioDir();
    const tdir = dir ? path.join(dir, 'templates') : undefined;
    if (!tdir || !fs.existsSync(tdir)) return [];
    const out: any[] = [];
    for (const f of fs.readdirSync(tdir).filter((f) => f.endsWith('.json'))) {
      const b = JSON.parse(fs.readFileSync(path.join(tdir, f), 'utf8'));
      if (!b.fingerprint || !b.agents?.length) continue;
      const main = b.agents[b.agents.length - 1].name;
      const r = (await rows(c, `SELECT a.version, a.model,
          (SELECT row_to_json(i) FROM (SELECT fingerprint, released, installed_at FROM agentsql.bundle_installs
            WHERE tenant_id = agentsql.tenant() AND name = $2 ORDER BY installed_at DESC LIMIT 1) i) AS installed
        FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = $1 AND a.is_current`, [main, b.name]))[0];
      if (!r || r.installed?.fingerprint === b.fingerprint) continue;
      out.push({ file: f, name: b.name, agent: main, model: r.model, released: b.released ?? null,
        installed_released: r.installed?.released ?? null, installed_at: r.installed?.installed_at ?? null, fingerprint: b.fingerprint });
    }
    return out;
  },
  template: async (a, c) => {
    const dir = c.opts.staticDir ?? studioDir();
    const f = path.basename(String(req(a, 'file')));
    const file = dir ? path.join(dir, 'templates', f) : '';
    if (!file || !fs.existsSync(file)) throw new HttpError(404, 'template not found');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  },
  eval_datasets: (_a, c) => rows(c, `SELECT d.name, d.description, d.created_at,
      (SELECT count(*)::int FROM agentsql.eval_cases x WHERE x.tenant_id = d.tenant_id AND x.dataset = d.name) AS cases
    FROM agentsql.eval_datasets d WHERE d.${T} ORDER BY d.name`),
  eval_cases: (a, c) => rows(c, `SELECT case_id, dataset, input, expected, expected_trajectory, expected_policy, mocks, tags, weight, created_at
    FROM agentsql.eval_cases WHERE ${T} AND dataset = $1 ORDER BY created_at`, [req(a, 'dataset')]),
  scorers: (_a, c) => rows(c, `SELECT name, kind, spec FROM agentsql.scorers WHERE ${T} ORDER BY name`),
  evals: (_a, c) => rows(c, `SELECT e.name, e.agent_name, e.dataset, e.scorers, e.aggregate, e.threshold::float8 AS threshold, e.settings,
      (SELECT to_jsonb(r) FROM (SELECT eval_run_id, agent_version, status, round(score, 3)::float8 AS score, round(cost_usd, 4)::float8 AS cost_usd, started_at, finished_at
         FROM agentsql.eval_runs x WHERE x.tenant_id = e.tenant_id AND x.eval_name = e.name ORDER BY x.started_at DESC LIMIT 1) r) AS last_run
    FROM agentsql.evals e WHERE e.${T} ORDER BY e.name`),
  eval_runs: (a, c) => rows(c, `SELECT eval_run_id, eval_name, agent_name, agent_version, status, round(score, 3)::float8 AS score, scores_by_scorer,
      round(cost_usd, 4)::float8 AS cost_usd, started_at, finished_at
    FROM agentsql.eval_runs WHERE ${T} ${a.eval ? 'AND eval_name = $1' : ''} ORDER BY started_at DESC LIMIT 100`, a.eval ? [a.eval] : []),
  eval_results: (a, c) => rows(c, `SELECT r.case_id, r.repeat, r.run_id, r.scores, round(r.score, 3)::float8 AS score, r.passed, r.notes,
      x.input, x.expected, ru.status AS run_status, ru.output, round(ru.cost_usd, 4)::float8 AS cost_usd
    FROM agentsql.eval_case_results r JOIN agentsql.eval_cases x USING (case_id) LEFT JOIN agentsql.runs ru ON ru.run_id = r.run_id
    WHERE r.eval_run_id = $1 ORDER BY x.created_at, r.repeat`, [req(a, 'id')]),
};

/** Named actions. Arguments come from the JSON body. */
/**
 * A file the person attaches in a chat: saved to the conversation's workspace (Pingu's workspace.files, keyed by
 * the thread) under uploads/, where the agent's file tools and run_python find it. One over 1 MB keeps its bytes in
 * the file store (AGENTSQL_FILE_STORE) when there is one. A PDF, Word or PowerPoint file also gets its text beside it:
 * reading the text is the quickest way in for a model (run_python opens the original, for tables or changes).
 */
async function attachFile(c: Ctx, threadId: string, name: string, data: Buffer, binary: boolean) {
  const th = (await rows(c, `SELECT thread_id FROM agentsql.threads WHERE ${T} AND thread_id = $1`, [threadId]))[0];
  if (!th) throw new HttpError(404, 'conversation not found');
  if (!(await rows(c, `SELECT to_regclass('workspace.files') IS NOT NULL AS ok`))[0].ok) throw new HttpError(400, 'this database has no workspace for files');
  const base = name.split(/[\\/]/).pop()!.normalize('NFKD').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[._-]+/, '').slice(0, 120) || 'file';
  let path = `uploads/${base}`;
  for (let i = 2; (await rows(c, `SELECT 1 FROM workspace.files WHERE root_run_id = $1 AND path = $2`, [th.thread_id, path])).length; i++) {
    const dot = base.lastIndexOf('.');
    path = `uploads/${dot > 0 ? `${base.slice(0, dot)}-${i}${base.slice(dot)}` : `${base}-${i}`}`;
  }
  // text that isn't valid UTF-8 is kept as bytes
  const encoding: 'utf8' | 'base64' = binary || data.toString('utf8').includes('\uFFFD') ? 'base64' : 'utf8';
  const { fileStore, fileKey, INLINE_MAX, previewOf } = await import('./filestore.js');
  const store = data.length > INLINE_MAX ? fileStore() : null;
  let r: { path: string; bytes: number };
  if (store) {
    const tenant = (await rows(c, `SELECT agentsql.tenant() AS t`))[0].t;
    const { key, sha256 } = fileKey(tenant, th.thread_id, data);
    await store.put(key, data);
    r = (await rows(c, `SELECT * FROM workspace.write_ref(agentsql.tenant(), $1, NULL, $2, $3, $4, $5, $6, $7)`,
      [th.thread_id, path, key, data.length, sha256, encoding, previewOf(data, encoding)]))[0];
  } else {
    r = (await rows(c, `SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, $2, $3, $4)`,
      [th.thread_id, path, encoding === 'base64' ? data.toString('base64') : data.toString('utf8'), encoding]))[0];
  }
  if (encoding === 'base64') {
    const { documentText } = await import('./extract.js');
    const text = await documentText(path, data);
    if (text) {
      const tp = `${path}.txt`;
      await rows(c, `SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, $2, $3, 'utf8')`, [th.thread_id, tp, text.slice(0, 1_000_000)]);
      return { path: r.path, bytes: Number(r.bytes), text_path: tp };
    }
  }
  return { path: r.path, bytes: Number(r.bytes) };
}

export const ACTIONS: Record<string, Handler> = {
  // connect a service: a catalog entry or a custom MCP URL. OAuth returns authorize_url, where the browser goes to sign
  // in (the service sends it back to /oauth/callback); a token or an open server is connected right away
  connect: async (a, c) => {
    const origin = String(a.origin ?? '');
    if (!/^https?:\/\/[^/]+$/.test(origin)) throw new HttpError(400, 'origin (where Igloo is open, e.g. http://localhost:7700) is required');
    secretKey(true);   // make the key file now, if there's no key yet
    try {
      return await startConnect(c.client, { connector: a.connector || undefined, name: a.name || undefined, title: a.title || undefined, url: a.url || undefined,
        transport: a.transport || undefined, auth: a.auth || undefined, token: a.token || undefined, header: a.header || undefined,
        agents: Array.isArray(a.agents) && a.agents.length ? a.agents.map(String) : null }, `${origin}/oauth/callback`);
    } catch (e: any) { throw new HttpError(400, String(e.message ?? e)); }
  },
  refresh_connection: async (a, c) => {
    const row = (await rows(c, `SELECT * FROM agentsql.connections WHERE tenant_id = agentsql.tenant() AND name = $1`, [req(a, 'name')]))[0];
    if (!row) throw new HttpError(404, 'no such connection');
    try { return { tools: await syncTools(c.client, row) }; } catch (e: any) { throw new HttpError(400, String(e.message ?? e)); }
  },
  disconnect: async (a, c) => { await disconnect(c.client, req(a, 'name')); return { ok: true }; },
  // which agents may use a connection: a list, or null for every agent
  set_connection_agents: async (a, c) => {
    const agents = Array.isArray(a.agents) && a.agents.length ? a.agents.map(String) : null;
    const r = await rows(c, `UPDATE agentsql.connections SET agents = $2, updated_at = now() WHERE tenant_id = agentsql.tenant() AND name = $1 RETURNING name`, [req(a, 'name'), agents]);
    if (!r.length) throw new HttpError(404, 'no such connection');
    return { ok: true };
  },
  // personal memory: share one of your own (or your group's) facts, or a link noticed in your work, more widely
  // (to: one of your groups; left out, everyone)
  share_fact: async (a, c) => ({ fact_id: (await rows(c, 'SELECT memory.share_fact($1, NULL, $2) AS id', [req(a, 'fact_id'), a.to || null]))[0].id }),
  share_edge: async (a, c) => ({ edge_id: (await rows(c, 'SELECT memory.share_edge($1, NULL, $2) AS id', [req(a, 'edge_id'), a.to || null]))[0].id }),
  create_model: async (a, c) => { await c.client.createModel(req(a, 'name'), req(a, 'provider'), a.options ?? {}, a.secret_ref || undefined); return { ok: true }; },
  delete_model: async (a, c) => {
    const used = await rows(c, `SELECT name FROM agentsql.agents WHERE ${T} AND is_current AND (model = $1 OR options->>'reviewer_model' = $1)`, [req(a, 'name')]);
    if (used.length) throw new HttpError(409, `model ${a.name} is used by ${used.map((r: any) => r.name).join(', ')}; point them at another model first`);
    await c.client.sql(`DELETE FROM agentsql.models WHERE ${T} AND name = $1`, [a.name]);
    return { ok: true };
  },
  create_tool: async (a, c) => ({ version: await c.client.createTool(a as any) }),
  create_agent: async (a, c) => ({ version: await c.client.createAgent(a as any) }),
  set_agent_budget: async (a, c) => {
    const usd = a.usd === null || a.usd === '' || a.usd === undefined ? null : Number(a.usd);
    if (usd !== null && !Number.isFinite(usd)) throw new HttpError(400, 'the budget is an amount in US dollars, or empty for no limit');
    return { version: (await rows(c, 'SELECT agentsql.set_agent_budget($1, $2) AS v', [req(a, 'name'), usd]))[0].v };
  },
  activate_agent_version: async (a, c) => { await c.client.activateAgentVersion(req(a, 'name'), Number(req(a, 'version'))); return { ok: true }; },
  create_policy: async (a, c) => ({ version: await c.client.createPolicy(a as any) }),
  add_policy_test: async (a, c) => { await c.client.createPolicyTest(req(a, 'policy'), a.context ?? {}, req(a, 'expected')); return { ok: true }; },
  delete_policy_test: async (a, c) => { await c.client.sql(`DELETE FROM agentsql.policy_tests WHERE ${T} AND test_id = $1`, [req(a, 'test_id')]); return { ok: true }; },
  test_policies: async (a, c) => c.client.testPolicies(a.policy || undefined),

  confirm_memory: async (a, c) => { await c.client.sql(a.kind === 'file' ? 'SELECT memory.confirm_file($1)' : 'SELECT memory.confirm_fact($1)', [req(a, 'id')]); return { ok: true }; },

  create_predicate: async (a, c) => { await c.client.createPredicate(req(a, 'scope'), req(a, 'name'), req(a, 'def')); return { ok: true }; },
  drop_predicate: async (a, c) => { await c.client.sql('SELECT memory.drop_predicate($1, $2)', [req(a, 'scope'), req(a, 'name')]); return { ok: true }; },
  create_rule: async (a, c) => ({ version: await c.client.createRule(req(a, 'scope'), req(a, 'name'), req(a, 'rule')) }),
  drop_rule: async (a, c) => { await c.client.sql('SELECT memory.drop_rule($1, $2)', [req(a, 'scope'), req(a, 'name')]); return { ok: true }; },
  add_rule_test: async (a, c) => { await c.client.addRuleTest(req(a, 'scope'), req(a, 'rule'), a.given ?? '', req(a, 'expect')); return { ok: true }; },
  drop_rule_test: async (a, c) => { await c.client.sql('SELECT memory.drop_rule_test($1, $2, $3, $4)', [req(a, 'scope'), req(a, 'rule'), a.given ?? '', req(a, 'expected')]); return { ok: true }; },
  test_rules: (a, c) => rows(c, 'SELECT * FROM memory.test_rules($1)', [req(a, 'scope')]),
  decide_rule: async (a, c) => ({ status: (await rows(c, 'SELECT memory.decide_rule($1, $2, $3) AS s', [req(a, 'scope'), req(a, 'name'), a.approve === true]))[0].s }),
  map_tool: async (a, c) => { await c.client.mapTool(req(a, 'scope'), req(a, 'tool'), req(a, 'subject'), req(a, 'fields')); return { ok: true }; },
  unmap_tool: async (a, c) => { await c.client.sql('SELECT memory.unmap_tool($1, $2)', [req(a, 'scope'), req(a, 'tool')]); return { ok: true }; },
  prove: async (a, c) => {
    const found = await c.client.prove(req(a, 'scope'), req(a, 'predicate'), req(a, 'subject'), a.object || undefined);
    const trees = await rows(c, `SELECT proof_id, tree FROM memory.proofs WHERE ${T} AND proof_id = ANY ($1::uuid[])`, [found.map((p) => p.proof_id).filter(Boolean)]);
    return found.map((p) => ({ ...p, tree: trees.find((t: any) => t.proof_id === p.proof_id)?.tree }));
  },

  import_skill: async (a, c) => {
    const { frontmatter, body } = parseSkillMd(req(a, 'skill_md'));
    if (!frontmatter.name || !frontmatter.description) throw new HttpError(400, 'SKILL.md needs name and description in its frontmatter');
    const allowed = frontmatter['allowed-tools'];
    const tools = Array.isArray(allowed) ? allowed.map(String) : typeof allowed === 'string' ? allowed.split(/[\s,]+/).filter(Boolean) : [];
    const version = await c.client.createSkill({ name: frontmatter.name, description: frontmatter.description, body, frontmatter,
      files: a.files ?? {}, tools, status: a.draft ? 'draft' : 'active', source: 'imported' });
    return { name: frontmatter.name, version };
  },
  attach_skill: async (a, c) => { await c.client.attachSkill(req(a, 'agent'), req(a, 'skill')); return { ok: true }; },
  detach_skill: async (a, c) => { await c.client.detachSkill(req(a, 'agent'), req(a, 'skill')); return { ok: true }; },
  publish_skill: async (a, c) => { await c.client.publishSkill(req(a, 'name'), Number(req(a, 'version'))); return { ok: true }; },
  retire_skill: async (a, c) => { await c.client.retireSkill(req(a, 'name')); return { ok: true }; },
  draft_skill_from_plan: async (a, c) => ({ version: await c.client.draftSkillFromPlan(req(a, 'plan_id'), req(a, 'skill_name')) }),

  run_agent: async (a, c) => ({ run_id: await c.client.run(req(a, 'agent'), a.input ?? '', a.options ?? {}) }),
  cancel_run: async (a, c) => { await c.client.sql('SELECT agentsql.cancel_run($1, true, $2)', [req(a, 'run_id'), a.reason ?? 'cancelled in studio']); return { ok: true }; },
  replay_run: async (a, c) => ({ run_id: await c.client.replay(req(a, 'run_id'), a.overrides ?? {}) }),
  replay_diff: async (a, c) => c.client.replayDiff(req(a, 'run_id')),
  record_outcome: async (a, c) => {
    if (a.success === undefined && !String(a.feedback ?? '').trim()) throw new HttpError(400, 'give success, feedback, or both');
    await c.client.recordOutcome(req(a, 'run_id'), a.success === undefined || a.success === null ? null : !!a.success, a.score ?? undefined, a.feedback || undefined);
    return { ok: true };
  },
  decide_approval: async (a, c) => {
    if (!['approve', 'deny'].includes(a.decision)) throw new HttpError(400, 'decision must be approve or deny');
    await c.client.decideApproval(req(a, 'approval_id'), a.decision, a.reason || undefined, a.decided_by || undefined);
    return { ok: true };
  },
  /** Several approvals at once, such as the items of one map_agent call: those in deny_ids are denied, the rest get `decision`. */
  decide_approvals: async (a, c) => {
    if (!['approve', 'deny'].includes(a.decision)) throw new HttpError(400, 'decision must be approve or deny');
    const ids: string[] = Array.isArray(a.approval_ids) ? a.approval_ids.map(String) : [];
    if (!ids.length) throw new HttpError(400, 'approval_ids is a non-empty list');
    const deny = new Set<string>(Array.isArray(a.deny_ids) ? a.deny_ids.map(String) : []);
    for (const id of ids) await c.client.decideApproval(id, deny.has(id) ? 'deny' : a.decision, a.reason || undefined, a.decided_by || undefined);
    return { decided: ids.length };
  },
  answer_question: async (a, c) => ({ answered: await c.client.answerQuestion(req(a, 'run_id'), req(a, 'text')) }),
  start_thread: async (a, c) => ({ thread_id: await c.client.startThread(req(a, 'agent'), a.title || undefined, a.model ? { model: String(a.model) } : {}) }),
  set_thread_model: async (a, c) => { await c.client.setThreadModel(req(a, 'thread_id'), a.model ? String(a.model) : null); return { ok: true }; },
  send_message: async (a, c) => c.client.sendMessage(req(a, 'thread_id'), req(a, 'text')),
  // A file the person attaches in a chat: saved to the conversation's workspace (Pingu's workspace.files,
  // keyed by the thread) under uploads/, where the agent's file tools and run_python find it.
  attach_file: async (a, c) => attachFile(c, req(a, 'thread_id'), String(req(a, 'name')),
    a.encoding === 'base64' ? Buffer.from(String(a.content ?? ''), 'base64') : Buffer.from(String(a.content ?? ''), 'utf8'), a.encoding === 'base64'),

  queue_extraction: async (a, c) => ({ queued: (await rows(c, 'SELECT memory.queue_extraction($1) AS n', [req(a, 'scope')]))[0].n }),
  create_scope: async (a, c) => { await c.client.createMemoryScope(req(a, 'name'), a.options ?? {}); return { ok: true }; },
  retire_plan: async (a, c) => { await c.client.sql('SELECT memory.retire_plan($1)', [req(a, 'plan_id')]); return { ok: true }; },
  promote_plan: async (a, c) => { await c.client.sql('SELECT memory.promote_plan($1)', [req(a, 'plan_id')]); return { ok: true }; },
  forget_run: async (a, c) => c.client.forgetRun(req(a, 'run_id')),

  create_dataset: async (a, c) => { await c.client.sql('SELECT agentsql.create_dataset($1, $2)', [req(a, 'name'), a.description ?? null]); return { ok: true }; },
  add_case: async (a, c) => {
    const opts = Object.fromEntries(Object.entries({ mocks: a.mocks, expected_trajectory: a.expected_trajectory, expected_policy: a.expected_policy, tags: a.tags, weight: a.weight })
      .filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return (await rows(c, 'SELECT agentsql.add_case($1, $2, $3, $4) AS id', [req(a, 'dataset'), j(a.input ?? ''), j(a.expected ?? {}), j(opts)]))[0];
  },
  delete_case: async (a, c) => { await c.client.sql(`DELETE FROM agentsql.eval_cases WHERE ${T} AND case_id = $1`, [req(a, 'case_id')]); return { ok: true }; },
  create_scorer: async (a, c) => { await c.client.sql('SELECT agentsql.create_scorer($1, $2, $3)', [req(a, 'name'), req(a, 'kind'), j(a.spec ?? {})]); return { ok: true }; },
  create_eval: async (a, c) => {
    await c.client.sql('SELECT agentsql.create_eval($1, $2, $3, $4, $5, $6, $7)',
      [req(a, 'name'), req(a, 'agent'), req(a, 'dataset'), j(req(a, 'scorers')), Number(a.threshold ?? 0.8), a.aggregate ?? 'weighted_mean', j(a.settings ?? { sandbox: 'stub', memory: 'off', repeats: 1 })]);
    return { ok: true };
  },
  export_bundle: async (a, c) => exportBundle(c.client, Array.isArray(a.agents) ? a.agents : [req(a, 'agent')], { name: a.name, description: a.description, setup_sql: a.setup_sql, notes: a.notes }),
  export_sql: async (a, c) => {
    const agents: string[] = Array.isArray(a.agents) ? a.agents : [req(a, 'agent')];
    const b = await exportBundle(c.client, agents, { name: a.name ?? agents.join('+') });
    const format = a.format === 'native' ? 'native' : 'sql';
    return { name: b.name, format, sql: bundleToSql(b, { format }), agents: b.agents.length, tools: b.tools.length, policies: b.policies.length, skills: b.skills.length };
  },
  import_sql: async (a, c) => {
    const sql = String(req(a, 'sql'));
    const native = usesNativeSql(sql);
    if (native && !c.opts.consoleDb) throw new HttpError(400, 'this script uses Agentgres statements (CREATE AGENT …): start the studio with --proxy, or export it as SQL');
    const db = native ? c.opts.consoleDb! : c.client.db;
    try { await db.exec(sql); }
    catch (e: any) { throw new HttpError(400, `the script failed and was rolled back: ${String(e.message).replace(/^error: /, '')}`); }
    const agents = /^-- Agents: (.*?)\. Exported/m.exec(sql)?.[1]?.split(', ').filter(Boolean) ?? [];
    return { ok: true, native, agents };
  },
  // Update an installed template to the version this Studio ships: import it again (new versions of its agents,
  // tools and policies; its setup SQL, which is safe to run again), on the model its main agent uses now.
  update_template: async (a, c) => {
    const dir = c.opts.staticDir ?? studioDir();
    const file = dir ? path.join(dir, 'templates', path.basename(String(req(a, 'file')))) : '';
    if (!file || !fs.existsSync(file)) throw new HttpError(404, 'template not found');
    const b = JSON.parse(fs.readFileSync(file, 'utf8'));
    const main = b.agents?.[b.agents.length - 1]?.name;
    const model = main ? (await rows(c, `SELECT model FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND name = $1 AND is_current`, [main]))[0]?.model : undefined;
    try { return await importBundle(c.client, b, { model: model ?? undefined }); }
    catch (e) { throw new HttpError(400, (e as Error).message); }
  },
  import_bundle: async (a, c) => {
    try { return await importBundle(c.client, req(a, 'bundle'), { overwrite: !!a.overwrite, runSetup: a.run_setup !== false, model: a.model || undefined }); }
    catch (e: any) { throw new HttpError(400, e.message); }   // a bad bundle or a definition the database refused
  },
  // AgentSQL Apps: a surface's data (its read actions, as the viewer) and its actions, run with no model
  surface_data: async (a, c) => {
    const s = (await rows(c, 'SELECT agentsql.get_surface($1, $2) AS s', [req(a, 'name'), a.version ? Number(a.version) : null]))[0].s;
    const wanted: string[] | undefined = Array.isArray(a.sources) ? a.sources : undefined;
    const sources = Object.entries<any>(s.spec?.data ?? {}).filter(([k]) => !wanted || wanted.includes(k));
    const out: Record<string, unknown> = {};
    for (const [k, d] of sources) {
      out[k] = await callSurfaceAction(c.client, s.name, d.action, d.args ?? {}, { executor: c.opts.executor, version: s.version });
    }
    return { version: s.version, data: out };
  },
  surface_call: async (a, c) => callSurfaceAction(c.client, req(a, 'name'), req(a, 'action'), a.args ?? {},
    { executor: c.opts.executor, version: a.version ? Number(a.version) : undefined, then: a.then ?? undefined }),
  create_surface: async (a, c) => (await rows(c, 'SELECT agentsql.create_surface($1, $2, $3, $4) AS r',
    [req(a, 'name'), j(req(a, 'spec')), req(a, 'description'), j(a.draft ? { draft: true } : {})]))[0].r,
  accept_surface: async (a, c) => { await c.client.sql('SELECT agentsql.accept_surface($1, $2)', [req(a, 'name'), Number(req(a, 'version'))]); return { ok: true }; },
  pin_surface: async (a, c) => ({ version: (await rows(c, 'SELECT agentsql.pin_surface($1, $2) AS v', [req(a, 'name'), a.version ? Number(a.version) : null]))[0].v }),
  unpin_surface: async (a, c) => { await c.client.sql('SELECT agentsql.unpin_surface($1)', [req(a, 'name')]); return { ok: true }; },

  // MCP Apps (R__23): every call an app makes is a direct run as the viewer, through the gate
  app_call: async (a, c) => callAppTool(c.client, req(a, 'app'), req(a, 'tool'), a.args ?? {},
    { executor: c.opts.executor, version: a.version ? Number(a.version) : undefined }),
  app_ask: async (a, c) => askApp(c.client, req(a, 'app'), req(a, 'question'), a.data ?? {},
    { executor: c.opts.executor, version: a.version ? Number(a.version) : undefined }),
  app_state_get: async (a, c) => ({ value: (await rows(c, 'SELECT agentsql.app_state_get($1, $2, $3) AS v', [req(a, 'app'), req(a, 'key'), !!a.shared]))[0].v }),
  app_state_set: async (a, c) => { await c.client.sql('SELECT agentsql.app_state_set($1, $2, $3, $4)', [req(a, 'app'), req(a, 'key'), a.value === undefined ? null : j(a.value), !!a.shared]); return { ok: true }; },
  accept_app: async (a, c) => { await c.client.sql('SELECT agentsql.accept_app($1, $2)', [req(a, 'name'), Number(req(a, 'version'))]); return { ok: true }; },
  pin_app: async (a, c) => ({ version: (await rows(c, 'SELECT agentsql.pin_app($1, $2) AS v', [req(a, 'name'), a.version ? Number(a.version) : null]))[0].v }),
  unpin_app: async (a, c) => { await c.client.sql('SELECT agentsql.unpin_app($1)', [req(a, 'name')]); return { ok: true }; },
  drop_app: async (a, c) => ({ dropped: (await rows(c, 'SELECT agentsql.drop_app($1) AS d', [req(a, 'name')]))[0].d }),

  run_eval: async (a, c) => {
    const ex = c.opts.executor ?? c.opts.makeExecutor?.();
    if (!ex) throw new HttpError(409, 'no executor: start studio with --executor to run evals here, or use agentsql eval');
    try { return await runEval(c.client, ex, req(a, 'eval'), a.agent_version ? { agentVersion: Number(a.agent_version) } : {}); }
    finally { if (ex !== c.opts.executor) await ex.stop(); }
  },
};

/**
 * Live screens: a server-sent event stream for one surface. Every entity table notifies channel
 * agentsql_apps with "<tenant>:<entity>" when a row changes (no row data). This sends, at most every
 * 250 ms, {"sources": [...]}: the surface's data sources that read a changed entity, which the screen
 * then reloads through its read actions, as the viewer, so it only ever sees rows it may read.
 */
async function live(name: string, rq: http.IncomingMessage, res: http.ServerResponse, c: Ctx) {
  if (!c.client.db.listen) throw new HttpError(501, 'this database connection cannot listen for changes');
  const s = (await rows(c, 'SELECT agentsql.get_surface($1) AS s', [name]))[0].s;
  const tenant = (await rows(c, 'SELECT agentsql.tenant() AS t', []))[0].t as string;
  const data = Object.entries<any>(s.spec?.data ?? {});
  const ent = new Map((await rows(c, `SELECT name, entity FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND is_current AND entity IS NOT NULL AND name = ANY ($1)`,
    [data.map(([, d]) => d.action)])).map((r: any) => [r.name as string, r.entity as string]));
  const byEntity = new Map<string, string[]>();
  for (const [src, d] of data) { const e = ent.get(d.action); if (e) byEntity.set(e, [...(byEntity.get(e) ?? []), src]); }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(`event: ready\ndata: ${JSON.stringify({ entities: [...byEntity.keys()] })}\n\n`);
  let pending = new Set<string>(); let timer: NodeJS.Timeout | undefined;
  const flush = () => { timer = undefined; if (pending.size) res.write(`data: ${JSON.stringify({ sources: [...pending] })}\n\n`); pending = new Set(); };
  const off = await c.client.db.listen('agentsql_apps', (payload) => {
    const i = payload.indexOf(':');
    if (payload.slice(0, i) !== tenant) return;
    for (const src of byEntity.get(payload.slice(i + 1)) ?? []) pending.add(src);
    if (pending.size && !timer) timer = setTimeout(flush, 250);
  });
  const beat = setInterval(() => res.write(': ping\n\n'), 20000);
  const close = () => { clearInterval(beat); if (timer) clearTimeout(timer); void off().catch(() => {}); };
  rq.on('close', close);
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.mp4': 'video/mp4', '.woff2': 'font/woff2' };

/** The built console: dist/studio next to the compiled code, or dist/studio in the repository (not the unbuilt studio/ sources). */
export function studioDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/src/studio.js → dist/studio; src/studio.ts (tsx) → dist/studio in the repository
  for (const c of [path.join(here, '..', 'studio'), path.join(here, '..', 'dist', 'studio')]) {
    if (fs.existsSync(path.join(c, 'index.html')) && fs.existsSync(path.join(c, 'assets'))) return c;
  }
  return undefined;
}

/** Workspace files shown inline (media and PDF): never HTML, SVG or anything else a browser would run. */
const FILE_INLINE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.pdf': 'application/pdf' };

async function serveFile(c: Ctx, url: URL, rq: http.IncomingMessage, res: http.ServerResponse) {
  const ws = url.searchParams.get('workspace') ?? '', fp = url.searchParams.get('path') ?? '';
  const f = (await rows(c, `SELECT content, coalesce(to_jsonb(f)->>'encoding', 'utf8') AS encoding, to_jsonb(f)->>'blob_key' AS blob_key,
      workspace.size(f) AS bytes FROM workspace.files f WHERE f.${T} AND f.root_run_id::text = $1 AND f.path = $2`, [ws, fp]))[0];
  if (!f) throw new HttpError(404, 'no such file');
  const size = Number(f.bytes);
  // An agent wrote this file: it must never run as a page on Studio's origin (its scripts could read the token). Only
  // media and PDF are shown inline, and never as HTML or SVG; everything else downloads. nosniff and a sandboxing CSP
  // keep a browser from treating it as anything else.
  const inlineType = FILE_INLINE[path.extname(fp).toLowerCase()];
  const head = { 'content-type': inlineType ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox; default-src \'none\'',
    'content-disposition': `${inlineType ? 'inline' : 'attachment'}; filename="${path.basename(fp).replace(/[^A-Za-z0-9_.-]/g, '_')}"` };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rq.headers.range ?? ''));
  let range: { start: number; end: number } | undefined;
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return; }
    range = { start, end };
  }
  const status = range ? 206 : 200;
  const len = range ? range.end - range.start + 1 : size;
  const extra = range ? { 'content-range': `bytes ${range.start}-${range.end}/${size}` } : {};
  if (f.blob_key) {
    const { fileStore } = await import('./filestore.js');
    const store = fileStore();
    if (!store) throw new HttpError(503, 'this file is in a file store this server is not set up for (AGENTSQL_FILE_STORE)');
    const body = await store.open(f.blob_key, range);
    res.writeHead(status, { ...head, ...extra, 'content-length': len });
    body.pipe(res);
    return;
  }
  const data = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
  res.writeHead(status, { ...head, ...extra, 'content-length': len });
  res.end(range ? data.subarray(range.start, range.end + 1) : data);
}

export function createStudio(o: StudioOptions): http.Server {
  const ctx: Ctx = { client: o.client, opts: o };
  const gateway = gatewayHandler({ client: o.client, token: o.token, heartbeatMs: o.heartbeatMs });
  const dir = o.staticDir ?? studioDir();
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
  };

  // CREATE / REFRESH CONNECTION from SQL: done here too, with this Studio's page as the sign-in callback
  let origin: string | undefined;
  const connWorker = new ConnectionWorker(o.client.db, { id: 'studio', redirect: () => process.env.AGENTSQL_STUDIO_URL
    ? `${process.env.AGENTSQL_STUDIO_URL.replace(/\/$/, '')}/oauth/callback` : origin && `${origin}/oauth/callback` });
  let timer: NodeJS.Timeout | undefined;
  const server = http.createServer(async (rq, res) => {
    try {
      const url = new URL(rq.url ?? '/', 'http://local');
      const p = url.pathname;
      if (p === '/health') return send(res, 200, { ok: true });
      if (p.startsWith('/v1/')) return gateway(rq, res);
      // where a service sends the browser back after sign-in (the state in the link is the proof: single use)
      if (rq.method === 'GET' && p === '/oauth/callback') {
        let ok = true; let msg: string;
        try {
          const r = await finishConnect(o.client.db, { code: url.searchParams.get('code'), state: url.searchParams.get('state'),
            error: url.searchParams.get('error'), error_description: url.searchParams.get('error_description') });
          msg = `${r.title} is connected: ${r.tools} tool${r.tools === 1 ? '' : 's'} added.`;
        } catch (e: any) { ok = false; msg = String(e.message ?? e); }
        const esc = (t: string) => t.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Agentgres</title><body style="font:15px system-ui;margin:15vh auto;max-width:440px;text-align:center;color:#333">`
          + `<h2>${ok ? 'Connected' : 'Could not connect'}</h2><p>${esc(msg)}</p><p><a href="/#/connections">Back to Connections</a></p>`
          + `<script>try{window.opener&&window.opener.postMessage({agentgres:'connected',ok:${ok}},location.origin);${ok ? 'setTimeout(()=>window.close(),900)' : ''}}catch(e){}</script></body>`);
        return;
      }
      if (p.startsWith('/api/')) {
        if (o.token) {
          const got = (rq.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token');
          if (!sameToken(got, o.token)) throw new HttpError(401, 'unauthorized');
        }
        let m: RegExpMatchArray | null;
        if (rq.method === 'GET' && p === '/api/info') {
          const r = (await o.client.sql(`SELECT agentsql.tenant() AS tenant, agentsql.principal() AS principal,
              (SELECT max(version) FROM agentsql.schema_migrations WHERE kind = 'versioned') AS schema_version`)).rows[0];
          return send(res, 200, { ...r, executor: !!o.executor, native_sql: !!o.consoleDb, evals: !!(o.executor || o.makeExecutor) });
        }
        if (rq.method === 'GET' && (m = p.match(/^\/api\/q\/([a-z_]+)$/))) {
          const h = QUERIES[m[1]];
          if (!h) throw new HttpError(404, `no query ${m[1]}`);
          return send(res, 200, await h(Object.fromEntries(url.searchParams), ctx));
        }
        if (rq.method === 'POST' && (m = p.match(/^\/api\/a\/([a-z_]+)$/))) {
          const h = ACTIONS[m[1]];
          if (!h) throw new HttpError(404, `no action ${m[1]}`);
          return send(res, 200, await h(await readBody(rq), ctx));
        }
        if (rq.method === 'GET' && p === '/api/live') return await live(url.searchParams.get('surface') ?? '', rq, res, ctx);
        // a workspace file's bytes, whole or a byte range (videos), from the database or the file store
        if (rq.method === 'GET' && p === '/api/file') return await serveFile(ctx, url, rq, res);
        // an attachment as its raw bytes (no base64 in JSON, no 15 MB request limit): ?thread_id=&name=
        if (rq.method === 'POST' && p === '/api/upload') {
          const chunks: Buffer[] = []; let n = 0;
          for await (const ch of rq) { n += ch.length; if (n > 1_000_000_000) throw new HttpError(413, 'files are limited to 1 GB'); chunks.push(ch as Buffer); }
          const name = url.searchParams.get('name') ?? 'file';
          const binary = !/^(text\/|application\/(json|csv|xml))/.test(String(rq.headers['content-type'] ?? ''));
          return send(res, 200, await attachFile(ctx, url.searchParams.get('thread_id') ?? '', name, Buffer.concat(chunks), binary));
        }
        if (rq.method === 'POST' && p === '/api/sql') {
          const b = await readBody(rq);
          if (typeof b.sql !== 'string' || !b.sql.trim()) throw new HttpError(400, 'sql is required');
          const db = o.consoleDb ?? o.client.db;
          const t0 = Date.now();
          const r = await db.query(b.sql);
          return send(res, 200, { rows: r.rows, ms: Date.now() - t0, native: !!o.consoleDb });
        }
        throw new HttpError(404, 'not found');
      }
      // the console itself
      if (!dir) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('The studio UI is not built. Run: npm run build:studio'); return; }
      const rel = path.normalize(decodeURIComponent(p)).replace(/^([/\\])+/, '');
      let file = path.join(dir, rel);
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dir, 'index.html');   // client-side routes
      const head = { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'accept-ranges': 'bytes',
        'cache-control': file.endsWith('index.html') || rel.startsWith('appkit') ? 'no-cache' : 'public, max-age=31536000, immutable' };   // the kit's names aren't hashed
      // byte ranges: Safari won't play a video without them
      const size = fs.statSync(file).size;
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(rq.headers.range ?? ''));
      if (m && (m[1] || m[2])) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start >= size || start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return; }
        res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...head, 'content-length': size });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      const err = e as Error;
      const code = /\b(AS\d{3}|MEM\d{3})\b/.exec(err.message)?.[0];
      // a Postgres error the request caused (bad SQL, a constraint, a RAISE) is the caller's to fix: 400;
      // connection, resource and internal errors stay 500
      const sqlstate = typeof (e as any)?.code === 'string' && /^[0-9A-Z]{5}$/.test((e as any).code) ? (e as any).code as string : undefined;
      const status = err instanceof HttpError ? err.status : code === 'AS101' ? 404 : code === 'AS450' ? 403 : code ? 400
        : sqlstate && !/^(08|53|57|58|XX)/.test(sqlstate) ? 400 : 500;
      send(res, status, { error: status >= 500 ? 'internal error' : err.message.replace(/^error: /, ''), ...(code ? { code } : sqlstate ? { sqlstate } : {}) });
    }
  });
  server.on('listening', () => {
    const a = server.address();
    if (a && typeof a === 'object') origin = `http://${a.family === 'IPv6' ? `[${a.address}]` : a.address === '0.0.0.0' ? '127.0.0.1' : a.address}:${a.port}`;
    let busy = false;
    timer = setInterval(() => { if (busy) return; busy = true; connWorker.drain(3).catch(() => 0).finally(() => { busy = false; }); }, 1500);
    timer.unref();
  });
  server.on('close', () => clearInterval(timer));
  return server;
}

/** Compares bearer tokens in constant time (so response timing doesn't reveal how much of a guess was right). */
function sameToken(got: string | null | undefined, want: string): boolean {
  const a = createHash('sha256').update(got ?? '').digest(), b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}
