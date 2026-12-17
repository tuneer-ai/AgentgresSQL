import { Readable } from 'node:stream';
import type http from 'node:http';
import { describe, expect, it } from 'vitest';
import { HttpError, byteRange, readJsonBody, sameToken } from '../src/http.js';

const request = (...chunks: string[]) => Readable.from(chunks.map((c) => Buffer.from(c))) as unknown as http.IncomingMessage;

describe('readJsonBody', () => {
  it('parses a JSON body sent in pieces', async () => {
    expect(await readJsonBody(request('{"agent": ', '"support"}'), 100)).toEqual({ agent: 'support' });
  });

  it('is {} for an empty body', async () => {
    expect(await readJsonBody(request(), 100)).toEqual({});
  });

  it('refuses a body that is not JSON with 400', async () => {
    await expect(readJsonBody(request('agent=support'), 100)).rejects.toMatchObject({ status: 400, message: 'body must be JSON' });
  });

  it('refuses JSON that is not an object with 400', async () => {
    await expect(readJsonBody(request('[1, 2]'), 100)).rejects.toMatchObject({ status: 400, message: 'body must be a JSON object' });
    await expect(readJsonBody(request('null'), 100)).rejects.toMatchObject({ status: 400 });
    await expect(readJsonBody(request('42'), 100)).rejects.toMatchObject({ status: 400 });
  });

  it('stops reading past the limit with 413', async () => {
    const err = await readJsonBody(request('{"text": "', 'x'.repeat(60), '"}'), 50).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 413, message: 'body too large' });
  });

  it('takes a body exactly at the limit', async () => {
    const b = JSON.stringify({ t: 'x'.repeat(20) });
    expect(await readJsonBody(request(b), b.length)).toEqual({ t: 'x'.repeat(20) });
  });
});

describe('sameToken', () => {
  it('matches only the same token', () => {
    expect(sameToken('s3cret', 's3cret')).toBe(true);
    expect(sameToken('s3cre', 's3cret')).toBe(false);
    expect(sameToken('S3CRET', 's3cret')).toBe(false);
  });

  it('never matches a missing token', () => {
    expect(sameToken(null, 's3cret')).toBe(false);
    expect(sameToken(undefined, 's3cret')).toBe(false);
    expect(sameToken('', 's3cret')).toBe(false);
  });
});

describe('byteRange', () => {
  it('reads start-end, an open end, and a suffix', () => {
    expect(byteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(byteRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 });
    expect(byteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
  });

  it('stops at the end of the file', () => {
    expect(byteRange('bytes=990-5000', 1000)).toEqual({ start: 990, end: 999 });
    expect(byteRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
  });

  it('is everything when there is no usable header', () => {
    expect(byteRange(undefined, 1000)).toBeUndefined();
    expect(byteRange('bytes=-', 1000)).toBeUndefined();
    expect(byteRange('items=0-1', 1000)).toBeUndefined();
    expect(byteRange('bytes=0-1,5-6', 1000)).toBeUndefined();
  });

  it('is unsatisfiable past the end, or backwards', () => {
    expect(byteRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(byteRange('bytes=50-10', 1000)).toBe('unsatisfiable');
    expect(byteRange('bytes=0-', 0)).toBe('unsatisfiable');
  });
});
