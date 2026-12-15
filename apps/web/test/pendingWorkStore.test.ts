import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKER_TTL_SECONDS, getPendingHooks, markWorkPending, runGatedTick, setPendingHooks, type SweepName } from "@fx/core/src/pendingWork";
import { configureErrorReporter } from "@fx/telemetry";
import { installPendingWork, runtimeCacheStore } from "../lib/pendingWorkStore";

// A pool created anywhere fails the "zero connections" test below (same pattern as app/api/cron/gate.test.ts).
const createPool = vi.hoisted(() => vi.fn(() => ({ fake: "pool" })));
vi.mock("@fx/db/src/pool", () => ({ createPool }));

/**
 * D#454 H3c: the production store, through the REAL @vercel/functions Runtime Cache client and Node's real HTTP path,
 * against a local server that speaks the cache endpoint's protocol the way the client uses it:
 *   GET  <endpoint><key>  404 = miss; 200 with `x-vercel-cache-state: fresh` + JSON body = hit; anything else, or a
 *                         stale/expired state, is read by the client as a miss (it never throws)
 *   POST <endpoint><key>  body = JSON value, `x-vercel-revalidate` = TTL seconds
 *   DELETE <endpoint><key>
 * What this cannot reproduce, and the PR says so: the real endpoint's TLS and auth, its regional replication delay,
 * and its eviction policy. Regions are modelled by switching which entry table the server answers from.
 */
type Entry = { body: string; ttlSeconds: number; storedAt: number };
const regions = new Map<string, Map<string, Entry>>();
let region = "iad1";
let mode: "ok" | "error" | "hang" = "ok";
const seen: Array<{ method: string; path: string; revalidate: string | undefined; auth: string | undefined; name: string | undefined }> = [];
let server: Server;
// The cron backstop is wall-clock slots (30 min). A tick clock taken from Date.now() can straddle a slot boundary, which
// reads as "overdue" and connects. These ticks run on a fixed clock that starts exactly on a slot boundary (1.8e12 is a
// multiple of 30 minutes); the cache server's own TTL clock stays real.
const SLOT_START = 1_800_000_000_000;

