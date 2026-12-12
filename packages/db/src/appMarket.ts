import type { Pool } from "pg";

/** Forge workspace apps FA-17 (migration 1217): the publish side of the marketplace, through its four definer functions. Every call needs app.account_id set by the caller's transaction. */

type Queryable = Pick<Pool, "query">;

export interface VersionSource {
  appId: string;
  bundleSha256: string;
  manifest: unknown;
  files: { path: string; sha256: string; content_type: string }[];
}
export interface SubmitResult {
  submissionId: string;
  listingId: string;
  newListing: boolean;
}

export class AppMarket {
  constructor(private readonly db: Queryable) {}

  /** Records that the user, for the session's account, accepted this version of the publisher terms. Idempotent; answers the first acceptance time. */
  async acceptTerms(termsVersion: string, user: string): Promise<Date> {
    const { rows } = await this.db.query<{ at: Date }>(`SELECT app_market_terms_accept($1, $2::uuid) AS at`, [termsVersion, user]);
    return rows[0]!.at;
  }

  /** The account's version (its manifest, file list and hash), or null when the account has no such version. */
  async versionSource(versionId: string): Promise<VersionSource | null> {
    const { rows } = await this.db.query<{ o_app: string; o_sha: string; o_manifest: unknown; o_files: VersionSource["files"] }>(`SELECT * FROM app_market_version_source($1::uuid)`, [versionId]);
    const r = rows[0];
    return r ? { appId: r.o_app, bundleSha256: r.o_sha, manifest: r.o_manifest, files: r.o_files } : null;
  }

  /** Makes the pending submission, and the listing when the app has none. The backend kind is derived by the database from the stored manifest; it is not an argument. The database raises its named refusals (see migration 1217). */
  async submit(i: { versionId: string; termsVersion: string; publisherDomains: readonly string[]; report: unknown; user: string }): Promise<SubmitResult> {
    const { rows } = await this.db.query<{ o_submission: string; o_listing: string; o_new_listing: boolean }>(`SELECT * FROM app_market_submit($1::uuid, $2, $3::text[], $4::jsonb, $5::uuid)`, [
      i.versionId, i.termsVersion, i.publisherDomains, JSON.stringify(i.report), i.user,
    ]);
    const r = rows[0]!;
    return { submissionId: r.o_submission, listingId: r.o_listing, newListing: r.o_new_listing };
  }

  /** The account's own way out of a pending submission. */
  async withdraw(submissionId: string, user: string): Promise<void> {
    await this.db.query(`SELECT app_market_withdraw($1::uuid, $2::uuid)`, [submissionId, user]);
  }
}
