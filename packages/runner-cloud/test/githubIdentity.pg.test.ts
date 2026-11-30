import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GITHUB_IDENTITY_PATH } from "@fulcrumaxe/runner-protocol";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { HELLO_PATH, githubIdentityReportRun, runnerHello } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness } from "./helpers.js";

const protocolDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "runner-protocol");
const helloWithFacts = JSON.parse(readFileSync(path.join(protocolDir, "test", "fixtures", "hello-facts.json"), "utf8")) as Record<string, unknown>;
const SENTINEL_TOKEN = "ghp_SENTINEL000000000000000000000000000000";

/** D#845 ON-19b1: the runner's report of the GitHub account signed in on its machine, through the real route and the real definer (migration 1134). */
describe("github identity report [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const fresh = (): Promise<F2Fixture> => seedF2(h.admin);
  const row = async (id: string) =>
    (await h.admin.query("SELECT github_state, github_user_id::text AS uid, github_login, github_scopes, github_reported_at IS NOT NULL AS stamped FROM runner_facts WHERE runner_id = $1", [id])).rows[0] ?? null;
  const report = (key: ReturnType<typeof newKey>, body: unknown) => respond(() => githubIdentityReportRun(h.deps(), signed(key, GITHUB_IDENTITY_PATH, body)));
  const withFacts = async (f: F2Fixture) => {
    const key = newKey();
    const id = await registerKey(h.admin, f.accountId, f.a1, key);
    const hr = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, helloWithFacts)));
    expect(hr, JSON.stringify(hr)).toMatchObject({ status: 200 });
    return { key, id };
  };
  const OK = { state: "ok", github_user_id: 4242, github_login: "octo-cat", scopes: ["repo", "read:org"] };

  /** The definer called directly, as a session that names `runnerId` in `accountId` (what the signature-verifying middleware sets), with no route in front of it. */
  const direct = async (accountId: string, runnerId: string): Promise<string | null> => {
    const c = await h.appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [accountId, runnerId]);
      await c.query("SELECT runner_github_identity_record('ok', 777, 'direct-call', ARRAY['repo'])");
      await c.query("COMMIT");
      return null;
    } catch (error) {
      await c.query("ROLLBACK");
      return (error as { code?: string }).code ?? "error";
    } finally {
      c.release();
    }
  };

  it("the definer itself refuses a revoked runner and a runner of another account (42501), and writes nothing", async () => {
    const f = await fresh();
    const g = await fresh();
    const live = await withFacts(f);
    const gone = await withFacts(f);
    const foreign = await withFacts(g);
    await h.admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [gone.id]);
    expect(await direct(f.accountId, gone.id)).toBe("42501");
    expect(await direct(f.accountId, foreign.id)).toBe("42501");
    expect(await direct(g.accountId, live.id)).toBe("42501");
    for (const id of [gone.id, foreign.id, live.id]) expect(await row(id)).toEqual({ github_state: null, uid: null, github_login: null, github_scopes: null, stamped: false });
    // the same call for a live runner of its own account does write (the refusals above are the live-runner check, not a broken call)
    expect(await direct(f.accountId, live.id)).toBeNull();
    expect(await row(live.id)).toMatchObject({ github_state: "ok", uid: "777" });
  });

  it("records the id, login and scopes for the signing runner only, and a later report replaces them", async () => {
    const f = await fresh();
    const mine = await withFacts(f);
    const other = await withFacts(f);
    expect(await report(mine.key, OK)).toMatchObject({ status: 200, body: { recorded: true } });
    expect(await row(mine.id)).toEqual({ github_state: "ok", uid: "4242", github_login: "octo-cat", github_scopes: ["repo", "read:org"], stamped: true });
    expect(await row(other.id)).toMatchObject({ github_state: null, uid: null });
    expect((await report(mine.key, { ...OK, github_user_id: 7, github_login: "someone-else", scopes: [] })).status).toBe(200);
    expect(await row(mine.id)).toMatchObject({ uid: "7", github_login: "someone-else", github_scopes: [] });
  });

  it("an `invalid` report keeps no identity, and `signed_out` clears everything", async () => {
    const f = await fresh();
    const m = await withFacts(f);
    await report(m.key, OK);
    expect((await report(m.key, { state: "invalid" })).status).toBe(200);
    expect(await row(m.id)).toEqual({ github_state: "invalid", uid: null, github_login: null, github_scopes: null, stamped: true });
    await report(m.key, OK);
    expect((await report(m.key, { state: "signed_out" })).status).toBe(200);
    expect(await row(m.id)).toEqual({ github_state: null, uid: null, github_login: null, github_scopes: null, stamped: false });
  });

  it("a runner that has not sent its facts yet gets 409 no_facts and nothing is written", async () => {
    const f = await fresh();
    const key = newKey();
    const id = await registerKey(h.admin, f.accountId, f.a1, key);
    expect(await report(key, OK)).toMatchObject({ status: 409 });
    expect(await row(id)).toBeNull();
  });

  it("refuses a token, a scope outside the closed list, a bad login and an id of the wrong type (400), and stores nothing", async () => {
    const f = await fresh();
    const m = await withFacts(f);
    for (const bad of [
      { ...OK, token: SENTINEL_TOKEN },
      { ...OK, scopes: ["repo", SENTINEL_TOKEN] },
      { ...OK, scopes: ["not_a_scope"] },
      { ...OK, github_login: "bad login" },
      { ...OK, github_login: SENTINEL_TOKEN.padEnd(60, "x") },
      { ...OK, github_user_id: "4242" },
      { ...OK, github_user_id: 0 },
      { state: "invalid", github_login: "octo-cat" },
      { state: "signed_out", scopes: [] },
      { state: "ok" },
    ]) {
      const res = await report(m.key, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(SENTINEL_TOKEN);
    }
    expect(await row(m.id)).toMatchObject({ github_state: null });
  });

  it("the database refuses what the route would never send (no runner session, a half-filled row), and another account's row stays untouched", async () => {
    const f = await fresh();
    const g = await fresh();
    const mine = await withFacts(f);
    const theirs = await withFacts(g);
    await report(theirs.key, OK);
    await expect(h.admin.query("SELECT runner_github_identity_record('ok', 1, 'a', ARRAY['x'])")).rejects.toMatchObject({ code: "42501" });
    await expect(report(mine.key, { state: "ok", github_user_id: 1, github_login: "a", scopes: ["repo"] })).resolves.toMatchObject({ status: 200 });
    expect((await h.admin.query("SELECT github_user_id::text AS uid FROM runner_facts WHERE runner_id = $1 AND account_id = $2", [theirs.id, g.accountId])).rows[0]).toEqual({ uid: "4242" });
    // The admin client with the other account's id sees none of this runner's row.
    expect((await h.admin.query("SELECT 1 FROM runner_facts WHERE runner_id = $1 AND account_id = $2", [mine.id, g.accountId])).rowCount).toBe(0);
    await expect(h.admin.query("UPDATE runner_facts SET github_login = NULL WHERE runner_id = $1", [mine.id])).rejects.toMatchObject({ code: "23514" });
    await expect(h.admin.query("UPDATE runner_facts SET github_state = 'invalid', github_login = 'x', github_reported_at = now() WHERE runner_id = $1", [mine.id])).rejects.toMatchObject({ code: "23514" });
  });
});
