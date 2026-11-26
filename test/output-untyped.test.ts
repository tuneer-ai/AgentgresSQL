// An output field with no type (any JSON) holding arrays, objects or decimals passes the output check;
// an integer field still rejects a fraction.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); });
afterAll(async () => { await c?.close(); });

it('accepts any JSON in an untyped field, and checks integer fields', async () => {
  const check = async (schema: unknown, out: unknown) =>
    (await c.sql('SELECT agentsql.validate_output($1, $2) AS e', [JSON.stringify(schema), JSON.stringify(out)])).rows[0].e;
  const untyped = { type: 'object', properties: { result: {} } };
  expect(await check(untyped, { result: [{ p90: 439.43 }] })).toBeNull();
  expect(await check(untyped, { result: { a: 1.5 } })).toBeNull();
  expect(await check(untyped, { result: 'west' })).toBeNull();
  const int = { type: 'object', properties: { n: { type: 'integer' } } };
  expect(await check(int, { n: 3 })).toBeNull();
  expect(await check(int, { n: 3.5 })).toMatch(/must be an integer/);
});
