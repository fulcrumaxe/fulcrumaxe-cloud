import { createHash } from "node:crypto";
import { validateBundle, type BundleFileInput, type BundleResult } from "@fx/app-manifest";
import type { Pool, PoolClient } from "pg";
import { markVerifyTransaction } from "./verifyMark.js";

/** Forge workspace apps (FA-02): the content store for app bundles (migration 1162), through the six app_blob_* functions. The interface lets an object store replace Postgres later. */

type Queryable = Pick<Pool, "query">;

export interface StoredBlob {
  size: number;
  contentType: string;
  bytes: Uint8Array;
}
export interface BlobRef {
  path: string;
  sha256: string;
  contentType: string;
}

export interface BundleStore {
  /** Stores the bytes under their sha256 (once, however often it is called) and answers the hash and whether a new row was made. */
  put(bytes: Uint8Array, contentType: string): Promise<{ sha256: string; created: boolean }>;
  /** One file of a holder, with the type on its listing row. Only the session's own account's holders are visible. */
  read(holder: string, path: string): Promise<StoredBlob | null>;
  /** Existence by hash. Internal only: never pass this, or put's `created`, to an API caller (a cross-account existence test). */
  has(sha256: string): Promise<boolean>;
  /** Lists a holder's files (the holder is the version that owns them) for the session's account, once: a listed holder is refused. Every blob must already be stored. */
  link(holder: string, files: readonly BlobRef[]): Promise<number>;
  unlink(holder: string): Promise<number>;
  /** Deletes the listed blobs that no holder lists. Answers how many it deleted; a blob someone still lists is kept. */
  deleteUnreferenced(sha256s: readonly string[]): Promise<number>;
}

/** The shape rule of app_blob_refs_path_check (migration 1162): 1 to 200 characters, `/`-separated segments of [A-Za-z0-9._@+~-], no `.` or `..` segment, no leading, trailing or doubled `/`. */
const FILE_PATH = /^(?:(?!\.\.?\/)[A-Za-z0-9._@+~-]+\/)*(?!\.\.?$)[A-Za-z0-9._@+~-]+$/;

/** Thrown before any SQL when a file list repeats a path or lists one the database would refuse. Its message is the named refusal the route maps to 422. */
export class InvalidFilesError extends Error {
  constructor() {
    super("invalid_files");
    this.name = "InvalidFilesError";
  }
}

/** Refuses a duplicate path and any path that fails the database's own shape rule, so the failure is a named refusal and not a constraint violation inside app_blob_link. */
export function assertValidFilePaths(files: readonly { path: string }[]): void {
  const seen = new Set<string>();
  for (const { path } of files) {
    if (typeof path !== "string" || path.length < 1 || path.length > 200 || !FILE_PATH.test(path) || seen.has(path)) throw new InvalidFilesError();
    seen.add(path);
  }
}

export const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export class PgBundleStore implements BundleStore {
  /** The connection must run in a transaction (or session) that has set app.account_id: link, unlink and read are scoped to it. */
  constructor(private readonly db: Queryable) {}

  async put(bytes: Uint8Array, contentType: string): Promise<{ sha256: string; created: boolean }> {
    const sha256 = sha256Of(bytes);
    const { rows } = await this.db.query<{ created: boolean }>(`SELECT app_blob_put($1, $2, $3) AS created`, [sha256, contentType, Buffer.from(bytes)]);
    return { sha256, created: rows[0]!.created };
  }

  async read(holder: string, path: string): Promise<StoredBlob | null> {
    const { rows } = await this.db.query<{ size: number; content_type: string; bytes: Buffer }>(`SELECT size, content_type, bytes FROM app_blob_read($1::uuid, $2)`, [holder, path]);
    const r = rows[0];
    return r ? { size: r.size, contentType: r.content_type, bytes: new Uint8Array(r.bytes) } : null;
  }

  async has(sha256: string): Promise<boolean> {
    const { rows } = await this.db.query<{ has: boolean }>(`SELECT app_blob_has($1) AS has`, [sha256]);
    return rows[0]!.has;
  }

  async link(holder: string, files: readonly BlobRef[]): Promise<number> {
    assertValidFilePaths(files);
    const list = files.map((f) => ({ path: f.path, sha256: f.sha256, content_type: f.contentType }));
    const { rows } = await this.db.query<{ n: number }>(`SELECT app_blob_link($1::uuid, $2::jsonb) AS n`, [holder, JSON.stringify(list)]);
    return rows[0]!.n;
  }

  async unlink(holder: string): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(`SELECT app_blob_unlink($1::uuid) AS n`, [holder]);
    return rows[0]!.n;
  }

  async deleteUnreferenced(sha256s: readonly string[]): Promise<number> {
    let n = 0;
    for (let i = 0; i < sha256s.length; i += 1000) {
      const { rows } = await this.db.query<{ n: number }>(`SELECT app_blob_sweep($1::text[]) AS n`, [sha256s.slice(i, i + 1000)]);
      n += rows[0]!.n;
    }
    return n;
  }
}

/**
 * Validates a bundle and, only when it passes, stores every file and lists them under `holder` in one transaction. A refused bundle
 * stores nothing, and so does one that fails half way.
 */
export async function storeBundle(pool: Pick<Pool, "connect">, accountId: string, holder: string, manifest: unknown, files: readonly BundleFileInput[]): Promise<BundleResult> {
  const checked = validateBundle(manifest, files);
  if (!checked.ok) return checked;
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    await client.query(`SELECT set_config('app.account_id', $1, true)`, [accountId]);
    const store = new PgBundleStore(client);
    for (const f of checked.files) await store.put(byPath.get(f.path)!, f.contentType);
    await store.link(holder, checked.files);
    await client.query("COMMIT");
    return checked;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
