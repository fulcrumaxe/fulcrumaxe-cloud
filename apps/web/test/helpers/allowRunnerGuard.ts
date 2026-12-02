import { useRunnerGuardStore } from "../../lib/runnerRoutes";

/**
 * Import for the side effect. The runner routes now count every request against a per-address limit in the database before anything else; a route test that has no database
 * (its pools point at an unused address and it expects a refusal "without a query") gets a store that allows everything, so the test still reaches the handler it is about.
 * The limit itself is tested in `runner-guard.test.ts`.
 */
useRunnerGuardStore(() => ({ checkAndIncrement: async () => ({ allowed: true, retryAfterSeconds: 1 }) }));
