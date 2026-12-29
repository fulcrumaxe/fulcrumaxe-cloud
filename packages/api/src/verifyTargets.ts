import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";

/**
 * D#6: what each write a verification run may make is allowed to touch. The database judges a run's write by its table alone, so
 * the route says here which rows and which values are meant. Every `reversible` operation of verifyClasses.ts has exactly one
 * entry (a test holds the two together), and no allowed write reaches GitHub, mail or a model provider.
 */
export interface VerifyTargetInput {
  client: PoolClient;
  runId: string;
  params: Record<string, string | undefined>;
  body: Record<string, unknown>;
}
export type VerifyTargetCheck = (input: VerifyTargetInput) => Promise<boolean>;

/** A row this run inserted: its own record says so, and keeps saying so until the run is put back. */
async function madeByRun(client: PoolClient, runId: string, table: "work_items" | "discussions" | "discussion_comments" | "interview_sessions", id: unknown): Promise<boolean> {
  if (typeof id !== "string") return false;
  const made = await client.query("SELECT 1 FROM verify_changes WHERE run_id = $1 AND table_name = $2 AND op = 'insert' AND row_key = jsonb_build_object('id', $3::text) LIMIT 1", [runId, table, id]);
  return made.rows.length > 0;
}

/** The route already answers only for the caller's own account, and the whole action is on the allowed list. */
const ownAccount: VerifyTargetCheck = async () => true;

const ownDiscussion: VerifyTargetCheck = ({ client, runId, params }) => madeByRun(client, runId, "discussions", params.id);

/** The comment itself was made in this run: a person may have written in the run's own discussion, and their words stay theirs. */
const ownComment: VerifyTargetCheck = ({ client, runId, params }) => madeByRun(client, runId, "discussion_comments", params.id);

/** One of the check's practice objects (migration 1246): made by the platform for this run, seen by no other. */
async function practice(client: PoolClient, runId: string, table: "work_items" | "account_wallpapers", id: unknown): Promise<boolean> {
  if (typeof id !== "string") return false;
  const made = await client.query("SELECT 1 FROM verify_changes WHERE run_id = $1 AND table_name = $2 AND practice = 'made' AND row_key = jsonb_build_object('id', $3::text) LIMIT 1", [runId, table, id]);
  return made.rows.length > 0;
}

const ownItem: VerifyTargetCheck = ({ client, runId, params }) => madeByRun(client, runId, "work_items", params.id);

export const VERIFY_TARGET_CHECKS: ReadonlyMap<string, VerifyTargetCheck> = new Map<string, VerifyTargetCheck>([
  ["dismissAccountNotice", ownAccount],
  ["deleteWallpaper", ({ client, runId, params }) => practice(client, runId, "account_wallpapers", params.id)],
  // Only an exclude, and only on the check's own practice item: no run ever reads that one. A repository's rules, and a real item's, are what real runs take.
  ["putContextRule", async ({ client, runId, body }) => body.kind === "exclude" && body.scope === "item" && (await practice(client, runId, "work_items", body.work_item_id))],
  ["deleteContextRule", async ({ client, runId, params }) => {
    const rule = await client.query<{ work_item_id: string | null }>("SELECT work_item_id FROM context_rules WHERE id::text = $1 AND kind = 'exclude'", [params.id]);
    return practice(client, runId, "work_items", rule.rows[0]?.work_item_id ?? undefined);
  }],
  // Only the check's own practice item and cards: no person and no run ever sees those, so moving one ahead moves nothing of anybody's. A move that would
  // number other rows again is refused by the database (1263).
  ["setWorkItemPriority", ({ client, runId, params }) => practice(client, runId, "work_items", params.id)],
  // Only without a repository: with one, the item can be picked up by the pipeline.
  ["createDiscussion", async ({ body }) => body.repo_id === undefined || body.repo_id === null],
  ["reviseDiscussion", ownDiscussion],
  ["postComment", ownDiscussion],
  ["editComment", ownComment],
  ["deleteComment", ownComment],
  ["closeWorkItem", ownItem],
  ["reopenWorkItem", ownItem],
  // A track already chosen writes nothing, so there is nothing for the check to see saved: a person looks. One the run chose itself it may choose again.
  ["putOnboardingTrack", async ({ client, runId, body }) => {
    if (typeof body.track !== "string") return false;
    const chosen = await client.query("SELECT 1 FROM onboarding_tracks WHERE track = $1", [body.track]);
    if (chosen.rows.length === 0) return true;
    const own = await client.query("SELECT 1 FROM verify_changes WHERE run_id = $1 AND table_name = 'onboarding_tracks' AND op = 'insert' AND settled_at IS NULL AND row_key ->> 'track' = $2", [runId, body.track]);
    return own.rows.length > 0;
  }],
  ["setInterviewSettings", ownAccount],
  // Not from a setup: a setup holds one live interview, which would be the person's to start.
  ["startInterviewSession", async ({ body }) => body.setup_id === undefined || body.setup_id === null],
  // Only an interview this run started: a session's revision only rises and an ended one is read-only, so an older one could not be put back as it was.
  ["answerInterviewQuestion", ({ client, runId, params }) => madeByRun(client, runId, "interview_sessions", params.id)],
]);

/** Whether a verification run may make this write on these rows. An operation with no entry may not. */
export async function verifyTargetAllowed(pool: Pool, accountId: string, operationId: string, input: Omit<VerifyTargetInput, "client">): Promise<boolean> {
  const check = VERIFY_TARGET_CHECKS.get(operationId);
  if (check === undefined) return false;
  return withTenant(pool, accountId, (client) => check({ ...input, client }));
}
