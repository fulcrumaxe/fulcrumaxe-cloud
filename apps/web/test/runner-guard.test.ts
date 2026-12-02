import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { jwkThumbprint, signRequest, type Ed25519Jwk } from "@fulcrumaxe/runner-protocol";
import { runnerHello, type RunnerCloudDeps } from "@fx/runner-cloud";
import type { RateLimitStore } from "@fx/api/src/ratelimit/store.js";
import { LOCAL_PREFILTER_MAX_KEYS, RUNNER_LIMIT_PER_IP_PER_MINUTE, handleRunnerRequest, localPrefilter, useRunnerGuardStore } from "../lib/runnerRoutes";

const ORIGIN = "https://runner.example.test";
const RUNNER_API = path.join(__dirname, "..", "app", "api", "runner");

/** The counter of `rate_limit_check`: it counts the call, then allows while the count is within the limit. */
function fakeStore(): RateLimitStore & { keys: string[] } {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    checkAndIncrement: async (key, limit) => {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { allowed: n <= limit, retryAfterSeconds: 41 };
    },
  };
}

/** A well-formed signed request from a key nobody registered: the kind a flood of unauthenticated requests is made of. */
function unknownKeyRequest(ip: string): NextRequest {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as Ed25519Jwk;
  const url = `${ORIGIN}/api/runner/hello`;
  const body = Buffer.from("{}");
  const headers = signRequest({ method: "POST", url, body, privateKey, keyid: jwkThumbprint(jwk), nonce: "n".repeat(22), created: Math.floor(Date.now() / 1000) });
  return new NextRequest(url, { method: "POST", headers: { ...headers, "content-type": "application/json", "x-real-ip": ip }, body });
}

describe("every runner route is limited per client address before the key lookup (PH-4.2 F3)", () => {
  afterAll(() => useRunnerGuardStore(undefined));

  /** Deps whose pool counts the signature lookups (`runner_lookup_by_jkt`) and finds no runner. */
  function lookupCounter(): { deps: () => RunnerCloudDeps; lookups: () => number } {
    let lookups = 0;
    const deps = { appUserPool: { query: async (sql: string) => { if (sql.includes("runner_lookup_by_jkt")) lookups++; return { rows: [], rowCount: 0 }; } } as never, origin: ORIGIN, failRunnerLeases: null } as RunnerCloudDeps;
    return { deps: () => deps, lookups: () => lookups };
  }

  it("a flood of requests with unknown keys costs at most the per-address limit in lookups, then is 429 with Retry-After and never reaches the handler", async () => {
    const store = fakeStore();
    useRunnerGuardStore(() => store);
    const { deps, lookups } = lookupCounter();
    let reached = 0;
    const run = async (d: RunnerCloudDeps, req: Parameters<typeof runnerHello>[1]) => {
      reached++;
      return runnerHello(d, req);
    };
    for (let i = 0; i < RUNNER_LIMIT_PER_IP_PER_MINUTE; i++) expect((await handleRunnerRequest(unknownKeyRequest("203.0.113.5"), run, deps)).status, `request ${i + 1}`).toBe(401);
    expect(lookups()).toBe(RUNNER_LIMIT_PER_IP_PER_MINUTE);
    const storeCalls = store.keys.length;
    for (let i = 0; i < 25; i++) {
      const res = await handleRunnerRequest(unknownKeyRequest("203.0.113.5"), run, deps);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(await res.json()).toMatchObject({ error: { code: "rate_limited" } });
    }
    expect(store.keys.length).toBe(storeCalls); // over the cap, the in-process window answers: no database write
    expect(lookups()).toBe(RUNNER_LIMIT_PER_IP_PER_MINUTE); // not one more lookup
    expect(reached).toBe(RUNNER_LIMIT_PER_IP_PER_MINUTE);
    // another address has its own budget, and the bucket is the shared runner-api one
    expect((await handleRunnerRequest(unknownKeyRequest("203.0.113.6"), run, deps)).status).toBe(401);
    expect(new Set(store.keys)).toEqual(new Set(["anon:runner-api:203.0.113.5", "anon:runner-api:203.0.113.6"]));
  });

  it("the limit is generous: well above the ~350 requests a minute that a runner with ten jobs makes", () => {
    expect(RUNNER_LIMIT_PER_IP_PER_MINUTE).toBeGreaterThanOrEqual(1000);
  });

  it("fails closed when the limiter is down: an error, never an unlimited lookup", async () => {
    useRunnerGuardStore(() => ({ checkAndIncrement: () => Promise.reject(new Error("db down")) }));
    const { deps, lookups } = lookupCounter();
    const res = await handleRunnerRequest(unknownKeyRequest("203.0.113.7"), runnerHello, deps);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
    expect(lookups()).toBe(0);
  });

  it("every route handler under api/runner goes through handleRunnerRequest, and one that passes its own guard builds it with perIpLimit (only wake, which reads no database, is outside)", () => {
    const handlers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === "handler.ts") handlers.push(full);
      }
    };
    walk(RUNNER_API);
    expect(handlers.length).toBeGreaterThan(30);
    for (const file of handlers) {
      const text = readFileSync(file, "utf8");
      const name = path.relative(RUNNER_API, file).split(path.sep).join("/");
      if (name === "wake/handler.ts") continue;
      expect(text, name).toMatch(/handleRunnerRequest\(/);
      // a handler that names a guard (the fourth argument) must build it with the shared per-address limiter
      if (/handleRunnerRequest\([^)]*,\s*undefined,\s*[a-zA-Z]/.test(text) && !/CARRY_CHUNK_BODY_BYTES\s*\)/.test(text)) expect(text, name).toMatch(/perIpLimit\(/);
    }
  });
});

