import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";

/**
 * Forge workspace apps FA-16a: the person's side of installing an app that has a backend. Session only (never a token), owner or admin; the database makes every decision and names its refusals (migration 1216).
 *
 *   POST /api/v1/apps/:id/backend/secrets   body `{name, value}`: seals the value (machine KEK, bound to the account, the install and the name) and stores it, replacing an earlier one. 200 `{stored: true}`. The value is read from
 *                                           the body only: it is never in a URL, a log line, an audit row, an error or a reply, and nothing returns it later. 404 `not_found`; 409 `secret_not_declared`, `secret_name_refused`;
 *                                           400 `invalid_message`; 403 `forbidden`; 503 `not_configured` (no machine key).
 *   GET  /api/v1/apps/:id/backend/secrets   `{secrets: [{name, set}]}`: the names the installed version declares and whether each has a value.
 *   GET  /api/v1/apps/:id/backend           `{backend: null}` when the app's backend has never been started, else `{backend: {runner_id, desired, generation, state, code, reported_at, machine_gone, isolation, job: {kind, state}|null}}`:
 *                                           the health tile and the deploy progress. `state` and `code` are the runner's closed report (null until it reports); `machine_gone` is derived now (the machine was removed or revoked).
 *   GET  /api/v1/apps/:id/backend/machines  `{machines: [{runner_id, isolation, microvm, projects}]}`: the account's live machines with the isolation verdict for this app (`allowed` or `machine_not_isolated`), derived
 *                                           now from our own rows. It creates nothing; a start is still refused by the database whatever this said.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" } as const;
/**
 * A value is capped by its UTF-8 byte length, not by UTF-16 units: the database stores the sealed blob and refuses one over 16384 bytes (migration 1216), and sealing adds a fixed 93 bytes (format byte, KEK version, nonce, wrapped key, tag).
 * The cap is the database's blob limit minus that overhead, so a value that passes here always fits there. It is also under the runner's own byte cap on a pulled value (APP_BACKEND_SECRET_VALUE_MAX_BYTES, 16384), so whatever is stored can be delivered.
 * The test that stores a value of exactly this size fails if the sealer's overhead ever grows.
 */
export const APP_SECRET_SEALED_MAX_BYTES = 16384;
export const APP_SECRET_SEAL_OVERHEAD_BYTES = 93;
export const APP_SECRET_VALUE_MAX_BYTES = APP_SECRET_SEALED_MAX_BYTES - APP_SECRET_SEAL_OVERHEAD_BYTES;
const REFUSALS: Record<string, [number, string, string]> = {
  app_not_installed: [404, "not_found", "no such installed app"],
  secret_not_declared: [409, "secret_not_declared", "the app does not declare a secret with that name"],
  secret_name_refused: [409, "secret_name_refused", "that secret name is not allowed"],
};
/** What the route throws for an error from the database: a named refusal, a 403 for the privilege check, or the error itself. */
const refusalFor = (error: unknown): unknown => {
  if (error instanceof RunnerHttpError) return error;
  const code = (error as { code?: string }).code;
  if (code === "42501") return new RunnerHttpError(403, "forbidden", "only an owner or admin can set an app's secrets");
  // The definer refuses a sealed blob that is empty or over its size limit (22023); a fixed answer, never the error text.
  if (code === "22023") return new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
  const refusal = REFUSALS[(error as { message?: string }).message ?? ""];
  return refusal !== undefined ? new RunnerHttpError(...refusal) : error;
};
const checkApp = (appId: string): string => {
  if (!UUID.test(appId)) throw new RunnerHttpError(404, "not_found", "no such installed app");
  return appId.toLowerCase();
};

