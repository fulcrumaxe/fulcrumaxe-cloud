/**
 * The rehearsal for a person's presses during a normal round: one item of the pair, and for each row one press, or two close together, at one moment. Whatever the
 * person did, the same few things must hold: no job of the app failed, no money stays held, one work item and no second pull request, the card offers what can
 * really be pressed, and the item ends merged or closed.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { guardedPools } from "@fx/db/test/support/pool-teardown.js";
import { runTicks, setUpWorld, world, type Database, type Rig } from "./drive";
import { LOWERED_USD, NOTES, pressHooks, RAISED_USD, theItems, type Effect, type PressRow } from "./pressHooks";

vi.mock("workflow", () => ({
  sleep: () => world.scheduler!.sleep(),
  createHook: (o: { token: string }) => world.scheduler!.createHook(o),
  getStepMetadata: () => ({ attempt: 1 }),
  FatalError: class extends Error {},
}));
vi.mock("workflow/api", () => ({
  start: (fn: never, args: unknown[]) => world.scheduler!.start(fn, args),
  resumeHook: (token: string, payload: unknown) => world.scheduler!.resumeHook(token, payload),
}));
// The app asks GitHub for its own bot's login with its private key, over a pinned connection of its own: answered here, and that connection refuses everything.
vi.mock("../../lib/github/installationHttp", async (original) => ({
  ...(await original<typeof import("../../lib/github/installationHttp")>()),
  readRepoAppLogin: async () => (await import("./github")).APP_LOGIN,
  createPinnedAppFetch: () => async () => {
    throw new Error("the rehearsal has no network");
  },
}));
const appPools = vi.hoisted(() => [] as Array<{ end(): Promise<void> }>);
vi.mock("@fx/db/src/pool", async (original) => {
  const real = await original<typeof import("@fx/db/src/pool")>();
  return {
    ...real,
    createPool: (url: string, overrides?: Parameters<typeof real.createPool>[1]) => {
      const pool = real.createPool(url, overrides);
      appPools.push(pool);
      return pool;
    },
  };
});

const OK = "accepted";

const rows = async (rig: Rig, sql: string, values: readonly unknown[]) => (await rig.db.admin.query<Record<string, unknown>>(sql, [...values])).rows;
const runs = async (rig: Rig, id: string, role: string) => (await rows(rig, "SELECT status FROM agent_runs WHERE work_item_id = $1 AND role = $2 ORDER BY created_at, id", [id, role])).map((r) => r.status);
/** The run actions the answers name, as they ended. */
const actions = (rig: Rig, ids: readonly unknown[]) => rows(rig, "SELECT kind, state, outcome FROM run_action_requests WHERE id = ANY($1::uuid[])", [ids.filter(Boolean)]);
const limit = async (rig: Rig, envelopeId: string | null) => Number((await rows(rig, "SELECT amount_usd FROM approval_envelopes WHERE id = $1 ORDER BY version DESC LIMIT 1", [envelopeId]))[0]?.amount_usd);
const notes = async (rig: Rig, id: string) => (await rows(rig, "SELECT 1 FROM work_item_corrections WHERE work_item_id = $1", [id])).length;

const repeatedApproval: Effect = async ({ log }) => {
  const { work_item_id, linked_before } = log.answers[0]!.data;
  expect(linked_before, "the proposal had its item already").toBeTruthy();
  expect(work_item_id, "the repeated approval answers with the item there already was").toBe(linked_before);
};
const oneBuild: Effect = async ({ rig, log, item }) => {
  const done = await actions(rig, log.answers.map((a) => a.data.action_id));
  expect(done.length, "each press filed its request").toBeGreaterThan(0);
  expect(log.answers.every((a) => a.data.action_id)).toBe(true);
  // One build, and the one fix round the review asks for.
  expect(await runs(rig, item.id, "executor")).toEqual(["succeeded", "succeeded"]);
  expect(rig.did.filter((d) => d === "push A1")).toHaveLength(1);
};
/** Every stop was carried out, and `role` has exactly one cancelled run. */
const stopped = (role: string): Effect => async ({ rig, log, item }) => {
  const ids = log.answers.filter((_, i) => i === 0 || log.answers[i]!.data.action_id).map((a) => a.data.action_id);
  const done = await actions(rig, ids);
  expect(done.filter((a) => a.kind === "cancel_work_item" && a.state === "done").length, "a stop was carried out").toBeGreaterThan(0);
  expect((await runs(rig, item.id, role)).filter((s) => s === "cancelled"), `the ${role} run was cancelled`).toHaveLength(1);
};
const noNote: Effect = async ({ rig, item }) => expect(await notes(rig, item.id), "a refused press writes nothing").toBe(0);
const twoNotes: Effect = async ({ rig, log, item }) => {
  expect(await notes(rig, item.id), "each accepted press wrote its note").toBe(2);
  for (const note of NOTES) expect.soft(log.builds.filter((p) => p.includes(note)).length, `a build was given "${note}"`).toBeGreaterThan(0);
};
const limitIs = (usd: number): Effect => async ({ rig, item }) => expect(await limit(rig, item.envelope_id)).toBe(usd);

