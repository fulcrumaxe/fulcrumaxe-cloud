import type { PoolClient } from 'pg';
import { hasForbiddenEngineKey } from '@fulcrumaxe/runner-protocol';
import { decodeCursor, encodeCursor } from './panels.js';

/**
 * Engine Console phase 1: the timeline read. One page of the repo's engine events, newest first, across every session of the repo. What leaves this file is a closed shape:
 * the sort key (`session_id`, `seq`, `ts`), the kind, and a `detail` object holding only the fields named per kind in `TIMELINE_FIELDS`. Nothing is passed through: a field the
 * list does not name is dropped, and a body that carries a forbidden key at any depth, or whose kind is not on the list, is withheld and counted, never served and never silent.
 */

export type TimelineValue = string | number | boolean | null | { input: number; output: number; cache_read: number; cache_write: number };

export interface TimelineItem {
  session_id: string;
  seq: number;
  ts: string;
  kind: string;
  detail: Record<string, TimelineValue>;
}

/** The allowlist: per event kind, the body fields that may be shown. Written out, never derived from the protocol schema, so a field the engine adds later stays hidden until it is added here. */
export const TIMELINE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  agent_started: ['spawn_id', 'role', 'discussion', 'background', 'isolation', 'model'],
  agent_linked: ['spawn_id', 'agent_id'],
  agent_stopped: ['agent_id', 'role', 'verdict', 'discussion', 'pr', 'duration_s', 'model', 'credential_mode', 'usage'],
  spawn_blocked: ['role', 'discussion', 'reason'],
  merge_lane: ['pr', 'discussion', 'state'],
  merged: ['pr', 'discussion', 'closes'],
  gate_receipt: ['pr', 'gate', 'result', 'head_sha'],
  ask_raised: ['ask_id', 'ask_kind', 'source', 'discussion', 'pr'],
  ask_cleared: ['ask_id', 'how'],
  halt_applied: ['halt_epoch', 'method', 'survivors'],
  host_started: ['reason'],
  host_stopped: ['reason'],
  host_resumed: [],
  bridge_refused: ['reason'],
  bridge_recovered: [],
  loop_tick: ['origin', 'duration_s'],
  checkin_tick: ['name', 'origin'],
};
export const TIMELINE_KINDS: readonly string[] = Object.keys(TIMELINE_FIELDS);

/** Thrown by `projectTimelineBody` for a body that may not be shown. Its message names neither the key nor any value. */
export class TimelineRefused extends Error {}

const USAGE_KEYS = ['input', 'output', 'cache_read', 'cache_write'] as const;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The shown fields of one event body, by allowlist. Throws `TimelineRefused` for an unlisted kind or a body with a forbidden key anywhere in it. */
export function projectTimelineBody(kind: string, body: unknown): Record<string, TimelineValue> {
  const fields = TIMELINE_FIELDS[kind];
  if (fields === undefined) throw new TimelineRefused('kind not on the timeline list');
  if (typeof body !== 'object' || body === null || Array.isArray(body) || hasForbiddenEngineKey(body)) throw new TimelineRefused('body not shown');
  const src = body as Record<string, unknown>;
  const detail: Record<string, TimelineValue> = {};
  for (const f of fields) {
    const v = src[f];
    if (f === 'usage') {
      const u = v as Record<string, unknown> | null | undefined;
      // Present with all four counts or left out: a half-read figure would show as zero.
      if (u && typeof u === 'object' && USAGE_KEYS.every((k) => isCount(u[k]))) detail.usage = { input: u.input as number, output: u.output as number, cache_read: u.cache_read as number, cache_write: u.cache_write as number };
      continue;
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') detail[f] = v;
  }
  return detail;
}

export interface TimelinePage {
  items: TimelineItem[];
  next_cursor: string | null;
  /** Events on the page's rows that were left out (a body that may not be shown). Counted so the page never looks complete when it is not. */
  withheld_events: number;
}

const us = (col: string): string => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * A keyset page, newest first by (`ts`, `seq`, `session_id`). The read filters by session and kind, the shape `engine_events_panel_recent` (session_id, kind, received_at) serves, so
 * it needs no new index. Runs on the caller's tenant client.
 */
export async function readTimeline(client: PoolClient, repoId: string, limit: number, cursor: string | undefined): Promise<TimelinePage> {
  const after = decodeCursor(cursor, 3);
  const { rows } = await client.query(
    `SELECT e.session_id, e.seq, e.ts, e.kind, e.body, ${us('e.ts')} AS k FROM engine_events e JOIN engine_sessions s ON s.id = e.session_id
      WHERE s.repo_id = $2 AND e.kind = ANY($6::text[]) AND ($3::timestamptz IS NULL OR (e.ts, e.seq, e.session_id) < ($3::timestamptz, $4::bigint, $5::uuid))
      ORDER BY e.ts DESC, e.seq DESC, e.session_id DESC LIMIT $1`,
    [limit + 1, repoId, after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null, TIMELINE_KINDS],
  );
  const served = rows.slice(0, limit);
  const items: TimelineItem[] = [];
  let withheld = 0;
  for (const r of served) {
    try {
      items.push({ session_id: r.session_id, seq: Number(r.seq), ts: new Date(r.ts).toISOString(), kind: r.kind, detail: projectTimelineBody(r.kind, r.body) });
    } catch (error) {
      if (!(error instanceof TimelineRefused)) throw error;
      withheld += 1;
    }
  }
  const last = served[served.length - 1];
  return { items, next_cursor: rows.length > limit && last ? encodeCursor([last.k, last.seq, last.session_id]) : null, withheld_events: withheld };
}
