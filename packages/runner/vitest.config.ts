import { defineConfig } from "vitest/config";

/**
 * H09b1 adds the first Postgres-backed tests here -- `globalSetup`/
 * `bind-test-env.ts` follow the same D#56 provide/inject pattern
 * packages/spend and packages/core use, with `RUNNER_`-prefixed env var
 * names (own namespace, own throwaway cluster). `fileParallelism: false`
 * + a single forked worker: every [pg] file shares one throwaway
 * database, so they must not run concurrently against it.
 */
export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: "node",
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["../test-guard/src/setup.ts", "../db/test/support/bind-test-env.ts"],
    // Real child processes and a real database: sized for a loaded host (same value as packages/fx-runner).
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
