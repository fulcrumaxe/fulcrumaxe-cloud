import { defineConfig } from "vitest/config";

/**
 * Record mode of the rehearsal (`FX_REHEARSAL_RECORD=1 pnpm --filter web test:record`): one item, built by the installed `claude`. Without the switch it
 * refuses. Everything else is as in vitest.rehearsal.config.ts.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/rehearsal/paired.rehearsal.ts"],
    globalSetup: ["./test/globalSetup.ts", "./test/rehearsal/stopSignal.ts"],
    setupFiles: ["../../packages/test-guard/src/hermeticRecord.ts", "../../packages/test-guard/src/setup.ts"],
    testTimeout: 600_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    silent: false,
    disableConsoleIntercept: true,
  },
});
