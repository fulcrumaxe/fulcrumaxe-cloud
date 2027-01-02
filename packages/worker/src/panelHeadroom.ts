import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { checkHeadroom, envelopeRunUsd, type HeadroomParams } from "@fx/spend";
import type { SeatRequest, SeatResult } from "./seat.js";

/**
 * D#483 S5-k1e: "would a spending limit deny this whole panel round?", asked before any seat of the round starts and without writing a run row.
 *
 * Every seat of a round draws on the same account budget, the same item cap and the same spend envelope, so the round is asked as ONE reservation: the seats'
 * estimates (model, compute and envelope floor) added together under the terms they share (brokering, trigger, plan); seats that differ in such a term fail closed. That is the arithmetic `reserve()`
 * will do when the seats start one after another, so a round that would only fit seat by seat is told so before any seat spends. The per-run limit is a limit on one
 * run, so it is asked of each seat on its own (a sum of runs is not a run). Anything that is not a spending limit (`account_not_active`, a seat that cannot be
 * resolved) is answered as it came and the caller decides; this function never turns it into a pause.
 */
export type RoundHeadroom = { ok: true } | { ok: false; reason: string };

/** The answer when the seats of one round are priced under different budget terms: not a spending limit, so the caller starts the seats and each `reserve()` decides alone. */
export const ROUND_TERMS_DIFFER = "round_terms_differ";
/** The fields a round adds up or asks per seat; every other spend field is a term the seats must share. */
const SUMMED_OR_PER_SEAT: ReadonlySet<string> = new Set(["estimateModelUsd", "estimateComputeUsd", "envelopeFloorUsd", "perSpawnCapUsd"]);

/** A run that draws no model money from the account (the operator's subscription, or a member's own plan): what the seat sets and what `reserve()`/`headroom` read. Only previews read `modelBrokeredBy`; setting it on a runner-mode run changes nothing else. */
export const NO_MODEL_MONEY_SPEND = { estimateModelUsd: 0, modelBrokeredBy: "operator_subscription" as const };

/**
 * The spend terms a read-only headroom check should ask for. The seat already prices an own-plan or operator run at no model money, so this only repeats the
 * operator rule of admit (an operator run, a preview included, reserves no model money). Anyone else is asked as the seat resolved.
 */
export function headroomSpendFor<T extends Omit<HeadroomParams, "accountId">>(spend: T, operator: boolean): T {
  return operator ? { ...spend, ...NO_MODEL_MONEY_SPEND } : spend;
}

/** The seats of one round of a stage: `roles` are in it for certain, `ifRefused` only when a run of theirs was refused for the limit. */
export interface RoundSeats {
  roles: readonly string[];
  ifRefused?: readonly string[];
}

/**
 * What the seats of a round that are still waiting would take from the item's limit, all together: the figure its spending question has to name, or answering it
 * pays for one seat and the next one asks again. A seat is waiting while it has fewer runs that are live or finished (on `head`, for a review) than another seat of
 * the round; where all have as many, the whole round is asked again. `asking` is the role whose start was just refused: it is counted whatever it has run.
 */
export async function waitingRoundUsd(
  runnerPool: Pool,
  resolveRunSeat: (request: SeatRequest) => Promise<SeatResult>,
  who: { accountId: string; workItemId: string },
  round: RoundSeats,
  opts: { head?: string; asking?: string; isOperatorAccount?: (accountId: string) => boolean } = {},
): Promise<number> {
  const { rows } = await withTenant(runnerPool, who.accountId, (client) =>
    client.query<{ role: string; served: string; refused: boolean }>(
      `SELECT role, count(*) FILTER (WHERE status IN ('pending', 'running', 'paused', 'succeeded')) AS served, bool_or(status = 'refused_spend') AS refused
         FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND ($3::text IS NULL OR head_sha = $3) GROUP BY role`,
      [who.accountId, who.workItemId, opts.head ?? null],
    ),
  );
  const runs = new Map(rows.map((r) => [r.role, r]));
  const roles = [...new Set([...round.roles, ...(round.ifRefused ?? []).filter((r) => runs.get(r)?.refused === true)])];
  const served = (role: string): number => Number(runs.get(role)?.served ?? 0);
  const most = Math.max(0, ...roles.map(served));
  const behind = roles.filter((r) => served(r) < most);
  const waiting = new Set(behind.length > 0 ? behind : roles);
  if (opts.asking !== undefined) waiting.add(opts.asking);
  const operator = opts.isOperatorAccount?.(who.accountId) === true;
  let total = 0;
  for (const role of waiting) {
    const seat = await resolveRunSeat({ accountId: who.accountId, role, workItemId: who.workItemId });
    if (seat.ok) total += envelopeRunUsd(headroomSpendFor(seat.seat.spend, operator)) ?? 0;
  }
  return total;
}

