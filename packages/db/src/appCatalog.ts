import { connectionSchema, impliedHosts, summarizeConnection, type AppManifest, type ConnectionSummary } from "@fx/app-manifest";
import type { Pool } from "pg";
import { assertValidFilePaths } from "./appBlobs.js";

/** Forge workspace apps (FA-03): the catalogue (migration 1164), through its definer functions. Every call needs app.account_id set by the caller's transaction. */

type Queryable = Pick<Pool, "query">;

/*
 * For the route layer (not enforced here):
 *  - hash the stored bytes server-side; never trust a client-supplied sha256 or bundle hash.
 *  - map the foreign-key error for a blob that was never stored to one generic refusal, so the response is not an existence test.
 *  - app_name is user text: render it escaped everywhere it is shown (lists, audit).
 *  - the limit given to create() comes from plan data with the paid check, customAppLimitFor(account), the account read through readAppLimitAccount in @fx/core (#1534), never from the request.
 */

export interface CatalogRow {
  appId: string;
  name: string;
  versionId: string;
  version: string;
  status: "pending" | "approved";
  bundleSha256: string;
  requestedScopes: string[];
  sourceRepoId: string | null;
  sourceCommit: string | null;
  sourcePath: string | null;
  createdBy: string | null;
  createdAt: Date;
  installed: boolean;
  approvedScopes: string[];
}
export interface VersionSource {
  repoId: string;
  commit: string;
  path: string;
}
export interface VersionInput {
  version: string;
  manifest: AppManifest;
  bundleSha256: string;
  files: readonly { path: string; sha256: string; contentType: string }[];
  source?: VersionSource;
}

export interface AuditRow {
  id: string;
  appId: string;
  appName: string;
  action: string;
  actor: string | null;
  bundleSha256: string | null;
  detail: Record<string, unknown>;
  at: Date;
}

export class AppCatalog {
  constructor(private readonly db: Queryable) {}

  /** The plan limit comes from the caller (plan data; missing is 0). Over it, the database says `app_limit_reached`. */
  async create(name: string, user: string, limit: number): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(`SELECT app_create($1, $2::uuid, $3) AS id`, [name, user, limit]);
    return rows[0]!.id;
  }

  /** Makes the pending version and lists its files in one call. The blobs must already be stored. The holder is the returned id, chosen by the database. */
  async createVersion(app: string, user: string, v: VersionInput): Promise<string> {
    assertValidFilePaths(v.files);
    const files = v.files.map((f) => ({ path: f.path, sha256: f.sha256, content_type: f.contentType }));
    const { rows } = await this.db.query<{ id: string }>(`SELECT app_version_create($1::uuid, $2, $3::jsonb, $4, $5::jsonb, $6::uuid, $7::uuid, $8, $9) AS id`, [
      app, v.version, JSON.stringify(v.manifest), v.bundleSha256, JSON.stringify(files), user, v.source?.repoId ?? null, v.source?.commit ?? null, v.source?.path ?? null,
    ]);
    return rows[0]!.id;
  }

  async install(app: string, user: string, bundleSha256: string, scopes: readonly string[]): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(`SELECT app_install($1::uuid, $2, $3::text[], $4::uuid) AS id`, [app, bundleSha256, scopes, user]);
    return rows[0]!.id;
  }
  async approve(app: string, user: string, bundleSha256: string, scopes: readonly string[]): Promise<void> {
    await this.db.query(`SELECT app_version_approve($1::uuid, $2, $3::text[], $4::uuid)`, [app, bundleSha256, scopes, user]);
  }
  async reject(app: string, user: string): Promise<void> {
    await this.db.query(`SELECT app_version_reject($1::uuid, $2::uuid)`, [app, user]);
  }
  async revokeScope(app: string, user: string, scope: string): Promise<void> {
    await this.db.query(`SELECT app_scope_revoke($1::uuid, $2, $3::uuid)`, [app, scope, user]);
  }
  async uninstall(app: string, user: string): Promise<void> {
    await this.db.query(`SELECT app_uninstall($1::uuid, $2::uuid)`, [app, user]);
  }
  async remove(app: string, user: string): Promise<void> {
    await this.db.query(`SELECT app_delete($1::uuid, $2::uuid)`, [app, user]);
  }

  /**
   * FA-10b1 (migration 1175): a runner-signed publish. The session must hold app.account_id and the runner session value; the account comes from the runner's own row and the version
   * is credited to the user who registered the runner. Always pending. The blobs must already be stored. The database raises its refusals by name (repo_not_connected,
   * runner_owner_inactive, app_limit_reached, ...); an unknown or revoked runner is an insufficient_privilege error.
   */
  async publishFromRunner(i: { repoId: string; path: string; commit: string; manifest: AppManifest; bundleSha256: string; files: VersionInput["files"]; limit: number }): Promise<{ appId: string; versionId: string; created: boolean }> {
    const files = i.files.map((f) => ({ path: f.path, sha256: f.sha256, content_type: f.contentType }));
    const { rows } = await this.db.query<{ o_app: string; o_version: string; o_created: boolean }>(`SELECT * FROM app_publish_from_runner($1::uuid, $2, $3, $4::jsonb, $5, $6::jsonb, $7)`, [
      i.repoId, i.path, i.commit, JSON.stringify(i.manifest), i.bundleSha256, JSON.stringify(files), i.limit,
    ]);
    return { appId: rows[0]!.o_app, versionId: rows[0]!.o_version, created: rows[0]!.o_created };
  }

  /** Newest first; the database clamps the limit to 1..200. */
  async auditList(limit: number): Promise<AuditRow[]> {
    const { rows } = await this.db.query(`SELECT * FROM app_audit_list($1)`, [limit]);
    return rows.map((r) => ({ id: String(r.id), appId: r.app_id, appName: r.app_name, action: r.action, actor: r.actor, bundleSha256: r.bundle_sha256, detail: r.detail, at: r.at }));
  }

  async list(): Promise<CatalogRow[]> {
    const { rows } = await this.db.query(`SELECT * FROM app_catalog_list()`);
    return rows.map((r) => ({
      appId: r.app_id, name: r.name, versionId: r.version_id, version: r.version, status: r.status, bundleSha256: r.bundle_sha256, requestedScopes: r.scopes,
      sourceRepoId: r.source_repo_id, sourceCommit: r.source_commit, sourcePath: r.source_path, createdBy: r.created_by, createdAt: r.created_at, installed: r.installed, approvedScopes: r.approved_scopes,
    }));
  }
}

