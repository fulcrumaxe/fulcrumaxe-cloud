import { defineConfig } from "vitest/config";

// The project list lives in vitest.workspace.ts; this file only holds the root-level options.
// minWorkers: 1 lets `vitest run --maxWorkers=N` work on its own. Vitest 2's default minimum is one
// worker per core less one, and it refuses a maximum below that ("minThreads/maxThreads must not
// conflict"), which made the flag fail on any machine with more cores than N.
export default defineConfig({ test: { minWorkers: 1 } });
