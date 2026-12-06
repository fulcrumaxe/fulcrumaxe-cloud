// apps/workspace/playwright.onboarding-journeys.config.ts
//
// The onboarding journeys (D#845 ON-17a). One project per journey family, each with its own spec file; ONE project at a time (`--project=j1`).
// DRY RUN (the default): serves the built dist from fixture-server.mjs and routes every API call to MockOnboarding. No network, no account, nothing created.
//   pnpm --filter workspace build
//   flock -o /tmp/fx-team-tests.lock pnpm --filter workspace exec playwright test -c playwright.onboarding-journeys.config.ts --project=j1 --workers=1
// LIVE RUN: FX_JOURNEY_ONBOARDING_LIVE=1 and the variables liveSettings() names. It starts no server and routes nothing, and it refuses to start unless the origin is named twice
// and is a staging host, the saved sign-in is an existing file and JOURNEY_MACHINE_FILE is set. The steps are in e2e/journeys/onboarding.md.
import { readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";
import { applyE2ePorts } from "./e2e/e2e-ports.mjs";
import { LIVE, liveSettings } from "./e2e/helpers/onboarding-journey";

const live = LIVE ? liveSettings() : null;
const { port, reuse } = live ? { port: 0, reuse: false } : applyE2ePorts();
// The fixture server reads the public plan-data fixture through FX_PLAN_DATA, as playwright.config.ts gives it.
const PLAN_DATA = () => readFileSync(new URL("../../packages/plan-data/fixtures/plan-data.fixture.json", import.meta.url), "utf8");
const baseURL = live ? live.origin : `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // A live setup takes minutes (the install, then Live within 180 s); a dry one seconds.
  timeout: live ? 60 * 60_000 : 120_000,
  expect: { timeout: live ? Number(process.env.JOURNEY_WAIT_MS ?? 20 * 60_000) : 20_000 },
  reporter: [["list"]],
  use: { baseURL, ...(live ? { storageState: live.storageState } : {}), trace: "retain-on-failure" },
  ...(live
    ? {}
    : {
        webServer: {
          command: `node e2e/fixture-server.mjs --dist dist --port ${port}`,
          url: baseURL,
          reuseExistingServer: reuse,
          timeout: 30_000,
          env: { FX_PLAN_DATA: process.env.FX_PLAN_DATA ?? PLAN_DATA(), NODE_ENV: "test" },
        },
      }),
  // ON-17a2 and ON-17a4 each add one entry here, with their own spec file.
  projects: [
    { name: "j1", testMatch: "journey-onboarding-j1.spec.ts", use: { ...devices["Desktop Chrome"] } },
    { name: "j4", testMatch: "journey-onboarding-j4.spec.ts", use: { ...devices["Desktop Chrome"] } },
    { name: "j5", testMatch: "journey-onboarding-j5.spec.ts", use: { ...devices["Desktop Chrome"] } },
  ],
});
