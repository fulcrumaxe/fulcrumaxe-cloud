import type { Pool } from "pg";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { AGENT_OUTPUT_LIMITS } from "./agentOutput.js";
import { insertAgentOutputLine } from "./runStatusWriter.js";

/**
 * D#2 RLR-1 (run-log reader design, Round 3, B3): the reader's lease and cursor in `run_log_readers` (0697).
 *
 * A reader takes the lease, which raises the row's `epoch`; every later write names that epoch and succeeds only
 * while the lease is still held, so a reader that lost it (a zombie after a crash and takeover) can move nothing.
 * The cursor, the state snapshot, the lease renewal and the `agent.output` rows of one batch are saved in ONE
 * transaction by `commit`: all of it lands, or none. `pool` must be the runner login's pool (a member of
 * app_user and agent_run_writer); no other login can read or write the table.
 *
 * Time is the database's (`clock_timestamp()`), never this process's, so two instances cannot disagree about
 * whether a lease has expired.
 */

/** How long a taken or renewed lease lasts (RL1). */
export const LEASE_TTL_SECONDS = 60;

/** What a reader restores on taking the lease. */
export interface ReaderCursor {
  /** The fencing token this taker holds; pass it to every later call. */
  epoch: number;
  cmdId: string;
  recordPath: string;
  /** The next record seq to accept. */
  nextSeq: number;
  /** The byte offset in the record file of that record. */
  byteOffset: number;
  state: Record<string, unknown>;
  sideEffects: Record<string, unknown>;
  readFailures: number;
}

export interface ReaderCommit {
  accountId: string;
  runId: string;
  epoch: number;
  nextSeq: number;
  byteOffset: number;
  state: Record<string, unknown>;
  sideEffects: Record<string, unknown>;
  readFailures: number;
  /** `agent.output` rows for this batch, keyed by the record line they came from. */
  rows?: ReadonlyArray<{ sourceLine: number; payload: Record<string, unknown> }>;
}

interface CursorRow {
  epoch: string;
  cmd_id: string;
  record_path: string;
  next_seq: string;
  byte_offset: string;
  state: Record<string, unknown>;
  side_effects: Record<string, unknown>;
  read_failures: number;
}

/** Creates the run's reader row at epoch 0 with an already-expired lease. Idempotent: false when the row exists. */
export async function insertReader(pool: Pool, p: { accountId: string; runId: string; cmdId: string; structuredReview?: true }): Promise<boolean> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO run_log_readers (run_id, account_id, cmd_id, record_path) VALUES ($1::uuid, $2, $3, '/fx/run/' || $1::text || '.rec')
       ON CONFLICT (run_id) DO NOTHING`,
      [p.runId, p.accountId, p.cmdId],
    );
    // In `side_effects`, which a save merges into and never drops: what the launch decided stands for every later reader. In the insert's own transaction.
    if (rowCount === 1 && p.structuredReview === true) {
      await client.query(`UPDATE run_log_readers SET side_effects = side_effects || '{"structuredReview":true}'::jsonb WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId]);
    }
    return rowCount === 1;
  });
}

/**
 * Takes the lease if it is free or expired, raising the epoch. Returns the cursor to resume from, or null when
 * another reader holds the lease (or the run has no row). Of any number of concurrent takers exactly one gets a
 * cursor: the row lock makes the others re-test the lease against the winner's new expiry.
 */
export async function takeLease(pool: Pool, p: { accountId: string; runId: string }): Promise<ReaderCursor | null> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rows } = await client.query<CursorRow>(
      `UPDATE run_log_readers
          SET epoch = epoch + 1, lease_until = clock_timestamp() + make_interval(secs => $3), updated_at = now()
        WHERE run_id = $1 AND account_id = $2 AND lease_until <= clock_timestamp()
        RETURNING epoch, cmd_id, record_path, next_seq, byte_offset, state, side_effects, read_failures`,
      [p.runId, p.accountId, LEASE_TTL_SECONDS],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      epoch: Number(r.epoch),
      cmdId: r.cmd_id,
      recordPath: r.record_path,
      nextSeq: Number(r.next_seq),
      byteOffset: Number(r.byte_offset),
      state: r.state,
      sideEffects: r.side_effects,
      readFailures: r.read_failures,
    };
  });
}

/**
 * What an end that is not the reader's own finds on the run's reader row: `none` (no row: the run was never sliced), `held` (another invocation holds a live
 * lease: it is still reading, and books its own, newer figure), or `fenced` (the lease was free or expired and is now this caller's, at a new epoch, so no earlier
 * holder can save or book anything again).
 */
export type Fence = { kind: "none" } | { kind: "held" } | { kind: "fenced"; epoch: number };

/** The fenced acquire of an off-lease end (a cancel, the watchdog): `takeLease`, plus the difference between a live holder and no row at all. */
export async function fenceLease(pool: Pool, p: { accountId: string; runId: string }): Promise<Fence> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rows } = await client.query<{ epoch: string }>(
      `UPDATE run_log_readers
          SET epoch = epoch + 1, lease_until = clock_timestamp() + make_interval(secs => $3), updated_at = now()
        WHERE run_id = $1 AND account_id = $2 AND lease_until <= clock_timestamp()
        RETURNING epoch`,
      [p.runId, p.accountId, LEASE_TTL_SECONDS],
    );
    if (rows[0]) return { kind: "fenced", epoch: Number(rows[0].epoch) };
    const { rowCount } = await client.query(`SELECT 1 FROM run_log_readers WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId]);
    return rowCount === 1 ? { kind: "held" } : { kind: "none" };
  });
}

/** Extends the lease without moving the cursor. False means the lease is lost: stop at once. */
export async function renewLease(pool: Pool, p: { accountId: string; runId: string; epoch: number }): Promise<boolean> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE run_log_readers SET lease_until = clock_timestamp() + make_interval(secs => $4), updated_at = now()
        WHERE run_id = $1 AND account_id = $2 AND epoch = $3 AND lease_until > clock_timestamp()`,
      [p.runId, p.accountId, p.epoch, LEASE_TTL_SECONDS],
    );
    return rowCount === 1;
  });
}

