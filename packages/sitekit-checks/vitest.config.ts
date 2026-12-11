import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Lets `vitest run --maxWorkers=N` work alone (vitest 2 defaults the minimum to cores-1 and refuses a lower maximum).
    minWorkers: 1,
    include: ["test/**/*.test.ts"],
    exclude: ["test/browser/**", "node_modules/**"],
    environment: "node",
    setupFiles: ["../test-guard/src/setup.ts"],
  },
});
