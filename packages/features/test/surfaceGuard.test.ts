import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSurfaceOn, logSurfaceSkip, SURFACE_OFF_CODE, SURFACE_SKIP_EVENT, surfaceOnWith, SurfaceOffError } from "../src/surfaceGuard.js";
import { clearSurfaceMemo, type SurfaceStateRow } from "../src/surfaceRead.js";

/** D#893 PR-6: the start-point guard helper. The reader's own behaviour is pinned in surfaceRead.test.ts; this file pins what the guard adds. */

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** A pool whose every connection fails: the read cannot be made. */
const brokenPool = { connect: async () => { throw new Error("connection refused"); }, query: async () => { throw new Error("connection refused"); } } as never;

/** A client that answers `surface_states()` with the given rows and records every statement. */
function clientWith(rows: SurfaceStateRow[], opts: { failRead?: boolean; boundAccount?: string } = {}) {
  const sql: string[] = [];
  return {
    sql,
    query: async (text: string) => {
      sql.push(text);
      if (text.includes("current_setting")) return { rows: [{ account_id: opts.boundAccount ?? ACCOUNT } as never] };
      if (opts.failRead && text.startsWith("SELECT")) throw new Error("function surface_states() does not exist");
      return { rows: text.startsWith("SELECT") ? rows : [] };
    },
  };
}

const row = (surface_key: string, env_state: string | null, account_state: string | null): SurfaceStateRow => ({ surface_key, env_state, account_state });

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  clearSurfaceMemo();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
  clearSurfaceMemo();
});

const skipLines = (): Record<string, unknown>[] =>
  warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith("{")).map((l: string) => JSON.parse(l) as Record<string, unknown>).filter((o) => o.event === SURFACE_SKIP_EVENT);

describe("assertSurfaceOn: the database fallback gives engine only in production", () => {
  it("refuses pipeline with the fixed code when the read fails and the environment is production", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    const err = await assertSurfaceOn(brokenPool, ACCOUNT, "pipeline", "test_place").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SurfaceOffError);
    expect((err as SurfaceOffError).code).toBe(SURFACE_OFF_CODE);
    expect((err as SurfaceOffError).surface).toBe("pipeline");
    expect(SURFACE_OFF_CODE).toBe("surface_off");
  });

  it("an unset environment is production: it refuses too", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "");
    await expect(assertSurfaceOn(brokenPool, ACCOUNT, "pipeline", "test_place")).rejects.toBeInstanceOf(SurfaceOffError);
  });

  it("engine stays on through the fallback", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    await expect(assertSurfaceOn(brokenPool, ACCOUNT, "engine", "test_place")).resolves.toBeUndefined();
  });

  it("staging and dev fall back to everything on", async () => {
    for (const env of ["staging", "dev"]) {
      clearSurfaceMemo();
      vi.stubEnv("FX_DEPLOY_ENV", env);
      await expect(assertSurfaceOn(brokenPool, ACCOUNT, "pipeline", "test_place")).resolves.toBeUndefined();
    }
  });
});

describe("the refusal log line", () => {
  it("is one fixed event with the surface and the place, and carries no account id", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    await assertSurfaceOn(brokenPool, ACCOUNT, "pipeline", "work_item_approve").catch(() => undefined);
    const lines = skipLines();
    expect(lines).toEqual([{ event: SURFACE_SKIP_EVENT, code: "surface_off", surface: "pipeline", where: "work_item_approve" }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ACCOUNT);
  });

  it("logSurfaceSkip writes exactly the same shape for a skipped webhook event", () => {
    logSurfaceSkip("pipeline", "webhook.issues");
    expect(skipLines()).toEqual([{ event: "surface.start_refused", code: "surface_off", surface: "pipeline", where: "webhook.issues" }]);
  });
});

describe("surfaceOnWith: the in-transaction read", () => {
  it("an account override turns a surface off or on over the environment row", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "dev");
    expect(await surfaceOnWith(clientWith([row("pipeline", "on", "off")]), ACCOUNT, "pipeline")).toBe(false);
    clearSurfaceMemo();
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    expect(await surfaceOnWith(clientWith([row("pipeline", null, "on")], { boundAccount: OTHER }), OTHER, "pipeline")).toBe(true);
  });

  it("a failed read is rolled back to its savepoint (the caller's transaction stays usable) and answers the production defaults", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    const client = clientWith([], { failRead: true });
    expect(await surfaceOnWith(client, ACCOUNT, "pipeline")).toBe(false);
    expect(client.sql).toEqual([
      "SAVEPOINT surface_read",
      "SELECT current_setting('app.account_id', true) AS account_id",
      "SELECT surface_key, env_state, account_state FROM surface_states()",
      "ROLLBACK TO SAVEPOINT surface_read",
      "RELEASE SAVEPOINT surface_read",
    ]);
  });

  it("an answer is memoised: the second check reads nothing", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "dev");
    const client = clientWith([]);
    await surfaceOnWith(client, ACCOUNT, "pipeline");
    const first = client.sql.length;
    await surfaceOnWith(client, ACCOUNT, "pipeline");
    expect(client.sql.length).toBe(first);
  });

  it("refuses a client bound to another account: answers the defaults and caches nothing", async () => {
    vi.stubEnv("FX_DEPLOY_ENV", "production");
    const wrong = clientWith([row("pipeline", null, "on")], { boundAccount: OTHER });
    expect(await surfaceOnWith(wrong, ACCOUNT, "pipeline")).toBe(false);
    expect(wrong.sql.some((q) => q.includes("surface_states()"))).toBe(false);
    // Nothing was memoised for ACCOUNT: a correctly bound client now reads the real override.
    expect(await surfaceOnWith(clientWith([row("pipeline", null, "on")]), ACCOUNT, "pipeline")).toBe(true);
  });
});
