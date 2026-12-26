import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, target: ['chrome109', 'safari16', 'firefox115'], assetsInlineLimit: 0, chunkSizeWarningLimit: 700 },
});
