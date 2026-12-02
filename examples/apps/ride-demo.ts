/**
 * Ride hailing in Chicago, live: an agent builds the app (examples/apps/ride-app.ts, the define_* calls
 * Pingu makes with the build-app skill), 20 simulated drivers go online around the city and move, simulated
 * riders request rides, automations dispatch each request to the nearest available driver, and drivers pick
 * up and complete their rides. Open the Studio link it prints: the ride and drive screens (full screen:
 * #/app/ride) update live as all this happens. You are the rider "you": request a ride from the screen
 * (your browser's location, or a Chicago point if it has none).
 *
 *   npx tsx examples/apps/ride-demo.ts                       # in memory (PGlite)
 *   npx tsx examples/apps/ride-demo.ts postgres://…          # a Postgres database (the app's tables persist)
 *   PORT=7700 RIDERS_EVERY=4 npx tsx examples/apps/ride-demo.ts
 *
 * The simulation is a demo only: it calls the same actions, through the same screens and rules, as people would.
 */
import { AgentSQL } from '../../src/client.js';
import { Executor } from '../../src/executor.js';
import { ScriptedModel, type Script } from '../../src/models.js';
import { createStudio } from '../../src/studio.js';
import { rideApp } from './ride-app.js';

// a database: postgres://… or pglite (in memory); anything else (a pasted "# comment", say) is refused
const db = process.argv[2] ?? 'pglite';
if (!/^(postgres(ql)?:\/\/|pglite)/.test(db)) {
  console.error(`ride-demo: "${db}" isn't a database. Run with no argument (in memory) or a postgres://user@host:port/db URL.`);
  process.exit(1);
}
const port = Number(process.env.PORT ?? 7700);
const ridersEvery = Number(process.env.RIDERS_EVERY ?? 5) * 1000;
const LOOP = { lat: 41.8781, lng: -87.6298 };

// an agent that makes the calls it's given (stands in for Pingu's model, so the demo needs no API key)
const caller: Script = (s) => {
  const spec = JSON.parse(String(s.input));
  const done = s.steps.filter((x) => x.kind === 'tool');
  if (done.length < spec.calls.length) return { toolCalls: [{ name: spec.calls[done.length].tool, args: spec.calls[done.length].args ?? {} }] };
  return { final: { answer: JSON.stringify(done.map((x) => ({ tool: x.tool, status: x.status, message: x.error?.message ?? null }))) } };
};

const c = await AgentSQL.open(db);
await c.createModel('scripted', 'scripted').catch(() => {});
const ex = new Executor({ db: c.db, id: 'ride-demo', model: new ScriptedModel({ app_builder: caller }), pollMs: 150 });

// 1. the agent builds the app
if (!(await c.sql(`SELECT 1 FROM agentsql.surfaces WHERE name = 'ride'`)).rows.length) {
  await c.createAgent({ name: 'app_builder', model: 'scripted', instructions: 'build apps', tools: [], build_apps: true, max_defined: 100, max_steps: 80 } as any);
  const id = await c.run('app_builder', JSON.stringify({ calls: rideApp({ withinKm: 8, expireAfterSeconds: 90 }) }));
  await ex.runUntilIdle();
  const out = JSON.parse((await c.getRun(id)).output?.answer ?? '[]') as any[];
  const bad = out.filter((x) => x.status !== 'committed');
  if (bad.length || !out.length) throw new Error(`building the app failed: ${JSON.stringify(bad)}`);
  console.log(`built the app: ${out.length} definitions (entities, actions, automations, screens)`);
}

// 2. people press things on screens. Each call names who is pressing (for this statement only), so the
// studio's own viewer and the simulation never mix.
async function press(who: string, screen: string, action: string, args: Record<string, unknown> = {}): Promise<any> {
  const id = (await c.sql(`SELECT agentsql.call_surface_action($2, $3, $4) AS id FROM (SELECT set_config('agentsql.principal', $1, true)) x`,
    [who, screen, action, JSON.stringify(args)])).rows[0].id as string;
  await ex.runOne(id, { claimRetries: 20, retryDelayMs: 25 });
  const r = await c.getRun(id);
  return r.output?.ok ? r.output.result : undefined;
}
const jitter = (km: number) => (Math.random() - 0.5) * 2 * km / 111;
const around = (p: { lat: number; lng: number }, km: number) => ({ lat: p.lat + jitter(km), lng: p.lng + jitter(km) / 0.74 });

