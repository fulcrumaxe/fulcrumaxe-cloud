import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { APP_BACKEND_TOKEN_AUDIENCE, type AppRelayAnswerRequest, type AppRelayClaimedCall } from "@fulcrumaxe/runner-protocol";
import { RELAY_DEFAULT_BODY_CAP, answerHeaders, createRelayForwarder, relayPathOk, tokenClaims } from "../src/daemon/appRelayForwarder.js";
import { unixRequest } from "../src/appRelay/unixHttp.js";

/**
 * Forge FA-15 acceptance: the forwarder serves only installs it started and only a matching token audience; Set-Cookie and hop-by-hop headers are stripped from answers; two installs on one machine cannot reach each
 * other. Real Unix sockets and real HTTP servers, one per install, in a real state directory; nothing about the transport is faked.
 */
const NOW = Date.parse("2026-12-07T12:00:00Z");
const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (install: string, over: Record<string, unknown> = {}): string => `${b64({ alg: "EdDSA", typ: "fx-app-token+jwt", kid: "k" })}.${b64({ aud: APP_BACKEND_TOKEN_AUDIENCE(install), inst: install, exp: NOW / 1000 + 100, ...over })}.c2ln`;

interface Seen { method: string; url: string; auth: string | undefined; body: string; cookie: string | undefined }
describe("the relay forwarder [real sockets]", () => {
  let state: string;
  const servers: http.Server[] = [];
  const A = randomUUID();
  const B = randomUUID();
  const seen: Record<string, Seen[]> = { [A]: [], [B]: [] };
  let reply: (id: string, req: http.IncomingMessage, res: http.ServerResponse) => void = (_id, _req, res) => void res.end("ok");

  beforeAll(async () => {
    state = mkdtempSync("/tmp/fxrelay-");
    for (const id of [A, B]) {
      const dir = path.join(state, "app-backends", id, "run");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          seen[id]!.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie });
          reply(id, req, res);
        });
      });
      await new Promise<void>((resolve) => server.listen(path.join(dir, "app.conn"), resolve));
      servers.push(server);
    }
  });
  afterAll(async () => {
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }
    rmSync(state, { recursive: true, force: true });
  });
  afterEach(() => {
    seen[A]!.length = 0;
    seen[B]!.length = 0;
    reply = (_id, _req, res) => void res.end("ok");
  });

  const forwarder = (served: Record<string, number>, extra: { routeCaps?: Record<string, number>; client?: Parameters<typeof createRelayForwarder>[0]["client"] } = {}) =>
    createRelayForwarder({
      stateDir: state,
      client: extra.client ?? { appRelayClaim: async () => ({ kind: "calls", calls: [] }), appRelayAnswer: async () => ({ kind: "recorded" }) },
      servable: () => new Map(Object.entries(served)),
      request: unixRequest,
      now: () => NOW,
      wait: async () => undefined,
      say: () => undefined,
      signal: new AbortController().signal,
      wakeCheck: async () => 1,
      ...(extra.routeCaps === undefined ? {} : { routeCaps: extra.routeCaps }),
      timing: { requestMs: 3000 },
    });
  const call = (install: string, over: Partial<AppRelayClaimedCall> = {}): AppRelayClaimedCall => ({ call_id: randomUUID(), install_id: install, generation: 3, method: "POST", path: "/api/x", body_base64: Buffer.from('{"a":1}').toString("base64"), token: tokenFor(install), ...over });
  const none = (): void => void expect([...seen[A]!, ...seen[B]!]).toEqual([]);

  it("serves an install it started: the backend gets the bearer token and the request as written, and the answer is status, type and body", async () => {
    reply = (_id, _req, res) => void (res.writeHead(201, { "content-type": "application/json" }), res.end('{"ok":true}'));
    const answer = await forwarder({ [A]: 3 }).handle(call(A));
    expect(answer).toEqual({ status: 201, content_type: "application/json", body_base64: Buffer.from('{"ok":true}').toString("base64") });
    expect(seen[A]).toEqual([{ method: "POST", url: "/api/x", auth: `Bearer ${tokenFor(A)}`, body: '{"a":1}', cookie: undefined }]);
  });

  it("strips Set-Cookie and every hop-by-hop header from the answer: only the content type has a field to travel in", async () => {
    reply = (_id, _req, res) => {
      res.setHeader("Set-Cookie", ["session=stolen; Path=/", "b=2"]);
      res.setHeader("Set-Cookie2", "x=1");
      for (const h of ["Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Upgrade", "X-Backend-Secret", "Location", "Content-Security-Policy"]) res.setHeader(h, "1");
      res.setHeader("Connection", "keep-alive, X-Backend-Secret");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("body");
    };
    const answer = await forwarder({ [A]: 3 }).handle(call(A));
    expect(Object.keys(answer).sort()).toEqual(["body_base64", "content_type", "status"]);
    expect(JSON.stringify(answer)).not.toMatch(/stolen|session=|keep-alive|X-Backend-Secret/i);
    expect(answerHeaders({ "set-cookie": ["a=b"], connection: "close", "transfer-encoding": "chunked", "content-type": "text/html" })).toEqual({ content_type: "text/html" });
    expect(answerHeaders({ "content-type": "text/html\r\nSet-Cookie: x=1" })).toEqual({});
    expect(answerHeaders({ "content-type": "x".repeat(201) })).toEqual({});
  });

  it("serves only an install it started, at the generation it runs: another install, an old generation or a stopped one is refused and no backend sees anything", async () => {
    const f = forwarder({ [A]: 3 });
    expect(await f.handle(call(B))).toEqual({ error: "backend_unavailable" });
    expect(await f.handle(call(A, { generation: 2 }))).toEqual({ error: "backend_unavailable" });
    expect(await forwarder({}).handle(call(A))).toEqual({ error: "backend_unavailable" });
    none();
  });

  it("serves only a token whose audience is this install's backend: another install's audience, another claim, an expired token and a malformed one are refused", async () => {
    const f = forwarder({ [A]: 3, [B]: 1 });
    for (const token of [tokenFor(B), tokenFor(A, { aud: "fx-app-backend:other" }), tokenFor(A, { aud: ["fx-app-backend:" + A, "x"] }), tokenFor(A, { inst: B }), tokenFor(A, { exp: NOW / 1000 - 1 }), tokenFor(A, { aud: undefined }), "not-a-token", `${b64({})}.${b64("x")}.c2ln`]) {
      expect(await f.handle(call(A, { token }))).toEqual({ error: "backend_unavailable" });
    }
    expect(tokenClaims(tokenFor(A, { aud: [APP_BACKEND_TOKEN_AUDIENCE(A)] }))?.aud).toBe(APP_BACKEND_TOKEN_AUDIENCE(A));
    none();
  });

  it("two installs on one machine cannot reach each other: each call lands on its own install's socket only, whatever else the call says", async () => {
    const f = forwarder({ [A]: 3, [B]: 3 });
    reply = (id, _req, res) => void res.end(`from ${id}`);
    const [ra, rb] = await Promise.all([f.handle(call(A, { path: "/who" })), f.handle(call(B, { path: "/who" }))]);
    expect(Buffer.from((ra as { body_base64: string }).body_base64, "base64").toString()).toBe(`from ${A}`);
    expect(Buffer.from((rb as { body_base64: string }).body_base64, "base64").toString()).toBe(`from ${B}`);
    expect(seen[A]!.map((s) => s.auth)).toEqual([`Bearer ${tokenFor(A)}`]);
    expect(seen[B]!.map((s) => s.auth)).toEqual([`Bearer ${tokenFor(B)}`]);
    // An install id that is not a UUID can name no path at all.
    expect(await f.handle(call("../../" + B, { token: tokenFor(A) }))).toEqual({ error: "backend_unavailable" });
  });

  it("never decodes a path: %2F and its kin reach the backend as written, and a dot segment, a double slash or a control character is refused", async () => {
    const f = forwarder({ [A]: 3 });
    for (const p of ["/files/a%2Fb", "/files/a%2fb%5Cc?next=%2F%2e%2e", "/a/%252e%252e/b"]) {
      await f.handle(call(A, { path: p }));
    }
    expect(seen[A]!.map((s) => s.url)).toEqual(["/files/a%2Fb", "/files/a%2fb%5Cc?next=%2F%2e%2e", "/a/%252e%252e/b"]);
    seen[A]!.length = 0;
    // Opaque: the bytes the backend receives are the bytes in the call, for every spelling that is not refused.
    seen[A]!.length = 0;
    const opaque = ["/a/%2F%2F/b", "/a/%5C/b", "/a/%00/b", "/a/%252e%252e/b", "/a%2Fb/%2e%2ex"];
    for (const p of opaque) expect(await f.handle(call(A, { path: p }))).toMatchObject({ status: 200 });
    expect(seen[A]!.map((s) => s.url)).toEqual(opaque);
    seen[A]!.length = 0;
    for (const p of ["/a/.%2e/b", "/a/%2e./b", "/a/../b", "/a/%2e%2E/b", "/./x", "//evil.test/x", "/a b", "/a\r\nHost: x", "x", "/a#frag"]) {
      expect(relayPathOk(p), p).toBe(false);
      expect(await f.handle(call(A, { path: p }))).toEqual({ error: "backend_unavailable" });
    }
    none();
  });

  it("caps a request body per route: the default is 256 KiB, a named route may be raised up to the relay's 1 MiB and no further, and a refused body is never sent", async () => {
    const big = (n: number): string => Buffer.alloc(n, 97).toString("base64");
    const f = forwarder({ [A]: 3 }, { routeCaps: { "/upload": 1024 * 1024, "/huge": 9 * 1024 * 1024 } });
    expect(await f.handle(call(A, { path: "/other", body_base64: big(RELAY_DEFAULT_BODY_CAP + 1) }))).toEqual({ status: 413 });
    none();
    expect(await f.handle(call(A, { path: "/other", body_base64: big(RELAY_DEFAULT_BODY_CAP) }))).toMatchObject({ status: 200 });
    expect(await f.handle(call(A, { path: "/upload?x=1", body_base64: big(RELAY_DEFAULT_BODY_CAP + 1) }))).toMatchObject({ status: 200 });
    expect(await f.handle(call(A, { path: "/huge", body_base64: big(1024 * 1024 + 1) }))).toEqual({ status: 413 });
    expect(seen[A]!.map((s) => s.body.length)).toEqual([RELAY_DEFAULT_BODY_CAP, RELAY_DEFAULT_BODY_CAP + 1]);
  });

  it("answers closed error words: an answer over 4 MiB, a dead socket and a status the cloud has no word for", async () => {
    const f = forwarder({ [A]: 3 });
    reply = (_id, _req, res) => void res.end(Buffer.alloc(4 * 1024 * 1024 + 1));
    expect(await f.handle(call(A))).toEqual({ error: "response_too_large" });
    reply = (_id, _req, res) => void res.end(Buffer.alloc(4 * 1024 * 1024));
    expect(await f.handle(call(A))).toMatchObject({ status: 200 });
    reply = (_id, req) => void req.socket.destroy();
    expect(await f.handle(call(A))).toEqual({ error: "backend_crashed" });
    const dead = randomUUID();
    mkdirSync(path.join(state, "app-backends", dead, "run"), { recursive: true });
    expect(await forwarder({ [dead]: 3 }).handle(call(dead))).toEqual({ error: "backend_crashed" });
    reply = (_id, _req, res) => void (res.writeHead(204), res.end());
    expect(await f.handle(call(A, { method: "GET", body_base64: null }))).toEqual({ status: 204 });
  });

  /** A loop on a fake clock: `step` runs at every wait (the loop's only way to let time pass), so the test controls the epoch, the servable set and when it stops. */
  function loop(opts: { epoch: () => number | null; served: () => Record<string, number>; step: (n: number) => void; claim: () => AppRelayClaimedCall[]; stopAfter: number }) {
    const stop = new AbortController();
    const clock = { t: NOW };
    const answers: [string, AppRelayAnswerRequest][] = [];
    const claimsAt: number[] = [];
    let waits = 0;
    const f = createRelayForwarder({
      stateDir: state,
      client: { appRelayClaim: async () => (claimsAt.push(clock.t), { kind: "calls" as const, calls: opts.claim() }), appRelayAnswer: async (id, a) => (answers.push([id, a]), { kind: "recorded" as const }) },
      servable: () => new Map(Object.entries(opts.served())),
      request: unixRequest,
      now: () => clock.t,
      wait: async (ms) => {
        waits += 1;
        clock.t += ms;
        opts.step(waits);
        if (waits >= opts.stopAfter) stop.abort();
        await new Promise((r) => setTimeout(r, 1));
      },
      say: () => undefined,
      signal: stop.signal,
      wakeCheck: async () => opts.epoch(),
      timing: { requestMs: 3000, checkMs: 500 },
    });
    return { f, claimsAt, answers };
  }

  it("the loop claims nothing while no install is running, answers each claimed call once, drains until a claim comes back empty, and stops with its signal", async () => {
    let running = false;
    const batches: AppRelayClaimedCall[][] = [[call(A), call(B)], [call(A)], []];
    const r = loop({ epoch: () => 1, served: () => (running ? { [A]: 3 } : {}), claim: () => batches.shift() ?? [], stopAfter: 8, step: (n) => { if (n === 1) running = true; } });
    await r.f.run();
    // Three claims in a row (the install started, then it drained), then nothing more inside the minute.
    expect(r.claimsAt).toHaveLength(3);
    // B is not served here (only A is running), so its call is refused, not delivered.
    expect(r.answers.map(([, a]) => a.status ?? a.error).sort()).toEqual([200, 200, "backend_unavailable"].sort());
    expect(seen[B]).toEqual([]);
  });

  it("an idle loop makes no claim between wake changes: only the first, then one safety claim a minute", async () => {
    // 100 checks of 500 ms = 50 s with a steady epoch: one claim (the start) and no more.
    const quiet = loop({ epoch: () => 7, served: () => ({ [A]: 3 }), claim: () => [], stopAfter: 100, step: () => undefined });
    await quiet.f.run();
    expect(quiet.claimsAt).toHaveLength(1);
    // Four minutes of the same: the safety claim comes round once a minute and no oftener.
    const long = loop({ epoch: () => 7, served: () => ({ [A]: 3 }), claim: () => [], stopAfter: 500, step: () => undefined });
    await long.f.run();
    expect(long.claimsAt.map((t) => Math.round((t - NOW) / 1000))).toEqual([0, 60, 120, 180, 240]);
  });

  it("a wake (the epoch moving) triggers a claim at once, and a runner whose wake path has not answered claims every few seconds", async () => {
    let epoch: number | null = 7;
    const woke = loop({ epoch: () => epoch, served: () => ({ [A]: 3 }), claim: () => [], stopAfter: 20, step: (n) => { if (n === 10) epoch = 8; } });
    await woke.f.run();
    expect(woke.claimsAt).toHaveLength(2);
    expect(Math.round((woke.claimsAt[1]! - NOW) / 500)).toBe(10);
    epoch = null;
    const none = loop({ epoch: () => epoch, served: () => ({ [A]: 3 }), claim: () => [], stopAfter: 600, step: () => undefined });
    await none.f.run();
    // No wake answer: every 5 s for the first 2 minutes, then one a minute.
    const seconds = none.claimsAt.map((t) => Math.round((t - NOW) / 1000));
    expect(seconds.slice(0, 24)).toEqual(Array.from({ length: 24 }, (_, i) => i * 5));
    expect(seconds.slice(24)).toEqual([175, 235, 295]);
  });

  it("a named cap below the default does not lower it: a body the default allows still goes through", async () => {
    const f = forwarder({ [A]: 3 }, { routeCaps: { "/small": 1024 } });
    expect(await f.handle(call(A, { path: "/small", body_base64: Buffer.alloc(RELAY_DEFAULT_BODY_CAP, 97).toString("base64") }))).toMatchObject({ status: 200 });
    expect(await f.handle(call(A, { path: "/small", body_base64: Buffer.alloc(RELAY_DEFAULT_BODY_CAP + 1, 97).toString("base64") }))).toEqual({ status: 413 });
  });
});
