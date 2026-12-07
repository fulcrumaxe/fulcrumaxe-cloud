import type { Pool } from "pg";

/** Forge workspace apps (FA-14): what the relay reads and writes (migration 1183). Every call needs app.account_id set by the caller's transaction. */

type Queryable = Pick<Pool, "query">;

export interface RelayTarget {
  runnerId: string;
  generation: number;
  desired: string;
  reportedState: string | null;
  /** `allowed`, or `machine_not_isolated`: derived by the database on every call. */
  isolation: string;
  lastSeenAt: Date | null;
  wakeCapable: boolean;
  /** Calls waiting on this machine now. */
  queued: number;
  /** This install's relay calls in the last 24 hours. */
  today: number;
}
export interface RelayEnqueue {
  method: string;
  path: string;
  body: Buffer | null;
  token: string;
  generation: number;
  userId: string;
  queueCap: number;
  installCap: number;
  dayCap: number;
}
export type RelayEnqueueResult = { id: string } | { refusal: "backend_unavailable" | "relay_queue_full" | "rate_limited" };
export interface RelayAnswer {
  state: "queued" | "answered" | "timed_out" | "cancelled";
  status: number | null;
  contentType: string | null;
  body: Buffer | null;
  error: "backend_crashed" | "response_too_large" | "backend_unavailable" | null;
}

export class AppRelayStore {
  constructor(private readonly db: Queryable) {}

  /** The install's backend facts in the session's account, or null: the install has no backend (or is not this account's). */
  async target(installId: string): Promise<RelayTarget | null> {
    const { rows } = await this.db.query(`SELECT * FROM app_relay_target($1::uuid)`, [installId]);
    const r = rows[0];
    return r === undefined
      ? null
      : { runnerId: r.o_runner, generation: r.o_generation, desired: r.o_desired, reportedState: r.o_reported_state, isolation: r.o_isolation, lastSeenAt: r.o_last_seen, wakeCapable: r.o_wake, queued: r.o_queued, today: r.o_today };
  }

  async enqueue(installId: string, e: RelayEnqueue): Promise<RelayEnqueueResult> {
    const { rows } = await this.db.query(`SELECT * FROM app_relay_enqueue($1::uuid, $2::uuid, $3::integer, $4, $5, $6::bytea, $7, $8::integer, $9::integer, $10::integer)`, [
      installId, e.userId, e.generation, e.method, e.path, e.body, e.token, e.queueCap, e.installCap, e.dayCap,
    ]);
    const r = rows[0];
    if (r?.o_id) return { id: r.o_id };
    return { refusal: r?.o_refusal ?? "backend_unavailable" };
  }

  async wait(id: string): Promise<RelayAnswer | null> {
    const { rows } = await this.db.query(`SELECT * FROM app_relay_wait($1::uuid)`, [id]);
    const r = rows[0];
    return r === undefined ? null : { state: r.o_state, status: r.o_status, contentType: r.o_content_type, body: r.o_body, error: r.o_error };
  }

  /** Removes an ended call (and its bodies) once its result has been read. */
  async done(id: string): Promise<void> {
    await this.db.query(`SELECT app_relay_done($1::uuid)`, [id]);
  }

  async cancel(id: string, state: "timed_out" | "cancelled"): Promise<void> {
    await this.db.query(`SELECT app_relay_cancel($1::uuid, $2)`, [id, state]);
  }
}
