// FU-489: one strict session-cookie parser for web and API. A header naming the session cookie more than once, in any spelling, is refused 401 on a web route that resolves the session
// with the real guard (no mock of session-guard), on the Edge middleware's CSRF/session steps, and on the /api/v1 dispatcher (see packages/api/test/sessionCookieOneParser.test.ts). A single copy in the whitespace spellings the old
// Next reader missed is seen by every reader, so the CSRF Origin rule applies to it too.

import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session";
import { shellSessionHandler, type SessionRouteDeps } from "../lib/shell/session-routes";
import { resolveActiveSession } from "../lib/shell/session-guard";
import { evaluateCsrf } from "../lib/shell/csrf";
import { SHELL_PATH_HEADER } from "../lib/shell/shell-paths";
import { fakePlatformOpsPool } from "../app/api/auth/_lib/testFakes";

const N = SESSION_COOKIE_NAME;
const env = { FX_SESSION_SECRET: "c".repeat(32) } as unknown as NodeJS.ProcessEnv;
const userId = "f1f1f1f1-1111-1111-1111-f1f1f1f1f1f1";
const accountId = "f2f2f2f2-1111-1111-1111-f2f2f2f2f2f2";

function fakeAppUserPool(): Pool {
  const client = {
    async query(sql: string) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql === "RESET app.account_id; RESET app.user_id" || sql.startsWith("SELECT set_config(")) return { rows: [] };
      if (/SELECT role FROM account_members WHERE account_id/.test(sql)) return { rows: [{ role: "member" }] };
      throw new Error(`fakeAppUserPool: unexpected query: ${sql}`);
    },
    release() {},
  };
  return { connect: async () => client } as unknown as Pool;
}
const deps: SessionRouteDeps = {
  platformOpsPool: fakePlatformOpsPool({ existingUser: { id: userId, email: "one-parser@example.test", name: null, githubLogin: "one-parser" }, accountStatus: { accountId, status: "active" } }),
  appUserPool: fakeAppUserPool(),
};

const DUPLICATES = (t: string): Array<[string, string]> => [
  ["own token twice", `${N}=${t}; ${N}=${t}`],
  ["own token then junk", `${N}=${t}; ${N}=x`],
  ["junk then own token", `${N}=x; ${N}=${t}`],
  ["a space before the equals sign on one copy", `${N}=${t}; ${N} =${t}`],
  ["a tab after the semicolon", `${N}=${t};\t${N}=${t}`],
];

function shellReq(cookie: string): NextRequest {
  return new NextRequest("https://example.test/api/shell/session", { headers: { [SHELL_PATH_HEADER]: "/api/cloud/auth/me", cookie } });
}

async function withToken<T>(fn: (token: string) => Promise<T>): Promise<T> {
  process.env.FX_SESSION_SECRET = env.FX_SESSION_SECRET;
  try {
    return await fn(await signSession({ userId, accountId }, env, { epoch: 0 }));
  } finally {
    delete process.env.FX_SESSION_SECRET;
  }
}

describe("web gate (real session guard, real cookie header)", () => {
  it("a single clean copy and the whitespace spellings resolve to the same session: 200", async () => {
    await withToken(async (t) => {
      for (const cookie of [`${N}=${t}`, `${N} =${t}`, `a=b;\t${N}=${t}`, `${N}\t=${t}`]) {
        expect((await shellSessionHandler(shellReq(cookie), deps)).status, cookie).toBe(200);
      }
    });
  });

  it("every duplicate spelling is 401 on the shell session route, whatever the values", async () => {
    await withToken(async (t) => {
      for (const [label, cookie] of DUPLICATES(t)) expect((await shellSessionHandler(shellReq(cookie), deps)).status, label).toBe(401);
    });
  });

  it("resolveActiveSession itself returns null for a duplicate (the guard every session route uses)", async () => {
    await withToken(async (t) => {
      for (const [label, cookie] of DUPLICATES(t)) {
        expect(await resolveActiveSession(shellReq(cookie), { platformOpsPool: deps.platformOpsPool }), label).toBeNull();
      }
      expect(await resolveActiveSession(shellReq(`${N}=${t}`), { platformOpsPool: deps.platformOpsPool })).not.toBeNull();
    });
  });
});

describe("CSRF step sees the cookie the dispatcher will use", () => {
  const post = (cookie: string) => new NextRequest("https://example.test/api/v1/anything", { method: "POST", headers: { cookie, "content-type": "application/json" } });

  it("a cross-origin POST carrying the session cookie in any spelling gets the Origin check (403), duplicates included", () => {
    for (const cookie of [`${N}=t`, `${N} =t`, `a=b;\t${N}=t`, `${N}=t; ${N}=u`, `${N}=t; ${N} =u`]) {
      expect(evaluateCsrf(post(cookie))?.status, cookie).toBe(403);
    }
  });

  it("no session cookie: no Origin rule", () => {
    expect(evaluateCsrf(post("a=b"))).toBeNull();
  });
});
