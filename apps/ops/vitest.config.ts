import { defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig keeps JSX for Next to compile; the tests that render a page's markup need it compiled here.
  esbuild: { jsx: "automatic" },
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: "node",
    include: ["test/**/*.test.ts"],
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["../../packages/test-guard/src/setup.ts", "./test/support/bindEnv.ts"],
    testTimeout: 20000,
    hookTimeout: 20000,
    // One throwaway Postgres for the whole run; the built-output test runs a real `next build`.
    fileParallelism: false,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
