// The Python sandbox where paths go through symlinks (macOS's temp folder, pnpm's node_modules), and
// what a crash says.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PythonSandbox, crashReason } from '../src/python.js';

describe('Python sandbox', () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-real-'));
  const link = path.join(os.tmpdir(), `agentsql-link-${process.pid}`);
  fs.symlinkSync(real, link);
  const before = process.env.TMPDIR;
  afterAll(() => { process.env.TMPDIR = before; fs.rmSync(link, { force: true }); fs.rmSync(real, { recursive: true, force: true }); });

  it('runs when the temp folder is a symlink, as /var/folders is on macOS', async () => {
    process.env.TMPDIR = link;   // os.tmpdir() reads it on each call
    const sb = new PythonSandbox();
    try {
      expect(await sb.run('print("hello")\n1 + 1', null)).toEqual({ value: 2, logs: ['hello'] });
    } finally { process.env.TMPDIR = before; await (sb as any).stop?.(); (sb as any).proc?.kill(); }
  }, 60000);

  it("says why Node stopped, not the end of its stack trace", () => {
    const stderr = `node:fs:2825
        binding.stat(base, false, undefined, true);
                ^

Error: Access to this API has been restricted. Use --allow-fs-read to manage permissions.
    at Object.realpathSync (node:fs:2825:17)
    at node:internal/main/run_main_module:36:49 {
  code: 'ERR_ACCESS_DENIED',
  permission: 'FileSystemRead',
  resource: '/var/folders/x'
}

Node.js v22.23.5`;
    expect(crashReason(stderr)).toBe("Error: Access to this API has been restricted. Use --allow-fs-read to manage permissions. code: 'ERR_ACCESS_DENIED',");
    expect(crashReason('something odd\nlast line')).toBe('something odd last line');
  });
});
