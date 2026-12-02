// A tool call's input sent back to a provider must be an object: a model that encodes it as a JSON string
// (or sends a bare value) would otherwise make every later request of the run fail (Bedrock:
// "The format of the value at messages.N.content.0.toolUse.input is invalid").
import { describe, expect, it } from 'vitest';
import { toConverseMessages, toolInputObject } from '../src/models.js';

describe('tool inputs as objects', () => {
  it('decodes inputs encoded as strings, and wraps what isn\'t an object', () => {
    expect(toolInputObject({ a: 1 })).toEqual({ a: 1 });
    expect(toolInputObject('{"a":1}')).toEqual({ a: 1 });
    expect(toolInputObject(JSON.stringify('{"a":1}'))).toEqual({ a: 1 });
    expect(toolInputObject('not json')).toEqual({ input: 'not json' });
    expect(toolInputObject([1, 2])).toEqual({ input: [1, 2] });
    expect(toolInputObject(null)).toEqual({});
    expect(toolInputObject(undefined)).toEqual({});
  });

  it('Converse messages always carry an object', () => {
    const m = toConverseMessages([{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'define_surface', input: '{"name":"x","spec":{}}' }] }]);
    expect(m[0].content[0].toolUse.input).toEqual({ name: 'x', spec: {} });
  });
});
