import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { NotFoundError } from "@fx/core/src/tenancy/errors.js";
import { MachineOpsError } from "@fx/model-connection";
import { reportError } from "@fx/telemetry";
import { INSTALLATIONS_LIST_URL, installationSettingsUrl } from "@fx/core/src/github/installationUrl.js";
import { ApiError } from "../errors.js";

/**
 * PH-3.13 H6b (D#454 item 6): "Disconnect all". It removes every provider key the account has stored, one part at a time, and tells
 * the person what happened to each part. Nothing is ever removed on GitHub: the account's GitHub App installations are listed by
 * name with a link to GitHub's own page, so the person uninstalls there if they want to.
 */
export type DisconnectPartId = "model_key" | "vercel" | "hetzner";
export type DisconnectResult = "disconnected" | "not_connected" | "failed";

export interface DisconnectPart {
  id: DisconnectPartId;
  /** What the person sees; never an internal label. */
  label: string;
  /** Removes the part. Throws when it could not. */
  remove: () => Promise<void>;
}

export interface PartOutcome {
  part: DisconnectPartId;
  label: string;
  result: DisconnectResult;
  /** A sentence of ours, never the text of an error. */
  message: string;
  /** Why a part was refused, when the refusal has a name the window can explain (a closed list); otherwise null. */
  reason: "credential_in_use" | null;
}

export interface InstallationLink {
  /** The GitHub organisation or user the App is installed on, as the account's repos name it. */
  name: string;
  app_kind: "team" | "team_readonly" | "site_kit";
  /** GitHub's own page for this installation. */
  uninstall_url: string;
}

/** An error that means "there was nothing to remove", as each service reports it. */
const isNothingThere = (err: unknown): boolean => err instanceof NotFoundError || (err instanceof MachineOpsError && err.code === "not_connected");

const FAILED_IN_USE = "A server is being deleted with this token. Wait for it to finish, then try again.";

/**
 * Runs each removal on its own: one that fails never stops the next, and each answers with its own result. The removers write
 * their own audit rows. Error text is never passed on; a part that failed says so in our words.
 */
export async function runDisconnectAll(parts: readonly DisconnectPart[]): Promise<PartOutcome[]> {
  const out: PartOutcome[] = [];
  for (const p of parts) {
    try {
      await p.remove();
      out.push({ part: p.id, label: p.label, result: "disconnected", message: "Disconnected.", reason: null });
    } catch (err) {
      if (isNothingThere(err)) out.push({ part: p.id, label: p.label, result: "not_connected", message: "Nothing was connected.", reason: null });
      else if (err instanceof ApiError && err.code === "credential_in_use") out.push({ part: p.id, label: p.label, result: "failed", message: FAILED_IN_USE, reason: "credential_in_use" });
      else {
        reportError(err, { stage: "account_disconnect_all", route: "/api/v1/account/disconnect-all" });
        out.push({ part: p.id, label: p.label, result: "failed", message: `Couldn't disconnect ${p.label}, try again.`, reason: null });
      }
    }
  }
  return out;
}

/** An installation has no name of its own in our tables; the repos it reaches carry the owner's name, so that is the name shown. */
const NAME_FALLBACK = "GitHub account (no repositories yet)";
const KIND: Record<string, InstallationLink["app_kind"]> = { team: "team", team_readonly: "team_readonly", sitekit: "site_kit" };

/** The account's GitHub App installations, by owner name and App kind, each with GitHub's page for it. Read as the caller; changes nothing. */
export async function listInstallationLinks(pool: Pool, accountId: string, userId: string): Promise<InstallationLink[]> {
  const rows = await withTenant(pool, accountId, userId, async (client) =>
    (
      await client.query<{ gh_installation_id: string; app_kind: string; owner: string | null; personal: boolean }>(
        `SELECT i.gh_installation_id::text AS gh_installation_id, i.app_kind, o.owner,
                -- A personal installation is on a person's own login; the owner of one of this account's members is taken as personal.
                (o.owner IS NOT NULL AND EXISTS (SELECT 1 FROM account_members m JOIN users u ON u.id = m.user_id WHERE m.account_id = i.account_id AND lower(u.github_login) = lower(o.owner))) AS personal
           FROM installations i
           LEFT JOIN LATERAL (SELECT min(r.gh_owner) AS owner FROM repos r WHERE r.account_id = i.account_id AND r.installation_id = i.id) o ON true WHERE i.account_id = $1 ORDER BY i.created_at, i.id`,
        [accountId],
      )
    ).rows,
  );
  const seen = new Set<string>();
  const links: InstallationLink[] = [];
  for (const r of rows) {
    const kind = KIND[r.app_kind];
    if (kind === undefined || seen.has(`${r.app_kind}:${r.gh_installation_id}`)) continue;
    seen.add(`${r.app_kind}:${r.gh_installation_id}`);
    links.push({ name: r.owner && r.owner.length > 0 ? r.owner : NAME_FALLBACK, app_kind: kind, uninstall_url: r.owner ? installationSettingsUrl({ type: r.personal ? "User" : "Organization", login: r.owner, installationId: r.gh_installation_id }) : INSTALLATIONS_LIST_URL });
  }
  return links;
}

/** One `account.disconnect_all` audit row naming the actor, with each part's result and nothing else (no key, no id, no name). */
export async function auditDisconnectAll(platformOps: Pool, accountId: string, userId: string, outcomes: readonly PartOutcome[], installations: number): Promise<void> {
  const payload = { parts: outcomes.map((o) => ({ part: o.part, result: o.result })), installations_listed: installations };
  await platformOps.query("SELECT audit_write_account_action($1, $2, 'account.disconnect_all', $3::jsonb)", [accountId, userId, JSON.stringify(payload)]);
}
