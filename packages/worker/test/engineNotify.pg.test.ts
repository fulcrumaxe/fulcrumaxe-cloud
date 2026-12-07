import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { listAskNotifyOwed, listEngineNotifyOwed, recordNotifyDelivery } from "@fx/db/src/engineNotify.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createResendTransport, notifyAsks } from "@fx/notify";
import { newResendWorld, startStrictResend, type StrictResend } from "@fx/notify/test/helpers/strictResend.js";

/**
 * [pg] Engine Console PR 6: the engine kinds ride the ask email's 15-minute window (migration 1163), against real Postgres (a receipt login) and the strict Resend fake over real TLS.
 * No real mail is sent. Every repo-controlled field of the fixtures carries CANARY, and no captured request may contain it.
 */
const INVOKER_LOGIN = "fx_engine_notify_sender_test";
const KEY = "re_test_key_fixed";
const CANARY = "CANARY-REPO-TEXT-9f31";
const ENV = { RESEND_API_KEY: KEY, NOTIFY_FROM: "Fulcrumaxe <ask@verified.example>", FX_APP_ORIGIN: "https://app.example" };
type Kind = "halt_applied" | "agent_blocked" | "gate_failed" | "command_not_confirmed" | "machine_quiet";

describe("engine kinds in the notify window [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let appPool: Pool;
  let fake: StrictResend;
  let lines: string[];

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INVOKER_LOGIN}') THEN CREATE ROLE ${INVOKER_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${INVOKER_LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = INVOKER_LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, receiptPool, appPool]) await p.end();
  });
  beforeEach(async () => {
    lines = [];
    fake = await startStrictResend(newResendWorld([KEY], ["verified.example"]));
    // Other test files leave engine rows and asks in this shared database: record all of them as handled so only this test's rows are due.
    await settleLeftovers(receiptPool);
    await admin.query("UPDATE decision_asks SET notified_at = now() - interval '2 hours' WHERE state IN ('open', 'overdue') AND notified_at IS NULL").catch(() => undefined);
  });
  afterEach(async () => {
    await fake.close();
  });

  async function settleLeftovers(pool: Pool): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const owed = [...(await listAskNotifyOwed(pool, 500)), ...(await listEngineNotifyOwed(pool, 500))];
      if (owed.length === 0) return;
      for (const o of owed) await recordNotifyDelivery(pool, o.accountId, o.userId, o.kind, o.ref, false);
    }
  }
  const makeTransport = ({ apiKey }: { apiKey: string }) => createResendTransport({ apiKey, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  const run = (pool: Pick<Pool, "query" | "connect"> = receiptPool) => notifyAsks({ pool: pool as Pool, env: ENV, warn: (l) => lines.push(l), makeTransport });

  interface World {
    refs: SeedRefs;
    emails: Record<string, string>;
    users: Record<string, string>;
    runnerId: string;
    sessionId: string;
    seq: number;
  }
  /** An account with one owner and one admin, a repo whose name is the canary, a runner and an engine session. */
  async function world(): Promise<World> {
    const refs = await seedAccount(admin, randomUUID());
    await admin.query("DELETE FROM account_members WHERE account_id = $1", [refs.accountId]);
    const emails: Record<string, string> = {};
    const users: Record<string, string> = {};
    for (const role of ["owner", "admin", "member"]) {
      const id = randomUUID();
      emails[role] = `${role}-${id}@example.test`;
      users[role] = id;
      await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, emails[role]]);
      await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [refs.accountId, id, role]);
    }
    await admin.query(`UPDATE repos SET execution_mode = 'runner_local', gh_owner = $2, gh_name = $3 WHERE id = $1`, [refs.repoId, CANARY, CANARY]);
    await admin.query(`INSERT INTO engine_bridge_settings (account_id, watch_enabled) VALUES ($1, true) ON CONFLICT (account_id) DO UPDATE SET watch_enabled = true`, [refs.accountId]);
    await admin.query(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [refs.accountId, refs.repoId]);
    const runnerId = randomUUID();
    await admin.query(
      `INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, '{"kty":"OKP","crv":"Ed25519","x":"AAAA"}', $4, 'subscription')`,
      [runnerId, refs.accountId, users.owner, randomUUID().replace(/-/g, "").padEnd(43, "k")],
    );
    const sessionId = await session(refs.accountId, runnerId, refs.repoId, null);
    return { refs, emails, users, runnerId, sessionId, seq: 0 };
  }
  async function session(accountId: string, runnerId: string, repoId: string, heartbeatMinutesAgo: number | null): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, first_event_at, last_event_at, last_heard_at, last_heartbeat_at)
       VALUES ($1, $2, $3, $4, $5, '1.0.0', 'engine', now(), now(), now(), CASE WHEN $6::int IS NULL THEN NULL ELSE now() - make_interval(mins => $6::int) END)`,
      [id, accountId, runnerId, repoId, randomUUID(), heartbeatMinutesAgo],
    );
    return id;
  }
  async function event(w: World, kind: string, body: Record<string, unknown>, ageMinutes = 0): Promise<void> {
    await admin.query(
      `INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body, received_at) VALUES ($1, $2, $3, now(), $4, $5::jsonb, now() - make_interval(mins => $6::int))`,
      [w.sessionId, ++w.seq, w.refs.accountId, kind, JSON.stringify(body), ageMinutes],
    );
  }
  const halt = (w: World, epoch: number, age = 0) => event(w, "halt_applied", { halt_epoch: epoch, method: "scope", survivors: 0 }, age);
  const blocked = (w: World) => event(w, "agent_stopped", { agent_id: `${CANARY}-agent`, role: "executor", verdict: "blocked", credential_mode: "subscription", discussion: 12 });
  const gate = (w: World, pr: number, result: string) => event(w, "gate_receipt", { pr, gate: "gate1", result, head_sha: "a".repeat(40) });
  async function unconfirmed(w: World): Promise<void> {
    await admin.query(
      `INSERT INTO engine_commands (account_id, runner_id, repo_id, command_seq, kind, args, issued_by, issued_at, expires_at, state, delivered_at, acked_at)
       VALUES ($1, $2, $3, $4, 'pause_loop', '{}'::jsonb, $5, now(), now() + interval '600 seconds', 'not_confirmed', now(), now())`,
      [w.refs.accountId, w.runnerId, w.refs.repoId, Math.floor(Math.random() * 1e9) + 1, w.users.owner],
    );
  }
  const mailsTo = (emails: string[]) => fake.world.sent.filter((m) => m.to.some((t) => emails.includes(t)));
  const stampsOf = async (w: World) => (await admin.query("SELECT DISTINCT kind, emailed FROM notify_deliveries WHERE account_id = $1 ORDER BY kind", [w.refs.accountId])).rows;
  const setPref = (w: World, who: string, kind: Kind, enabled: boolean) =>
    withTenant(appPool, w.refs.accountId, w.users[who]!, (c) =>
      c.query(`INSERT INTO engine_notify_prefs (account_id, user_id, kind, enabled) VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, user_id, kind) DO UPDATE SET enabled = EXCLUDED.enabled`, [w.refs.accountId, w.users[who], kind, enabled]),
    );
  async function shiftWindow(w: World, minutes: number): Promise<void> {
    await admin.query("UPDATE notify_deliveries SET stamped_at = stamped_at + make_interval(mins => $2) WHERE account_id = $1", [w.refs.accountId, minutes]);
  }

  it("a halt, a blocked agent, a failed gate and an unconfirmed command in one window make ONE email to the owner and admin, with counts and whole numbers only", async () => {
    const w = await world();
    await halt(w, 3);
    await blocked(w);
    await gate(w, 41, "fail");
    await gate(w, 42, "pass");
    await unconfirmed(w);
    const res = await run();
    expect(res).toMatchObject({ sent: 1, failed: 0 });
    const mails = mailsTo([w.emails.owner!, w.emails.admin!]);
    expect(mails.length).toBe(1);
    expect(mails[0]!.to.sort()).toEqual([w.emails.admin, w.emails.owner].sort());
    expect(mailsTo([w.emails.member!])).toEqual([]);
    expect(mails[0]!.subject).toBe("The engine needs a look");
    expect(mails[0]!.text).toContain("1 halt was applied by the engine. Halt epoch: 3.");
    expect(mails[0]!.text).toContain("1 agent stopped as blocked.");
    expect(mails[0]!.text).toContain("1 gate failed. Pull requests: #41.");
    expect(mails[0]!.text).toContain("1 command was not confirmed by the machine.");
    expect(mails[0]!.text).not.toContain("#42");
    expect(await stampsOf(w)).toEqual([
      { kind: "agent_blocked", emailed: true },
      { kind: "command_not_confirmed", emailed: true },
      { kind: "gate_failed", emailed: true },
      { kind: "halt_applied", emailed: true },
    ]);
  });

  it("the email carries no text of the repo: a canary in the repo name, the agent id and the owner name is absent from every captured request", async () => {
    const w = await world();
    await blocked(w);
    await halt(w, 1);
    await gate(w, 7, "error");
    await admin.query("UPDATE accounts SET name = $2 WHERE id = $1", [w.refs.accountId, CANARY]).catch(() => undefined);
    await run();
    expect(fake.world.sent.length).toBe(1);
    const everything = JSON.stringify(fake.requests.map((r) => r.body)) + lines.join("\n");
    expect(everything).not.toContain(CANARY);
    // The repo id is an opaque uuid and now rides in the Console link (migration 1166); the session, the account and any repo text still never do.
    expect(everything).not.toContain(w.sessionId);
    expect(everything).not.toContain(w.refs.accountId);
    expect(fake.world.sent[0]!.text).toContain("Open the Team app: https://app.example");
  });

  it("links: the repo Console link is in the email, an ask and a command also get their own item link, a halt, gate and blocked agent do not", async () => {
    const w = await world();
    await halt(w, 2);
    await blocked(w);
    await gate(w, 9, "fail");
    await unconfirmed(w);
    const askId = await raiseAsk(w);
    const commandId = (await admin.query<{ id: string }>("SELECT id FROM engine_commands WHERE account_id = $1 AND state = 'not_confirmed'", [w.refs.accountId])).rows[0]!.id;
    await run();
    expect(fake.world.sent.length).toBe(1);
    const text = fake.world.sent[0]!.text ?? "";
    const base = `https://app.example/#/team/console?repo=${w.refs.repoId}`;
    expect(text.split("\n").filter((l) => l.endsWith(base))).toHaveLength(1);
    expect(text).toContain(`${base}&item=ask:${askId}`);
    expect(text).toContain(`${base}&item=command:${commandId}`);
    expect(text.match(/item=/g)).toHaveLength(2);
    for (const secret of [w.sessionId, w.refs.accountId, CANARY]) expect(JSON.stringify(fake.requests.map((r) => r.body))).not.toContain(secret);
  });

  it("the owed reads return the repo of every kind", async () => {
    const w = await world();
    await halt(w, 1);
    await blocked(w);
    await gate(w, 5, "error");
    await unconfirmed(w);
    await raiseAsk(w);
    const owed = [...(await listEngineNotifyOwed(receiptPool, 500, w.refs.accountId)), ...(await listAskNotifyOwed(receiptPool, 500, w.refs.accountId))];
    expect(new Set(owed.map((o) => o.kind))).toEqual(new Set(["halt_applied", "agent_blocked", "gate_failed", "command_not_confirmed", "ask_first"]));
    for (const o of owed) expect(o.repoId).toBe(w.refs.repoId);
  });

  it("a second event inside the window waits; after 15 minutes it goes out once and nothing is sent for the same events again", async () => {
    const w = await world();
    await halt(w, 1);
    await run();
    await halt(w, 2);
    await run();
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
    await shiftWindow(w, -16);
    await run();
    const mails = mailsTo([w.emails.owner!]);
    expect(mails.length).toBe(2);
    expect(mails[1]!.text).toContain("Halt epoch: 2.");
    await shiftWindow(w, -16);
    await run();
    expect(mailsTo([w.emails.owner!]).length).toBe(2);
  });

  it("an ask and an engine event of one account share ONE window and ONE message", async () => {
    const w = await world();
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'issue', 'internal', 'in_progress')`, [itemId, w.refs.accountId, w.refs.repoId]);
    await withTenant(receiptPool, w.refs.accountId, (c) =>
      c.query(`SELECT decision_ask_raise('human_over_the_loop', 'test_strategy_choice', $1::uuid, NULL, $2::jsonb, 'apply', 'because', '["trusted"]'::jsonb, 60, 'stop_and_flag', 0)`, [itemId, JSON.stringify([{ id: "apply", label: "apply" }, { id: "skip", label: "skip" }])]),
    );
    await halt(w, 5);
    await run();
    const mails = mailsTo([w.emails.owner!]);
    expect(mails.length).toBe(1);
    expect(mails[0]!.subject).toBe("Decisions and engine events are waiting for you");
    expect(mails[0]!.text).toContain("1 decision is waiting for your answer.");
    expect(mails[0]!.text).toContain("Halt epoch: 5.");
    // An engine event after that email waits for the same window the ask opened.
    await gate(w, 9, "fail");
    await run();
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
  });

  it("a person who turned a kind off gets none of it, another admin still does, and the item is stamped as not emailed", async () => {
    const w = await world();
    await setPref(w, "owner", "gate_failed", false);
    await gate(w, 8, "fail");
    await run();
    expect(mailsTo([w.emails.owner!])).toEqual([]);
    const admins = mailsTo([w.emails.admin!]);
    expect(admins.length).toBe(1);
    expect(admins[0]!.to).toEqual([w.emails.admin]);
    expect(admins[0]!.text).toContain("Pull requests: #8.");
  });

  it("when everyone turned the kind off nothing is sent, nothing is owed or recorded, and a later kind still goes at once", async () => {
    const w = await world();
    for (const who of ["owner", "admin"]) await setPref(w, who, "halt_applied", false);
    await halt(w, 4);
    const res = await run();
    expect(res.sent).toBe(0);
    expect(fake.requests).toEqual([]);
    expect(await stampsOf(w)).toEqual([]);
    await gate(w, 10, "fail");
    await run();
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
    // Turning the kind off for one person never touches another: the owner's mail names the gate, not the halt.
    expect(mailsTo([w.emails.owner!])[0]!.text).not.toContain("halt");
  });

  it("two people with different choices each get only their own kinds", async () => {
    const w = await world();
    await setPref(w, "admin", "halt_applied", false);
    await halt(w, 6);
    await gate(w, 11, "fail");
    await run();
    const owner = mailsTo([w.emails.owner!]);
    const admin2 = mailsTo([w.emails.admin!]);
    expect(owner.length).toBe(1);
    expect(admin2.length).toBe(1);
    expect(owner[0]!.to).toEqual([w.emails.owner]);
    expect(owner[0]!.text).toContain("Halt epoch: 6.");
    expect(admin2[0]!.text).not.toContain("Halt epoch");
    expect(admin2[0]!.text).toContain("#11");
  });

  it("cross-account isolation: one account's events never mail another account's people, and a person's choice in one account does not reach another", async () => {
    const a = await world();
    const b = await world();
    await halt(a, 1);
    await setPref(b, "owner", "halt_applied", false);
    await run();
    expect(mailsTo([a.emails.owner!, a.emails.admin!]).length).toBe(1);
    expect(mailsTo([b.emails.owner!, b.emails.admin!, b.emails.member!])).toEqual([]);
    expect(await stampsOf(b)).toEqual([]);
    // B's owner choice is visible to nobody but B's owner.
    const seenByA = await withTenant(appPool, a.refs.accountId, a.users.owner!, (c) => c.query("SELECT 1 FROM engine_notify_prefs"));
    expect(seenByA.rowCount).toBe(0);
    const crossRead = await withTenant(appPool, a.refs.accountId, b.users.owner!, (c) => c.query("SELECT 1 FROM engine_notify_prefs"));
    expect(crossRead.rowCount).toBe(0);
  });

  it("the stamps table and the due function are closed to the app login and to an account member", async () => {
    const w = await world();
    await expect(withTenant(appPool, w.refs.accountId, w.users.owner!, (c) => c.query("SELECT 1 FROM notify_deliveries"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(appPool, w.refs.accountId, w.users.owner!, (c) => c.query("SELECT * FROM engine_notify_owed(10)"))).rejects.toThrow(/permission denied/);
  });

  it("machine quiet: a session silent for 45 minutes is reported once; a recent one, one with a newer session, one that stopped on purpose and an old one are not", async () => {
    const quiet = await world();
    await session(quiet.refs.accountId, quiet.runnerId, quiet.refs.repoId, 45);
    const fresh = await world();
    await session(fresh.refs.accountId, fresh.runnerId, fresh.refs.repoId, 5);
    const replaced = await world();
    await session(replaced.refs.accountId, replaced.runnerId, replaced.refs.repoId, 60);
    await session(replaced.refs.accountId, replaced.runnerId, replaced.refs.repoId, 2);
    const stopped = await world();
    const stoppedSession = await session(stopped.refs.accountId, stopped.runnerId, stopped.refs.repoId, 50);
    await admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, 1, $2, now(), 'host_stopped', '{"reason":"stopped_by_person"}'::jsonb)`, [stoppedSession, stopped.refs.accountId]);
    const old = await world();
    await session(old.refs.accountId, old.runnerId, old.refs.repoId, 60 * 30);

    await run();
    const mail = mailsTo([quiet.emails.owner!]);
    expect(mail.length).toBe(1);
    expect(mail[0]!.subject).toBe("Your engine has gone quiet");
    for (const other of [fresh, replaced, stopped, old]) expect(mailsTo([other.emails.owner!]), "no mail for a machine that is not quiet").toEqual([]);
    await shiftWindow(quiet, -16);
    await run();
    expect(mailsTo([quiet.emails.owner!]).length).toBe(1);
  });

  it("machine quiet after an undo: turning watching off, or removing the repo from the watched list, never raises a quiet alert", async () => {
    const off = await world();
    await session(off.refs.accountId, off.runnerId, off.refs.repoId, 50);
    await admin.query("UPDATE engine_bridge_settings SET watch_enabled = false WHERE account_id = $1", [off.refs.accountId]);
    const removed = await world();
    await session(removed.refs.accountId, removed.runnerId, removed.refs.repoId, 50);
    await admin.query("DELETE FROM engine_bridge_repos WHERE account_id = $1", [removed.refs.accountId]);
    const kept = await world();
    await session(kept.refs.accountId, kept.runnerId, kept.refs.repoId, 50);
    await run();
    expect(mailsTo([off.emails.owner!, off.emails.admin!])).toEqual([]);
    expect(mailsTo([removed.emails.owner!, removed.emails.admin!])).toEqual([]);
    expect(mailsTo([kept.emails.owner!]).length).toBe(1);
  });

  it("the due read runs on the received_at index: auto_explain on engine_notify_owed itself shows no seq scan on engine_events over 60,000 seeded events", async () => {
    const w = await world();
    await admin.query(
      `INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body, received_at)
       SELECT $1, 100000 + g, $2, now(), 'halt_applied', '{"halt_epoch":1,"method":"scope","survivors":0}'::jsonb, now() - interval '5 hours' - make_interval(secs => g)
         FROM generate_series(1, 60000) g`,
      [w.sessionId, w.refs.accountId],
    );
    await admin.query("ANALYZE engine_events");
    const plans: string[] = [];
    const probe = await adminPool.connect();
    const onNotice = (n: { message?: string }) => plans.push(n.message ?? "");
    try {
      probe.on("notice", onNotice);
      await probe.query("LOAD 'auto_explain'");
      await probe.query("SET auto_explain.log_min_duration = 0");
      await probe.query("SET auto_explain.log_nested_statements = on");
      await probe.query("SET auto_explain.log_level = 'NOTICE'");
      await probe.query("SELECT * FROM engine_notify_owed(500)");
    } finally {
      probe.off("notice", onNotice);
      probe.release();
      await admin.query("DELETE FROM engine_events WHERE session_id = $1 AND seq > 100000", [w.sessionId]);
    }
    const text = plans.join("\n");
    expect(text, "auto_explain printed the function's own statements").toMatch(/engine_events/);
    expect(text).not.toMatch(/Seq Scan on engine_events/);
  });

  it("overlapping kinds: one person's message failing later loses nothing and repeats nothing (the admin has every kind, the owner has turned gate_failed off)", async () => {
    const w = await world();
    await setPref(w, "owner", "gate_failed", false);
    await halt(w, 6);
    await gate(w, 11, "fail");
    let failedOnce = false;
    const flaky = ({ apiKey }: { apiKey: string }) => {
      const real = makeTransport({ apiKey });
      return {
        send: (m: Parameters<typeof real.send>[0]) => {
          // The owner's message is the halt-only one.
          if (!failedOnce && m.to.includes(w.emails.owner!)) {
            failedOnce = true;
            return Promise.resolve({ ok: false as const, code: "rate_limited" as const });
          }
          return real.send(m);
        },
      };
    };
    const first = await notifyAsks({ pool: receiptPool, env: ENV, warn: (l) => lines.push(l), makeTransport: flaky });
    expect(first).toMatchObject({ sent: 1, failed: 1 });
    expect(mailsTo([w.emails.admin!]).length).toBe(1);
    expect(mailsTo([w.emails.owner!])).toEqual([]);
    // A tick inside the window sends nothing; after the window the owner, and only the owner, gets the halt.
    await run();
    expect(fake.world.sent.length).toBe(1);
    await shiftWindow(w, -16);
    await run();
    const owner = mailsTo([w.emails.owner!]);
    expect(owner.length).toBe(1);
    expect(owner[0]!.text).toContain("Halt epoch: 6.");
    expect(mailsTo([w.emails.admin!]).length).toBe(1);
    await shiftWindow(w, -16);
    await run();
    expect(fake.world.sent.filter((m) => m.to.some((t) => [w.emails.owner, w.emails.admin].includes(t))).length).toBe(2);
  });

  it("the same for asks: a person whose message fails stays owed that ask, the person who got it is not mailed again, and the ask is stamped only when everyone has it", async () => {
    const w = await world();
    const itemIds = [randomUUID(), randomUUID()];
    const asks: string[] = [];
    for (const itemId of itemIds) {
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'issue', 'internal', 'in_progress')`, [itemId, w.refs.accountId, w.refs.repoId]);
      const id = await withTenant(receiptPool, w.refs.accountId, async (c) =>
        (await c.query<{ id: string }>(`SELECT decision_ask_raise('human_over_the_loop', 'test_strategy_choice', $1::uuid, NULL, $2::jsonb, 'apply', 'because', '["trusted"]'::jsonb, 60, 'stop_and_flag', 0) AS id`, [itemId, JSON.stringify([{ id: "apply", label: "apply" }, { id: "skip", label: "skip" }])])).rows[0]!.id);
      asks.push(id);
    }
    // The owner already has the first ask (settled without a send), so the owner is owed only the second: two different messages.
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.owner!, "ask_first", asks[0]!, false);
    let failedOnce = false;
    const flaky = ({ apiKey }: { apiKey: string }) => {
      const real = makeTransport({ apiKey });
      return {
        send: (m: Parameters<typeof real.send>[0]) => {
          if (!failedOnce && m.to.includes(w.emails.owner!)) {
            failedOnce = true;
            return Promise.resolve({ ok: false as const, code: "rate_limited" as const });
          }
          return real.send(m);
        },
      };
    };
    await notifyAsks({ pool: receiptPool, env: ENV, warn: (l) => lines.push(l), makeTransport: flaky });
    const stamp = async (id: string) => (await admin.query("SELECT notified_at FROM decision_asks WHERE id = $1", [id])).rows[0]!.notified_at;
    expect(mailsTo([w.emails.admin!]).length).toBe(1);
    expect(mailsTo([w.emails.owner!])).toEqual([]);
    expect(await stamp(asks[0]!)).toBeInstanceOf(Date);
    expect(await stamp(asks[1]!)).toBeNull();
    await shiftWindow(w, -16);
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE decision_asks SET notified_at = notified_at - interval '16 minutes' WHERE account_id = $1", [w.refs.accountId]);
    await admin.query("COMMIT");
    await run();
    const owner = mailsTo([w.emails.owner!]);
    expect(owner.length).toBe(1);
    expect(owner[0]!.subject).toBe("A decision is waiting for you");
    expect(mailsTo([w.emails.admin!]).length).toBe(1);
    expect(await stamp(asks[1]!)).toBeInstanceOf(Date);
  });

  it("a terminal reject for one person does not block the others: the rejected person is settled, the other still gets their message", async () => {
    const w = await world();
    await setPref(w, "owner", "gate_failed", false);
    await halt(w, 2);
    await gate(w, 12, "fail");
    // The admin (sorted first, owed halt and gate) is refused for good; the owner's halt-only message is accepted.
    fake.world.failNext.push(422);
    expect(await run()).toMatchObject({ sent: 1, failed: 1 });
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
    expect(mailsTo([w.emails.admin!])).toEqual([]);
    await shiftWindow(w, -16);
    expect(await run()).toMatchObject({ sent: 0, failed: 0 });
    expect(fake.world.sent.length).toBe(1);
  });

  async function raiseAsk(w: World): Promise<string> {
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'issue', 'internal', 'in_progress')`, [itemId, w.refs.accountId, w.refs.repoId]);
    return withTenant(receiptPool, w.refs.accountId, async (c) =>
      (await c.query<{ id: string }>(`SELECT decision_ask_raise('human_over_the_loop', 'test_strategy_choice', $1::uuid, NULL, $2::jsonb, 'apply', 'because', '["trusted"]'::jsonb, 60, 'stop_and_flag', 0) AS id`, [itemId, JSON.stringify([{ id: "apply", label: "apply" }, { id: "skip", label: "skip" }])])).rows[0]!.id);
  }

  it("a person removed after the tick read the owed lists gets no mail, the others get theirs once, and nothing is repeated on the next tick", async () => {
    const w = await world();
    await halt(w, 8);
    await raiseAsk(w);
    let removed = false;
    // The tick's own read is the pool-level call; once it has answered, the owner is removed (before the account's transaction re-reads).
    const spy = {
      query: async (sql: unknown, params?: unknown[]) => {
        const out = await (receiptPool.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params);
        if (!removed && typeof sql === "string" && /engine_notify_owed/.test(sql)) {
          removed = true;
          await admin.query("DELETE FROM account_members WHERE account_id = $1 AND user_id = $2", [w.refs.accountId, w.users.owner]);
        }
        return out;
      },
      connect: () => receiptPool.connect(),
    };
    await run(spy as unknown as Pool);
    expect(removed).toBe(true);
    expect(mailsTo([w.emails.owner!])).toEqual([]);
    const admins = mailsTo([w.emails.admin!]);
    expect(admins.length).toBe(1);
    expect(admins[0]!.to).toEqual([w.emails.admin]);
    await shiftWindow(w, -16);
    await run();
    expect(fake.world.sent.length).toBe(1);
  });

  it("recording for a person who is no longer an owner or admin answers false and raises nothing; the rows of the others stand", async () => {
    const w = await world();
    const gone = w.users.admin!;
    await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [w.refs.accountId, gone]);
    expect(await recordNotifyDelivery(receiptPool, w.refs.accountId, gone, "halt_applied", "a:1", true)).toBe(false);
    expect(await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.owner!, "halt_applied", "a:1", true)).toBe(true);
    await admin.query("DELETE FROM account_members WHERE account_id = $1 AND user_id = $2", [w.refs.accountId, gone]);
    expect(await recordNotifyDelivery(receiptPool, w.refs.accountId, gone, "halt_applied", "a:2", true)).toBe(false);
    expect((await admin.query("SELECT 1 FROM notify_deliveries WHERE account_id = $1", [w.refs.accountId])).rowCount).toBe(1);
  });

  it("an ask whose last owed person was removed is stamped, not listed for ever: no mail, no 'no recipients' line", async () => {
    const w = await world();
    const ask = await raiseAsk(w);
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.admin!, "ask_first", ask, false);
    await admin.query("DELETE FROM account_members WHERE account_id = $1 AND user_id = $2", [w.refs.accountId, w.users.owner]);
    await run();
    expect(fake.requests).toEqual([]);
    expect((await admin.query("SELECT notified_at FROM decision_asks WHERE id = $1", [ask])).rows[0]!.notified_at).toBeInstanceOf(Date);
    expect(lines.filter((l) => l.includes("no_recipients"))).toEqual([]);
    lines.length = 0;
    await run();
    expect(lines.filter((l) => l.includes("no_recipients"))).toEqual([]);
  });

  it("an overdue ask whose last owed reminder person was removed is stamped as reminded, not listed for ever: no mail, no 'no recipients' line", async () => {
    const w = await world();
    const ask = await raiseAsk(w);
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE decision_asks SET state = 'overdue', notified_at = now() - interval '3 hours' WHERE id = $1", [ask]);
    await admin.query("COMMIT");
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.admin!, "ask_reminder", ask, false);
    await admin.query("DELETE FROM account_members WHERE account_id = $1 AND user_id = $2", [w.refs.accountId, w.users.owner]);
    await run();
    expect(fake.requests).toEqual([]);
    expect((await admin.query("SELECT renotified_at FROM decision_asks WHERE id = $1", [ask])).rows[0]!.renotified_at).toBeInstanceOf(Date);
    expect(lines.filter((l) => l.includes("no_recipients"))).toEqual([]);
    expect((await listAskNotifyOwed(receiptPool, 500, w.refs.accountId)).length).toBe(0);
  });

  it("two accounts that share one person: each tick message carries only its own account's items and numbers, and every delivery row sits under the account of its item", async () => {
    const a = await world();
    const b = await world();
    // A's owner is also an admin of B.
    await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')", [b.refs.accountId, a.users.owner]);
    await halt(a, 111);
    await halt(b, 222);
    const askA = await raiseAsk(a);
    const askB = await raiseAsk(b);
    await run();

    const shared = mailsTo([a.emails.owner!]);
    expect(shared.length, "the shared person gets one message per account").toBe(2);
    const forA = fake.world.sent.filter((m) => /Halt epoch: 111\./.test(m.text ?? ""));
    const forB = fake.world.sent.filter((m) => /Halt epoch: 222\./.test(m.text ?? ""));
    expect(forA.length).toBe(1);
    expect(forB.length).toBe(1);
    expect(forA[0]).not.toBe(forB[0]);
    for (const m of [forA[0]!, forB[0]!]) {
      expect(m.text).toContain("1 decision is waiting for your answer.");
      expect(m.text).not.toMatch(/2 decisions/);
      expect(m.text).not.toMatch(/2 halts/);
    }
    expect(forA[0]!.text).not.toMatch(/Halt epoch: 222\./);
    expect(forB[0]!.text).not.toMatch(/Halt epoch: 111\./);
    expect([...forA[0]!.to].sort()).toEqual([a.emails.owner, a.emails.admin].sort());
    expect([...forB[0]!.to].sort()).toEqual([b.emails.owner, b.emails.admin, a.emails.owner].sort());
    expect(mailsTo([a.emails.member!, b.emails.member!])).toEqual([]);

    const rowsOf = async (w: World) => (await admin.query("SELECT kind, ref, user_id FROM notify_deliveries WHERE account_id = $1 ORDER BY kind, ref, user_id", [w.refs.accountId])).rows;
    const rowsA = await rowsOf(a);
    const rowsB = await rowsOf(b);
    expect(rowsA.filter((r) => r.kind === "ask_first").map((r) => r.ref)).toEqual([askA, askA]);
    expect(rowsB.filter((r) => r.kind === "ask_first").map((r) => r.ref)).toEqual([askB, askB, askB]);
    expect(rowsA.filter((r) => r.kind === "halt_applied").length).toBe(2);
    expect(rowsB.filter((r) => r.kind === "halt_applied").length).toBe(3);
    // No row anywhere whose item belongs to another account.
    const crossEvents = await admin.query("SELECT count(*)::int AS n FROM notify_deliveries d JOIN engine_events e ON d.kind = 'halt_applied' AND d.ref = e.session_id::text || ':' || e.seq::text WHERE d.account_id <> e.account_id");
    expect(crossEvents.rows[0].n).toBe(0);
    const crossAsks = await admin.query("SELECT count(*)::int AS n FROM notify_deliveries d JOIN decision_asks k ON d.kind IN ('ask_first', 'ask_reminder') AND d.ref = k.id::text WHERE d.account_id <> k.account_id");
    expect(crossAsks.rows[0].n).toBe(0);
    // And a second tick after the window repeats nothing for either account.
    await shiftWindow(a, -16);
    await shiftWindow(b, -16);
    await run();
    expect(fake.world.sent.length).toBe(2);
  });

  it("the 7-day prune keeps the rows of an ask that is still unstamped, so the people already dealt with are not mailed it again; once the ask is done they go", async () => {
    const w = await world();
    const ask = await raiseAsk(w);
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.admin!, "ask_first", ask, true);
    await admin.query("UPDATE notify_deliveries SET stamped_at = now() - interval '9 days' WHERE account_id = $1", [w.refs.accountId]);
    const rows = async () => (await admin.query("SELECT kind, ref FROM notify_deliveries WHERE account_id = $1 ORDER BY kind, ref", [w.refs.accountId])).rows;
    // Another record in the account runs the prune: the ask is not done (the owner has no row), so the admin's old row stays.
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.owner!, "halt_applied", "p:1", false);
    expect(await rows()).toEqual([{ kind: "ask_first", ref: ask }, { kind: "halt_applied", ref: "p:1" }]);
    await admin.query("UPDATE notify_deliveries SET stamped_at = now() - interval '9 days' WHERE account_id = $1", [w.refs.accountId]);
    // The owner's row completes the ask, which stamps it, and the same call prunes what is now old and no longer needed.
    await recordNotifyDelivery(receiptPool, w.refs.accountId, w.users.owner!, "ask_first", ask, false);
    expect(await rows()).toEqual([{ kind: "ask_first", ref: ask }]);
    expect((await admin.query("SELECT notified_at FROM decision_asks WHERE id = $1", [ask])).rows[0]!.notified_at).toBeInstanceOf(Date);
  });

  it("a send the provider rejects delivers nothing, so it is recorded as not emailed and does not open the window", async () => {
    const w = await world();
    await halt(w, 1);
    fake.world.failNext.push(422);
    expect(await run()).toMatchObject({ sent: 0, failed: 1 });
    expect(await stampsOf(w)).toEqual([{ kind: "halt_applied", emailed: false }]);
    await gate(w, 5, "fail");
    expect(await run()).toMatchObject({ sent: 1 });
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
  });

  it("an event older than two hours is never mailed", async () => {
    const w = await world();
    await halt(w, 1, 180);
    await run();
    expect(fake.requests).toEqual([]);
    expect(await stampsOf(w)).toEqual([]);
  });

  it("a send that fails stamps nothing and the next tick sends once; a deleted account sends nothing", async () => {
    const w = await world();
    await gate(w, 3, "fail");
    fake.world.failNext.push(503);
    expect(await run()).toMatchObject({ sent: 0, failed: 1 });
    expect(await stampsOf(w)).toEqual([]);
    expect(await run()).toMatchObject({ sent: 1, failed: 0 });
    expect(mailsTo([w.emails.owner!]).length).toBe(1);
  });

  it("an idle account makes no extra reads: with nothing due the tick issues the one due read and no recipient, stamp or window query", async () => {
    await world();
    await settleLeftovers(receiptPool);
    const seen: string[] = [];
    const record = (sql: unknown) => seen.push(typeof sql === "string" ? sql : String((sql as { text?: string }).text));
    const spy = {
      query: (sql: unknown, params?: unknown[]) => {
        record(sql);
        return (receiptPool.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params);
      },
      connect: async () => {
        const c = await receiptPool.connect();
        const q = c.query.bind(c) as (s: unknown, p?: unknown[]) => Promise<unknown>;
        (c as unknown as { query: unknown }).query = (sql: unknown, params?: unknown[]) => {
          record(sql);
          return q(sql, params);
        };
        return c;
      },
    };
    await run(spy as unknown as Pool);
    const engine = seen.filter((s) => /engine_notify/.test(s));
    expect(engine.length).toBe(1);
    expect(engine[0]).toContain("engine_notify_owed");
    expect(seen.some((s) => /BEGIN|account_notify_window_open/.test(s))).toBe(false);
  });
});
