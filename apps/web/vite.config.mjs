import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The sync server for local development (npm run dev -w @syncpad/server).
const target = process.env.SYNCPAD_SERVER ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  // Resolve workspace packages from TypeScript source. The other entries are Vite's default
  // client/server conditions (vite/dist/node/chunks/node.js).
  resolve: { conditions: ['@syncpad/source', 'module', 'browser', 'development|production'] },
  ssr: {
    resolve: { conditions: ['@syncpad/source', 'module', 'node', 'development|production'] },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws': { target, ws: true },
      '/api': { target },
    },
  },
  build: { sourcemap: true },
  test: { include: ['src/**/*.test.ts'] },
});
