import type { NextRequest } from "next/server";
import { restoreMemories } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../lib/runnerRoutes";

/** D#601 memory sync: POST /api/v1/memory/repos/:id/restore ("Restore memories"). An owner or admin, signed in with a session (no API token), asks the machine the project is placed on to write its approved memories again: one `memory_restore` machine job, the runner woken by push. */
export const restoreMemoriesHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => restoreMemories(deps, principal, repoId), { json: false, limit: SESSION_LIMITS.setupHostWrite, surface: "memory" });
