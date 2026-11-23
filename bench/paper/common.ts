/** Shared helpers for the paper's experiments. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from '../../src/client.js';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const ADMIN = process.env.AGENTSQL_BENCH_PG ?? 'postgres://postgres@localhost:55432/postgres';

/** A fresh Postgres database with the AgentSQL schema. */
export async function freshDb(tag: string): Promise<{ client: AgentSQL; url: string }> {
  const name = `bench_${tag}_${Date.now()}`;
  const a = await AgentSQL.open(ADMIN, {}, { migrate: false });
  await a.sql(`CREATE DATABASE ${name}`);
  await a.close();
  const u = new URL(ADMIN);
  u.pathname = `/${name}`;
  return { client: await AgentSQL.open(u.toString()), url: u.toString() };
}

export function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(s.length, 1);
  return { n: s.length, mean: round(mean), p50: round(q(0.5)), p90: round(q(0.9)), p99: round(q(0.99)), max: round(s.at(-1) ?? 0) };
}
export const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
export const now = () => Number(process.hrtime.bigint()) / 1e6;   // ms

export function save(name: string, data: unknown) {
  const dir = path.join(here, 'results');
  fs.mkdirSync(dir, { recursive: true });
  const env = { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, mem_gb: Math.round(os.totalmem() / 2 ** 30), node: process.version, at: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ env, ...(data as object) }, null, 2));
  console.log(JSON.stringify(data, null, 2));
}
