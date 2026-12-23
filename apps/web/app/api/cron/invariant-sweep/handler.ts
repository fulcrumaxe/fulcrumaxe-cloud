import { NextRequest, NextResponse } from "next/server";
import { claimSlot, clampMarkerSince, finishTick,gateLine, isStagingPaused, markerDueWithin, readTickGate, recordCronConnected, recordCronTick } from "@fx/core/src/pendingWork";
import type { OpsAlertSink } from "@fx/reconcile";
import type { InvariantSweepWorker } from "../../../../lib/worker";
import { cronAuthorized } from "../../../../lib/cronAuth";

/**
 * D#597 CC-8: the platform invariant sweep. Vercel cannot schedule under a minute, so the cron fires every minute and one invocation makes two
 * passes, `PASS_GAP_MS` apart: a 30 second cadence. Same auth as ../runner-sweeper/handler.ts: `Authorization: Bearer <CRON_SECRET>`, an unset secret
 * fails closed, nothing in the request names a tenant.
 *
 * Gated on the pending-work marker (D#454 H3c), so an idle platform opens no connection and the staging database can sleep. The writer is run
 * completion: any run that reaches succeeded, failed or timed_out marks `invariant-sweep` pending (packages/runner runStatusWriter.ts). A pass that
 * connects because of that marker keeps the marker alive until `COVER_MS` after the completion time it holds (it rewrites it to the same value, so
 * the age keeps counting), which covers the grace period and a few passes after it; then the marker is cleared. A newer completion restarts the
 * cover. ASK-WIRE-1: raising an ask marks it too, dated at the ask's `answer_due_at`, and a connecting pass stores the soonest window still ahead as
 * the next marker (once the completion cover has lapsed), so an answer window that ends on a quiet account is acted on by the next tick. The half-hour backstop still connects once in a while, as for the other sweeps. While the staging project is paused
 * (FX_STAGING_PAUSED=1) the handler ends before reading anything. The reply carries counts only.
 *
 * Idle cost: the second pass is made only when it can find something the first could not. A first pass that connected is followed by the second (the cover
 * above is counted in passes). A first pass that skipped is followed by one only when the marker it read falls due inside the gap (an ask window ending);
 * with no marker, or one further out, the invocation ends at once instead of sleeping 30 s doing nothing, which on an idle platform was held function time
 * twice a minute round the clock. A run that completes during an idle first pass's own 30 s (a marker dated now, with its own 30 s grace) is read by the
 * next minute's first pass instead of this invocation's second: at most 30 s later than before, and nothing is missed, because the marker stays set until a
 * connecting pass has handled it.
 */

export const PASS_GAP_MS = 30_000;
/** How long after a run's completion the sweep keeps passing: the 30 s grace, then several 30 s passes. */
export const COVER_MS = 150_000;
const NAME = "invariant-sweep" as const;

export interface InvariantSweepHandlerDeps {
  cronSecret: string;
  /** Called only after the request is authenticated and a pass has decided to connect. Null while not configured. */
  getWorker(): Promise<InvariantSweepWorker | null>;
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  paused?(): boolean;
  now?(): number;
  /** D#6 STALL-ALERT-FAST: the ops alert sink, or null/absent while not configured. A failed post is one stdout line; it never fails the pass and writes no error_events. */
  alertSink?: OpsAlertSink | null;
  /** The backstop for a lost push event: settle publish runs that never started and start the retry of refused publishes. Run by the first connected invocation of each half hour; a failure is one stdout line. */
  retryRefusedPublishes?: () => Promise<unknown>;
}

export async function invariantSweepHandler(req: NextRequest, deps: InvariantSweepHandlerDeps): Promise<NextResponse> {
  if (!cronAuthorized("/api/cron/invariant-sweep", req.headers.get("authorization"), deps.cronSecret)) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }
  const now = deps.now ?? Date.now;
  // CRON-OBS-1: the call itself is recorded in the no-database store, paused or not, once per invocation (not per pass).
  await recordCronTick(NAME, now());
  if ((deps.paused ?? isStagingPaused)()) return NextResponse.json({ skipped: true, reason: "paused" }, { status: 200 });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const passes: unknown[] = [];
  let configured = true;
  let connected = false;
  for (let i = 0; i < 2; i++) {
    if (i > 0) await sleep(PASS_GAP_MS);
    // The gate is read before anything else and opens no connection.
    const gate = await readTickGate(NAME, now(), false);
    if (!gate.connect) {
      deps.log(gateLine(gate));
      passes.push({ skipped: true });
      if (i === 0 && !markerDueWithin(gate, now(), PASS_GAP_MS)) {
        passes.push({ skipped: true });
        break;
      }
      continue;
    }
    const worker = await deps.getWorker();
    if (worker === null) {
      deps.log("invariant sweep: worker not configured");
      configured = false;
      break;
    }
    const result = await worker.sweepInvariants();
    passes.push(result);
    deps.log(gateLine(gate, Object.values(result.raised).some((n) => n > 0)));
    await announceRaised(deps, result.raised);
    const completedAt = gate.markerValue;
    const cover = gate.reason === "marker" && completedAt !== null && now() - completedAt < COVER_MS ? completedAt : null;
    // ASK-WIRE-1: with no run-completion cover left, the marker becomes the next ask window end, so the cron wakes when it passes.
    const nextAsk = result.nextAskDueAt == null ? null : clampMarkerSince(result.nextAskDueAt, now()); // a far-off window is re-armed at the storable horizon
    await finishTick(gate, cover ?? nextAsk, now());
    await recordCronConnected(NAME, now());
    connected = true;
  }
  if (connected && deps.retryRefusedPublishes && (await claimSlot("refused-publishes", now()))) {
    try {
      await deps.retryRefusedPublishes();
    } catch {
      // fx-swallow-ok: a fixed stdout line; the sweep's own result stands and the next tick tries again
      deps.log("invariant sweep: refused publish retry not started");
    }
  }
  return NextResponse.json({ configured, passes }, { status: 200 });
}

/**
 * A rule fires once per (rule, run), so a sweep that raised something raised something new: one comment naming the rules and counts (fixed codes and
 * numbers, no run, item or account id). The run-writer pass has no platform_ops state to dedupe against and needs none.
 */
async function announceRaised(deps: InvariantSweepHandlerDeps, raised: Record<string, number>): Promise<void> {
  const parts = Object.entries(raised).filter(([, n]) => n > 0).map(([code, n]) => `${code} x${n}`);
  if (parts.length === 0 || !deps.alertSink) return;
  try {
    await deps.alertSink.send({ kind: "invariant", text: `Run stalled or inconsistent: the invariant sweep raised new alerts (${parts.join(", ")}). Details are in the platform alerts, not in this comment.` });
  } catch {
    // fx-swallow-ok: a failed alert post is one fixed stdout line; the sweep, the cron and error_events are untouched
    deps.log("invariant sweep: ops alert not delivered");
  }
}
