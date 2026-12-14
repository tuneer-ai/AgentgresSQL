import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';

// Whiteboards (Excalidraw) load their hand-drawn fonts from EXCALIDRAW_ASSET_PATH: ship them with the build so they
// work offline and in the desktop app. Xiaolai (CJK, 13 MB) is left out: those characters fall back to system fonts.
const fontsDir = path.resolve(import.meta.dirname, '../node_modules/@excalidraw/excalidraw/dist/prod/fonts');
const excalidrawFonts = () => ({
  name: 'excalidraw-fonts',
  configureServer(server: any) {
    server.middlewares.use('/excalidraw/fonts', (req: any, res: any, next: () => void) => {
      const file = path.join(fontsDir, decodeURIComponent(String(req.url ?? '').split('?')[0]));
      if (!file.startsWith(fontsDir + path.sep) || !fs.existsSync(file)) return next();
      res.setHeader('content-type', 'font/woff2'); fs.createReadStream(file).pipe(res);
    });
  },
  closeBundle() {
    const from = fontsDir;
    const to = path.resolve(import.meta.dirname, '../dist/studio/excalidraw/fonts');
    if (!fs.existsSync(from)) return;
    for (const dir of fs.readdirSync(from)) if (dir !== 'Xiaolai') fs.cpSync(path.join(from, dir), path.join(to, dir), { recursive: true });
  },
});

// Generated apps load Igloo's UI kit from /appkit (vite.kit.config.ts). In development it is served from the last
// build: run `npm run build:studio` once, or `vite build -c studio/vite.kit.config.ts --watch` while changing the kit.
const kitDir = path.resolve(import.meta.dirname, '../dist/studio/appkit');
const appKit = () => ({
  name: 'igloo-app-kit',
  configureServer(server: any) {
    server.middlewares.use('/appkit', (req: any, res: any, next: () => void) => {
      const file = path.join(kitDir, decodeURIComponent(String(req.url ?? '').split('?')[0]));
      if (!file.startsWith(kitDir + path.sep) || !fs.existsSync(file)) return next();
      res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.setHeader('cache-control', 'no-cache');
      fs.createReadStream(file).pipe(res);
    });
  },
});

// Built into dist/studio, which `agentsql studio` serves. In development, `npm run dev:studio` proxies
// /api and /v1 to a running `agentsql studio` (default http://127.0.0.1:7700).
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), excalidrawFonts(), appKit()],
  resolve: { alias: { '@lib': path.resolve(import.meta.dirname, '../src') } },
  // The largest chunks are Excalidraw (about 1.8 MB, loaded only when a whiteboard is shown) and ELK, the graph-layout engine mermaid ships: it is loaded only when a diagram asks for
  // layout: elk, never with the page (index.html loads the app's own chunk). The limit sits just above it, so anything else
  // that grows this big still warns.
  build: { outDir: path.resolve(import.meta.dirname, '../dist/studio'), emptyOutDir: true, chunkSizeWarningLimit: 1900 },
  server: { proxy: { '/api': process.env.STUDIO_API ?? 'http://127.0.0.1:7700', '/v1': process.env.STUDIO_API ?? 'http://127.0.0.1:7700' } },
});
