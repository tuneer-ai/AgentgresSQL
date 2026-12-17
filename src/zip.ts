/** Reading a zip's central directory, for the server (src/extract.ts) and for Studio's previews (studio/src/office.ts). */

/** One file in a zip: its name, how it is stored (0 stored, 8 deflated) and its bytes as stored. */
export interface ZipEntry { name: string; method: number; data: Uint8Array }

/** The files in a zip, from its central directory. Throws "not a zip" when there is none. */
export function zipEntries(buf: Uint8Array): ZipEntry[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = buf.length - 22;
  while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip');
  const names = new TextDecoder();
  const out: ZipEntry[] = [];
  let p = dv.getUint32(eocd + 16, true);
  for (let n = dv.getUint16(eocd + 10, true); n > 0; n--) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), nameLen = dv.getUint16(p + 28, true);
    const extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    out.push({ name: names.decode(buf.subarray(p + 46, p + 46 + nameLen)), method, data: buf.subarray(start, start + size) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
