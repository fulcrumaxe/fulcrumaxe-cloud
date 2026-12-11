import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    include: ["test/**/*.test.ts"],
    setupFiles: ["../../packages/test-guard/src/setup.ts"],
    // test/built.test.ts runs a real `next build`.
    testTimeout: 60000,
    hookTimeout: 300000,
  },
});
