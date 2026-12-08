import {
  APP_RELAY_ANSWER_MAX_REQUEST_BYTES, APP_RELAY_ANSWER_PATH, APP_RELAY_CLAIM_MAX, APP_RELAY_CLAIM_PATH, AppRelayAnswerReply, AppRelayAnswerRequest, AppRelayClaimReply, AppRelayClaimRequest, appBackendJobOffered,
} from "@fulcrumaxe/runner-protocol";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { offerOf } from "./machineJob.js";
import { requireRunnerSurface, verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * Forge workspace apps FA-15: the runner's side of the relay, on runner-signed routes. The decisions are the database's (migration 1188); the routes map its refusals.
 *
 *   claim   `POST /api/runner/app-relay/claim {}`: the calls queued for this runner's own backends (still wanted, still at the call's generation), each handed over once with its token, which the database then
 *           removes from the row. 200 `{calls}` (possibly empty) with `no-store`; 404 `not_found` for a runner that does not list `app_backend_v1`, and `surface_off`.
 *   answer  `POST /api/runner/app-relay/calls/:id/answer`: a status, type and body, or one closed error word, for a call this runner took. Accepted once and only while the call is open. 200 `{recorded: true}`; 404
 *           `not_found` (another runner's, an unknown, an answered or an ended call); 400 for anything outside the closed message. The body may be as large as the relay's own answer cap, and no other runner route takes one.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" } as const;
export const APP_RELAY_ANSWER_BODY_BYTES = APP_RELAY_ANSWER_MAX_REQUEST_BYTES;

export async function appRelayClaimRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_RELAY_CLAIM_PATH, req, { replay: "once" });
  parseMessage(AppRelayClaimRequest, parseJsonBody(req));
  await requireRunnerSurface(deps, runner.accountId, "apps");
  const rows = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => {
      if (!appBackendJobOffered(await offerOf(client, runner))) return null;
      return (await client.query<{ o_id: string; o_install: string; o_generation: number; o_method: string; o_path: string; o_body: Buffer | null; o_token: string }>("SELECT * FROM app_relay_claim($1::integer)", [APP_RELAY_CLAIM_MAX])).rows;
    }),
  );
  if (rows === null) throw new RunnerHttpError(404, "not_found", "this runner runs no app backends");
  const calls = rows.map((r) => ({ call_id: r.o_id, install_id: r.o_install, generation: r.o_generation, method: r.o_method, path: r.o_path, body_base64: r.o_body === null ? null : r.o_body.toString("base64"), token: r.o_token }));
  return { status: 200, body: AppRelayClaimReply.parse({ calls }), headers: NO_STORE };
}

export async function appRelayAnswerRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, callId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_RELAY_ANSWER_PATH(callId), req, { replay: "once", maxBodyBytes: APP_RELAY_ANSWER_BODY_BYTES });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(callId)) throw new RunnerHttpError(404, "not_found", "no such call");
  const m = parseMessage(AppRelayAnswerRequest, parseJsonBody(req));
  const body = m.body_base64 === undefined ? null : Buffer.from(m.body_base64, "base64");
  const recorded = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) =>
        (await client.query<{ ok: boolean }>("SELECT app_relay_answer($1::uuid, $2::integer, $3, $4::bytea, $5) AS ok", [callId.toLowerCase(), m.status ?? null, m.content_type ?? null, body, m.error ?? null])).rows[0]?.ok === true);
    } catch (error) {
      if (pgCode(error) === "22023") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
      throw error;
    }
  });
  if (!recorded) throw new RunnerHttpError(404, "not_found", "no such call");
  return { status: 200, body: AppRelayAnswerReply.parse({ recorded: true }), headers: NO_STORE };
}
