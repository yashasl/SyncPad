import { defineConfig } from 'vitest/config';

// Integration tests talk to a real Postgres given by TEST_DATABASE_URL (a role that may
// CREATE DATABASE). Each test creates and drops its own database.
export default defineConfig({
  // Resolve workspace packages from TypeScript source. The other entries are Vite's
  // default server conditions (vite/dist/node/chunks/node.js, DEFAULT_SERVER_CONDITIONS).
  ssr: {
    resolve: { conditions: ['@syncpad/source', 'module', 'node', 'development|production'] },
  },
  test: {
    include: ['src/**/*.int.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
