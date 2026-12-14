import { defineConfig } from "vitest/config";

/** No Postgres, no network: every test talks to the strict local Scaleway fake over real TLS. */
export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["../test-guard/src/setup.ts"],
  },
});
