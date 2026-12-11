import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: "node",
    include: ["test/**/*.test.ts"],
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["../test-guard/src/setup.ts", "../db/test/support/bind-test-env.ts"],
    testTimeout: 20000,
    hookTimeout: 20000,
    // The [pg] tests share one throwaway database (test/globalSetup.ts); files must not run in parallel.
    fileParallelism: false,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    restoreMocks: true,
  },
});
