import { defineConfig } from "vitest/config";

/** The pipeline rehearsal (`pnpm --filter web test:rehearsal`): real Postgres, real workflows, real worker, faked GitHub and sandbox. Not part of the ordinary run. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/rehearsal/**/*.rehearsal.ts"],
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["../../packages/test-guard/src/hermetic.ts","../../packages/test-guard/src/setup.ts"],
    testTimeout: 600_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    // The product logs a line for nearly every step; `--silent=false` shows them.
    silent: true,
  },
});
