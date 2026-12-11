import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The repo's model-call guard (see vitest.workspace.ts). It is test tooling only; nothing in src/ imports it.
    setupFiles: ["../test-guard/src/setup.ts", "./test/bindTmp.ts"],
    // The stock runner plus a record of the tests each file skipped (D#587): see test/helpers/realTier.ts.
    runner: "./test/realTierRunner.ts",
    // Gives the run a temp root of its own and fails the run when entries remain in it (FU-169); the second prints the skip summary and, with FX_REQUIRE_REAL_TIER=1, fails on a real-tier skip.
    globalSetup: ["./test/globalSetup.ts", "./test/realTierGlobal.ts"],
    restoreMocks: true,
    // Many files here drive real child processes, real bwrap and real repositories. Under load (a busy host, a
    // hosted CI merge queue) those take several seconds, so the 5 s default dropped merges. Hooks get the same.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
