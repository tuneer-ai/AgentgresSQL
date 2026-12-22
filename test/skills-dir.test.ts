import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { skillsDir } from '../examples/skills-dir.js';

describe('skillsDir', () => {
  it('finds the examples skills folder with the skills Pingu and the refund example load', () => {
    const dir = skillsDir();
    expect(path.basename(dir)).toBe('skills');
    for (const s of ['refund-procedure', 'build-app', 'build-ui']) expect(fs.existsSync(path.join(dir, s, 'SKILL.md'))).toBe(true);
  });
});
