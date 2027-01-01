import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { readVerifyRefusals, signVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { handleApiRequest } from "../src/handler.js";
import type { RouteEntry } from "../src/registry.js";
import { ROUTES } from "../src/routes/index.js";
import { handleEventsRequest } from "../src/sse/stream.js";
import { VERIFY_ROUTE_FILE_CLASSES, isWithheldBillingRead, verifyClassOfOperation } from "../src/verifyClasses.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/**
 * D#6 P3b: every allowed GET, called for real with a verification session whose user is an owner, leaves the account's rows as
 * they were: product data, the audit log and stored credentials. Outbound requests are refused, and no GitHub or provider
 * setting is present, so this proves what the reads do to the database, not what they do with a live outside service.
 */
const PAGES = ["GET /privacy", "GET /publisher-terms", "GET /site-kit", "GET /terms"];
/** The only tables with an account column that an allowed read may write: its own stream lease, and request counters. */
const COUNTERS = /rate_limit|^stream_leases$|^error_/;
const web = (path: string): URL => new URL(`../../../apps/web/${path}`, import.meta.url);

/** Every column that could hold an address, an email or a phone number, found in the migrated schema by type or name. */
const ADDRESS_COLUMNS = `SELECT c.table_name || '.' || c.column_name AS col FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
  WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
    AND (c.udt_name IN ('inet', 'cidr', '_inet', '_cidr', 'macaddr') OR c.column_name ~* '(^|_)(ip|ips|ipv4|ipv6|inet|addr|address|addresses|email|emails|phone)(_|$)')
  ORDER BY 1`;
/** A value planted in each of them: none may appear in anything a verification run reads. */
const PLANTED: Record<string, string> = {
  "invitations.email": "invited-person@planted.example",
  "machine_park_jobs.new_server_ipv4": "198.51.100.61",
  "managed_servers.public_ipv4": "198.51.100.7",
  "platform_staff.email": "staff-person@planted.example",
  "runner_device_codes.source_ip": "203.0.113.91",
  "runner_device_codes.start_ip_hash": "ab".repeat(32),
  "runner_link_facts.linked_from_ip": "203.0.113.77",
  "runner_provisioning_tokens.first_ip": "203.0.113.55",
  "users.email": "the-owner@planted.example",
};
/** The columns found that hold nothing to plant, each with why. */
const NOT_PLANTED: Record<string, string> = {
  "managed_servers.address_retry_at": "a time",
  "managed_servers.address_failures": "a count of failed certificate asks (an integer)",
  "managed_servers.address_failed_at": "a time",
  "managed_servers.address_failure": "one of two fixed words (a CHECK)",
  "managed_servers.address_order_times": "times",
  "managed_servers.ipv4_hourly_gross": "a price",
  "managed_servers.ipv4_monthly_gross": "a price",
  "partner_branding.support_email": "a partner's published support address, served to signed-out visitors",
};
/** Where the person's own session reads each planted value. It shows the plant is real; the others have no read a session may make. */
const OWNER_SEES: Record<string, string[]> = {
  "managed_servers.public_ipv4": ["getHetznerServer", "listHetznerServers"],
  "runner_link_facts.linked_from_ip": ["GET /api/runners"],
  "runner_provisioning_tokens.first_ip": ["GET /api/runners"],
  "users.email": ["GET /api/shell/session"],
};

describe("D#6 P3b: the allowed reads change nothing", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  let token: string;
  let account: { accountId: string; userId: string; repoId: string; runId: string; workItemId: string; serverId: string };
  const saved = { ...process.env };

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    const { accountId, userId } = await seedAccountWithMember(admin, { role: "owner" });
    const login = `reader-${userId.slice(0, 8)}`;
    await admin.query(`UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1`, [userId, login, Math.floor(Math.random() * 1e9)]);
    const one = async (sql: string, values: unknown[]): Promise<string> => (await admin.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;
    const repoId = await one(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'w')`, [accountId, Math.floor(Math.random() * 1e9)]);
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    const runId = await one(`INSERT INTO agent_runs (account_id, role, runtime, status, dispatch_repo_id) VALUES ($1, 'deploy-verifier', 'production', 'running', $2)`, [accountId, repoId]);
    const workItemId = await one(`INSERT INTO work_items (account_id, repo_id, kind, gh_number, state, provenance) VALUES ($1, $2, 'issue', 1, 'open', 'internal')`, [accountId, repoId]);
    await one(`INSERT INTO audit_log (account_id, actor, action) VALUES ($1, 'seed', 'seed')`, [accountId]);
    await one(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $2, $3, $2, 1, 'abcd', $4)`, [accountId, randomBytes(32), randomBytes(12), userId]);
    await one(`INSERT INTO model_connections (account_id, provider, key_ciphertext, key_nonce, wrapped_dek, kek_version, key_fingerprint) VALUES ($1, 'anthropic', $2, $3, $2, 1, 'f')`, [accountId, randomBytes(32), randomBytes(12)]);
    await admin.query(`UPDATE users SET email = $2 WHERE id = $1`, [userId, PLANTED["users.email"]]);
    // A machine made from a provisioning token and linked by a person, on a rented server that was parked, and the other places an address is kept.
    const credentialId = (await admin.query<{ id: string }>(`SELECT id FROM machine_provider_credentials WHERE account_id = $1`, [accountId])).rows[0]!.id;
    const runner = await insertRunner(admin, accountId, userId);
    const tokenId = await one(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at, runner_id, used_at, first_ip) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour', $4, now(), $5)`, [accountId, userId, randomBytes(32).toString("hex"), runner, PLANTED["runner_provisioning_tokens.first_ip"]]);
    await admin.query(`INSERT INTO runner_link_facts (runner_id, account_id, linked_at, linked_from_ip) VALUES ($1, $2, now(), $3)`, [runner, accountId, PLANTED["runner_link_facts.linked_from_ip"]]);
    const serverId = await one(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, public_ipv4, runner_id) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'ready', $5, $6)`, [accountId, credentialId, tokenId, userId, PLANTED["managed_servers.public_ipv4"], runner]);
    await one(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by, new_server_ipv4, new_provider_server_id) VALUES ($1, $2, 'unpark', 'creating', 'ready', $3, $4, '123456789')`, [accountId, serverId, userId, PLANTED["machine_park_jobs.new_server_ipv4"]]);
    await one(`INSERT INTO invitations (account_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, 'member', $3, $4, now() + interval '1 day')`, [accountId, PLANTED["invitations.email"], randomBytes(32).toString("hex"), userId]);
    await one(`INSERT INTO platform_staff (email, display_name) VALUES ($1, 'staff')`, [PLANTED["platform_staff.email"]]);
    await one(`INSERT INTO runner_device_codes (account_id, device_code_hash, user_code_hash, jkt, public_key_jwk, facts, status, approved_by, approved_at, expires_at, source_ip, start_ip_hash) VALUES ($1, $2, $3, $4, '{}', '{"os":"linux","arch":"x64","kvm":true}', 'approved', $5, now(), now() + interval '5 minutes', $6, $7)`,
      [accountId, randomBytes(32).toString("hex"), randomBytes(32).toString("hex"), randomBytes(32).toString("base64url"), userId, PLANTED["runner_device_codes.source_ip"], PLANTED["runner_device_codes.start_ip_hash"]]);
    account = { accountId, userId, repoId, runId, workItemId, serverId };
    Object.assign(process.env, {
      FX_DEPLOY_KIND: "staging",
      FX_DEPLOY_ENV: "staging",
      FX_SESSION_SECRET: randomBytes(32).toString("hex"),
      FX_CURSOR_KEY_V1: randomBytes(32).toString("base64"),
      FX_SIGNIN_ALLOWLIST: login,
      FX_OPERATOR_ACCOUNT_IDS: accountId,
      FX_VERIFY_SESSION_REPO_IDS: repoId,
      FX_VERIFY_SESSION_USER_ID: userId,
      // The web app's own pools, for the route files.
      DATABASE_URL_APP_USER: process.env.API_DATABASE_URL_APP_USER,
      DATABASE_URL_PLATFORM_OPS: process.env.API_DATABASE_URL_PLATFORM_OPS,
    });
    token = (await signVerifySession({ pool, platformOpsPool }, account))!.token;
    vi.stubGlobal("fetch", async () => {
      throw new Error("no outbound requests in this test");
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    process.env = saved;
    admin.release();
    await adminPool.end();
    await pool.end();
    await platformOpsPool.end();
  });

  /** A digest of the account's rows in every table that has an account column, and of the account and its user. */
  async function snapshot(): Promise<Record<string, string>> {
    const tables = (await admin.query<{ t: string }>(`SELECT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name) WHERE c.table_schema = 'public' AND c.column_name = 'account_id' AND x.table_type = 'BASE TABLE' ORDER BY 1`)).rows.map((r) => r.t).filter((t) => !COUNTERS.test(t));
    const out: Record<string, string> = {};
    for (const [table, column, id] of [...tables.map((t) => [t, "account_id", account.accountId]), ["accounts", "id", account.accountId], ["users", "id", account.userId]] as [string, string, string][]) {
      out[table] = (await admin.query<{ d: string }>(`SELECT count(*) || ':' || md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d FROM "${table}" x WHERE x.${column} = $1`, [id])).rows[0]!.d;
    }
    return out;
  }

  /** A seeded id where the path names one, else an id nothing has. */
  function fill(path: string): string {
    return path.replace(/([^/]*)\/(\{[^}]+\}|\[[^\]]+\]+)/g, (_m, before: string) => {
      const id = before === "repos" ? account.repoId : before === "runs" ? account.runId : before === "work-items" ? account.workItemId : before === "machine-servers" ? account.serverId : randomUUID();
      return `${before}/${id}`;
    });
  }

  /** A digest-free walk of every read open to a verification run, made with `session`: each answer's status and everything it said. */
  async function walk(session: string): Promise<{ statuses: Map<string, number>; said: Map<string, string>; withoutHandler: string[] }> {
    const statuses = new Map<string, number>();
    const said = new Map<string, string>();
    const headers = (): Headers => new Headers({ cookie: `${SESSION_COOKIE_NAME}=${session}` });
    const settle = async (name: string, res: Response): Promise<void> => {
      statuses.set(name, res.status);
      if (session === token) expect(res.headers.get("set-cookie"), name).toBeNull();
      // A stream stays open: close it rather than read it to the end.
      const body = res.headers.get("content-type")?.startsWith("text/event-stream") ? (await res.body?.cancel(), "") : await res.text();
      said.set(name, `${said.get(name) ?? ""}${JSON.stringify([...res.headers])}${body}`);
    };

    const operations = ROUTES.filter((r: RouteEntry) => verifyClassOfOperation(r) === "allow_read");
    for (const route of operations) {
      const url = `http://localhost${fill(route.path)}`;
      const request = new Request(url, { headers: headers() });
      const res = /events$/.test(route.path)
        ? await handleEventsRequest(request, route.path.includes("{id}") ? { kind: "run", runId: account.runId } : { kind: "account" }, { pool, platformOpsPool })
        : await handleApiRequest(request, pool, platformOpsPool);
      await settle(route.operationId, res);
    }

    const files = [...VERIFY_ROUTE_FILE_CLASSES].filter(([key, cls]) => key.startsWith("GET ") && cls === "allow_read").map(([key]) => key);
    const withoutHandler: string[] = [];
    for (const key of files) {
      const path = key.slice(4);
      const file = web(`app${path === "/" ? "" : path}/route.ts`);
      if (!existsSync(file)) {
        withoutHandler.push(key);
        continue;
      }
      const module = (await import(/* @vite-ignore */ file.pathname)) as { GET: (req: Request, ctx: unknown) => Promise<Response> };
      const url = `http://localhost${fill(path)}`;
      // The shell route is reached through a rewrite that names the path asked for, one per read behind it.
      for (const shell of path === "/api/shell/session" ? ["/api/profile", "/api/entitlements/me", "/api/preferences"] : [null]) {
        const request = Object.assign(new Request(url, { headers: headers() }), { nextUrl: new URL(url) });
        if (shell !== null) request.headers.set("x-fx-shell-path", shell);
        const id = /\/([0-9a-f-]{36})(\/|$)/.exec(url)?.[1] ?? randomUUID();
        const res = await (async () => module.GET(request, { params: Promise.resolve({ id, path: ["x"] }) }))().catch((err: unknown) => new Response(`threw ${String(err)}`, { status: 599 }));
        await settle(key, res);
      }
    }
    return { statuses, said, withoutHandler };
  }

  /** Which planted columns showed up, and in which answers. */
  const planted = (said: Map<string, string>): Record<string, string[]> =>
    Object.fromEntries(Object.entries(PLANTED).map(([column, value]) => [column, [...said].filter(([, text]) => text.includes(value)).map(([name]) => name).sort()] as const).filter(([, names]) => names.length > 0));

  it("plants a value in every address-bearing column the schema has", async () => {
    const found = (await admin.query<{ col: string }>(ADDRESS_COLUMNS)).rows.map((r) => r.col);
    // A new column fails here: plant it above, or say why it holds no one's address.
    expect(found).toEqual([...Object.keys(PLANTED), ...Object.keys(NOT_PLANTED)].sort());
  });

  it("every allowed /api/v1 read and route file GET", async () => {
    const before = await snapshot();
    expect(before.audit_log!.startsWith("1:") && before.machine_provider_credentials!.startsWith("1:")).toBe(true);
    const { statuses, said, withoutHandler } = await walk(token);
    expect([...said].filter(([, text]) => text.includes(token)).map(([name]) => name)).toEqual([]);
    expect(planted(said)).toEqual({});
    expect(withoutHandler.sort()).toEqual(PAGES);

    expect(await snapshot()).toEqual(before);
    expect(await readVerifyRefusals(pool, account)).toEqual([]);
    // Nothing was turned away for the session itself, and enough answered in full that the digests mean something.
    const turnedAway = [...statuses].filter(([name, status]) => status === 401 || (status === 403 && name !== "GET /usercontent/[[...path]]"));
    expect(turnedAway).toEqual([]);
    expect([...statuses.values()].filter((s) => s === 200).length).toBeGreaterThan(40);
  }, 180_000);

  const webGet = async (path: string, session: string, extra: Record<string, string> = {}): Promise<Response> => {
    const file = web(`app${path}/route.ts`);
    const module = (await import(/* @vite-ignore */ file.pathname)) as { GET: (req: Request, ctx: unknown) => Promise<Response> };
    const url = `http://localhost${path}`;
    return module.GET(Object.assign(new Request(url, { headers: { cookie: `${SESSION_COOKIE_NAME}=${session}`, ...extra } }), { nextUrl: new URL(url) }), {});
  };
  const api = (path: string, session: string): Promise<Response> => handleApiRequest(new Request(`http://localhost${path}`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` } }), pool, platformOpsPool);

  it("the person's own session does read them, so the empty answer above means they were left out", async () => {
    const { said } = await walk(await signSession({ userId: account.userId, accountId: account.accountId }));
    expect(planted(said)).toEqual(OWNER_SEES);
  }, 180_000);

  it("a run that uses up the repo picker's budget leaves the person's own next read unaffected", async () => {
    const seen: number[] = [];
    for (let i = 0; i < 12 && seen.at(-1) !== 429; i++) seen.push((await webGet("/api/runners/repos/picker", token)).status);
    expect(seen.at(-1)).toBe(429);
    const own = await signSession({ userId: account.userId, accountId: account.accountId });
    expect((await webGet("/api/runners/repos/picker", own)).status).not.toBe(429);
  });

  it("refuses billing and spend reads, and records each as withheld rather than as a refused click", async () => {
    const paths = ["/api/v1/account", "/api/v1/usage", "/api/v1/budgets", "/api/v1/billing/engine", "/api/v1/billing/machines", `/api/v1/sites/${randomUUID()}/billing`, "/api/v1/account/autostart-envelope", "/api/v1/account/envelope-margin", "/api/v1/run-limits", "/api/v1/stats"];
    for (const path of paths) expect((await api(path, token)).status, path).toBe(403);
    const plans = await webGet("/api/shell/session", token, { "x-fx-shell-path": "/api/plans" });
    expect([plans.status, (await plans.text()) === ""]).toEqual([401, true]);
    const refusals = await readVerifyRefusals(pool, account);
    expect(refusals.map((r) => r.route)).toContain("/api/plans");
    expect(refusals.length).toBe(paths.length + 1);
    expect(refusals.filter((r) => !isWithheldBillingRead(r))).toEqual([]);
  });
});
