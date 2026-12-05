import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

/**
 * Forge workspace apps (FA-04): what the usercontent host reads, through app_usercontent_resolve (migration 1173) and the existing app_blob_read. The host has
 * only a Host header, so the account id this module learns stays inside it: no result carries it.
 */

export interface UsercontentFile {
  /** Served bytes, already checked against the hash the listing names. */
  bytes: Uint8Array;
  contentType: string;
}

export type UsercontentResult =
  | { kind: "file"; file: UsercontentFile }
  /** No such install, uninstalled, taken down, a hash that is not the approved one, or a path the version does not list: one answer for all of them. */
  | { kind: "not_found" }
  /** The stored bytes no longer match the hash that names them. The caller serves nothing and records the event. */
  | { kind: "tampered"; path: string };

/**
 * One file of an install's approved version. `bundleSha256` is the hash the URL names; any other value answers not_found, exactly as a missing install does.
 * The pool's role must be app_user (the only role that may call the resolver).
 */
export async function readUsercontentFile(pool: Pick<Pool, "connect">, installId: string, bundleSha256: string, path: string): Promise<UsercontentResult> {
  const client: PoolClient = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query<{ account_id: string; version_id: string; bundle_sha256: string; path: string; sha256: string; content_type: string }>(
      `SELECT account_id, version_id, bundle_sha256, path, sha256, content_type FROM app_usercontent_resolve($1::uuid)`,
      [installId],
    );
    const row = rows.find((r) => r.path === path);
    if (!row || row.bundle_sha256 !== bundleSha256) return { kind: "not_found" };
    // app_blob_read is scoped to the session's account, which is the owner of this install and of nobody else's files.
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [row.account_id]);
    const blob = await client.query<{ bytes: Buffer }>(`SELECT bytes FROM app_blob_read($1::uuid, $2)`, [row.version_id, row.path]);
    const bytes = blob.rows[0]?.bytes;
    if (!bytes) return { kind: "not_found" };
    if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) return { kind: "tampered", path: row.path };
    return { kind: "file", file: { bytes: new Uint8Array(bytes), contentType: row.content_type } };
  } finally {
    await client.query("ROLLBACK").catch((e: unknown) => {
      broken = e instanceof Error ? e : new Error("rollback failed");
    });
    // A connection that could not roll back may still hold the account setting or an open transaction: the pool must drop it, not reuse it.
    client.release(broken);
  }
}
