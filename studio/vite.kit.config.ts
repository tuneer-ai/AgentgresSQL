import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Igloo's UI kit for generated apps (studio/src/kit): one script and one stylesheet, served at /appkit/ next to Studio.
// Apps load it from there in their sandbox; React is inside, so an app's own bundle is just its code.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@lib': path.resolve(import.meta.dirname, '../src') } },
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: path.resolve(import.meta.dirname, '../dist/studio/appkit'), emptyOutDir: true, cssCodeSplit: false, chunkSizeWarningLimit: 900,
    lib: { entry: path.resolve(import.meta.dirname, 'src/kit/index.tsx'), formats: ['iife'], name: 'IglooKitBundle', fileName: () => 'kit.js', cssFileName: 'kit' },
  },
});