/**
 * The single compare-and-swap: saves the cursor, the state snapshot and the renewed lease, and writes the batch's
 * `agent.output` rows, in one transaction -- only while this epoch still holds the lease. `held: false` means
 * nothing was written (a stale epoch, an expired lease, or a cursor that would move backwards); any error rolls the
 * whole save back. `side_effects` merge instead of overwrite: a flag that is true stays true. Every row payload is
 * held to the same size cap as the live `agent.output` writer, checked before anything is written.
 */
export async function commit(pool: Pool, p: ReaderCommit): Promise<{ held: boolean }> {
  for (const row of p.rows ?? []) {
    if (Buffer.byteLength(JSON.stringify(row.payload), "utf8") > AGENT_OUTPUT_LIMITS.maxPayloadJsonBytes) {
      throw new Error(`agent.output payload for line ${row.sourceLine} is over the size cap`);
    }
  }
  return withTenant(pool, p.accountId, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE run_log_readers
          SET next_seq = $4, byte_offset = $5, state = $6, read_failures = $8,
              side_effects = (SELECT COALESCE(jsonb_object_agg(k.key, CASE WHEN run_log_readers.side_effects -> k.key = 'true'::jsonb
                                                                            THEN 'true'::jsonb
                                                                            ELSE COALESCE($7::jsonb -> k.key, run_log_readers.side_effects -> k.key) END), '{}'::jsonb)
                                FROM jsonb_object_keys(run_log_readers.side_effects || $7::jsonb) AS k(key)),
              lease_until = clock_timestamp() + make_interval(secs => $9), updated_at = now()
        WHERE run_id = $1 AND account_id = $2 AND epoch = $3 AND lease_until > clock_timestamp()
          AND next_seq <= $4 AND byte_offset <= $5`,
      [p.runId, p.accountId, p.epoch, p.nextSeq, p.byteOffset, JSON.stringify(p.state), JSON.stringify(p.sideEffects), p.readFailures, LEASE_TTL_SECONDS],
    );
    if (rowCount !== 1) return { held: false };
    for (const row of p.rows ?? []) {
      await insertAgentOutputLine(client, { accountId: p.accountId, runId: p.runId, sourceLine: row.sourceLine, payload: row.payload });
    }
    return { held: true };
  });
}

/**
 * The last saved state document of a run's reader row, read without the lease (null: no row, or nothing saved yet). It is how an end that is not the reader's
 * own -- a cancel, the watchdog -- finds the meter of a sliced run, which lives only here and in no instance's memory.
 */
export async function readSavedState(pool: Pool, p: { accountId: string; runId: string }): Promise<Record<string, unknown> | null> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rows } = await client.query<{ state: Record<string, unknown> }>(`SELECT state FROM run_log_readers WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId]);
    const state = rows[0]?.state;
    return state === undefined || Object.keys(state).length === 0 ? null : state;
  });
}

/** Gives the lease up early so the next taker need not wait out the TTL. A no-op unless this epoch is current. */
export async function releaseLease(pool: Pool, p: { accountId: string; runId: string; epoch: number }): Promise<boolean> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE run_log_readers SET lease_until = clock_timestamp(), updated_at = now()
        WHERE run_id = $1 AND account_id = $2 AND epoch = $3`,
      [p.runId, p.accountId, p.epoch],
    );
    return rowCount === 1;
  });
}

/**
 * Whole seconds since the run's reader row last moved (a take, a save, a renewal, a release), or null when the run has no reader row. A follower that is reading keeps
 * this near zero; a follower that has stopped lets it grow, which is how a run nobody is reading is found.
 */
export async function readerIdleSeconds(pool: Pool, p: { accountId: string; runId: string }): Promise<number | null> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rows } = await client.query<{ idle: string }>(`SELECT floor(extract(epoch FROM clock_timestamp() - updated_at))::text AS idle FROM run_log_readers WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId]);
    return rows[0] === undefined ? null : Number(rows[0].idle);
  });
}

/** Stores the run's slice facts (see `sliceRun.ts`) on its reader row, from the dispatching invocation's own resolved input. Merges into `side_effects`, which a save never drops. */
export async function setReaderFacts(pool: Pool, p: { accountId: string; runId: string; facts: Record<string, unknown> }): Promise<void> {
  await withTenant(pool, p.accountId, async (client) => {
    const { rowCount } = await client.query(`UPDATE run_log_readers SET side_effects = side_effects || jsonb_build_object('facts', $3::jsonb), updated_at = now() WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId, JSON.stringify(p.facts)]);
    if (rowCount !== 1) throw new Error("reader store: no reader row to store the run's facts on");
  });
}

/** The facts stored by `setReaderFacts`, raw (null: no row, or none stored). The caller parses them strictly. */
export async function readReaderFacts(pool: Pool, p: { accountId: string; runId: string }): Promise<unknown> {
  return withTenant(pool, p.accountId, async (client) => {
    const { rows } = await client.query<{ facts: unknown }>(`SELECT side_effects -> 'facts' AS facts FROM run_log_readers WHERE run_id = $1 AND account_id = $2`, [p.runId, p.accountId]);
    return rows[0]?.facts ?? null;
  });
}
