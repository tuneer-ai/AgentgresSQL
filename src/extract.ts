/**
 * The text of a document a person attaches: PDF (pdfjs-dist), Word (.docx) and PowerPoint (.pptx) (their XML,
 * read from the zip with node:zlib). The sandbox's Python can't read these (no pypdf or python-docx), and a
 * model that can't open an attachment flails: it tries modules that aren't there, then guesses. So an attached
 * document gets a text copy beside it in the workspace, and the model reads that.
 */
import { inflateRawSync } from 'node:zlib';

const MAX_CHARS = 1_000_000;

/** The text of a document, or null for a kind this doesn't read (or one with no text, like a scanned PDF). */
export async function documentText(name: string, bytes: Uint8Array): Promise<string | null> {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  let text: string | null = null;
  try {
    if (ext === 'pdf') text = await pdfText(bytes);
    else if (ext === 'docx') text = officeText(bytes, (n) => n === 'word/document.xml', 'w:p');
    else if (ext === 'pptx') text = officeText(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n), 'a:p', true);
  } catch { return null; }   // a damaged or encrypted file: no text copy, the original is still there
  text = text?.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() ?? null;
  return text ? text.slice(0, MAX_CHARS) : null;
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, verbosity: 0 } as any);
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    // pieces of text are joined by where they sit: a space only where there's a gap (a bold word is a piece of
    // its own, and joining every piece with a space put spaces around it)
    let line = '', prevEnd: number | null = null;
    for (const x of content.items as any[]) {
      if (typeof x.str !== 'string') continue;
      const at = x.transform?.[4] ?? 0, size = Math.abs(x.transform?.[0] ?? 10) || 10;
      if (prevEnd !== null && !line.endsWith('\n') && !/^\s/.test(x.str) && !/\s$/.test(line) && at - prevEnd > size * 0.15) line += ' ';
      line += x.str;
      prevEnd = x.str ? at + (x.width ?? 0) : prevEnd;
      if (x.hasEOL) { line += '\n'; prevEnd = null; }
    }
    pages.push(line);
    if (pages.join('').length > MAX_CHARS) break;
  }
  await task.destroy();
  return pages.map((p, i) => `--- page ${i + 1} ---\n${p}`).join('\n\n');
}

/** Paragraphs of the zip's XML parts that match, in order (slides by number). */
function officeText(bytes: Uint8Array, want: (name: string) => boolean, para: string, slides = false): string {
  const parts = zipEntries(bytes).filter((e) => want(e.name));
  if (slides) parts.sort((a, b) => Number(a.name.match(/(\d+)\.xml$/)![1]) - Number(b.name.match(/(\d+)\.xml$/)![1]));
  const out: string[] = [];
  for (const [i, e] of parts.entries()) {
    const xml = e.read();
    const paras = xml.split(new RegExp(`</${para}>`)).map((p) =>
      [...p.matchAll(/<(?:w|a):t(?:\s[^>]*)?>([^<]*)<\/(?:w|a):t>/g)].map((m) => m[1]).join('')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
    if (slides) out.push(`--- slide ${i + 1} ---`);
    out.push(...paras.filter((p) => p.trim()));
  }
  return out.join('\n');
}

function zipEntries(buf: Uint8Array): { name: string; read: () => string }[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = buf.length - 22;
  while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip');
  const out: { name: string; read: () => string }[] = [];
  let p = dv.getUint32(eocd + 16, true);
  for (let n = dv.getUint16(eocd + 10, true); n > 0; n--) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), nameLen = dv.getUint16(p + 28, true);
    const extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    out.push({ name, read: () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const raw = buf.subarray(start, start + size);
      return new TextDecoder().decode(method === 0 ? raw : inflateRawSync(raw));
    } });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
