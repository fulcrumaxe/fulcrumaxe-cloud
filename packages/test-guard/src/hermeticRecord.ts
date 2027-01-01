/**
 * The rehearsal's setup for record mode alone (vitest.record.config.ts): the same isolation, except that `claude` may be started (its command line names the
 * model, which the model-call guard would take for a call) and that the shell's Playwright browsers stay named, for the steps to use.
 */
import { vi } from "vitest";
import { shellEnv } from "./hermetic";

vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", shellEnv.PLAYWRIGHT_BROWSERS_PATH);
vi.stubEnv("FX_FORBID_MODEL_CALLS", undefined);
(globalThis as { fxRecordSetup?: boolean }).fxRecordSetup = true;