describe("the key rotation route is gone (PH-4.2 F1)", () => {
  it("has no route or handler file, so Next answers 404 to POST /api/runner/rotate", () => {
    expect(existsSync(path.join(RUNNER_API, "rotate", "route.ts"))).toBe(false);
    expect(existsSync(path.join(RUNNER_API, "rotate", "handler.ts"))).toBe(false);
    expect(readFileSync(path.join(RUNNER_API, "..", "ROUTES.allowlist"), "utf8")).not.toMatch(/runner\/rotate/);
  });
});

describe("the in-process pre-filter in front of the database guard", () => {
  const req = (ip: string) => new NextRequest(`${ORIGIN}/api/runner/hello`, { method: "POST", headers: { "x-real-ip": ip }, body: "{}" });

  it("answers over-cap requests itself with no store call, and opens a new window after 60 seconds", async () => {
    let clock = 1_000_000;
    const inner = vi.fn(async () => null);
    const guard = localPrefilter("runner-api", 3, inner, { now: () => clock });
    for (let i = 0; i < 3; i++) expect(await guard(req("198.51.100.1")), `request ${i + 1}`).toBeNull();
    expect(inner).toHaveBeenCalledTimes(3);
    const over = await guard(req("198.51.100.1"));
    expect(over).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
    expect(Number(over!.headers!["retry-after"])).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 10; i++) expect((await guard(req("198.51.100.1")))!.status).toBe(429);
    expect(inner).toHaveBeenCalledTimes(3); // zero store calls once over the cap
    expect(await guard(req("198.51.100.2"))).toBeNull(); // another address has its own window
    clock += 60_000;
    expect(await guard(req("198.51.100.1"))).toBeNull();
  });

  it("when the map is full a new address is not remembered and falls through to the database guard, which can still refuse it", async () => {
    const inner = vi.fn(async () => ({ status: 429, body: { error: { code: "rate_limited" } } }));
    const guard = localPrefilter("runner-api", 1, inner, { maxKeys: 2, now: () => 5 });
    await guard(req("198.51.100.1"));
    await guard(req("198.51.100.2"));
    inner.mockClear();
    for (let i = 0; i < 5; i++) expect(await guard(req("198.51.100.3"))).toMatchObject({ status: 429 });
    expect(inner).toHaveBeenCalledTimes(5); // every request of the unremembered address reached the database guard
    expect(LOCAL_PREFILTER_MAX_KEYS).toBeGreaterThanOrEqual(50_000);
  });
});

describe("the allow-all guard store is for tests only", () => {
  it("no product source file imports it or calls useRunnerGuardStore", () => {
    const root = path.join(__dirname, "..");
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === ".next") continue;
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !full.includes(`${path.sep}test${path.sep}`)) {
          if (/allowRunnerGuard|useRunnerGuardStore/.test(readFileSync(full, "utf8")) && !full.endsWith(path.join("lib", "runnerRoutes.ts"))) hits.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
