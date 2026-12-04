import { describe, it, expect } from 'vitest';
import { systemPrompt } from '../src/models.js';

describe('every agent is Pingu', () => {
  it('tells any agent it is Pingu, so "who are you?" is not answered as the model', () => {
    const p = systemPrompt({ agent: { name: 'app_builder', instructions: 'You build apps.' }, tools: [] } as any);
    expect(p.startsWith('You build apps.')).toBe(true);
    expect(p).toContain('you are Pingu');
    expect(p).toContain('"app_builder" agent');
    expect(p).toMatch(/Never introduce yourself as the underlying AI model/);
  });
});
