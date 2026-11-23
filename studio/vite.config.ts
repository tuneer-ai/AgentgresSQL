import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Built into dist/studio, which `agentsql studio` serves. In development, `npm run dev:studio` proxies
// /api and /v1 to a running `agentsql studio` (default http://127.0.0.1:7700).
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: { alias: { '@lib': path.resolve(import.meta.dirname, '../src') } },
  build: { outDir: path.resolve(import.meta.dirname, '../dist/studio'), emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { proxy: { '/api': process.env.STUDIO_API ?? 'http://127.0.0.1:7700', '/v1': process.env.STUDIO_API ?? 'http://127.0.0.1:7700' } },
});
