import { Readable } from 'node:stream';
import type http from 'node:http';
import { describe, expect, it } from 'vitest';
import { HttpError, readJsonBody, sameToken } from '../src/http.js';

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
