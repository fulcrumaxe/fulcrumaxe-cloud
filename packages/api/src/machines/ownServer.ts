// D#6 (M4): a licence for a server the person set up themselves. They paste the installation number their server shows; one place of the licence is recorded for it and the licence service signs the
// text they paste back. The place is recorded first and stays theirs whatever the service answers, so asking again with the same number never takes a second one.
import type { Pool, PoolClient } from "pg";
import { licencePlacesUsedSql } from "@fx/billing/machinePlaces";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { reportError } from "@fx/telemetry";
import { ApiError, DeletionPendingError } from "../errors.js";
import { LICENCE_SERVERS_MESSAGE } from "./licence.js";
import { MOST_PEOPLE_SIGNED, askForLicence,type SignAnswer, type SignerSettings } from "./licenceSigner.js";

export const LICENCE_TAKEN_BACK_MESSAGE = "This licence was taken back, so no new licence text is made under it.";
export const LICENCE_ENDED_MESSAGE = "This licence has ended, so no new licence text is made under it.";
export const licenceEndsMessage = (end: Date): string =>
  `This licence ends on ${end.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}; it can't be used on a server you set up yourself.`;
export const SIGNER_MESSAGES = {
  unanswered: [503, "licence_service_unavailable", "The licence service didn't answer, so there is no licence text yet. The place is kept for this server: ask again in a moment with the same number, and no second place is taken."],
  changed: [409, "licence_text_changed", "The licence service has already signed something else for this server under this licence, so it would not sign again. The place stays yours. Ask support."],
  too_many: [429, "licence_service_busy", "The licence service signs no more for now, so there is no licence text yet. The place stays yours: try again later, and ask support if it still doesn't work."],
  full: [409, "installations_full", "This licence has been set up on too many servers, so no text is made for another one. Asking again won't help: ask support (Help in the menu), who can free one."],
  refused: [502, "licence_service_refused", "The licence service refused, so there is no licence text. Asking again won't help: ask support. The place stays yours."],
  misconfigured: [503, "licence_service_setup", "Something is set up wrongly on our side, so there is no licence text yet. Try again later. The place stays yours."],
} as const satisfies Record<Extract<SignAnswer, { ok: false }>["why"], readonly [number, string, string]>;

/** How long to wait for a server create of the same account, which holds the lock for as long as it runs. */
const LOCK_WAIT = "5s";

interface Licence {
  id: string;
  kind: "personal" | "business";
  people: number;
  servers: number;
  used: number;
  granted_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  replaces_id: string | null;
}

interface Place {
  licence_id: string;
  kind: "personal" | "business";
  people: number;
  updates_until: string;
  signed_text: string | null;
}

const PLACE = "licence_id, kind, people, to_char(updates_until, 'YYYY-MM-DD') AS updates_until, signed_text";

async function licenceOf(c: PoolClient, accountId: string, licenceId: string): Promise<Licence> {
  const { rows } = await c.query<Licence>(
    `SELECT l.id, l.kind, l.people_included AS people, l.servers_included AS servers, ${licencePlacesUsedSql("l")} AS used, l.granted_at, l.expires_at, l.revoked_at, l.replaces_id
       FROM machine_licences l WHERE l.id = $1 AND l.account_id = $2`, [licenceId, accountId]);
  const licence = rows[0];
  // Another account's licence and one that doesn't exist answer the same.
  if (!licence) throw new ApiError(404, "not_found", "not found");
  if (licence.revoked_at !== null) throw new ApiError(409, "licence_taken_back", LICENCE_TAKEN_BACK_MESSAGE);
  if (licence.expires_at !== null && licence.expires_at.getTime() <= Date.now()) throw new ApiError(409, "licence_ended", LICENCE_ENDED_MESSAGE);
  // The signed text carries no end, so on the person's own server it would work for good.
  if (licence.expires_at !== null) throw new ApiError(409, "licence_ends", licenceEndsMessage(licence.expires_at));
  return licence;
}

/** The place this installation has under the licence (or under the one it replaces), taking one if it has none. Under the lock a server create takes, so that two can't take the same place. */
async function placeFor(c: PoolClient, who: { accountId: string; userId: string }, licenceId: string, installation: string, updateDays: number): Promise<Place> {
  await c.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`machine-server-create-account:${who.accountId}`]).catch((e: unknown) => {
    if ((e as { code?: string }).code !== "55P03") throw e;
    throw new ApiError(409, "server_creating", "A server is being made for this account. Wait for it to finish, then try again.");
  });
  if ((await c.query("SELECT 1 FROM accounts WHERE id = $1 AND deletion_requested_at IS NOT NULL", [who.accountId])).rowCount) throw new DeletionPendingError();
  const licence = await licenceOf(c, who.accountId, licenceId);
  const find = async (): Promise<Place | undefined> => (await c.query<Place>(
    `SELECT ${PLACE} FROM machine_licence_installations WHERE account_id = $1 AND installation = $2 AND licence_id IN ($3, $4) ORDER BY (licence_id = $3) DESC LIMIT 1`,
    [who.accountId, installation, licence.id, licence.replaces_id])).rows[0];
  const held = await find();
  if (held) return held;
  // Before a place is taken: the service would refuse this for good.
  if (licence.people > MOST_PEOPLE_SIGNED) throw new ApiError(409, "licence_too_large", "This licence is for more people than a licence text can carry. Ask support.");
  if (licence.used >= licence.servers) throw new ApiError(409, "licence_servers", LICENCE_SERVERS_MESSAGE);
  await c.query(
    `INSERT INTO machine_licence_installations (account_id, licence_id, installation, kind, people, updates_until, created_by)
     VALUES ($1, $2, $3, $4, $5, ($6::timestamptz AT TIME ZONE 'UTC')::date + $7::int, $8)`,
    [who.accountId, licence.id, installation, licence.kind, licence.people, licence.granted_at, updateDays, who.userId]);
  return (await find())!;
}

/** The signed licence text for one installation under one of the account's licences. */
export async function licenceText(pool: Pool, who: { accountId: string; userId: string }, settings: SignerSettings, licenceId: string, installation: string): Promise<string> {
  const place = await withTenant(pool, who.accountId, who.userId, (c) => placeFor(c, who, licenceId, installation, settings.updateDays));
  // A copy of a text already signed is still not handed out under a licence that was taken back: licenceOf above has refused.
  if (place.signed_text !== null) return place.signed_text;
  // No transaction is open while the service is asked.
  const answer = await askForLicence(settings, { licence: `w-${place.licence_id}`, installation, kind: place.kind, people: place.people, updatesUntil: place.updates_until });
  if (!answer.ok) {
    // The person is told to try later, so the operator has to hear of it. No detail: the secret and the address stay out of it.
    if (answer.why === "misconfigured") reportError(new Error("the licence service does not accept this deployment"), { stage: "machine_licence.sign_setup", route: "/api/v1/machine-licences/{id}/installations" });
    const [status, code, message] = SIGNER_MESSAGES[answer.why];
    throw new ApiError(status, code, message);
  }
  return withTenant(pool, who.accountId, who.userId, async (c) => {
    // A refund may have arrived while the service was signing: then the text is not handed out.
    await licenceOf(c, who.accountId, licenceId);
    const { rows } = await c.query<{ signed_text: string }>(
      `UPDATE machine_licence_installations SET signed_text = coalesce(signed_text, $4) WHERE account_id = $1 AND licence_id = $2 AND installation = $3 RETURNING signed_text`,
      [who.accountId, place.licence_id, installation, answer.text]);
    if (!rows[0]) throw new ApiError(404, "not_found", "not found");
    return rows[0].signed_text;
  });
}
