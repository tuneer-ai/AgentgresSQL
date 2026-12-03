/**
 * Regenerate Pingu's Studio template (studio/public/templates/super.json) from examples/super.ts:
 *   npm run build:pingu
 * Run it whenever Pingu changes (its tools, instructions, policies, skills or setup SQL); the test "the Studio
 * template is exactly this setup, exported" fails until you do. The release date moves only when the content
 * (the fingerprint) changes, so Studio shows "a new version of Pingu is available" exactly when there is one.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

delete process.env.SEARXNG_URL;   // the template is the same whatever this machine has configured
const { AgentSQL } = await import('../src/client.js');
const { superTemplate } = await import('../examples/super.js');

const file = fileURLToPath(new URL('../studio/public/templates/super.json', import.meta.url));
const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
const c = await AgentSQL.open('pglite');
const b = await superTemplate(c);
const same = before?.fingerprint === b.fingerprint;
b.released = same && before?.released ? before.released : new Date().toISOString().slice(0, 10);
fs.writeFileSync(file, JSON.stringify(b, null, 2) + '\n');
console.log(same ? `Pingu unchanged (released ${b.released})` : `Pingu ${b.released}: new version, fingerprint ${b.fingerprint.slice(0, 12)}`);
await c.close();
process.exit(0);
