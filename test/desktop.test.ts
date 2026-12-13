/**
 * The desktop app's packaging (electron-builder.yml): what has to be in the app, and unpacked next to its archive,
 * for Studio, the database and the sandboxes to work once installed. The app itself is checked by building it
 * (npm run desktop:dist) and opening it.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

const cfg = YAML.parse(fs.readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('desktop app packaging', () => {
  it('starts desktop/main.js, and ships the compiled library, Studio and the schema', () => {
    expect(cfg.extraMetadata.main).toBe('desktop/main.js');
    expect(fs.existsSync(new URL('../desktop/main.js', import.meta.url))).toBe(true);
    for (const f of ['desktop/**', 'dist/src/**', 'dist/studio/**', 'sql/**']) expect(cfg.files).toContain(f);
  });

  it('unpacks what loads from disk at run time: the database, the Python and JavaScript sandboxes, the embedding model', () => {
    for (const m of ['@electric-sql/pglite', 'pyodide', 'quickjs-emscripten*', 'onnxruntime-node']) {
      expect(cfg.asarUnpack, m).toContain(`node_modules/${m}/**`);
    }
  });

  it('builds with Electron and electron-builder, and ships the updater', () => {
    expect(pkg.devDependencies.electron).toBeDefined();
    expect(pkg.devDependencies['electron-builder']).toBeDefined();
    expect(pkg.dependencies['electron-updater']).toBeDefined();
  });

  it('keeps every key the API keys window offers in the environment names the runtime reads', () => {
    const main = fs.readFileSync(new URL('../desktop/main.js', import.meta.url), 'utf8');
    const names = [...main.matchAll(/name: '([A-Z_]+)'/g)].map((m) => m[1]);
    expect(names).toContain('ANTHROPIC_API_KEY');
    const src = fs.readdirSync(new URL('../src/', import.meta.url)).map((f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('\n');
    // the AWS SDK reads its own; the rest are read by Agentgres
    for (const n of names.filter((x) => !x.startsWith('AWS_'))) expect(src, n).toContain(n.replace(/_CLIENT_(ID|SECRET)$/, ''));
  });
});
