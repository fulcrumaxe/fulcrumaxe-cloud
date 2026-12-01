// apps/workspace/playwright.machines-real.config.ts
//
// The REAL run of the machines journeys (e2e/journey-machines-real.spec.ts) on staging with the staging account's own Hetzner token. It starts no server and routes
// nothing. It refuses to start unless FX_JOURNEY_REAL_HETZNER=1, the origin is named twice (JOURNEY_ORIGIN and JOURNEY_CONFIRM_ORIGIN) and is a staging host,
// and the saved sign-in (JOURNEY_STORAGE_STATE) is an existing file. One worker, long waits: a real boot takes minutes. The dry run needs none of this:
// `pnpm --filter workspace exec playwright test e2e/journey-machines-real.spec.ts --project=desktop`.
import { defineConfig, devices } from "@playwright/test";
import { storageStateFile } from "./e2e/helpers/journey";
import { REAL, realOrigin } from "./e2e/helpers/real-hetzner";

if (!REAL) throw new Error("a real machines run needs FX_JOURNEY_REAL_HETZNER=1 (it creates real, billed servers)");
const origin = realOrigin();
const storageState = storageStateFile();

export default defineConfig({
  testDir: "./e2e",
  testMatch: "journey-machines-real.spec.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60 * 60_000,
  expect: { timeout: 60_000 },
  reporter: [["list"]],
  use: { baseURL: origin, storageState, trace: "retain-on-failure" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"] } }],
});
