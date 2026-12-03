import { randomUUID } from "node:crypto";
import pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The page and its change form call into Next's request context; the tests stand in for the two bits they use.
const nav = vi.hoisted(() => ({ redirects: [] as string[], incoming: new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    nav.redirects.push(to);
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/headers", () => ({ headers: async () => nav.incoming }));

import { POST as accountPOST } from "../app/api/surfaces/account/route";
import { POST as environmentPOST } from "../app/api/surfaces/environment/route";
import SurfacesPage from "../app/surfaces/page";
import { SurfacesView } from "../app/surfaces/SurfacesView";
import { opsPool } from "../lib/db";
import { STAFF_ID_HEADER, STAFF_SID_HEADER } from "../lib/headers";
import { lookupAccount, parseChange, readSurfacesPage } from "../lib/surfaces";
import { req, useOpsEnv } from "./support/env";

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe("the Surfaces page and its two change routes, against a real database", () => {
  let restore: () => void;
  let admin: pg.Pool;
  const staffIds: string[] = [];
  const accountIds: string[] = [];

  beforeAll(() => {
    restore = useOpsEnv();
    admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  });
  afterAll(async () => {
    await admin.query("DELETE FROM account_surfaces WHERE account_id = ANY($1::uuid[])", [accountIds]);
    await admin.query("DELETE FROM surface_settings WHERE changed_by_staff = ANY($1::uuid[])", [staffIds]);
    await admin.query("DELETE FROM accounts WHERE id = ANY($1::uuid[])", [accountIds]);
    await admin.query("DELETE FROM staff_audit_log WHERE staff_id = ANY($1::uuid[])", [staffIds]);
    await admin.query("DELETE FROM platform_staff WHERE id = ANY($1::uuid[])", [staffIds]);
    await admin.end();
    await opsPool().end();
    restore();
  });
  beforeEach(() => {
    nav.redirects.length = 0;
    nav.incoming = new Headers();
  });

  const newStaff = async (name = "Test Person", active = true) => {
    const id = randomUUID();
    await admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, $3, $4)", [id, `${id}@example.test`, name, active]);
    staffIds.push(id);
    return id;
  };
  const newAccount = async () => {
    const id = randomUUID();
    await admin.query("INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)", [id, `cus_test_${id}`]);
    accountIds.push(id);
    return id;
  };
  /** The headers middleware would have set from a verified session. */
  const asStaff = (staffId: string): Record<string, string> => ({ [STAFF_ID_HEADER]: staffId, [STAFF_SID_HEADER]: randomUUID() });

  const envRow = async (key: string) => (await admin.query("SELECT state, reason, changed_by_staff FROM surface_settings WHERE surface_key = $1", [key])).rows[0];
  const acctRow = async (acct: string, key: string) => (await admin.query("SELECT state, reason FROM account_surfaces WHERE account_id = $1 AND surface_key = $2", [acct, key])).rows[0];
  const auditActions = async (staff: string) => (await admin.query("SELECT action FROM staff_audit_log WHERE staff_id = $1 ORDER BY action", [staff])).rows.map((r) => r.action as string);

  describe("staff only", () => {
    it("both routes refuse a request with no staff member (401) and write nothing", async () => {
      const acct = await newAccount();
      const env = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "memory", action: "set", state: "on", reason: "x" } }));
      expect(env.status).toBe(401);
      expect(await json(env)).toEqual({ error: "unauthenticated" });
      const one = await accountPOST(req("/api/surfaces/account", { json: { accountId: acct, surfaceKey: "memory", action: "set", state: "on", reason: "x" } }));
      expect(one.status).toBe(401);
      expect(await envRow("memory")).toBeUndefined();
      expect(await acctRow(acct, "memory")).toBeUndefined();
    });

    it("a deactivated staff member is refused on the next request, and a made-up staff id is too", async () => {
      const gone = await newStaff("Gone", false);
      for (const staffId of [gone, randomUUID()]) {
        const res = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "memory", action: "set", state: "on", reason: "x" }, headers: asStaff(staffId) }));
        expect(res.status).toBe(401);
      }
      expect(await envRow("memory")).toBeUndefined();
    });

    it("the staff check comes before the body check: a signed-out caller with a bad body still gets 401, not 400", async () => {
      const res = await environmentPOST(req("/api/surfaces/environment", { json: { nonsense: true } }));
      expect(res.status).toBe(401);
    });

    it("the page sends a visitor with no session to sign-in and reads nothing", async () => {
      await expect(SurfacesPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("redirect:/login");
      expect(nav.redirects).toEqual(["/login"]);
    });

    it("the page, for a signed-in staff member, shows the surfaces by name", async () => {
      const staff = await newStaff();
      nav.incoming = new Headers(asStaff(staff));
      const html = renderToStaticMarkup(await SurfacesPage({ searchParams: Promise.resolve({}) }));
      expect(html).toContain("Surfaces");
      expect(html).toContain("Hosted pipeline");
      expect(html).not.toContain("hosted_plans");
      expect(html).not.toContain("undefined");
      expect(html).not.toContain("null");
    });
  });

  describe("a reason is required for every change", () => {
    const bodies: Array<[string, Record<string, unknown>]> = [
      ["missing", {}],
      ["empty", { reason: "" }],
      ["blank", { reason: "   " }],
      ["not text", { reason: 7 }],
    ];

    it("is refused (400 reason_required) for set and clear, at both levels, and nothing is written", async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      for (const [label, extra] of bodies) {
        for (const action of ["set", "clear"]) {
          const base = { surfaceKey: "memory", action, ...(action === "set" ? { state: "on" } : {}), ...extra };
          const env = await environmentPOST(req("/api/surfaces/environment", { json: base, headers: asStaff(staff) }));
          expect([label, action, env.status, await json(env)]).toEqual([label, action, 400, { error: "reason_required" }]);
          const one = await accountPOST(req("/api/surfaces/account", { json: { ...base, accountId: acct }, headers: asStaff(staff) }));
          expect([label, action, one.status, await json(one)]).toEqual([label, action, 400, { error: "reason_required" }]);
        }
      }
      expect(await envRow("memory")).toBeUndefined();
      expect(await acctRow(acct, "memory")).toBeUndefined();
      expect(await auditActions(staff)).toEqual([]);
    });

    it("a reason longer than 1000 characters is refused (400 reason_too_long)", async () => {
      const staff = await newStaff();
      const res = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "memory", action: "set", state: "on", reason: "x".repeat(1001) }, headers: asStaff(staff) }));
      expect([res.status, await json(res)]).toEqual([400, { error: "reason_too_long" }]);
    });
  });

  describe("the engine workspace cannot be changed", () => {
    it("is refused (400 engine_always_on) at both levels, for off, on and clear", async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      for (const change of [{ action: "set", state: "off" }, { action: "set", state: "on" }, { action: "clear" }]) {
        const env = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "engine", reason: "try", ...change }, headers: asStaff(staff) }));
        expect([change, env.status, await json(env)]).toEqual([change, 400, { error: "engine_always_on" }]);
        const one = await accountPOST(req("/api/surfaces/account", { json: { surfaceKey: "engine", reason: "try", accountId: acct, ...change }, headers: asStaff(staff) }));
        expect([change, one.status, await json(one)]).toEqual([change, 400, { error: "engine_always_on" }]);
      }
      expect(await envRow("engine")).toBeUndefined();
      expect(await acctRow(acct, "engine")).toBeUndefined();
    });

    it("the page offers no form for it", () => {
      const html = renderToStaticMarkup(SurfacesView({ data: { environment: [], audit: [] }, account: { kind: "none" } }));
      expect(html).toContain("Engine workspace");
      expect(html).toContain("Always on");
      expect(html).not.toContain("Reason for changing Engine workspace");
      expect(html).toContain("Reason for changing Memory");
    });
  });

  describe("environment settings", () => {
    it("sets and clears one, with the reason and the staff member recorded, and a second clear changes nothing", async () => {
      const staff = await newStaff("Pat Setter");
      const set = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "pipeline", action: "set", state: "on", reason: "  opening the pipeline for the pilot  " }, headers: asStaff(staff) }));
      expect([set.status, await json(set)]).toEqual([200, { ok: true, changed: true, state: "on" }]);
      expect(await envRow("pipeline")).toEqual({ state: "on", reason: "opening the pipeline for the pilot", changed_by_staff: staff });

      const page = await readSurfacesPage(opsPool(), staff);
      expect(page.environment.filter((r) => r.surfaceKey === "pipeline")).toEqual([expect.objectContaining({ state: "on", reason: "opening the pipeline for the pilot", changedByName: "Pat Setter" })]);

      const off = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "pipeline", action: "set", state: "off", reason: "closing it again" }, headers: asStaff(staff) }));
      expect((await json(off)).state).toBe("off");
      const clear = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "pipeline", action: "clear", reason: "back to the default" }, headers: asStaff(staff) }));
      expect([clear.status, await json(clear)]).toEqual([200, { ok: true, changed: true }]);
      expect(await envRow("pipeline")).toBeUndefined();
      const again = await environmentPOST(req("/api/surfaces/environment", { json: { surfaceKey: "pipeline", action: "clear", reason: "nothing to clear" }, headers: asStaff(staff) }));
      expect([again.status, await json(again)]).toEqual([200, { ok: true, changed: false }]);
      expect(await auditActions(staff)).toEqual(["surface.environment_cleared", "surface.environment_set", "surface.environment_set"]);
    });

    it("refuses an unknown surface, a bad state and a bad action with fixed codes", async () => {
      const staff = await newStaff();
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ surfaceKey: "nope", action: "set", state: "on", reason: "r" }, "unknown_surface"],
        [{ action: "set", state: "on", reason: "r" }, "unknown_surface"],
        [{ surfaceKey: "memory", action: "set", state: "maybe", reason: "r" }, "bad_state"],
        [{ surfaceKey: "memory", action: "set", reason: "r" }, "bad_state"],
        [{ surfaceKey: "memory", action: "delete", reason: "r" }, "bad_action"],
      ];
      for (const [body, error] of cases) {
        const res = await environmentPOST(req("/api/surfaces/environment", { json: body, headers: asStaff(staff) }));
        expect([body, res.status, await json(res)]).toEqual([body, 400, { error }]);
      }
      expect(await auditActions(staff)).toEqual([]);
    });
  });

  describe("per-account overrides", () => {
    it("sets, shows and clears an override, and the account's own audit trail shows that a platform change was made", async () => {
      const staff = await newStaff("Pat Overrider");
      const acct = await newAccount();
      const other = await newAccount();
      const set = await accountPOST(req("/api/surfaces/account", { json: { accountId: acct, surfaceKey: "memory", action: "set", state: "on", reason: "beta customer" }, headers: asStaff(staff) }));
      expect([set.status, await json(set)]).toEqual([200, { ok: true, changed: true, state: "on" }]);
      expect(await acctRow(acct, "memory")).toEqual({ state: "on", reason: "beta customer" });
      expect(await acctRow(other, "memory")).toBeUndefined();

      const found = await lookupAccount(opsPool(), staff, acct);
      expect(found).toEqual({ accountId: acct, overrides: [expect.objectContaining({ surfaceKey: "memory", state: "on", reason: "beta customer", changedByName: "Pat Overrider" })] });
      expect((await admin.query("SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'surface.account_set'", [acct])).rowCount).toBe(1);

      const clear = await accountPOST(req("/api/surfaces/account", { json: { accountId: acct, surfaceKey: "memory", action: "clear", reason: "beta over" }, headers: asStaff(staff) }));
      expect([clear.status, await json(clear)]).toEqual([200, { ok: true, changed: true }]);
      expect(await acctRow(acct, "memory")).toBeUndefined();
      expect(await lookupAccount(opsPool(), staff, acct)).toEqual({ accountId: acct, overrides: [] });
    });

    it("an id that names no account is refused (404) before anything is written; a malformed id is a 400", async () => {
      const staff = await newStaff();
      const ghost = randomUUID();
      for (const action of ["set", "clear"]) {
        const res = await accountPOST(req("/api/surfaces/account", { json: { accountId: ghost, surfaceKey: "memory", action, state: "on", reason: "r" }, headers: asStaff(staff) }));
        expect([action, res.status, await json(res)]).toEqual([action, 404, { error: "unknown_account" }]);
      }
      for (const accountId of ["not-an-id", "", undefined, 5, "00000000-0000-0000-0000-00000000000g"]) {
        const res = await accountPOST(req("/api/surfaces/account", { json: { accountId, surfaceKey: "memory", action: "set", state: "on", reason: "r" }, headers: asStaff(staff) }));
        expect([accountId, res.status, await json(res)]).toEqual([accountId, 400, { error: "bad_account" }]);
      }
      expect(await lookupAccount(opsPool(), staff, ghost)).toBeNull();
      expect(await auditActions(staff)).toEqual([]);
    });

    it("the page, given an account id, shows the account's overrides, and says so for an unknown or malformed id", async () => {
      const staff = await newStaff();
      const acct = await newAccount();
      nav.incoming = new Headers(asStaff(staff));
      const fresh = renderToStaticMarkup(await SurfacesPage({ searchParams: Promise.resolve({ account: acct }) }));
      expect(fresh).toContain(acct);
      expect(fresh).toContain("has no overrides yet");
      expect(fresh).toContain("Reason for changing Memory");
      expect(renderToStaticMarkup(await SurfacesPage({ searchParams: Promise.resolve({ account: randomUUID() }) }))).toContain("No account has that id.");
      expect(renderToStaticMarkup(await SurfacesPage({ searchParams: Promise.resolve({ account: "<b>nope</b>" }) }))).toContain("That is not an account id.");
    });
  });

  describe("every piece of text is escaped", () => {
    const hostile = `<script>alert("x")</script>`;
    it("reasons, staff names, an account id typed into the box and an unrecognised surface key come out as text", () => {
      const row = { surfaceKey: "memory", state: "on", reason: hostile, changedAt: "2026-12-03T14:05:00.000Z", changedByName: hostile };
      const html = renderToStaticMarkup(
        SurfacesView({
          data: {
            environment: [row],
            audit: [{ id: "a1", createdAt: "2026-12-03T14:05:00.000Z", action: hostile, accountId: null, reason: hostile, staffName: hostile, surfaceKey: hostile, state: "on", previous: hostile }],
          },
          account: { kind: "invalid", typed: hostile },
        }),
      );
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");
      expect(html).toContain("2026-12-03 14:05 UTC");
    });
  });

  describe("parseChange", () => {
    it("accepts a good body and trims the reason", () => {
      expect(parseChange("environment", { surfaceKey: "memory", action: "set", state: "off", reason: " why " })).toEqual({
        ok: true,
        change: { scope: "environment", surfaceKey: "memory", action: "set", state: "off", reason: "why" },
      });
      expect(parseChange("environment", null)).toEqual({ ok: false, status: 400, error: "bad_request" });
    });
  });
});