/** The same raise pressed twice is one change: the first version and the raised one. */
const raisedOnce: Effect = async (at) => {
  await limitIs(RAISED_USD)(at);
  const versions = await rows(at.rig, "SELECT amount_usd FROM approval_envelopes WHERE id = $1 ORDER BY version", [at.item.envelope_id]);
  expect(versions.map((v) => Number(v.amount_usd)), "the raised limit was written once").toEqual([200, RAISED_USD]);
};

/** The presses of a normal round; two close together and a press during a running step count most. */
const ROWS: readonly PressRow[] = [
  { row: "approve the proposal again at once", moment: "start", presses: ["approve_proposal"], says: [OK], did: repeatedApproval },
  { row: "approve the Spec twice at the same moment", moment: "spec", presses: ["approve_spec", "approve_spec"], together: true, says: [OK, OK], did: oneBuild },
  { row: "stop while the build runs", moment: "building", presses: ["stop"], says: [OK], did: stopped("executor"), offers: "build_again", follows: ["build_again"] },
  { row: "stop twice at the same moment while the build runs", moment: "building", presses: ["stop", "stop"], together: true, says: [OK, OK], did: stopped("executor"), offers: "build_again", follows: ["build_again"] },
  { row: "stop, and a build again right after it is refused as already running", moment: "building", presses: ["stop", "build_again"], says: [OK, "refused already_running"], did: stopped("executor"), offers: "build_again", follows: ["build_again"] },
  // The pull request is already open: the card offers to continue the review, and nothing is built again.
  { row: "stop while the review runs", moment: "reviewing", presses: ["stop"], says: [OK], did: stopped("code-reviewer"), offers: "continue_review", follows: ["continue_review"] },
  { row: "request changes while the review runs is refused as already running", moment: "reviewing", presses: ["changes"], says: ["refused already_running"], did: noNote },
  // The change is asked for, twice, while CI runs on the version already published: that version is not merged, each press is built, and the last build is merged.
  { row: "request changes twice at the same moment while CI runs on the fix", moment: "waiting_ci", presses: ["changes", "changes"], together: true, says: [OK, OK], did: twoNotes, lastBuildMerged: true },
  { row: "raise the limit twice at the same moment while the build runs", moment: "building", presses: ["raise", "raise"], together: true, says: [OK, OK], did: raisedOnce },
  { row: "a limit below the first run is refused while the build runs", moment: "building", presses: ["lower"], says: ["refused envelope_below_first_run"], did: limitIs(200) },
  { row: "a lower limit is taken while the build runs", moment: "building", presses: ["lower_a_little"], says: [OK], did: limitIs(LOWERED_USD) },
];