const NAMES = ['Ava', 'Ben', 'Cruz', 'Dee', 'Eli', 'Fay', 'Gus', 'Hana', 'Ivy', 'Jon', 'Kai', 'Lia', 'Max', 'Nia', 'Oz', 'Pia', 'Quin', 'Raj', 'Sol', 'Tess'];
const CARS = ['Prius', 'Camry', 'Civic', 'Model 3', 'Ioniq 5', 'Corolla', 'Accord', 'Bolt'];
type Driver = { who: string; id: string; lat: number; lng: number; target?: { lat: number; lng: number }; since?: number };
const drivers: Driver[] = [];
for (const [i, n] of NAMES.entries()) {
  const who = `driver_${n.toLowerCase()}`;
  const mine = (await press(who, 'drive', 'my_driver')) as any[] | undefined;
  let d = mine?.[0];
  const p = around(LOOP, 9);
  if (!d) d = await press(who, 'drive', 'go_online', { name: n, vehicle: CARS[i % CARS.length], lat: p.lat, lng: p.lng });
  if (d) drivers.push({ who, id: d.id, lat: d.lat ?? p.lat, lng: d.lng ?? p.lng });
}
console.log(`${drivers.length} drivers online around Chicago`);

// 3. the studio, as the rider "you" (in memory, the one connection acts as you; on Postgres, a client of its own)
let viewer = c;
if (db === 'pglite' || db.startsWith('pglite')) await c.actAs('you');
else viewer = await AgentSQL.open(db, { principal: 'you' }, { migrate: false });
const studio = createStudio({ client: viewer, executor: ex });
studio.listen(port, '127.0.0.1', () => {
  console.log(`\nStudio: http://127.0.0.1:${port}/#/apps/ride   (the rider screen; drivers: #/apps/drive; full screen: #/app/ride)`);
});
ex.start();

// 4. the simulation: one pass at a time (a pass waits for the last), so it never piles up
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let tick = 0;
void (async () => { for (;;) {
  tick++;
  try {
    for (const d of drivers) {
      const rides = ((await press(d.who, 'drive', 'my_rides')) ?? []) as any[];
      const ride = rides.find((r) => ['assigned', 'picked_up'].includes(r.status));
      if (ride?.status === 'assigned') {
        // drive to the pickup, then pick up
        d.target = { lat: ride.pickup_lat, lng: ride.pickup_lng };
        if (Math.hypot(d.lat - ride.pickup_lat, d.lng - ride.pickup_lng) < 0.002) await press(d.who, 'drive', 'pick_up', { id: ride.id });
      } else if (ride?.status === 'picked_up') {
        d.target = { lat: ride.dropoff_lat ?? ride.pickup_lat, lng: ride.dropoff_lng ?? ride.pickup_lng };
        if (Math.hypot(d.lat - d.target.lat, d.lng - d.target.lng) < 0.002) { await press(d.who, 'drive', 'complete_ride', { id: ride.id }); d.target = around(LOOP, 9); }
      } else if (!d.target || Math.random() < 0.05) d.target = around(LOOP, 9);   // cruise
      // move a step toward the target (about 300 m a tick)
      const t = d.target!, dl = t.lat - d.lat, dg = t.lng - d.lng, dist = Math.hypot(dl, dg), step = 0.003;
      if (dist > 0) { const f = Math.min(1, step / dist); d.lat += dl * f; d.lng += dg * f; }
      if (tick % 2 === 0 || ride) await press(d.who, 'drive', 'move_to', { id: d.id, lat: d.lat, lng: d.lng });
    }
  } catch (e) { console.error('simulation:', (e as Error).message); }
  await sleep(1500);
} })();

let riderN = 0;
void (async () => { for (;;) {
  await sleep(ridersEvery);
  const who = `rider_${(riderN++ % 30) + 1}`;
  const from = around(LOOP, 7), to = around(LOOP, 9);
  const r = await press(who, 'ride', 'request_ride', { pickup_lat: from.lat, pickup_lng: from.lng, dropoff_lat: to.lat, dropoff_lng: to.lng }).catch(() => undefined);
  if (r) console.log(`${who} requested a ride (fare ${r.fare})`);
} })();

process.on('SIGINT', async () => { studio.close(); await ex.stop(); await c.close(); process.exit(0); });