export async function checkRoundHeadroom(runnerPool: Pool, resolveRunSeat: (request: SeatRequest) => Promise<SeatResult>, who: { accountId: string; workItemId: string }, roles: readonly string[], isOperatorAccount?: (accountId: string) => boolean, needsRoom?: (roundUsd: number) => Promise<void>): Promise<RoundHeadroom> {
  const seats: Array<Omit<HeadroomParams, "accountId">> = [];
  const operator = isOperatorAccount?.(who.accountId) === true;
  for (const role of roles) {
    const seat = await resolveRunSeat({ accountId: who.accountId, role, workItemId: who.workItemId });
    if (!seat.ok) return { ok: false, reason: `seat_${seat.reason}` };
    seats.push(headroomSpendFor(seat.seat.spend, operator));
  }
  if (seats.length === 0) return { ok: true };
  // The item's own limit refused: `needsRoom` is told what the whole round would take from it.
  const denied = async (reason: string): Promise<RoundHeadroom> => {
    if (reason === "envelope_exceeded") await needsRoom?.(seats.reduce((total, s) => total + (envelopeRunUsd(s) ?? 0), 0));
    return { ok: false, reason };
  };
  for (const spend of seats) {
    const one = await checkHeadroom(runnerPool, { ...spend, accountId: who.accountId });
    if (one.decision === "deny") return denied(one.reason);
  }
  if (seats.length === 1) return { ok: true };
  // The round as a whole, asked as ONE reservation: the estimates added up (model, compute and the envelope floor), the per-run limit lifted (it was asked of each seat
  // above). The account budget, the item cap, the item's envelope and the compute cap are shared by every seat of the round, so they are asked once with the sum and
  // never once per group. Seats must agree on every term that picks which budget applies (brokering, trigger, plan, kind, budget, whether the seat reserves model money);
  // when they do not, one sum would be wrong in either direction, so the round fails closed with its own refusal instead of being split across the shared limits.
  const terms = new Set<string>();
  for (const s of seats) {
    const rest = Object.entries(s).filter(([name]) => !SUMMED_OR_PER_SEAT.has(name));
    rest.push(["reservesModelMoney", String((s.estimateModelUsd ?? 0) > 0)]);
    terms.add(JSON.stringify(rest.sort(([x], [y]) => (x < y ? -1 : 1))));
  }
  if (terms.size > 1) return { ok: false, reason: ROUND_TERMS_DIFFER };
  const sum = (field: "estimateModelUsd" | "estimateComputeUsd" | "envelopeFloorUsd"): number => seats.reduce((total, s) => total + (s[field] ?? 0), 0);
  const whole = await checkHeadroom(runnerPool, {
    ...seats[0]!,
    accountId: who.accountId,
    estimateModelUsd: sum("estimateModelUsd"),
    estimateComputeUsd: sum("estimateComputeUsd"),
    ...(seats.some((s) => s.envelopeFloorUsd !== undefined) && { envelopeFloorUsd: sum("envelopeFloorUsd") }),
    perSpawnCapUsd: Number.MAX_SAFE_INTEGER,
  });
  if (whole.decision === "deny") return denied(whole.reason);
  return { ok: true };
}
