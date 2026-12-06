import { defineConfig } from 'vitest/config';

// Unit tests only; integration tests (*.int.test.ts) use vitest.integration.config.mjs.
export default defineConfig({
  // Resolve workspace packages from TypeScript source. The other entries are Vite's
  // default server conditions (vite/dist/node/chunks/node.js, DEFAULT_SERVER_CONDITIONS).
  ssr: {
    resolve: { conditions: ['@syncpad/source', 'module', 'node', 'development|production'] },
  },
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.int.test.ts'],
  },
});
