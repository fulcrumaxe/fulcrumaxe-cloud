/**
 * The rehearsal's setup for record mode alone (vitest.record.config.ts): the same isolation, except that `claude` may be started. Its command line names the
 * model, which the model-call guard would take for a call.
 */
import { vi } from "vitest";
import "./hermetic";

vi.stubEnv("FX_FORBID_MODEL_CALLS", undefined);
(globalThis as { fxRecordSetup?: boolean }).fxRecordSetup = true;
