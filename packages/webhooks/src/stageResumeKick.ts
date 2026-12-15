import { createHmac, timingSafeEqual } from 'node:crypto';
import { BYPASS_HEADER, bypassSecretFor, reportRefusedKick } from './ownHostBypass.js';
import { KICK_COOLDOWN_MS, KICK_DELAY_MS, KICK_MAX_SKEW_SECONDS } from './kick.js';

/**
 * The stage-resume sweep kick. Items parked by a limit, a full build slot or a closed dial used to wait for the sweep's 15-minute tick even after the thing they
 * waited for changed: callers already asked for a kick (`markWorkPending('stage-resume-sweep', { kick: true })`), but no sender or route existed, so only the
 * marker was written. This is the sender and the check, same shape as the proposal-verify kick (verifyKick.ts): HMAC-SHA256 over `<t>.<body>`, 60 s skew, a fixed
 * body, a key derived from CRON_SECRET under its own label (a signature made for another sweep never verifies here). The signature is the only authentication on the
 * POST; a bad or stale one is a bare 401. A lost kick costs only the wait for the cron: the rows stay the truth.
 */
export const STAGE_RESUME_KICK_HEADER = 'x-fx-kick';
export const STAGE_RESUME_KICK_BODY = '{"kick":"stage-resume-sweep"}';
export const STAGE_RESUME_KICK_PATH = '/api/cron/stage-resume-sweep';
const KICK_TIMEOUT_MS = 5000;
const HEADER_RE = /^t=(\d{1,12}),sig=([0-9a-f]{64})$/;

/** The signing key, derived from the cron secret. Empty in, empty out (fails closed). */
export function stageResumeKickKey(cronSecret: string): string {
  return cronSecret ? createHmac('sha256', cronSecret).update('fx:stage-resume-sweep-kick:v1').digest('hex') : '';
}

function sign(secret: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.${STAGE_RESUME_KICK_BODY}`).digest('hex');
}

export function stageResumeKickHeader(secret: string, timestamp: number): string {
  return `t=${timestamp},sig=${sign(secret, timestamp)}`;
}

/** True only for the fixed body with a well-formed, matching, fresh signature. Constant-time compare. */
export function verifyStageResumeKick(header: string | null, body: string, secret: string, nowSeconds: number): boolean {
  if (!secret || !header || body !== STAGE_RESUME_KICK_BODY) return false;
  const m = HEADER_RE.exec(header);
  if (!m) return false;
  const timestamp = Number(m[1]);
  const signatureOk = timingSafeEqual(Buffer.from(sign(secret, timestamp), 'hex'), Buffer.from(m[2]!, 'hex'));
  return signatureOk && Math.abs(nowSeconds - timestamp) <= KICK_MAX_SKEW_SECONDS;
}

export interface StageResumeKickerOptions {
  /** The sweep route's full URL, https. */
  url: string;
  /** The derived key (`stageResumeKickKey`), not the cron secret. */
  secret: string;
  /** Vercel's automation bypass secret, for this project's own host only (ownHostBypass.ts). Sent as a header. */
  bypassSecret?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  reportError?: (err: unknown, stage: string) => void;
}

/** Sends at most one kick per cooldown (the sweep reads every parked item, so a second kick inside the window adds nothing). Never rejects, never throws. */
export function createStageResumeKicker(options: StageResumeKickerOptions): { kick(): Promise<void> } {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  let lastSentAt = -Infinity;
  return {
    async kick(): Promise<void> {
      if (now() - lastSentAt < KICK_COOLDOWN_MS) return;
      lastSentAt = now();
      try {
        // Wait before sending, so the writing transaction has committed by the time the sweep reads.
        await sleep(KICK_DELAY_MS);
        const response = await fetchImpl(options.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [STAGE_RESUME_KICK_HEADER]: stageResumeKickHeader(options.secret, Math.floor(now() / 1000)),
            ...(options.bypassSecret ? { [BYPASS_HEADER]: options.bypassSecret } : {}),
          },
          body: STAGE_RESUME_KICK_BODY,
          redirect: 'error',
          signal: AbortSignal.timeout(KICK_TIMEOUT_MS),
        });
        await response.body?.cancel();
        reportRefusedKick(response, 'stage_resume_kick.refused', options.reportError);
      } catch (err) {
        // Dropped, refused or slow: the next tick picks the items up.
        options.reportError?.(err, 'stage_resume_kick.send');
      }
    },
  };
}

/** The kicker from the environment, or null unless the run-action kick URL (https) and the cron secret are both set. The route is on the same origin. */
export function stageResumeKickerFromEnv(
  env: Record<string, string | undefined> = process.env,
  reportError?: StageResumeKickerOptions['reportError'],
): { kick(): Promise<void> } | null {
  const base = env.RUN_ACTION_KICK_URL;
  const cronSecret = env.CRON_SECRET;
  if (!base || !cronSecret) return null;
  try {
    const url = new URL(STAGE_RESUME_KICK_PATH, base);
    if (url.protocol !== 'https:') return null;
    const bypassSecret = bypassSecretFor(url, env);
    return createStageResumeKicker({
      url: url.toString(),
      secret: stageResumeKickKey(cronSecret),
      ...(bypassSecret ? { bypassSecret } : {}),
      ...(reportError ? { reportError } : {}),
    });
  } catch (err) {
    reportError?.(err, 'stage_resume_kick.config');
    return null;
  }
}
