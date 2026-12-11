import { defineConfig } from "vitest/config";

/** Real-Chromium tier. Not part of `pnpm test`; run with `pnpm --filter @fx/sitekit-checks test:browser`. */
export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    root: import.meta.dirname,
    include: ["*.test.ts"],
    environment: "node",
    setupFiles: ["../../../test-guard/src/setup.ts"],
    testTimeout: 30_000,
  },
});
