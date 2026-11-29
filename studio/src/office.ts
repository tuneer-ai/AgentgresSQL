/** Reading Office files (Excel, Word, PowerPoint) in the browser, for previews: values and text only. */

/** An Office file's zip: its parts read in the browser (entries inflated with DecompressionStream, XML with DOMParser). */
export async function openZip(blob: Blob) {
  const buf = new Uint8Array(await blob.arrayBuffer()); const dv = new DataView(buf.buffer);
  let eocd = buf.length - 22; while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip');
  const entries = new Map<string, { method: number; size: number; at: number }>();
  let p = dv.getUint32(eocd + 16, true);
  for (let n = dv.getUint16(eocd + 10, true); n > 0; n--) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), nameLen = dv.getUint16(p + 28, true);
    const extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    entries.set(new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen)), { method, size, at: local });
    p += 46 + nameLen + extra + comment;
  }
  const read = async (name: string) => {
    const e = entries.get(name); if (!e) return null;
    const start = e.at + 30 + dv.getUint16(e.at + 26, true) + dv.getUint16(e.at + 28, true);
    const raw = buf.subarray(start, start + e.size);
    if (e.method === 0) return new TextDecoder().decode(raw);
    return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  };
  const xml = async (name: string) => { const t = await read(name); return t ? new DOMParser().parseFromString(t, 'application/xml') : null; };
  return { read, xml };
}

export async function readXlsx(blob: Blob): Promise<{ name: string; rows: string[][] }[]> {
  const { xml } = await openZip(blob);
  const shared = [...(await xml('xl/sharedStrings.xml'))?.getElementsByTagName('si') ?? []].map((si) => [...si.getElementsByTagName('t')].map((t) => t.textContent ?? '').join(''));
  const wb = await xml('xl/workbook.xml'); const rels = await xml('xl/_rels/workbook.xml.rels');
  const target = (id: string) => [...rels?.getElementsByTagName('Relationship') ?? []].find((r) => r.getAttribute('Id') === id)?.getAttribute('Target') ?? '';
  const out: { name: string; rows: string[][] }[] = [];
  for (const sh of [...wb?.getElementsByTagName('sheet') ?? []].slice(0, 10)) {
    const t = target(sh.getAttribute('r:id') ?? '');
    const doc = await xml('xl/' + t.replace(/^\/?xl\//, '')); if (!doc) continue;
    const rows: string[][] = [];
    for (const r of [...doc.getElementsByTagName('row')].slice(0, 500)) {
      const row: string[] = [];
      for (const c of r.getElementsByTagName('c')) {
        const ref = c.getAttribute('r') ?? ''; const col = ref.replace(/\d+/g, '').split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        const f = c.getElementsByTagName('f')[0]?.textContent;
        // a formula nothing has computed yet (a file written by code, never opened in Excel): show the formula
        const v = c.getElementsByTagName('v')[0]?.textContent ?? (f ? '=' + f : [...c.getElementsByTagName('t')].map((x) => x.textContent).join(''));
        row[col >= 0 ? col : row.length] = c.getAttribute('t') === 's' ? shared[Number(v)] ?? '' : c.getAttribute('t') === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v ?? '';
      }
      rows.push(Array.from(row, (x) => x ?? ''));
    }
    out.push({ name: sh.getAttribute('name') ?? `Sheet ${out.length + 1}`, rows });
  }
  return out;
}
const local = (el: Element, name: string) => [...el.getElementsByTagName('*')].filter((x) => x.localName === name);
const kids = (el: Element, name: string) => [...el.children].filter((x) => x.localName === name);
const textOf = (el: Element) => local(el, 't').map((t) => t.textContent ?? '').join('');

export type DocBlock = { kind: 'h'; level: number; text: string } | { kind: 'p' | 'li'; text: string } | { kind: 'table'; rows: string[][] };
/** A Word document's text: headings, paragraphs, list items and tables, in order (no formatting or images). */
export async function readDocx(blob: Blob): Promise<DocBlock[]> {
  const doc = await (await openZip(blob)).xml('word/document.xml');
  const body = doc && local(doc.documentElement, 'body')[0];
  if (!body) throw new Error('no document body');
  const out: DocBlock[] = [];
  for (const el of [...body.children].slice(0, 2000)) {
    if (el.localName === 'p') {
      const text = textOf(el); const style = local(el, 'pStyle')[0]?.getAttribute('w:val') ?? '';
      if (!text.trim()) continue;
      const h = style === 'Title' ? 0 : Number(style.match(/^Heading(\d)$/)?.[1] ?? -1);
      out.push(h >= 0 ? { kind: 'h', level: h, text } : /List/.test(style) || local(el, 'numPr').length ? { kind: 'li', text } : { kind: 'p', text });
    } else if (el.localName === 'tbl') {
      out.push({ kind: 'table', rows: kids(el, 'tr').map((tr) => kids(tr, 'tc').map(textOf)) });
    }
  }
  return out;
}
export type Slide = { title: string; lines: string[]; chart: boolean; picture: boolean; table: boolean; notes?: string };
/** A PowerPoint deck's slides, in order: each one's title, text, and what else is on it (no layout). */
export async function readPptx(blob: Blob): Promise<Slide[]> {
  const z = await openZip(blob);
  const pres = await z.xml('ppt/presentation.xml'); const rels = await z.xml('ppt/_rels/presentation.xml.rels');
  if (!pres || !rels) throw new Error('not a deck');
  const target = (id: string) => [...rels.getElementsByTagName('Relationship')].find((r) => r.getAttribute('Id') === id)?.getAttribute('Target') ?? '';
  const out: Slide[] = [];
  for (const sid of local(pres.documentElement, 'sldId').slice(0, 200)) {
    const file = 'ppt/' + target(sid.getAttribute('r:id') ?? '').replace(/^\/?ppt\//, '');
    const doc = await z.xml(file); if (!doc) continue;
    const texts = local(doc.documentElement, 'sp').map((sp) => local(sp, 'p').map(textOf).filter((t) => t.trim())).filter((x) => x.length);
    const srels = await z.xml(file.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels'));
    const notesTarget = [...srels?.getElementsByTagName('Relationship') ?? []].find((r) => /notesSlide/.test(r.getAttribute('Type') ?? ''))?.getAttribute('Target');
    const notesDoc = notesTarget ? await z.xml('ppt/' + notesTarget.replace(/^\.\.\//, '')) : null;
    const notes = notesDoc ? local(notesDoc.documentElement, 'sp').map((sp) => local(sp, 'p').map(textOf).join('\n')).filter((t) => t.trim() && !/^\d+$/.test(t.trim())).join('\n') : '';
    out.push({ title: texts[0]?.join(' ') ?? '', lines: texts.slice(1).flat(), chart: local(doc.documentElement, 'chart').length > 0,
      picture: local(doc.documentElement, 'pic').length > 0, table: local(doc.documentElement, 'tbl').length > 0, ...(notes ? { notes } : {}) });
  }
  return out;
}
