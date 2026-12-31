import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // PostgreSQL integration suites share one database and assert on global
    // outbox and lease state, so run files serially for deterministic results.
    fileParallelism: false,
  },
});
