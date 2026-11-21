import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { AgentSQL } from './client.js';

/** Parsed SKILL.md: YAML frontmatter between --- lines, then the Markdown body. */
export function parseSkillMd(text: string): { frontmatter: Record<string, any>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error('SKILL.md must start with YAML frontmatter between --- lines');
  const frontmatter = (parseYaml(m[1]) ?? {}) as Record<string, any>;
  if (typeof frontmatter.name !== 'string' || !frontmatter.name) throw new Error('SKILL.md frontmatter needs a name');
  if (typeof frontmatter.description !== 'string' || !frontmatter.description) throw new Error('SKILL.md frontmatter needs a description');
  return { frontmatter, body: m[2].replace(/^\s+/, '') };
}

export function renderSkillMd(frontmatter: Record<string, any>, body: string): string {
  return `---\n${stringifyYaml(frontmatter).trimEnd()}\n---\n\n${body.trimEnd()}\n`;
}

const MAX_FILE_BYTES = 256 * 1024;

function readTextFiles(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, readTextFiles(root, relPath));
    else if (relPath !== 'SKILL.md') {
      const buf = fs.readFileSync(path.join(root, relPath));
      if (buf.length > MAX_FILE_BYTES || buf.includes(0)) continue;   // skip large and binary files
      out[relPath] = buf.toString('utf8');
    }
  }
  return out;
}

/**
 * Import an Agent Skills folder (SKILL.md + bundled text files) as a new skill version.
 * `allowed-tools` lists the AgentSQL tools the skill unlocks once loaded.
 */
export async function importSkill(client: AgentSQL, dir: string, opts: { status?: 'active' | 'draft' } = {}) {
  const { frontmatter, body } = parseSkillMd(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
  const folder = path.basename(path.resolve(dir));
  if (frontmatter.name !== folder) throw new Error(`skill name "${frontmatter.name}" must match its folder name "${folder}"`);
  const version = await client.createSkill({
    name: frontmatter.name, description: frontmatter.description, body,
    files: readTextFiles(dir), frontmatter, status: opts.status ?? 'active', source: 'imported',
  });
  return { name: frontmatter.name as string, version };
}

/** Write a skill (current version by default) as an Agent Skills folder: <dir>/<name>/SKILL.md plus its files. */
export async function exportSkill(client: AgentSQL, name: string, dir: string, version?: number) {
  const r = await client.sql('SELECT agentsql.export_skill($1, $2) AS s', [name, version ?? null]);
  const sk = r.rows[0]?.s;
  if (!sk) throw new Error(`skill ${name} not found`);
  const target = path.join(dir, sk.name);
  fs.mkdirSync(target, { recursive: true });
  const { name: _n, description: _d, ...rest } = (sk.frontmatter ?? {}) as Record<string, any>;
  const fm: Record<string, any> = { name: sk.name, description: sk.description, ...rest };
  if (sk.tools?.length) fm['allowed-tools'] = sk.tools.join(' ');
  fs.writeFileSync(path.join(target, 'SKILL.md'), renderSkillMd(fm, sk.body));
  for (const [rel, content] of Object.entries(sk.files ?? {})) {
    if (rel.includes('..')) continue;
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), String(content));
  }
  return target;
}
