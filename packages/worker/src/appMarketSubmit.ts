import type { Pool } from "pg";
import { isAppBackendSecretName } from "@fulcrumaxe/runner-protocol";
import { SECRET_NAME_REFUSED, backendKindOf, checkSubmission, parsePublisherDomains, type BundleFileInput, type SubmissionReport } from "@fx/app-manifest";
import { appCatalogCode } from "@fx/db/src/appCatalog.js";
import { AppMarket } from "@fx/db/src/appMarket.js";
import { PgBundleStore, sha256Of } from "@fx/db/src/appBlobs.js";
import { withTenant } from "@fx/db/src/withTenant.js";

/**
 * D#473 FA-17: the worker's half of a marketplace submission. It orders the refusals, runs the automated check over the STORED bytes (never over anything the caller sends), and makes the pending
 * submission through `app_market_submit` (migration 1217) in one transaction, so a refusal leaves nothing behind. Nothing here approves or lists anything for others: staff do that (FA-18).
 *
 * Order, each refusal fixed: `plan_required` (the SAME eligibility as the FA-10 publish route: a paid hosted plan whose custom app limit is above 0, through `limitFor`), `invalid_publisher_domains`, `version_not_found`, `backend_kind_not_listable` (derived from the stored manifest: only none and d are listable in this release), `bundle_changed` (a stored byte no longer matches its hash), `secret_name_refused` (a backend secret name the runner would refuse at issue), `manifest_invalid`, then the
 * database's: `terms_not_accepted`, `too_many_pending`, `listing_rate_limited`, `already_submitted`.
 */
export const CURRENT_PUBLISHER_TERMS = "publisher-terms-v0-placeholder";

export interface AppMarketSubmitDeps {
  /** The app_user pool: every call runs as a tenant. */
  pool: Pool;
  /** The same seam the publish route uses (`appLimitFromAccount`): above 0 means an active paid plan that may hold custom apps. */
  limitFor(accountId: string): Promise<number>;
}

export type SubmitOutcome =
  | { kind: "submitted"; submissionId: string; listingId: string; newListing: boolean; report: SubmissionReport }
  | { kind: "refused"; code: string };

const refused = (code: string): SubmitOutcome => ({ kind: "refused", code });

export async function acceptPublisherTerms(deps: Pick<AppMarketSubmitDeps, "pool">, i: { accountId: string; userId: string; termsVersion: string }): Promise<{ kind: "accepted"; at: Date } | { kind: "refused"; code: string }> {
  if (i.termsVersion !== CURRENT_PUBLISHER_TERMS) return { kind: "refused", code: "terms_version_not_current" };
  try {
    const at = await withTenant(deps.pool, i.accountId, (client) => new AppMarket(client).acceptTerms(CURRENT_PUBLISHER_TERMS, i.userId));
    return { kind: "accepted", at };
  } catch (e) {
    const code = appCatalogCode(e);
    if (code) return { kind: "refused", code };
    throw e;
  }
}

export interface SubmitInput {
  accountId: string;
  userId: string;
  versionId: string;
  /** The domains the publisher declares as its own, for the author-host rule. */
  publisherDomains: readonly string[];
}

export async function submitToMarketplace(deps: AppMarketSubmitDeps, i: SubmitInput): Promise<SubmitOutcome> {
  if ((await deps.limitFor(i.accountId)) <= 0) return refused("plan_required");
  const domains = parsePublisherDomains(i.publisherDomains);
  if (domains.invalid.length > 0 || domains.domains.length > 10) return refused("invalid_publisher_domains");
  try {
    return await withTenant(deps.pool, i.accountId, async (client): Promise<SubmitOutcome> => {
      const market = new AppMarket(client);
      const source = await market.versionSource(i.versionId);
      if (!source) return refused("version_not_found");
      // The kind is read from the stored manifest, never from the caller; the database derives it again.
      if (backendKindOf(source.manifest) === "unknown") return refused("backend_kind_not_listable");
      const store = new PgBundleStore(client);
      const inputs: BundleFileInput[] = [];
      for (const f of source.files) {
        const blob = await store.read(i.versionId, f.path);
        if (!blob || sha256Of(blob.bytes) !== f.sha256) return refused("bundle_changed");
        inputs.push({ path: f.path, bytes: blob.bytes });
      }
      const report = checkSubmission(source.manifest, inputs, domains.domains, isAppBackendSecretName);
      if (report.manifest_error === SECRET_NAME_REFUSED) return refused(SECRET_NAME_REFUSED);
      if (!report.manifest_valid) return refused("manifest_invalid");
      // The report names the hash the database stored for this version; a bundle that hashes differently now is not the one the person published.
      if (report.bundle_sha256 !== source.bundleSha256) return refused("bundle_changed");
      const made = await market.submit({ versionId: i.versionId, termsVersion: CURRENT_PUBLISHER_TERMS, publisherDomains: domains.domains, report, user: i.userId });
      return { kind: "submitted", ...made, report };
    });
  } catch (e) {
    const code = appCatalogCode(e);
    if (code) return refused(code);
    if ((e as { code?: string }).code === "23505") return refused("already_submitted");
    throw e;
  }
}
