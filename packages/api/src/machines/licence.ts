// D#6 (M4): a new Workspaces server needs a licence of the account with a free place and room for the people asked for. Only a create asks. Nothing about a server that exists does: a licence that was
// taken back or has ended stops new servers (and with them a new public address), never a running one, and Delete always works.
import type { PoolClient } from "pg";
import { ApiError } from "../errors.js";

/** Which operations of the machines profile ask for a licence. Every operation is in one list or the other; a test fails for one that is in neither. */
export const LICENCE_GATED_OPERATIONS: readonly string[] = ["createHetznerServer"];
export const LICENCE_FREE_OPERATIONS: readonly string[] = [
  "getAccount", "requestAccountDeletion", "cancelAccountDeletion", "disconnectAllAccount", "exportAccountData", "listAccountNotices", "dismissAccountNotice", "listEvents",
  "getHetznerCredential", "connectHetznerCredential", "removeHetznerCredential", "listHetznerSshKeys", "addHetznerSshKey", "deleteHetznerSshKey",
  "listHetznerServers", "getHetznerCatalog", "quoteHetznerServer", "getHetznerServer", "deleteHetznerServer", "rebootHetznerServer", "keepOrphanedServer", "retryServerPublicAddress", "deleteOrphanedServer",
];

export const LICENCE_NEEDED_MESSAGE = "This account has no licence for a new server. Servers you already have keep working, and you can delete them.";
export const licencePeopleMessage = (most: number): string => `This account's licence includes up to ${most} ${most === 1 ? "person" : "people"}. Choose a number up to that.`;
export const LICENCE_SERVERS_MESSAGE = "Every server this account's licence includes is in use. Delete a server to make another.";

/**
 * The licence a new server for `people` is made under, or the refusal. A place is taken by each server made under the licence until it is deleted. One whose create failed and left nothing at Hetzner
 * takes none; one nobody can say that of (`cleanup_failed`) does. A licence given again after a dispute (`replaces_id`) keeps the places of the servers made under the one it replaces. Call it in the tenant's transaction while the account's create lock is held, so that two creates can't take one place.
 */
export async function licenceForNewServer(c: PoolClient, accountId: string, people: number): Promise<string> {
  const { rows } = await c.query<{ id: string; people: number; servers: number; used: number }>(
    `SELECT l.id, l.people_included AS people, l.servers_included AS servers,
            (SELECT count(*)::int FROM managed_servers s WHERE s.account_id = l.account_id AND s.licence_id IN (l.id, l.replaces_id) AND s.status <> 'deleted'
                AND NOT (s.status = 'failed' AND s.provider_server_id IS NULL AND s.failure_code IS DISTINCT FROM 'cleanup_failed')) AS used
       FROM machine_licences l
      WHERE l.account_id = $1 AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now())
      ORDER BY l.people_included, l.granted_at, l.id`, [accountId]);
  if (rows.length === 0) throw new ApiError(402, "licence_needed", LICENCE_NEEDED_MESSAGE);
  const large = rows.filter((l) => l.people >= people);
  if (large.length === 0) throw new ApiError(409, "licence_people", licencePeopleMessage(Math.max(...rows.map((l) => l.people))));
  // The smallest that fits, so that a larger one stays free for a larger server.
  const free = large.find((l) => l.used < l.servers);
  if (free === undefined) throw new ApiError(409, "licence_servers", LICENCE_SERVERS_MESSAGE);
  return free.id;
}
