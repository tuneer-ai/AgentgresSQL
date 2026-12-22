import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The examples/skills folder, from the source tree or from the built dist/examples. */
export function skillsDir(): string {
  for (const c of [path.join(here, 'skills'), path.join(here, '..', '..', 'examples', 'skills')]) if (fs.existsSync(c)) return c;
  throw new Error('examples/skills not found');
}
