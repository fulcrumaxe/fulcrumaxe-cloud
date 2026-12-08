import { reportError } from "@fx/telemetry";
import type { Pool } from "pg";
import { NextRequest, NextResponse } from "next/server";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";
import { markSetupRequestCheckPending } from "@fx/core/src/setup-requests/store.js";
import { completeVercelOAuth, createVercelOAuthExchange, envKekSource, VercelConnectionError, type KekSource, type VercelOAuthExchange } from "@fx/model-connection";
import { createPinnedVercelFetch } from "../../../../lib/vercelPinnedFetch";
import { vercelOAuthClientFromEnv } from "../../../../lib/vercelOAuthConfig";
import { applyRefreshedSessionCookie, resolveActiveSession } from "../../../../lib/shell/session-guard";

/**
 * AR-06: the browser's return from Vercel. It answers only 302 to a few fixed relative paths, so nothing from the query is echoed, and it logs one
 * fixed outcome word (no code, state, token or id). The session cookie decides who is signing in; the state must be one THAT person started in THAT
 * account (and is consumed on this read), so a callback replayed, forged or opened by someone else connects nothing.
 */
export interface VercelCallbackDeps {
  platformOpsPool: Pool;
  appUserPool: Pool;
  kek: KekSource;
  /** Null while the sign-in client is not set up. */
  exchange: VercelOAuthExchange | null;
  now?: () => Date;
}

export function defaultVercelCallbackDeps(): VercelCallbackDeps {
  const client = vercelOAuthClientFromEnv();
  return {
    platformOpsPool: platformOpsPool(),
    appUserPool: appUserPool(),
    kek: envKekSource(),
    exchange: client === null ? null : createVercelOAuthExchange({ fetch: createPinnedVercelFetch(), client }),
  };
}

export type VercelCallbackOutcome = "connected" | "failed" | "denied" | "not_set_up" | "unreachable";

function redirect(outcome: VercelCallbackOutcome, refreshedToken: string | null = null): NextResponse {
  const res = new NextResponse(null, { status: 302, headers: { location: `/?vercel=${outcome}`, "cache-control": "no-store" } });
  return applyRefreshedSessionCookie(res, refreshedToken);
}

export async function vercelCallbackHandler(req: NextRequest, deps?: VercelCallbackDeps): Promise<NextResponse> {
  const d = deps ?? defaultVercelCallbackDeps();
  const resolved = await resolveActiveSession(req, { platformOpsPool: d.platformOpsPool });
  if (!resolved) return redirect("failed");
  const { session, refreshedToken } = resolved;
  if (d.exchange === null) return redirect("not_set_up", refreshedToken);

  const q = req.nextUrl.searchParams;
  const state = q.get("state");
  const code = q.get("code");
  // Vercel answers a refused or cancelled sign-in with `error` in place of `code`. Nothing is exchanged; the unused state ends at its 10 minutes or at the next press.
  if (q.get("error") !== null) return redirect("denied", refreshedToken);
  if (state === null || code === null) return redirect("failed", refreshedToken);

  let outcome: VercelCallbackOutcome;
  try {
    await completeVercelOAuth(
      { pool: d.appUserPool, principal: { accountId: session.accountId, userId: session.userId }, kek: d.kek, exchange: d.exchange },
      { state, code },
      d.now,
    );
    outcome = "connected";
    markSetupRequestCheckPending(); // requests already waiting on an env-var check get looked at now
  } catch (err) {
    if (err instanceof VercelConnectionError) outcome = err.code === "provider_unreachable" ? "unreachable" : "failed";
    else {
      reportError(err, { stage: "vercel.sign_in", route: req.nextUrl.pathname });
      outcome = "failed";
    }
  }
  console.info(`vercel sign-in callback: outcome=${outcome}`);
  return redirect(outcome, refreshedToken);
}
