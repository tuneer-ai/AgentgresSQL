import { defineConfig } from 'vitest/config';
import path from 'node:path';

// @lib is Studio's name for the server's shared modules (studio/vite.config.ts); tests that import Studio code need it too
export default defineConfig({
  resolve: { alias: { '@lib': path.resolve(import.meta.dirname, 'src') } },
  test: { fileParallelism: false, testTimeout: 60000, hookTimeout: 60000, sequence: { concurrent: false } },
});
