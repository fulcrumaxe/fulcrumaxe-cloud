import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppManifest } from "@fx/app-manifest";
import { AppCatalog } from "@fx/db/src/appCatalog.js";
import { AppMarket } from "@fx/db/src/appMarket.js";
import { PgBundleStore, sha256Of } from "@fx/db/src/appBlobs.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { acceptPublisherTerms, CURRENT_PUBLISHER_TERMS, submitToMarketplace } from "../src/appMarketSubmit.js";
import { appLimitFromAccount } from "../src/runnerAppPublish.js";

/**
 * D#473 FA-17 [pg]: marketplace submission against the real migration 1217, as app_user. FA-17.1 (plan, terms, 3 pending, one new listing in 7 days), FA-17.3 (tiers A, B and C refused), the
 * automated check stored with the submission, the withdraw exit, and the two accounts that must not see each other. Each refusal leaves no row behind.
 */
const HTML = new TextEncoder().encode("<html>demo</html>");
const TYPE = "text/html; charset=utf-8";
const paid = async (): Promise<number> => 3;

describe("marketplace submission [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let userPool: Pool;
  let admin: PoolClient;
  let a: SeedRefs;
  let b: SeedRefs;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    userPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    admin = await adminPool.connect();
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
  });
  // Each test gets its own two accounts: terms, listings and pending counts are per account.
  beforeEach(async () => {
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await userPool.end();
  });

  const deps = () => ({ pool: userPool, limitFor: paid });
  /** An app with one pending version over one stored file; returns the version id. `extraFiles` adds bundle files. */
  async function version(s: SeedRefs, o: { name?: string; appId?: string } = {}): Promise<{ appId: string; versionId: string }> {
    return withTenant(userPool, s.accountId, async (client) => {
      const cat = new AppCatalog(client);
      const appId = o.appId ?? (await cat.create(o.name ?? `App ${randomUUID().slice(0, 8)}`, s.userId, 50));
      await new PgBundleStore(client).put(HTML, TYPE);
      const manifest = { manifest_version: 1, name: "Demo", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"] } as AppManifest;
      const versionId = await cat.createVersion(appId, s.userId, { version: "1.0.0", manifest, bundleSha256: "0".repeat(64), files: [{ path: "index.html", sha256: sha256Of(HTML), contentType: TYPE }] });
      return { appId, versionId };
    });
  }
  const submit = (s: SeedRefs, versionId: string, o: { domains?: string[]; limit?: (accountId: string) => Promise<number> } = {}) =>
    submitToMarketplace({ pool: userPool, limitFor: o.limit ?? paid }, { accountId: s.accountId, userId: s.userId, versionId, publisherDomains: o.domains ?? [] });
  const accept = (s: SeedRefs) => acceptPublisherTerms(deps(), { accountId: s.accountId, userId: s.userId, termsVersion: CURRENT_PUBLISHER_TERMS });
  const count = async (table: string, account: string): Promise<number> => Number((await admin.query(`SELECT count(*) AS n FROM ${table} WHERE account_id = $1`, [account])).rows[0].n);
  const backdate = (account: string, days: number) => admin.query(`UPDATE app_listings SET created_at = now() - make_interval(days => $2) WHERE account_id = $1`, [account, days]);

  /** The seeded bundle hash is not the real one (createVersion takes the caller's); the submit path recomputes, so use the real hash for the stored version. */
  async function realVersion(s: SeedRefs, o: { appId?: string } = {}) {
    const made = await version(s, o);
    const { validateBundle } = await import("@fx/app-manifest");
    const m = { manifest_version: 1, name: "Demo", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"] };
    const hash = (validateBundle(m, [{ path: "index.html", bytes: HTML }]) as { versionHash: string }).versionHash;
    await admin.query("UPDATE app_versions SET bundle_sha256 = $2 WHERE id = $1", [made.versionId, hash]);
    return made;
  }

  /** A version whose stored manifest has a node22 backend (tier d) over a real stored bundle with the real hash. */
  async function backendVersion(s: SeedRefs, o: { secrets: string[]; fromSecret?: string[] }) {
    const JS = new TextEncoder().encode("console.log(1)");
    const m = { manifest_version: 1, name: "Demo", version: "1.0.0", entry: "index.html", scopes: ["engine:timeline:read"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: o.secrets.map((name) => ({ name, label: name })), egress: [], egress_from_secret: o.fromSecret ?? [], data_mb: 10 } };
    const { validateBundle } = await import("@fx/app-manifest");
    const hash = (validateBundle(m, [{ path: "index.html", bytes: HTML }, { path: "server-dist/main.js", bytes: JS }]) as { versionHash: string }).versionHash;
    return withTenant(userPool, s.accountId, async (client) => {
      const cat = new AppCatalog(client);
      const appId = await cat.create(`App ${randomUUID().slice(0, 8)}`, s.userId, 50);
      const store = new PgBundleStore(client);
      await store.put(HTML, TYPE);
      await store.put(JS, "text/javascript");
      const versionId = await cat.createVersion(appId, s.userId, { version: "1.0.0", manifest: m as unknown as AppManifest, bundleSha256: hash, files: [{ path: "index.html", sha256: sha256Of(HTML), contentType: TYPE }, { path: "server-dist/main.js", sha256: sha256Of(JS), contentType: "text/javascript" }] });
      return { appId, versionId };
    });
  }

  it("FA-17.1 plan: an account without an active paid plan is refused plan_required, with the same predicate the publish route uses", async () => {
    const v = await realVersion(a);
    await accept(a);
    expect(await submit(a, v.versionId, { limit: appLimitFromAccount(userPool) })).toEqual({ kind: "refused", code: "plan_required" });
    expect(await submit(a, v.versionId, { limit: async () => 0 })).toEqual({ kind: "refused", code: "plan_required" });
    expect(await count("app_submissions", a.accountId)).toBe(0);
  });

  it("FA-17.1 terms: refused until the current version is accepted; an old or unknown version cannot be accepted", async () => {
    const v = await realVersion(a);
    expect(await submit(a, v.versionId)).toEqual({ kind: "refused", code: "terms_not_accepted" });
    expect(await acceptPublisherTerms(deps(), { accountId: a.accountId, userId: a.userId, termsVersion: "publisher-terms-v0-old" })).toEqual({ kind: "refused", code: "terms_version_not_current" });
    expect(await count("publisher_terms_acceptances", a.accountId)).toBe(0);
    const first = await accept(a);
    expect(first.kind).toBe("accepted");
    expect(await accept(a)).toEqual(first); // idempotent, same first time
    expect(await count("publisher_terms_acceptances", a.accountId)).toBe(1);
    // a stranger to the account cannot accept for it
    expect(await acceptPublisherTerms(deps(), { accountId: a.accountId, userId: randomUUID(), termsVersion: CURRENT_PUBLISHER_TERMS })).toEqual({ kind: "refused", code: "not_a_member" });
    expect(await submit(a, v.versionId)).toMatchObject({ kind: "submitted", newListing: true });
    expect(await count("app_submissions", a.accountId)).toBe(1);
    await admin.query("DELETE FROM app_submissions WHERE account_id = $1", [a.accountId]);
    await admin.query("DELETE FROM app_listings WHERE account_id = $1", [a.accountId]);
  });

  it("FA-17.1 limits: at most 3 pending (counted live; withdraw frees a slot) and a second NEW listing inside a rolling 7 days is refused; a new version of a listed app is not a new listing", async () => {
    await accept(b);
    const v1 = await realVersion(b);
    const first = await submit(b, v1.versionId);
    expect(first).toMatchObject({ kind: "submitted", newListing: true });
    const v2 = await realVersion(b);
    expect(await submit(b, v2.versionId)).toEqual({ kind: "refused", code: "listing_rate_limited" });
    await backdate(b.accountId, 6); // still inside the window
    expect(await submit(b, v2.versionId)).toEqual({ kind: "refused", code: "listing_rate_limited" });
    await backdate(b.accountId, 8);
    expect(await submit(b, v2.versionId)).toMatchObject({ kind: "submitted", newListing: true });
    // the same version twice is refused while pending
    expect(await submit(b, v2.versionId)).toEqual({ kind: "refused", code: "already_submitted" });
    // a new version of an already listed app is not a new listing and needs no wait
    const v1b = await realVersion(b, { appId: v1.appId });
    const third = await submit(b, v1b.versionId);
    expect(third).toMatchObject({ kind: "submitted", newListing: false });
    expect(third.kind === "submitted" && first.kind === "submitted" && third.listingId === first.listingId).toBe(true);
    // three pending now: a fourth is refused whatever the listing
    await backdate(b.accountId, 9);
    const v3 = await realVersion(b);
    expect(await submit(b, v3.versionId)).toEqual({ kind: "refused", code: "too_many_pending" });
    // the account's own exit frees the slot
    await withTenant(userPool, b.accountId, (c) => new AppMarket(c).withdraw((first as { submissionId: string }).submissionId, b.userId));
    expect(await submit(b, v3.versionId)).toMatchObject({ kind: "submitted" });
    // a withdrawn submission cannot be withdrawn again, and another account cannot withdraw it
    await expect(withTenant(userPool, b.accountId, (c) => new AppMarket(c).withdraw((first as { submissionId: string }).submissionId, b.userId))).rejects.toThrow(/submission_not_pending/);
  });

  it("a backend secret name the runner would refuse at issue (reserved, host-tool, any case) is refused secret_name_refused at submit, and nothing is stored; an allowed name is listed", async () => {
    await accept(a);
    const before = await count("app_submissions", a.accountId);
    for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "HTTPS_PROXY", "PATH", "NODE_EXTRA", "FX_TOKEN", "BASH_ENV", "LANG"]) {
      const v = await backendVersion(a, { secrets: ["API_TOKEN", name] });
      expect(await submit(a, v.versionId), name).toEqual({ kind: "refused", code: "secret_name_refused" });
    }
    expect(await count("app_submissions", a.accountId)).toBe(before);
    expect(await count("app_listings", a.accountId)).toBe(0);
    const ok = await backendVersion(a, { secrets: ["API_TOKEN"] });
    expect(await submit(a, ok.versionId)).toMatchObject({ kind: "submitted" });
  });

  it("the stored report names the secrets that carry an egress host: a backend with only egress_from_secret reports them, not an empty egress", async () => {
    await accept(a);
    const v = await backendVersion(a, { secrets: ["TARGET"], fromSecret: ["TARGET"] });
    const done = await submit(a, v.versionId);
    expect(done).toMatchObject({ kind: "submitted", report: { egress_hosts: [], egress_from_secret: ["TARGET"] } });
    const row = (await admin.query("SELECT check_report FROM app_submissions WHERE account_id = $1", [a.accountId])).rows[0];
    expect(row.check_report).toMatchObject({ egress_hosts: [], egress_from_secret: ["TARGET"] });
  });

  it("a pending submission still counts toward the 3 after its app is deleted, and it can still be withdrawn", async () => {
    await accept(b);
    const made: { appId: string; sub: string }[] = [];
    for (let i = 0; i < 3; i++) {
      await backdate(b.accountId, 8);
      const v = await realVersion(b);
      const r = await submit(b, v.versionId);
      expect(r).toMatchObject({ kind: "submitted" });
      made.push({ appId: v.appId, sub: (r as { submissionId: string }).submissionId });
    }
    await admin.query("DELETE FROM apps WHERE id = $1", [made[0]!.appId]);
    expect((await admin.query("SELECT app_id FROM app_listings WHERE account_id = $1 AND app_id IS NULL", [b.accountId])).rowCount).toBe(1);
    await backdate(b.accountId, 8);
    const v4 = await realVersion(b);
    expect(await submit(b, v4.versionId)).toEqual({ kind: "refused", code: "too_many_pending" });
    await withTenant(userPool, b.accountId, (c) => new AppMarket(c).withdraw(made[0]!.sub, b.userId));
    expect(await submit(b, v4.versionId)).toMatchObject({ kind: "submitted" });
  });

  it("two transactions submitting two new listings at once are serialised by the per-account lock: the second waits, then is refused listing_rate_limited", async () => {
    await accept(a);
    const v1 = await realVersion(a);
    const v2 = await realVersion(a);
    const stored = async (id: string) => (await admin.query("SELECT bundle_sha256 FROM app_versions WHERE id = $1", [id])).rows[0].bundle_sha256 as string;
    const open = async () => {
      const c = await userPool.connect();
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.account_id', $1, true)", [a.accountId]);
      return c;
    };
    const c1 = await open();
    const c2 = await open();
    const pid2 = (await c2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    try {
      const req = async (id: string) => ({ versionId: id, termsVersion: CURRENT_PUBLISHER_TERMS, publisherDomains: [], report: { bundle_sha256: await stored(id), manifest_valid: true }, user: a.userId });
      await new AppMarket(c1).submit(await req(v1.versionId)); // holds the account lock until commit
      const second = new AppMarket(c2).submit(await req(v2.versionId)).then(() => "submitted", (e: Error) => e.message);
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        waiting = (await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'", [pid2])).rowCount === 1;
        if (!waiting) await new Promise((r) => setTimeout(r, 100));
      }
      expect(waiting, "the second submit must be waiting on the account's advisory lock").toBe(true);
      await c1.query("COMMIT");
      expect(await second).toMatch(/listing_rate_limited/);
    } finally {
      await c1.query("ROLLBACK").catch(() => undefined);
      await c2.query("ROLLBACK").catch(() => undefined);
      c1.release();
      c2.release();
    }
    expect(await count("app_listings", a.accountId)).toBe(1);
    expect(await count("app_submissions", a.accountId)).toBe(1);
  });

  it("FA-17.3: a stored manifest that declares tier A, B or C (or an unknown backend) is refused backend_kind_not_listable; nothing is stored; a caller cannot list it by omitting or forging anything", async () => {
    await accept(a);
    const before = await count("app_submissions", a.accountId);
    const forge = async (patch: string): Promise<string> => {
      const v = await realVersion(a);
      await admin.query(`UPDATE app_versions SET manifest = manifest || $2::jsonb WHERE id = $1`, [v.versionId, patch]);
      return v.versionId;
    };
    for (const patch of ['{"backend_kind":"a"}', '{"backend_kind":"b"}', '{"backend_kind":"c"}', '{"backend_kind":"x"}', '{"backend_kind":null}', '{"backend":{"runtime":"python"}}', '{"backend":"yes"}']) {
      const id = await forge(patch);
      expect(await submit(a, id), patch).toEqual({ kind: "refused", code: "backend_kind_not_listable" });
      // the database refuses it too, called directly with a clean-looking report and every other control satisfied
      const stored = (await admin.query("SELECT bundle_sha256 FROM app_versions WHERE id = $1", [id])).rows[0].bundle_sha256;
      await expect(withTenant(userPool, a.accountId, (c) => c.query("SELECT * FROM app_market_submit($1::uuid, $2, '{}', $3::jsonb, $4::uuid)", [id, CURRENT_PUBLISHER_TERMS, JSON.stringify({ bundle_sha256: stored, manifest_valid: true }), a.userId])), patch).rejects.toThrow(/backend_kind_not_listable/);
    }
    // the function no longer takes a kind: the old six-argument form does not exist
    await expect(withTenant(userPool, a.accountId, (c) => c.query("SELECT * FROM app_market_submit($1::uuid, 'a', $2, '{}', '{}'::jsonb, $3::uuid)", [randomUUID(), CURRENT_PUBLISHER_TERMS, a.userId]))).rejects.toThrow(/does not exist/);
    expect(await count("app_submissions", a.accountId)).toBe(before);
    // a plain app (no backend) is listed as none
    const ok = await realVersion(a);
    const done = await submit(a, ok.versionId);
    expect(done).toMatchObject({ kind: "submitted" });
    expect((await admin.query("SELECT backend_kind FROM app_listings WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1", [a.accountId])).rows[0].backend_kind).toBe("none");
  });

  it("stores the automated check with the submission, and a report that does not match the stored version, or says the manifest is invalid, is refused by the database", async () => {
    const acct = await seedAccount(admin, randomUUID());
    await accept(acct);
    const v = await realVersion(acct);
    const done = await submit(acct, v.versionId, { domains: ["Example.com"] });
    expect(done.kind).toBe("submitted");
    const row = (await admin.query("SELECT check_report, publisher_domains, state, terms_version FROM app_submissions WHERE account_id = $1", [acct.accountId])).rows[0];
    expect(row).toMatchObject({ state: "pending", terms_version: CURRENT_PUBLISHER_TERMS, publisher_domains: ["example.com"] });
    expect(row.check_report).toMatchObject({ manifest_valid: true, packages: [], lifecycle_scripts: [], native_binaries: [], egress_hosts: [], egress_from_secret: [], publisher_host_flags: [] });
    expect(await submit(acct, v.versionId, { domains: ["*.bad"] })).toEqual({ kind: "refused", code: "invalid_publisher_domains" });
    const w = await realVersion(acct);
    const call = (report: unknown) => withTenant(userPool, acct.accountId, (c) => new AppMarket(c).submit({ versionId: w.versionId, termsVersion: CURRENT_PUBLISHER_TERMS, publisherDomains: [], report, user: acct.userId }));
    await expect(call({ bundle_sha256: "f".repeat(64), manifest_valid: true })).rejects.toThrow(/report_mismatch/);
    const stored = (await admin.query("SELECT bundle_sha256 FROM app_versions WHERE id = $1", [w.versionId])).rows[0].bundle_sha256;
    await expect(call({ bundle_sha256: stored, manifest_valid: false })).rejects.toThrow(/manifest_invalid/);
    await expect(call({ bundle_sha256: stored })).rejects.toThrow(/manifest_invalid/);
  });

  it("a changed stored byte is refused bundle_changed; another account's version is version_not_found; the tables are closed to app_user and to the other account", async () => {
    const acct = await seedAccount(admin, randomUUID());
    await accept(acct);
    const v = await realVersion(acct);
    expect(await submit(b, v.versionId)).toEqual({ kind: "refused", code: "version_not_found" });
    await admin.query("UPDATE app_versions SET bundle_sha256 = $2 WHERE id = $1", [v.versionId, "1".repeat(64)]);
    expect(await submit(acct, v.versionId)).toEqual({ kind: "refused", code: "bundle_changed" });
    for (const t of ["app_submissions", "app_listings", "publisher_terms_acceptances"]) {
      await expect(withTenant(userPool, acct.accountId, (c) => c.query(`SELECT 1 FROM ${t}`))).rejects.toThrow(/permission denied/);
    }
    await expect(withTenant(userPool, acct.accountId, (c) => c.query("SELECT app_market_version_source($1::uuid)", [v.versionId]))).resolves.toBeTruthy();
    // account B sees no row of A's version through the source function
    expect((await withTenant(userPool, b.accountId, (c) => new AppMarket(c).versionSource(v.versionId)))).toBeNull();
    // a session with no account set is refused, and a withdraw by another account finds nothing
    await expect(userPool.query("SELECT app_market_submit($1::uuid, 'x', '{}', '{}'::jsonb, $2::uuid)", [v.versionId, acct.userId])).rejects.toThrow(/no account is set/);
    await accept(a);
    const mine = await submit(a, (await realVersion(a)).versionId);
    expect(mine.kind).toBe("submitted");
    await expect(withTenant(userPool, b.accountId, (c) => new AppMarket(c).withdraw((mine as { submissionId: string }).submissionId, b.userId))).rejects.toThrow(/submission_not_pending/);
    expect((await admin.query("SELECT state FROM app_submissions WHERE id = $1", [(mine as { submissionId: string }).submissionId])).rows[0].state).toBe("pending");
  });
});
