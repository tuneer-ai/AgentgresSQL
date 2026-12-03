import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

/** A bundle as a .zip: agentsql.json, plus each skill as a SKILL.md folder for people who want to read or reuse it. */
export function bundleZip(bundle: any): Blob {
  const files: Record<string, Uint8Array> = { 'agentsql.json': strToU8(JSON.stringify(bundle, null, 2)) };
  if (bundle.setup_sql) files['setup.sql'] = strToU8(bundle.setup_sql);
  for (const s of bundle.skills ?? []) {
    const fm = [`name: ${s.name}`, `description: ${JSON.stringify(s.description)}`, ...(s.tools?.length ? [`allowed-tools: ${s.tools.join(' ')}`] : [])].join('\n');
    files[`skills/${s.name}/SKILL.md`] = strToU8(`---\n${fm}\n---\n\n${s.body}`);
    for (const [p, c] of Object.entries<string>(s.files ?? {})) files[`skills/${s.name}/${p}`] = strToU8(c);
  }
  return new Blob([zipSync(files)], { type: 'application/zip' });
}

export function download(blob: Blob, name: string) {
  // the link must be in the document for Firefox, and the URL must outlive the click for Safari
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}

export type ZipContent = { kind: 'bundle'; bundle: any } | { kind: 'skill'; skillMd: string; files: Record<string, string>; folder: string }
  | { kind: 'sql'; sql: string; file: string };

/** Read an upload: an exported SQL script (.sql), an Agentgres bundle (.json, or a .zip with agentsql.json), or an Agent Skills folder (SKILL.md and its files). */
export async function readUpload(file: File): Promise<ZipContent> {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (file.name.endsWith('.sql')) return { kind: 'sql', sql: strFromU8(buf), file: file.name };
  if (file.name.endsWith('.json')) return { kind: 'bundle', bundle: JSON.parse(strFromU8(buf)) };
  const entries = unzipSync(buf);
  const names = Object.keys(entries).filter((n) => !n.endsWith('/') && !n.includes('__MACOSX'));
  const json = names.find((n) => n === 'agentsql.json' || n.endsWith('/agentsql.json'));
  if (json) return { kind: 'bundle', bundle: JSON.parse(strFromU8(entries[json])) };
  const md = names.filter((n) => n.endsWith('SKILL.md')).sort((a, b) => a.length - b.length)[0];
  if (!md) throw new Error('The .zip has neither agentsql.json (an agent bundle) nor SKILL.md (a skill folder).');
  const root = md.slice(0, -'SKILL.md'.length);
  const files: Record<string, string> = {};
  for (const n of names) if (n !== md && n.startsWith(root)) files[n.slice(root.length)] = strFromU8(entries[n]);
  return { kind: 'skill', skillMd: strFromU8(entries[md]), files, folder: root.replace(/\/$/, '') || file.name.replace(/\.zip$/, '') };
}
