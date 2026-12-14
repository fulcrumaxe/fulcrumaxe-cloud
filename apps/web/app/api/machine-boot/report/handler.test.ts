import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import type { Pool } from "pg";
import type { RateLimitStore } from "@fx/api/src/ratelimit/store.js";
import { BOOT_REPORT_HEADER } from "@fx/runner-cloud";
import { captureReports } from "../../../../test/captureReports";
import { BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE, BOOT_REPORT_LIMIT_PER_IP_PER_MINUTE, handleBootReport, type BootReportDeps } from "./handler";

const SECRET = "fxbr_" + "Qw3Er5Ty7U".repeat(4);
const HASH = createHash("sha256").update(SECRET).digest("hex");

function req(body: unknown, headers: Record<string, string> = { [BOOT_REPORT_HEADER]: SECRET, "content-type": "application/json" }): NextRequest {
  return new NextRequest("https://example.test/api/machine-boot/report", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

interface Rig {
  deps: BootReportDeps;
  keys: Array<{ key: string; limit: number }>;
  queries: Array<{ sql: string; params: unknown[] }>;
}
/** A fake store (never a database) that counts per key and allows `allow` requests, and a fake pool that records what it is asked. */
function rig(opts: { allowIp?: number; allowHash?: number; poolFails?: boolean; storeFails?: boolean } = {}): Rig {
  const keys: Rig["keys"] = [];
  const counts = new Map<string, number>();
  const store: RateLimitStore = {
    checkAndIncrement: async (key, limit) => {
      if (opts.storeFails) throw new Error("store down");
      keys.push({ key, limit });
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      const cap = key.startsWith("anon:machine-boot-report-hash:") ? (opts.allowHash ?? limit) : (opts.allowIp ?? limit);
      return { allowed: n <= cap, retryAfterSeconds: 7 };
    },
  };
  const queries: Rig["queries"] = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      if (opts.poolFails) throw new Error("database down");
      return { rows: [{ machine_server_boot_report: "ok" }] };
    },
  } as unknown as Pool;
  return { deps: { store, pool: () => pool, clientIp: () => "203.0.113.9" }, keys, queries };
}

const answer = async (res: Response): Promise<{ status: number; body: string; headers: string }> => ({ status: res.status, body: await res.text(), headers: JSON.stringify([...res.headers.entries()].filter(([k]) => k !== "content-length").sort()) });