export async function setAppInstallSecret(deps: RunnerCloudDeps, principal: SessionPrincipal, appId: string, rawBody: unknown): Promise<RunnerHttpResponse> {
  const app = checkApp(appId);
  const b = rawBody as { name?: unknown; value?: unknown } | null;
  if (b === null || typeof b !== "object" || typeof b.name !== "string" || typeof b.value !== "string" || b.name.length > 64 || b.value.length === 0 || Buffer.byteLength(b.value, "utf8") > APP_SECRET_VALUE_MAX_BYTES || b.value.includes("\0")) {
    throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
  }
  const { name, value } = b as { name: string; value: string };
  const sealer = deps.appSecretSealer;
  if (!sealer) throw new RunnerHttpError(503, "not_configured", "the cloud cannot store an app's secrets now");
  try {
    await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
      const inst = (await client.query<{ install_id: string }>("SELECT i.id AS install_id FROM app_export_installs() i WHERE i.app_id = $1::uuid", [app])).rows[0];
      if (inst === undefined) throw new RunnerHttpError(404, "not_found", "no such installed app");
      let sealed: Buffer;
      try {
        sealed = sealer.seal({ accountId: principal.accountId, installId: inst.install_id, name }, value);
      } catch {
        // fx-swallow-ok: only a fixed answer leaves (an unset machine key is a configuration state); the error is not kept because it may sit next to the value
        throw new RunnerHttpError(503, "not_configured", "the cloud cannot store an app's secrets now");
      }
      if (sealed.length > APP_SECRET_SEALED_MAX_BYTES) throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
      await client.query("SELECT app_install_secret_set($1::uuid, $2::uuid, $3, $4)", [app, inst.install_id, name, sealed]);
    });
  } catch (error) {
    throw refusalFor(error);
  }
  return { status: 200, body: { stored: true }, headers: NO_STORE };
}

export async function appInstallSecretStatus(deps: RunnerCloudDeps, principal: SessionPrincipal, appId: string): Promise<RunnerHttpResponse> {
  const app = checkApp(appId);
  try {
    const rows = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) =>
      (await client.query<{ o_name: string; o_set: boolean }>("SELECT o_name, o_set FROM app_install_secret_status($1::uuid)", [app])).rows);
    return { status: 200, body: { secrets: rows.map((r) => ({ name: r.o_name, set: r.o_set })) }, headers: NO_STORE };
  } catch (error) {
    throw refusalFor(error);
  }
}

export async function appBackendMachines(deps: RunnerCloudDeps, principal: SessionPrincipal, appId: string): Promise<RunnerHttpResponse> {
  const app = checkApp(appId);
  try {
    const rows = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) =>
      (await client.query<{ o_runner: string; o_isolation: string; o_microvm: boolean; o_projects: number }>("SELECT o_runner, o_isolation, o_microvm, o_projects FROM app_backend_machines($1::uuid)", [app])).rows);
    return { status: 200, body: { machines: rows.map((r) => ({ runner_id: r.o_runner, isolation: r.o_isolation, microvm: r.o_microvm, projects: r.o_projects })) }, headers: NO_STORE };
  } catch (error) {
    throw refusalFor(error);
  }
}

export async function appBackendStatus(deps: RunnerCloudDeps, principal: SessionPrincipal, appId: string): Promise<RunnerHttpResponse> {
  const app = checkApp(appId);
  try {
    const row = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) =>
      (await client.query<{ o_runner: string; o_desired: string; o_generation: number; o_state: string | null; o_code: string | null; o_reported_at: Date | null; o_machine_gone: boolean; o_isolation: string; o_job_kind: string | null; o_job_state: string | null }>(
        "SELECT * FROM app_backend_status($1::uuid)", [app])).rows[0]);
    const backend = row === undefined ? null : {
      runner_id: row.o_runner, desired: row.o_desired, generation: row.o_generation, state: row.o_state, code: row.o_code, reported_at: row.o_reported_at === null ? null : row.o_reported_at.toISOString(),
      machine_gone: row.o_machine_gone, isolation: row.o_isolation, job: row.o_job_kind === null ? null : { kind: row.o_job_kind, state: row.o_job_state },
    };
    return { status: 200, body: { backend }, headers: NO_STORE };
  } catch (error) {
    throw refusalFor(error);
  }
}
