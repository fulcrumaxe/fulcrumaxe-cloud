import { defineConfig } from "vitest/config";

// Only test/**/*.test.ts: the Playwright *.spec.ts files that later tasks add under packs/ must never be
// collected by vitest (they fail outside Playwright's own runner).
export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    include: ["test/**/*.test.ts"],
    setupFiles: ["../../packages/test-guard/src/setup.ts"],
  },
});
