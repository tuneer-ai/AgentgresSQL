import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { documentText } from '../src/extract.js';
import { zipEntries } from '../src/zip.js';

/** A zip of the given files: stored when `stored`, else deflated; extra fields and comments make the offsets uneven. */
function zip(files: { name: string; text: string; stored?: boolean }[], prefix = new Uint8Array()): Uint8Array {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = prefix.length;
  for (const f of files) {
    const name = Buffer.from(f.name), raw = Buffer.from(f.text), data = f.stored ? raw : deflateRawSync(raw), extra = Buffer.from('xx');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(f.stored ? 0 : 8, 8); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(f.stored ? 0 : 8, 10); central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30);
    central.writeUInt16LE(3, 32); central.writeUInt32LE(offset, 42);
    locals.push(local, name, extra, data);
    centrals.push(central, name, Buffer.from('c!c'));
    offset += 30 + name.length + extra.length + data.length;
  }
  const dir = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([prefix, ...locals, dir, end]));
}

const text = (e: { method: number; data: Uint8Array }) => new TextDecoder().decode(e.method === 0 ? e.data : inflateRawSync(e.data));

describe('zipEntries', () => {
  it('lists stored and deflated files with their bytes', () => {
    const entries = zipEntries(zip([{ name: 'word/document.xml', text: '<w:t>Plan</w:t>' }, { name: 'docProps/app.xml', text: '<x/>', stored: true }]));
    expect(entries.map((e) => [e.name, e.method])).toEqual([['word/document.xml', 8], ['docProps/app.xml', 0]]);
    expect(entries.map(text)).toEqual(['<w:t>Plan</w:t>', '<x/>']);
  });

  it('reads a zip that sits inside a larger buffer', () => {
    const inner = zip([{ name: 'a.txt', text: 'hello', stored: true }]);
    const outer = new Uint8Array(inner.length + 10);
    outer.set(inner, 10);
    expect(zipEntries(outer.subarray(10)).map(text)).toEqual(['hello']);
  });

  it('reads names in UTF-8', () => {
    expect(zipEntries(zip([{ name: 'résumé.txt', text: 'ok', stored: true }]))[0].name).toBe('résumé.txt');
  });

  it('is empty for an empty zip, and refuses what is not a zip', () => {
    expect(zipEntries(zip([]))).toEqual([]);
    expect(() => zipEntries(new TextEncoder().encode('plain text, no directory at all'))).toThrow('not a zip');
    expect(() => zipEntries(new Uint8Array())).toThrow('not a zip');
  });
});

describe('documentText reads Office files through it', () => {
  it('a Word document, paragraph by paragraph, with entities decoded', async () => {
    const doc = '<w:body><w:p><w:r><w:t>Q3 </w:t></w:r><w:r><w:t xml:space="preserve">plan</w:t></w:r></w:p><w:p><w:r><w:t>Ship &amp; tell</w:t></w:r></w:p></w:body>';
    expect(await documentText('plan.docx', zip([{ name: 'word/document.xml', text: doc }, { name: 'word/styles.xml', text: '<w:t>no</w:t>' }])))
      .toBe('Q3 plan\nShip & tell');
  });

  it('PowerPoint slides in number order, not zip order', async () => {
    const slide = (t: string) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
    const pptx = zip([{ name: 'ppt/slides/slide10.xml', text: slide('Ten') }, { name: 'ppt/slides/slide2.xml', text: slide('Two') }, { name: 'ppt/slides/slide1.xml', text: slide('One'), stored: true }]);
    expect(await documentText('deck.PPTX', pptx)).toBe('--- slide 1 ---\nOne\n--- slide 2 ---\nTwo\n--- slide 3 ---\nTen');
  });

  it('nothing for a damaged file or an empty one', async () => {
    expect(await documentText('broken.docx', new TextEncoder().encode('not a zip'))).toBeNull();
    expect(await documentText('empty.docx', zip([{ name: 'word/document.xml', text: '<w:body/>' }]))).toBeNull();
  });
});
