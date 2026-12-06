import { defineConfig } from 'vitest/config';

// Integration tests talk to a real Postgres given by TEST_DATABASE_URL (a role that may
// CREATE DATABASE). Each test creates and drops its own database.
export default defineConfig({
  test: {
    include: ['src/**/*.int.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