describe("rehearsal: a person presses during a normal round [pg]", { timeout: 600_000 }, () => {
  let pg: EphemeralPostgres;
  const pools = guardedPools();
  let adminPool: Pool;
  let admin: PoolClient;
  let db: Database;
  const realTimeout = global.setTimeout;

  beforeAll(async () => {
    pg = await provisionEphemeralPostgres({ database: "fx_rehearsal_presses", tmpPrefix: "fx-rehearsal-presses-" });
    adminPool = pools.create(pg.url);
    await runMigrations(adminPool);
    await createRunWriterTestLogin(pg.url);
    admin = await adminPool.connect();
    db = { pg, admin, adminPool, appPool: pools.create(pg.appUserUrl), createPool: (url) => pools.create(url) };
    const settings = {
      DATABASE_URL_APP_USER: pg.appUserUrl,
      DATABASE_URL_PLATFORM_OPS: pg.platformOpsUrl,
      DATABASE_URL_RUN_WRITER: runWriterUrlFrom(pg.appUserUrl),
      CRON_SECRET: "rehearsal-cron",
      VERCEL_TEAM_ID: "team_rehearsal",
      VERCEL_PROJECT_ID: "prj_rehearsal",
      FX_PLANE_PUSH_IDENTITY_NAME: "Fulcrumaxe Bot",
      FX_PLANE_PUSH_IDENTITY_EMAIL: "bot@example.test",
      FX_GH_FORWARD_SUFFIX: "fixture.test",
      FX_GH_FORWARD_HOST: "gh-proxy.fixture.test",
      FX_GIT_TICKET_SIGNING_KEY_PEM: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      FX_GIT_TICKET_KEY_ID: "rehearsal",
      // The owner's presses are signed sessions, checked by the dispatcher.
      FX_SESSION_SECRET: randomBytes(32).toString("hex"),
    };
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    (await import("../../lib/github/intakeTrust")).setIntakeAllowlistForTests(["fulcrumaxe[bot]"]);
    global.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => realTimeout(fn, ms === 30_000 && new Error().stack!.includes("app/api/cron/") ? 0 : ms, ...(rest as []))) as typeof setTimeout;
  }, 240_000);

  afterAll(async () => {
    global.setTimeout = realTimeout;
    admin?.release();
    try {
      await pools.stop(() => undefined);
      const own = appPools.filter((p) => !(p as { ending?: boolean }).ending).map((p) => p.end().catch(() => undefined));
      await Promise.race([Promise.all(own), new Promise((done) => realTimeout(done, 3_000))]);
    } finally {
      pg?.cleanup();
    }
  }, 60_000);

  it.each(ROWS.map((r, n) => ({ ...r, n })))("$row", async ({ n, ...row }) => {
    const { hooks, log } = pressHooks(row);
    // Accounts and repositories are numbered apart from the other files' cases.
    const rig = await setUpWorld(db, 100 + n, { items: [{ key: "A", category: "feature", changes: "own", reviewerAsks: true }] }, hooks);
    const out = await runTicks(rig);
    const items = await theItems(rig);
    process.stdout.write(`\n[${row.row}] ${items.map((i) => i.stage).join(",")} | pressed: ${log.pressed} | then: ${log.followed.join("; ") || "nothing"}${log.faults.length ? ` | FAULT: ${log.faults.join("; ")}` : ""}\n`);
    if (process.env.REHEARSAL_LOG === "1") process.stdout.write(`${out.at}\n`);
    expect(log.pressed, `the moment was never reached, ${out.at}`).toBeDefined();
    expect(items.length, `one work item, ${out.at}`).toBe(1);
    expect(log.pressed, `what each press was answered, ${out.at}`).toEqual(row.says);
    await row.did({ rig, log, item: items[0]! });
    if (row.offers) expect(log.offered[0] ?? [], `the card after the press offers a way forward, ${out.at}`).toContain(row.offers);
    if (row.follows) expect(log.followed.map((f) => f.split(":")[0]), out.at).toEqual(row.follows);
    // No row's person means to give the item up: every one ends merged.
    expect.soft(items[0]?.stage, `the item ends merged, ${out.at}`).toBe("merged");
    expect.soft(log.faults, out.at).toEqual([]);
    // The seeded item has a run of its own, still "running" and holding its money: it is not part of the round.
    const held = await admin.query("SELECT r.role, r.status, s.usd_reserved FROM spend_reservations s JOIN agent_runs r ON r.id = s.run_id WHERE s.account_id = $1 AND s.state = 'open' AND r.work_item_id <> $2", [rig.account.accountId, rig.account.workItemId]);
    expect.soft(held.rows, `no money stays held, ${out.at}`).toEqual([]);
    const open = out.state.pulls.filter((p) => p.endsWith(":open"));
    expect.soft(open, `no pull request is left open, ${out.at}`).toEqual([]);
    if (row.lastBuildMerged) {
      // The two accepted presses are answered by one build or by two, as they fall; the content is the number of the push that made it.
      const pushes = out.did.filter((d) => /^push A\d+$/.test(d)).length;
      expect(pushes, `the change asked for was built, ${out.at}`).toBeGreaterThanOrEqual(3);
      expect(out.files["src/a.ts"], `the last build is the one merged, ${out.at}`).toBe(`export const a = ${pushes};`);
    }
  });
});