describe("POST /api/machine-boot/report (FU-471)", () => {
  it("writes a good report through the definer, with the hash and never the secret", async () => {
    const r = rig();
    const res = await handleBootReport(req({ stage: "05-claude", status: "started" }), r.deps);
    expect(await answer(res)).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(r.queries).toHaveLength(1);
    expect(r.queries[0]!.sql).toBe("SELECT machine_server_boot_report($1, $2, $3, $4)");
    expect(r.queries[0]!.params).toEqual([HASH, "05-claude", "started", null]);
    expect(JSON.stringify(r.queries)).not.toContain(SECRET);
    expect(JSON.stringify(r.keys)).not.toContain(SECRET);
  });

  it("passes a failure's class on, only when it is a failure in the fixed form", async () => {
    const r = rig();
    await handleBootReport(req({ stage: "06-runner", status: "failed", class: "stage_failed" }), r.deps);
    expect(r.queries[0]!.params).toEqual([HASH, "06-runner", "failed", "stage_failed"]);
  });

  it("takes the two stages only a Scaleway server reports (the host firewall, the microVM install) and still refuses a number it does not know", async () => {
    const r = rig();
    await handleBootReport(req({ stage: "00-host-firewall", status: "started" }), r.deps);
    await handleBootReport(req({ stage: "11-microvm", status: "failed", class: "stage_failed" }), r.deps);
    await handleBootReport(req({ stage: "12-nope", status: "started" }), r.deps);
    expect(r.queries.map((q) => q.params)).toEqual([[HASH, "00-host-firewall", "started", null], [HASH, "11-microvm", "failed", "stage_failed"]]);
  });

  it("is no oracle: every kind of report gets the same answer, byte for byte, and the database failing changes nothing", async () => {
    const good = { stage: "02-user", status: "started" };
    const cases: Array<[string, () => NextRequest, Partial<Parameters<typeof rig>[0]>]> = [
      ["a good report", () => req(good), {}],
      ["the database fails", () => req(good), { poolFails: true }],
      ["no secret header", () => req(good, { "content-type": "application/json" }), {}],
      ["a secret of the wrong form", () => req(good, { [BOOT_REPORT_HEADER]: "fxbr_short" }), {}],
      ["a secret of another prefix", () => req(good, { [BOOT_REPORT_HEADER]: "fxrp_" + "a".repeat(40) }), {}],
      ["an unknown stage", () => req({ stage: "99-nope", status: "started" }), {}],
      ["an unknown status", () => req({ stage: "02-user", status: "weird" }), {}],
      ["a class on a start", () => req({ stage: "02-user", status: "started", class: "x" }), {}],
      ["a class of the wrong form", () => req({ stage: "02-user", status: "failed", class: "Not A Class" }), {}],
      ["a well-formed class outside the closed set", () => req({ stage: "02-user", status: "failed", class: "hello" }), {}],
      ["a near miss of the one class", () => req({ stage: "02-user", status: "failed", class: "stage_failedx" }), {}],
      ["a body that is not JSON", () => req("not json"), {}],
      ["a body that is an array", () => req("[]"), {}],
      ["an empty body", () => req(""), {}],
      ["a body over the cap", () => req(JSON.stringify({ ...good, pad: "x".repeat(4000) })), {}],
    ];
    const answers: Array<{ status: number; body: string; headers: string }> = [];
    const reports = captureReports();
    for (const [, make, opts] of cases) answers.push(await answer(await handleBootReport(make(), rig(opts).deps)));
    // The one failure that is reported leaves no secret in what it reports.
    expect(reports.everything()).not.toContain(SECRET);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({ status: 200, body: '{"ok":true}' });
  });

  it("asks the database only for a report it can use: a bad secret, stage, status, class or body never reaches it", async () => {
    for (const bad of [
      req({ stage: "99-nope", status: "started" }),
      req({ stage: "02-user", status: "weird" }),
      req({ stage: "02-user", status: "started", class: "x" }),
      req({ stage: "02-user", status: "failed", class: "hello" }),
      req({ stage: "02-user", status: "failed", class: "stage_failedx" }),
      req("not json"),
      req({ stage: "02-user", status: "started" }, { [BOOT_REPORT_HEADER]: "garbage" }),
      req({ stage: "02-user", status: "started" }, {}),
    ]) {
      const r = rig();
      await handleBootReport(bad, r.deps);
      expect(r.queries).toHaveLength(0);
    }
  });

  it("limits per address and per secret hash, before the body is read, and says only 429", async () => {
    const perIp = rig({ allowIp: 0 });
    const a = await handleBootReport(req({ stage: "02-user", status: "started" }), perIp.deps);
    expect(a.status).toBe(429);
    expect(a.headers.get("retry-after")).toBe("7");
    expect(perIp.queries).toHaveLength(0);
    expect(perIp.keys).toEqual([{ key: "anon:machine-boot-report:203.0.113.9", limit: BOOT_REPORT_LIMIT_PER_IP_PER_MINUTE }]);

    const perHash = rig({ allowHash: 0 });
    const b = await handleBootReport(req({ stage: "02-user", status: "started" }), perHash.deps);
    expect(b.status).toBe(429);
    expect(perHash.queries).toHaveLength(0);
    expect(perHash.keys.map((k) => k.limit)).toEqual([BOOT_REPORT_LIMIT_PER_IP_PER_MINUTE, BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE]);
    expect(perHash.keys[1]!.key).toBe(`anon:machine-boot-report-hash:${HASH}`);
    expect(JSON.stringify(await b.json())).not.toContain(SECRET);
  });

  it("a request over the per-hash limit is refused on the Nth+1 try, and the first N go through", async () => {
    const r = rig();
    const statuses: number[] = [];
    for (let i = 0; i < BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE + 3; i += 1) statuses.push((await handleBootReport(req({ stage: "02-user", status: "started" }), r.deps)).status);
    expect(statuses.slice(0, BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(BOOT_REPORT_LIMIT_PER_HASH_PER_MINUTE)).toEqual([429, 429, 429]);
  });

  it("a malformed secret is limited by address only, and a limit-store failure fails the request (never unlimited)", async () => {
    const r = rig();
    await handleBootReport(req({ stage: "02-user", status: "started" }, { [BOOT_REPORT_HEADER]: "garbage" }), r.deps);
    expect(r.keys.map((k) => k.key)).toEqual(["anon:machine-boot-report:203.0.113.9"]);
    await expect(handleBootReport(req({ stage: "02-user", status: "started" }), rig({ storeFails: true }).deps)).rejects.toThrow("store down");
  });
});