/**
 * The installed version's install id and entry file, by app id: the window host needs both. Read through the account-scoped export functions of 1179
 * (the account is the session's own, set by withTenant), so no migration is needed and app_user gains no table privilege.
 */
export async function installRecords(db: Queryable): Promise<Map<string, { installId: string; entry: string }>> {
  const { rows } = await db.query(
    `SELECT i.id AS install_id, i.app_id, v.manifest ->> 'entry' AS entry FROM app_export_installs() i JOIN app_export_versions() v ON v.id = i.version_id`,
  );
  return new Map(rows.filter((r) => typeof r.entry === "string").map((r) => [r.app_id as string, { installId: r.install_id as string, entry: r.entry as string }]));
}

export interface BackendSummary {
  declared: boolean;
  /** Hosts the author wrote. */
  egress: string[];
  egressFromSecret: string[];
  /** Hosts the catalogue adds for the connections, not repeated from `egress`. */
  impliedEgress: string[];
  connections: ConnectionSummary[];
}

/**
 * What each version's manifest says about its backend, by version id: whether it declares one, the hosts it may reach and the secrets whose own host is also allowed.
 * The consent screen shows all three, so an owner never approves a host they were not shown. Read through the same account-scoped export function as above.
 */
export async function versionBackends(db: Queryable): Promise<Map<string, BackendSummary>> {
  const { rows } = await db.query(`SELECT id, manifest -> 'backend' AS backend, manifest -> 'connections' AS connections FROM app_export_versions()`);
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return new Map(
    rows.map((r) => {
      const b = r.backend && typeof r.backend === "object" ? (r.backend as Record<string, unknown>) : null;
      // A stored manifest passed validateBundle when it was published; a row that no longer parses shows no connections rather than failing the list.
      const parsed = connectionSchema.array().safeParse(r.connections ?? []);
      const conns = parsed.success ? parsed.data : [];
      // Implied hosts are the catalogue's, listed apart from the author's; they only count when there is a backend to reach them from.
      const implied = b === null ? [] : impliedHosts(conns).filter((h) => !names(b.egress).includes(h));
      return [r.id as string, { declared: b !== null, egress: names(b?.egress), egressFromSecret: names(b?.egress_from_secret), impliedEgress: implied, connections: conns.map(summarizeConnection) }];
    }),
  );
}

/** The scope names an app may ask for; the route layer checks names against this and leaves "was it requested" to the database. */
export { APP_SCOPES } from "@fx/app-manifest";

/** The database raises its named refusals as the message of a plain exception (app_limit_reached, empty_bundle, version_mismatch, ...). */
export const appCatalogCode = (e: unknown): string | null => {
  if (!(e instanceof Error)) return null;
  // Backstop: a duplicate or malformed path that reached app_blob_link fails app_blob_refs' primary key or path check; name it whatever the message says.
  const { code, constraint } = e as { code?: string; constraint?: string };
  if ((code === "23505" && constraint === "app_blob_refs_pkey") || (code === "23514" && constraint === "app_blob_refs_path_check")) return "invalid_files";
  return /^[a-z_]+$/.test(e.message) ? e.message : null;
};
