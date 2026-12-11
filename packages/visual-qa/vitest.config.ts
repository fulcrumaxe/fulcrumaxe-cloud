import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: 'node',
    // The run test opens a real stored key through model-call, so it reuses model-connection's ephemeral-Postgres bootstrap (the same schema model-call's tests use).
    globalSetup: ['../model-connection/test/globalSetup.ts'],
    setupFiles: ['../test-guard/src/setup.ts', '../db/test/support/bind-test-env.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
  },
});
