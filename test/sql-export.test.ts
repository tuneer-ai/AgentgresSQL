/**
 * Exporting an agent as SQL and running the script on another database recreates the same
 * definitions: exporting again from the target gives the same bundle. Both formats: plain SQL
 * (function calls) and native SQL (translated by agentsql-proxy, if it is built).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportBundle } from '../src/bundles.js';
import { bundleToSql, sqlText, usesNativeSql } from '../src/sql-export.js';
import { makeEnv, openTestDb } from './helpers.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let env: Awaited<ReturnType<typeof makeEnv>>;
beforeAll(async () => { env = await makeEnv(); }, 60000);
afterAll(async () => { await env?.close(); });

const bin = process.env.AGENTSQL_PROXY_BIN ?? new URL('../proxy/target/release/agentsql-proxy', import.meta.url).pathname;
const haveProxy = fs.existsSync(bin);
// ignore the bundle name, and the order of "required" lists (the native OUTPUT form lists them in field order)
const strip = (b: any) => JSON.parse(JSON.stringify({ ...b, name: undefined, fingerprint: undefined }, (k, v) => (k === 'required' && Array.isArray(v) ? [...v].sort() : v)));

describe('SQL export', () => {
  it('quotes text so it survives quotes, newlines and dollar signs', () => {
    expect(sqlText("plain")).toBe("'plain'");
    expect(sqlText(null)).toBe('NULL');
    expect(sqlText("it's\nfine")).toBe("$$it's\nfine$$");
    expect(sqlText('costs $$5')).toBe("'costs $$5'");
    expect(sqlText("a $$ b\n'c'")).toBe("$q$a $$ b\n'c'$q$");
  });

  it('recreates an agent with its subagent, tools, skill, policies and tests on another database, and can run again', async () => {
    await env.client.sql(`SELECT agentsql.attach_skill('refund_agent', 'refund-procedure')`).catch(() => {});
    const source = await exportBundle(env.client, ['refund_agent'], { name: 'refund' });
    const sql = bundleToSql(source);
    expect(usesNativeSql(sql)).toBe(false);
    expect(sql).toMatch(/^BEGIN;$/m);
    const target = await openTestDb();
    try {
      await target.db.exec(sql);
      expect(strip(await exportBundle(target, ['refund_agent'], { name: 'x' }))).toEqual(strip(source));
      // again: new versions, the same definitions, no duplicate tests
      await target.db.exec(sql);
      const again = await exportBundle(target, ['refund_agent'], { name: 'x' });
      expect(strip(again)).toEqual(strip(source));
      expect(again.fingerprint).toBe(source.fingerprint);   // same content, same fingerprint: no false "new version"
      const v = await target.sql(`SELECT max(version) AS v FROM agentsql.agents WHERE name = 'refund_agent'`);
      expect(v.rows[0].v).toBe(2);
      // the agent runs there: policy tests pass
      expect((await target.testPolicies()).failed).toBe(0);
    } finally { await target.close(); }
  }, 60000);

  it('keeps a model that already exists on the target', async () => {
    const source = await exportBundle(env.client, ['refund_agent'], { name: 'refund' });
    const target = await openTestDb();
    try {
      await target.createModel(source.models[0].name, 'anthropic', { name: 'their-own-model' }, 'env:THEIR_KEY');
      await target.db.exec(bundleToSql(source));
      const m = (await target.sql(`SELECT options, secret_ref FROM agentsql.models WHERE name = $1`, [source.models[0].name])).rows[0];
      expect(m).toMatchObject({ options: { name: 'their-own-model' }, secret_ref: 'env:THEIR_KEY' });
    } finally { await target.close(); }
  }, 60000);

  it.skipIf(!haveProxy)('writes native SQL that the proxy translates into the same definitions', async () => {
    const source = await exportBundle(env.client, ['refund_agent'], { name: 'refund' });
    const sql = bundleToSql(source, { format: 'native' });
    expect(usesNativeSql(sql)).toBe(true);
    expect(sql).toMatch(/^CREATE AGENT refund_agent/m);
    const translated = execFileSync(bin, ['translate'], { input: sql, encoding: 'utf8' });
    const target = await openTestDb();
    try {
      await target.db.exec(translated);
      expect(strip(await exportBundle(target, source.agents.map((a: any) => a.name), { name: 'x' }))).toEqual(strip(source));
    } finally { await target.close(); }
  }, 60000);

  it.skipIf(!haveProxy)('writes every object as an Agentgres statement: models, memory scopes and skills with their files too', async () => {
    const src = await openTestDb();
    try {
      await src.createModel('scripted', 'scripted');
      await setupSuper(src, { model: 'scripted' });
      const source = await exportBundle(src, [SUPER_AGENT], { name: 'pingu' });
      const sql = bundleToSql(source, { format: 'native' });
      expect(sql).toMatch(/^CREATE MODEL IF NOT EXISTS scripted PROVIDER scripted;$/m);
      expect(sql).toMatch(/^CREATE MEMORY SCOPE IF NOT EXISTS super_memory/m);
      expect(sql).toMatch(/^CREATE SKILL "data-analysis"$/m);
      expect(sql).toMatch(/^  FILE 'scripts\/profile\.py' AS \$/m);
      expect(sql).not.toMatch(/agentsql\.create_(model|skill|tool|agent|policy)\(|memory\.create_scope\(/);   // no function calls left
      const translated = execFileSync(bin, ['translate'], { input: sql, encoding: 'utf8' });
      const target = await openTestDb();
      try {
        await target.createModel('scripted', 'scripted', { kept: true });   // the target's own model is kept
        await target.db.exec(translated);
        expect(strip(await exportBundle(target, [SUPER_AGENT], { name: 'x' }))).toEqual(strip({ ...source, models: source.models.map((m: any) => ({ ...m, options: { kept: true } })) }));
        await target.db.exec(translated);   // and again: new versions, nothing fails
      } finally { await target.close(); }
    } finally { await src.close(); }
  }, 120000);
});
