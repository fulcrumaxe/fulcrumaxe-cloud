import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import type { Pool } from "pg";
import { BOOT_ERROR_CLASS, BOOT_REPORT_HEADER, BOOT_REPORT_SECRET, HOST_FIREWALL_STAGE, MICROVM_STAGE, WORKSPACES_STAGE_NAMES } from "@fx/runner-cloud";
import { PgRateLimitStore, type RateLimitStore } from "@fx/api/src/ratelimit/store.js";
import { bucketKeyForAnonIp, clientIpFromRequest } from "@fx/api/src/ratelimit/limits.js";
import { reportError } from "@fx/telemetry";
import { defaultAuthDeps } from "../../auth/_lib/deps";

/**
 * FU-471 (D#587): POST /api/machine-boot/report. A rented server's boot script says which setup step it is on. No session, cookie or token is read: the caller is a server that has
 * only its own per-server report secret, in the `x-fx-boot-report` header. The body is `{stage, status, class?}` and nothing else is read.
 *
 * The reply is ALWAYS `{ ok: true }` with status 200, whether the secret matched a server, matched a finished or deleted one, matched nothing, was malformed, or sent a stage that does not
 * exist: the route is not an oracle for which secrets exist, and a caller learns nothing from what it sent. The one other answer is 429 (the limits below), which says only that the
 * caller sent too much. The match, and the rule that only a server still being set up is written, are in the definer `machine_server_boot_report` (1158), which finds the row by the
 * hash alone and raises nothing for bad input. Both limits run BEFORE the body is read or any query is made, and a limit-store failure is a 500 (never served unlimited).
 *
 * Limited per client address and per secret hash (a real server sends about a dozen reports in a boot). The address bucket is in its own namespace, so a flood here never spends the budget
 * of any other anonymous route.
 */
export const BOOT_REPORT_LIMIT_PER_IP_PER_MINUTE = 60;
export const BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE = 30;
/** A report is a few dozen bytes; anything over this is ignored unread. */
export const BOOT_REPORT_MAX_BODY_BYTES = 1024;

// The ten stages of every render, and the two only a Scaleway render has (the host firewall before everything, the optional microVM install after the verify). The definer
// `machine_server_boot_report` and the `managed_servers.boot_stage` CHECK list the same ones (migration 1270), with the six of a Workspaces server.
const STAGES: ReadonlySet<string> = new Set(["01-metadata-drop", "02-user", "03-upgrades", "04-packages", "05-claude", "06-runner", "07-register", "08-service", "09-ssh", "10-verify", HOST_FIREWALL_STAGE, MICROVM_STAGE, ...WORKSPACES_STAGE_NAMES]);
const STATUSES: ReadonlySet<string> = new Set(["started", "failed"]);
const CLASSES: ReadonlySet<string> = new Set([BOOT_ERROR_CLASS]);
const NO_STORE = { "cache-control": "no-store" } as const;

export interface BootReportDeps {
  store: RateLimitStore;
  pool: () => Pool;
  clientIp: (req: Request) => string;
}

const OK = (): NextResponse => NextResponse.json({ ok: true }, { status: 200, headers: NO_STORE });

async function readCapped(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The report in the body, or null when it is not exactly a known stage, a known status and (only on a failure) a fixed-form class. */
function parseReport(text: string): { stage: string; status: string; cls: string | null } | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // fx-swallow-ok: a body that is not JSON is ignored like any other bad report; the reply is the same
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { stage, status, class: cls } = body as Record<string, unknown>;
  if (typeof stage !== "string" || !STAGES.has(stage) || typeof status !== "string" || !STATUSES.has(status)) return null;
  if (cls === undefined || cls === null) return { stage, status, cls: null };
  if (typeof cls !== "string" || !CLASSES.has(cls) || status !== "failed") return null;
  return { stage, status, cls };
}

let cachedStore: RateLimitStore | undefined;
const defaultDeps = (): BootReportDeps => ({
  store: (cachedStore ??= new PgRateLimitStore(defaultAuthDeps().appUserPool)),
  pool: () => defaultAuthDeps().appUserPool,
  clientIp: clientIpFromRequest,
});

const tooMany = (retryAfterSeconds: number): NextResponse =>
  NextResponse.json({ error: { code: "rate_limited", message: "too many requests" }, retry_after: retryAfterSeconds }, { status: 429, headers: { ...NO_STORE, "retry-after": String(retryAfterSeconds) } });

export async function handleBootReport(req: NextRequest, deps: BootReportDeps = defaultDeps()): Promise<NextResponse> {
  // 1. The address, before anything is read or asked.
  const byIp = await deps.store.checkAndIncrement(bucketKeyForAnonIp("machine-boot-report", deps.clientIp(req)), BOOT_REPORT_LIMIT_PER_IP_PER_MINUTE);
  if (!byIp.allowed) return tooMany(byIp.retryAfterSeconds);
  // 2. The secret's hash. A header that is not in the secret's form has no hash and never reaches the database.
  const secret = req.headers.get(BOOT_REPORT_HEADER) ?? "";
  const hash = BOOT_REPORT_SECRET.test(secret) ? createHash("sha256").update(secret, "utf8").digest("hex") : null;
  if (hash !== null) {
    const byHash = await deps.store.checkAndIncrement(`anon:machine-boot-report-hash:${hash}`, BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE);
    if (!byHash.allowed) return tooMany(byHash.retryAfterSeconds);
  }
  // 3. The body, read capped, and only when there is a hash to use it with.
  if (hash === null) return OK();
  const text = await readCapped(req, BOOT_REPORT_MAX_BODY_BYTES);
  const report = text === null ? null : parseReport(text);
  if (report === null) return OK();
  try {
    await deps.pool().query("SELECT machine_server_boot_report($1, $2, $3, $4)", [hash, report.stage, report.status, report.cls]);
  } catch (err) {
    // The server cannot act on a failure, and the reply must not depend on it: it is reported, and the answer is the same.
    reportError(err, { stage: "machine_boot_report.write", route: "/api/machine-boot/report" });
  }
  return OK();
}

export const bootReportHandler = (req: NextRequest): Promise<NextResponse> => handleBootReport(req);
