import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPendingHooks } from "@fx/core/src/pendingWork";
import {
  KICK_COOLDOWN_MS,
  STAGE_RESUME_KICK_BODY,
  STAGE_RESUME_KICK_HEADER,
  VERIFY_SWEEP_KICK_BODY,
  createStageResumeKicker,
  stageResumeKickHeader,
  stageResumeKickKey,
  verifySweepKickHeader,
  verifySweepKickKey,
} from "@fx/webhooks";
import { makeRegion, storeOf, type FakeRegion } from "./support/runtimeCacheFake";
import { stageResumeSweepHandler, stageResumeSweepKickHandler, type StageResumeSweepKickDeps } from "../app/api/cron/stage-resume-sweep/handler";

/**
 * The stage-resume sweep's signed kick: the handler that receives it and the sender that makes it. #1874 asked for this kick on a dial set, but no sender or
 * route existed, so the call only wrote the marker. The sender's request is checked against the real handler (not a hand-built signature).
 */
const SECRET = "cron-secret-for-the-stage-resume-kick-test";
const clock = { value: Date.parse("2026-12-15T12:00:00Z") };
const nowSeconds = Math.floor(clock.value / 1000);
let region: FakeRegion;

const NONE = { stages: 1, listed: 0, refreshed: 0, resumed: 0, skipped: 0, failed: 0, nextDueAt: null as number | null };
function setup() {
  const sweepParkedStages = vi.fn(async () => NONE);
  const schedule = vi.fn();
  const deps: StageResumeSweepKickDeps = { cronSecret: SECRET, getWorker: (async () => ({ sweepParkedStages })) as never, log: vi.fn(), now: () => clock.value, schedule, nowSeconds: () => nowSeconds };
  return { sweepParkedStages, schedule, deps };
}
const post = (header: string | null, body = STAGE_RESUME_KICK_BODY) =>
  new Request("https://example.test/api/cron/stage-resume-sweep", { method: "POST", body, headers: header === null ? {} : { [STAGE_RESUME_KICK_HEADER]: header } });

beforeEach(() => {
  region = makeRegion(clock);
  setPendingHooks({ store: storeOf(region) });
});
afterEach(() => setPendingHooks(null));

describe("POST /api/cron/stage-resume-sweep (the signed kick)", () => {
  it("a valid signature runs one pass after the response, whatever the marker says", async () => {
    // A recent "last connected" time and no marker: a plain cron tick skips here, so only the kick's force makes the pass run.
    region.entries.set("lastrun:stage-resume-sweep", { json: JSON.stringify(clock.value), expiresAt: clock.value + 3_600_000 });
    const plain = setup();
    const skipped = await stageResumeSweepHandler(new NextRequest("https://example.test/api/cron/stage-resume-sweep", { headers: { authorization: `Bearer ${SECRET}` } }), plain.deps);
    expect(await skipped.json()).toEqual({ skipped: true, reason: "no_pending_work" });
    expect(plain.sweepParkedStages).not.toHaveBeenCalled();
    const s = setup();
    const res = await stageResumeSweepKickHandler(post(stageResumeKickHeader(stageResumeKickKey(SECRET), nowSeconds)), s.deps);
    expect(res.status).toBe(202);
    expect(s.schedule).toHaveBeenCalledTimes(1);
    await (s.schedule.mock.calls[0]![0] as Promise<unknown>);
    expect(s.sweepParkedStages).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no header", null, STAGE_RESUME_KICK_BODY],
    ["a stale signature", stageResumeKickHeader(stageResumeKickKey(SECRET), nowSeconds - 3600), STAGE_RESUME_KICK_BODY],
    ["a wrong secret", stageResumeKickHeader(stageResumeKickKey("other"), nowSeconds), STAGE_RESUME_KICK_BODY],
    ["a signature made for the proposal-verify kick", verifySweepKickHeader(verifySweepKickKey(SECRET), nowSeconds), STAGE_RESUME_KICK_BODY],
    ["another body", stageResumeKickHeader(stageResumeKickKey(SECRET), nowSeconds), VERIFY_SWEEP_KICK_BODY],
  ])("401s with %s and builds no worker", async (_n, header, body) => {
    const s = setup();
    const getWorker = vi.fn(s.deps.getWorker);
    const res = await stageResumeSweepKickHandler(post(header, body), { ...s.deps, getWorker });
    expect(res.status).toBe(401);
    expect(getWorker).not.toHaveBeenCalled();
    expect(s.schedule).not.toHaveBeenCalled();
  });

  it("the signing key carries the stage-resume label: a header signed with the verify kick's key over this body is refused", async () => {
    expect(stageResumeKickKey(SECRET)).not.toBe(verifySweepKickKey(SECRET));
    const forged = `t=${nowSeconds},sig=${createHmac("sha256", verifySweepKickKey(SECRET)).update(`${nowSeconds}.${STAGE_RESUME_KICK_BODY}`).digest("hex")}`;
    const s = setup();
    expect((await stageResumeSweepKickHandler(post(forged), s.deps)).status).toBe(401);
  });

  it("with the surface off the kick is acknowledged and starts nothing", async () => {
    const s = setup();
    const res = await stageResumeSweepKickHandler(post(stageResumeKickHeader(stageResumeKickKey(SECRET), nowSeconds)), { ...s.deps, surfaceActive: async () => false });
    expect(res.status).toBe(202);
    expect(s.schedule).not.toHaveBeenCalled();
  });
});

describe("the stage-resume kick sender", () => {
  it("sends a POST the real handler accepts, and at most one per cooldown", async () => {
    const s = setup();
    const seen: number[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const res = await stageResumeSweepKickHandler(post(headers[STAGE_RESUME_KICK_HEADER] ?? null, String(init.body)), s.deps);
      seen.push(res.status);
      return new Response(null, { status: res.status });
    }) as unknown as typeof fetch;
    const t = { value: clock.value };
    const kicker = createStageResumeKicker({ url: "https://example.test/api/cron/stage-resume-sweep", secret: stageResumeKickKey(SECRET), fetchImpl, sleep: async () => {}, now: () => t.value });
    await kicker.kick();
    await kicker.kick();
    expect(seen).toEqual([202]);
    t.value += KICK_COOLDOWN_MS + 1;
    await kicker.kick();
    expect(seen).toEqual([202, 202]);
  });
});