function table(): Map<string, Entry> {
  if (!regions.has(region)) regions.set(region, new Map());
  return regions.get(region)!;
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const path = req.url ?? "";
  seen.push({
    method: req.method ?? "",
    path,
    revalidate: req.headers["x-vercel-revalidate"] as string | undefined,
    auth: req.headers["x-test-auth"] as string | undefined,
    name: req.headers["x-vercel-cache-item-name"] as string | undefined,
  });
  if (req.headers["x-test-auth"] !== "secret") {
    res.writeHead(401).end();
    return;
  }
  const reply = (): void => {
    if (mode === "error") {
      res.writeHead(500).end();
      return;
    }
    if (req.method === "GET") {
      const entry = table().get(path);
      if (!entry) return void res.writeHead(404).end();
      const fresh = Date.now() < entry.storedAt + entry.ttlSeconds * 1000;
      res.writeHead(200, { "x-vercel-cache-state": fresh ? "fresh" : "expired" }).end(entry.body);
    } else if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        table().set(path, { body, ttlSeconds: Number(req.headers["x-vercel-revalidate"] ?? 0), storedAt: Date.now() });
        res.writeHead(200).end();
      });
    } else if (req.method === "DELETE") {
      table().delete(path);
      res.writeHead(200).end();
    } else {
      res.writeHead(405).end();
    }
  };
  if (mode === "hang") setTimeout(reply, 600);
  else reply();
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // The client reads these on its first use and keeps them for the life of the process.
  vi.stubEnv("RUNTIME_CACHE_ENDPOINT", `http://127.0.0.1:${port}/`);
  vi.stubEnv("RUNTIME_CACHE_HEADERS", JSON.stringify({ "x-test-auth": "secret" }));
  vi.stubEnv("RUNTIME_CACHE_TIMEOUT", "150");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  regions.clear();
  region = "iad1";
  mode = "ok";
  seen.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {}); // the client logs the failures it swallows
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  setPendingHooks(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("runtimeCacheStore through the real client", () => {
  it("round-trips a number, sends the TTL in seconds and a readable name, and hashes the key under a namespace", async () => {
    const store = runtimeCacheStore();
    await store.set("pending:api-sweep", 1_800_000_000_000, MARKER_TTL_SECONDS);
    expect(await store.get("pending:api-sweep")).toBe(1_800_000_000_000);
    const write = seen.find((s) => s.method === "POST")!;
    expect(write.revalidate).toBe(String(MARKER_TTL_SECONDS));
    expect(write.name).toBe("pending:api-sweep");
    expect(write.path).toMatch(/^\/fx-pending\$[0-9a-f]+$/);
    await store.delete("pending:api-sweep");
    expect(await store.get("pending:api-sweep")).toBeNull();
  });

  it("reads an expired entry, a 500, a refused request and a hung server as a miss, never as an error", async () => {
    const store = runtimeCacheStore();
    await store.set("k", 7, 60);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await store.get("k")).toBeNull(); // past its TTL: the server says expired
    vi.useRealTimers();

    await store.set("k", 7, 600);
    mode = "error";
    expect(await store.get("k")).toBeNull();
    await expect(store.set("k2", 1, 60)).resolves.toBeUndefined(); // a lost write, no throw
    mode = "hang";
    const started = Date.now();
    expect(await store.get("k")).toBeNull(); // cut off by the client's timeout
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("a marker written in one region is not seen by a tick in another: that tick connects on the backstop and then skips", async () => {
    setPendingHooks({ store: runtimeCacheStore() });
    const run = vi.fn(async () => ({ result: "swept", workFound: true, nextDueAt: null }));
    const tick = () => runGatedTick("api-sweep", run, () => {}, () => SLOT_START + 5 * 60_000);

    await tick(); // iad1 connects and records it
    await markWorkPending("api-sweep"); // a writer in iad1
    region = "fra1"; // the cron's tick lands in another region
    run.mockClear();
    await tick();
    expect(run).toHaveBeenCalledTimes(1); // nothing seen there, so the backstop path took it: the work is not lost
    run.mockClear();
    await tick();
    expect(run).not.toHaveBeenCalled(); // and that region now remembers it connected
  });

  it("a full tick over the real client: no marker, no connection; marker, connection", async () => {
    setPendingHooks({ store: runtimeCacheStore() });
    const run = vi.fn(async () => ({ result: "swept", workFound: true, nextDueAt: null }));
    const t0 = SLOT_START + 5 * 60_000; // inside one slot, so "no marker, same slot" can only answer none
    const tick = (at: number) => runGatedTick("run-action-sweep", run, () => {}, () => at);
    await tick(t0);
    run.mockClear();
    await tick(t0 + 60_000);
    expect(run).not.toHaveBeenCalled();
    await markWorkPending("run-action-sweep", { now: t0 + 120_000 });
    await tick(t0 + 300_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("installPendingWork: the kick wiring", () => {
  const KICK_URL = "https://x.test/api/internal/run-actions/kick";
  const SECRET = "cron-secret-for-the-wiring-test";
  afterEach(() => vi.unstubAllEnvs());

  /** Installs the hooks with the given settings, runs `fire` against them, and returns the URLs the kick sent (the sender waits KICK_DELAY_MS before it posts). */
  async function sentBy(env: Record<string, string>, fire: (kick: (name: SweepName) => void) => void): Promise<string[]> {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (u: string) => {
      urls.push(String(u));
      return new Response(null, { status: 202 });
    }) as never);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    installPendingWork();
    fire((name) => getPendingHooks()!.kick!(name));
    await vi.advanceTimersByTimeAsync(5000);
    return urls;
  }

  it("kick('proposal-verify-sweep') posts to the verify sweep route on the kick URL's origin when the URL and secret are set", async () => {
    expect(await sentBy({ RUN_ACTION_KICK_URL: KICK_URL, CRON_SECRET: SECRET }, (kick) => kick("proposal-verify-sweep"))).toEqual(["https://x.test/api/cron/proposal-verify-sweep"]);
  });

  it("kick('stage-resume-sweep') posts to the stage-resume sweep route (it was a silent no-op before)", async () => {
    expect(await sentBy({ RUN_ACTION_KICK_URL: KICK_URL, CRON_SECRET: SECRET }, (kick) => kick("stage-resume-sweep"))).toEqual(["https://x.test/api/cron/stage-resume-sweep"]);
  });

  it("kick('api-sweep') still posts only to the api sweep route, and no other sweep name posts anything", async () => {
    const env = { RUN_ACTION_KICK_URL: KICK_URL, CRON_SECRET: SECRET };
    expect(await sentBy(env, (kick) => kick("api-sweep"))).toEqual(["https://x.test/api/cron/api-sweep"]);
    vi.restoreAllMocks();
    setPendingHooks(null);
    expect(await sentBy(env, (kick) => { kick("reconcile"); kick("merge-queue-sweep"); })).toEqual([]);
  });

  it("sends nothing when the kick URL or the cron secret is missing", async () => {
    expect(await sentBy({ RUN_ACTION_KICK_URL: "", CRON_SECRET: SECRET }, (kick) => kick("proposal-verify-sweep"))).toEqual([]);
    vi.restoreAllMocks();
    setPendingHooks(null);
    expect(await sentBy({ RUN_ACTION_KICK_URL: KICK_URL, CRON_SECRET: "" }, (kick) => kick("proposal-verify-sweep"))).toEqual([]);
  });
});

describe("gate error reporting stays off the database", () => {
  afterEach(() => configureErrorReporter({ service: "app" }));

  it("a forced cache failure writes one stdout code line, records no error class and opens 0 pool connections", async () => {
    // The process-wide reporter as instrumentation.ts installs it when the app login is configured: a sink that would store a class.
    const record = vi.fn();
    configureErrorReporter({ service: "web", sink: { record } });
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });

    installPendingWork();
    const hooks = getPendingHooks()!;
    const boom = Object.assign(new Error("cache timed out"), { code: "ETIMEDOUT" });
    setPendingHooks({ ...hooks, store: { get: () => Promise.reject(boom), set: () => Promise.reject(boom), delete: () => Promise.reject(boom) } });

    const run = vi.fn(async () => ({ result: "swept", workFound: false, nextDueAt: null }));
    await runGatedTick("api-sweep", run, () => {}, Date.now);

    const reported = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "error.reported");
    expect(reported.length).toBeGreaterThan(0);
    expect(reported.find((l) => l.stage === "pending_work.read")).toMatchObject({ level: "error", service: "web", error_code: "internal_error" });
    expect(reported.find((l) => l.stage === "pending_work.tick")).toMatchObject({ level: "error", service: "web", error_code: "internal_error" }); // CRON-OBS-1: the tick write fails the same way
    expect(record).not.toHaveBeenCalled();
    expect(createPool).not.toHaveBeenCalled();
  });
});
