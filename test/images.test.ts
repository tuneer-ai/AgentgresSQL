import { describe, it, expect } from 'vitest';
import { buildMessages, estimateContextTokens, stepImage, toConverseMessages, IMAGES_SHOWN } from '../src/models.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const big = 'A'.repeat(400_000);   // stands in for a real screenshot's base64
const view = (seq: number, data = png) => ({ step_id: `00000000-0000-0000-0000-${String(seq).padStart(12, '0')}`, seq, kind: 'tool_call', tool_name: 'view_image',
  status: 'committed', args: { path: `uploads/s${seq}.png` }, result: [{ path: `uploads/s${seq}.png`, media_type: 'image/png', bytes: 70, image_base64: data }] });
const ctx = (steps: any[]) => ({ run: { input: 'what is in this screenshot?' }, agent: { name: 'app_builder', instructions: 'Help.' }, tools: [], steps } as any);

describe('images reach the model as pictures', () => {
  it('recognizes an image result, and only a real one', () => {
    expect(stepImage(view(1) as any)).toEqual({ media_type: 'image/png', data: png });
    expect(stepImage({ ...view(1), status: 'failed' } as any)).toBeNull();
    expect(stepImage({ status: 'committed', result: [{ media_type: 'image/svg+xml', image_base64: 'x' }] } as any)).toBeNull();
    expect(stepImage({ status: 'committed', result: [{ content: 'text' }] } as any)).toBeNull();
  });

  it('sends the picture in the tool result, never the base64 as text', () => {
    const msgs = buildMessages(ctx([view(1)]));
    const res = msgs[2].content[0];
    expect(res.type).toBe('tool_result');
    expect(res.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
    expect(res.content[0].text).toContain('(the image, attached)');
    expect(res.content[0].text).not.toContain(png);
  });

  it(`shows the newest ${IMAGES_SHOWN}, names the older ones`, () => {
    const msgs = buildMessages(ctx([1, 2, 3, 4, 5].map((n) => view(n))));
    const results = msgs.filter((m) => m.role === 'user').flatMap((m) => m.content).filter((c: any) => c.type === 'tool_result');
    expect(results.map((r: any) => r.content.some((p: any) => p.type === 'image'))).toEqual([false, false, true, true, true]);
    expect(results[0].content[0].text).toContain('view it again to see it');
  });

  it('counts an image as about a thousand tokens, not its base64', () => {
    expect(estimateContextTokens(ctx([view(1, big)]))).toBeLessThan(5000);
  });

  it('converts to Bedrock Converse image blocks', () => {
    const conv = toConverseMessages(buildMessages(ctx([view(1)])));
    const tr = conv[2].content[0].toolResult;
    expect(tr.status).toBe('success');
    expect(tr.content[0].text).toContain('uploads/s1.png');
    expect(tr.content[1].image.format).toBe('png');
    expect(Buffer.from(tr.content[1].image.source.bytes).toString('base64')).toBe(png);
  });
});
