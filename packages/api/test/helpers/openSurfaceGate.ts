import { resolveSurfaces } from "@fx/features/src/surfaces.js";
import { surfaceGateDeps } from "../../src/surfaceGate.js";

/**
 * A `setupFiles` entry for this package: the dispatcher's surface gate (D#893) is open for every test file, so the
 * route suites that predate it (and the ones that dispatch their own synthetic routes) keep testing what they test.
 * Every operation counts as plumbing and every surface as on.
 *
 * `surfaceGate.test.ts` is the suite that exercises the real gate: it puts the real classification and a fake
 * reader back for its own cases. Nothing in `src` reads this file, and the production gate has no switch like it.
 */
surfaceGateDeps.surfaceOf = () => "always";
surfaceGateDeps.read = async () => ({ surfaces: resolveSurfaces({ deployEnv: "dev" }), fallback: false });
