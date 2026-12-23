import { SANDBOX_EXCUSED_READS } from "@fx/pipeline";
import { ROUTES } from "./routes/index.js";

/**
 * D#6 P5: the excused reads in the form a refusal of each is stored in (`METHOD route`): the operation id where the `/api/v1` dispatcher serves the path, the path
 * itself where no operation does (the plan list, refused by the middleware). The app's own shell asks for these, so their refusal says nothing about a journey.
 */
export function verifyExcusedNames(reads: ReadonlyArray<{ method: string; path: string }> = SANDBOX_EXCUSED_READS): ReadonlySet<string> {
  return new Set(reads.map(({ method, path }) => `${method} ${ROUTES.find((r) => r.method === method && r.path === path)?.operationId ?? path}`));
}
