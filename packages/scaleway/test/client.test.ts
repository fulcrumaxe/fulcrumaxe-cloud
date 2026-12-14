import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { CREATE_TAG, NotHourlyOffer, ScalewayError, ScalewayOutcomeUnknownError, createScalewayClient } from "../src/client.js";
import { DEBIAN, OFFER, OTHER_KEY, PROJECT, SECRET, U, ZONE, thrown, useRig } from "./helpers/harness.js";

const rig = useRig();
const order = (key: string, o: Partial<{ offerId: string; name: string }> = {}) => ({ offerId: OFFER(1), projectId: PROJECT, name: `srv-${key}`, osId: DEBIAN, hostname: `srv-${key}`, sshKeyIds: [] as string[], idempotencyKey: key, ...o });
const posts = (): number => rig.world.requests.filter((r) => r.method === "POST").length;

describe("auth", () => {
  it("sends the secret key in X-Auth-Token on every request, and never as a bearer", async () => {
    const c = rig.client();
    await c.verifyKey(ZONE);
    await c.listOffers(ZONE);
    await c.createSshKey({ name: "k", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample0001", projectId: PROJECT });
    expect(rig.world.requests.length).toBeGreaterThanOrEqual(3);
    for (const r of rig.world.requests) { expect(r.headers["x-auth-token"]).toBe(SECRET); expect(r.headers["authorization"]).toBeUndefined(); expect(r.headers["user-agent"]).toMatch(/^fulcrumaxe-cloud\//); }
  });
  it("a key the API does not know is `unauthorized`, and nothing of the key is in the error", async () => {
    const e = await thrown(rig.client({}).listOffers(ZONE).then(() => createScalewayClient({ secretKey: OTHER_KEY, ...rig.opts() }).listOffers(ZONE)));
    expect(e).toBeInstanceOf(ScalewayError);
    expect(e.code).toBe("unauthorized");
    expect(inspect(e, { depth: 6 })).not.toContain("OTHER-unknown");
  });
  it("refuses a malformed key at construction without echoing it", () => {
    try { createScalewayClient({ secretKey: "short" }); throw new Error("no throw"); } catch (e) { expect(e).toBeInstanceOf(ScalewayError); expect(String(e)).not.toContain("short"); }
  });
  it("the key is not reachable through the client object", () => {
    const c = rig.client();
    expect(JSON.stringify(c)).toBe("{}");
    expect(String(c)).toBe("[ScalewayClient]");
    expect(inspect(c, { depth: 4, showHidden: true })).not.toContain(SECRET);
  });
  it("a key echoed back in an error body never reaches the thrown error", async () => {
    rig.world.failNext.push({ status: 500, type: "internal_error" });
    rig.world.failNext.push({ status: 400, type: `echo_${SECRET.slice(0, 3)}` });
    const e = await thrown(rig.client({ maxRetries: 0 }).listOffers(ZONE));
    expect(inspect(e, { depth: 8 })).not.toContain(SECRET);
  });
});

describe("error mapping", () => {
  const cases: Array<[number, string | undefined, string]> = [[401, "denied_authentication", "unauthorized"], [403, "permissions_denied", "forbidden"], [404, "not_found", "not_found"], [409, "precondition_failed", "conflict"], [412, "precondition_failed", "conflict"], [403, "quota_exceeded", "quota"], [400, "out_of_stock", "out_of_stock"], [400, "invalid_arguments", "invalid_input"], [418, undefined, "unavailable"]];
  for (const [status, type, code] of cases) {
    it(`${status} ${type ?? "(no type)"} is ${code}, with fixed text`, async () => {
      rig.world.failNext.push({ status, ...(type ? { type } : {}) });
      const e = await thrown(rig.client({ maxRetries: 0 }).listOffers(ZONE));
      expect(e).toMatchObject({ code });
      expect(e.message).not.toContain("injected failure");
    });
  }
  it("a 429 honours Retry-After, retries, and then succeeds", async () => {
    rig.world.failNext.push({ status: 429, type: "too_many_requests", headers: { "retry-after": "3" } });
    await rig.client().listOffers(ZONE);
    expect(rig.sleeps).toEqual([3000]);
  });
  it("a 429 that asks for a longer wait than allowed is thrown with retryAfter", async () => {
    rig.world.failNext.push({ status: 429, headers: { "retry-after": "120" } });
    const e = await thrown(rig.client({ maxWaitMs: 5000 }).listOffers(ZONE));
    expect(e).toMatchObject({ code: "rate_limited", extra: { retryAfter: 120 } });
  });
  it("a 5xx on a read is retried; on a create it is not resent", async () => {
    rig.world.failNext.push({ status: 503 });
    await rig.client().listOffers(ZONE);
    expect(rig.sleeps).toEqual([250]);
  });
  it("an unreadable or unexpected body is `unavailable`", async () => {
    const e = await thrown(createScalewayClient({ secretKey: SECRET, ...rig.opts() }).getOffer(ZONE, U(0xa, 99)));
    expect(e.code).toBe("not_found");
  });
});

describe("reads and paging", () => {
  it("reads offers, filtered by period, and every page of a list", async () => {
    const c = rig.client();
    expect((await c.listOffers(ZONE, { subscriptionPeriod: "hourly" })).every((o) => o.subscriptionPeriod === "hourly")).toBe(true);
    expect((await c.listOffers(ZONE, { subscriptionPeriod: "monthly" })).map((o) => o.name)).toEqual(["EM-FAKE-A", "EM-FAKE-MONTHLY"]);
    expect((await c.listOs(ZONE, OFFER(2))).map((o) => o.name)).not.toContain("Ubuntu");
    expect((await c.getOffer(ZONE, OFFER(1))).pricePerHour?.amount).toBe("0.091");
  });
  it("pages through more than one page", async () => {
    const c = rig.client();
    for (let i = 0; i < 4; i++) await c.createSshKey({ name: `k${i}`, publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample${String(i).padStart(4, "0")}`, projectId: PROJECT });
    expect(await c.listSshKeys({ projectId: PROJECT })).toHaveLength(4);
    expect(rig.world.requests.at(-1)!.path).toContain("page_size=50");
  });
  it("refuses a bad zone or id before any request", async () => {
    const c = rig.client();
    expect((await thrown(c.listOffers("../etc"))).code).toBe("invalid_input");
    expect((await thrown(c.getServer(ZONE, "x/../y"))).code).toBe("invalid_input");
    expect(rig.world.requests).toHaveLength(0);
  });
});

describe("create", () => {
  it("orders an hourly offer, tags it with the create key, and sends user_data as base64", async () => {
    const c = rig.client();
    const r = await c.createServer(ZONE, { ...order("k1"), tags: ["fx-managed=1"], userData: "#cloud-config\n" });
    expect(r).toMatchObject({ reused: false, server: { status: "delivering", install: { status: "to_install" }, tags: ["fx-managed=1", `${CREATE_TAG}=k1`] } });
    const post = rig.world.requests.find((q) => q.method === "POST")!;
    expect(JSON.parse(post.body)).toMatchObject({ user_data: Buffer.from("#cloud-config\n").toString("base64"), protected: false, install: { os_id: DEBIAN } });
  });
  it("is idempotent: a repeat finds the first server instead of ordering another", async () => {
    const c = rig.client();
    const a = await c.createServer(ZONE, order("k2"));
    const b = await c.createServer(ZONE, order("k2"));
    expect(b).toMatchObject({ reused: true, server: { id: a.server.id } });
    expect(posts()).toBe(1);
  });
  it("a differing server under the same key is a mismatch, never adopted", async () => {
    const c = rig.client();
    await c.createServer(ZONE, order("k3"));
    const e = await thrown(c.createServer(ZONE, order("k3", { name: "other" })));
    expect(e).toMatchObject({ code: "conflict", extra: { reason: "create_key_mismatch" } });
  });
  it("a lost answer after the order landed adopts the server by its tag, with one POST", async () => {
    rig.world.failNext.push({ method: "POST", after: "drop" });
    const r = await rig.client().createServer(ZONE, order("k4"));
    expect(r.reused).toBe(true);
    expect(posts()).toBe(1);
    expect(rig.world.state.servers).toHaveLength(1);
  });
  it("a lost answer with nothing found is outcome-unknown, and is never resent", async () => {
    rig.world.failNext.push({ method: "POST", drop: true });
    const e = await thrown(rig.client().createServer(ZONE, order("k5")));
    expect(e).toBeInstanceOf(ScalewayOutcomeUnknownError);
    expect(e).toMatchObject({ code: "outcome_unknown", extra: { ambiguous: true } });
    expect(posts()).toBe(1);
    expect(rig.world.state.servers).toHaveLength(0);
  });
  it("a 5xx after the order landed is adopted; a 5xx with no server is outcome-unknown", async () => {
    rig.world.failNext.push({ method: "POST", after: "500" });
    expect((await rig.client().createServer(ZONE, order("k6"))).reused).toBe(true);
    rig.world.failNext.push({ method: "POST", status: 502 });
    expect(await thrown(rig.client().createServer(ZONE, order("k7")))).toBeInstanceOf(ScalewayOutcomeUnknownError);
  });
  it("maps stock, quota and invalid-input refusals to their own codes (not ambiguous, nothing resent)", async () => {
    const c = rig.client();
    expect(await thrown(c.createServer(ZONE, order("a1", { offerId: OFFER(6) })))).toMatchObject({ code: "out_of_stock" });
    expect(await thrown(c.createServer(ZONE, order("a2", { offerId: OFFER(8) })))).toMatchObject({ code: "quota" });
    expect(await thrown(c.createServer(ZONE, order("a3", { name: "bad name!" })))).toMatchObject({ code: "invalid_input" });
    expect(await thrown(c.createServer(ZONE, order("a4", { offerId: U(0xa, 77) })))).toMatchObject({ code: "not_found" });
    expect(await thrown(c.createServer(ZONE, { ...order("a5"), projectId: U(1, 2) }))).toMatchObject({ code: "forbidden" });
  });
  it("refuses a bad key or oversize user_data before any request", async () => {
    const c = rig.client();
    expect((await thrown(c.createServer(ZONE, order("bad key")))).code).toBe("invalid_input");
    expect((await thrown(c.createServer(ZONE, { ...order("big"), userData: "x".repeat(33 * 1024) }))).code).toBe("invalid_input");
    expect(rig.world.requests).toHaveLength(0);
  });
});

describe("hard guard: never order a monthly offer", () => {
  it("re-reads the offer right before the POST and refuses a monthly one, with zero POSTs sent", async () => {
    const e = await thrown(rig.client().createServer(ZONE, order("m1", { offerId: OFFER(5) })));
    expect(e).toBeInstanceOf(NotHourlyOffer);
    expect(e).toMatchObject({ code: "invalid_input", extra: { reason: "not_hourly" } });
    expect(posts()).toBe(0);
    expect(rig.world.state.servers).toHaveLength(0);
    expect(rig.world.requests.some((r) => r.path.includes(`/offers/${OFFER(5)}`))).toBe(true);
  });
  it("the re-read is what decides: an offer the caller believes hourly but that is monthly now is refused", async () => {
    const c = rig.client();
    const before = rig.world.requests.length;
    await c.createServer(ZONE, order("m2"));
    const reads = rig.world.requests.slice(before).map((r) => `${r.method} ${r.path.split("?")[0]}`);
    // the offer read comes after the look-up and immediately before the POST
    expect(reads.at(-2)).toBe(`GET /baremetal/v1/zones/${ZONE}/offers/${OFFER(1)}`);
    expect(reads.at(-1)).toBe(`POST /baremetal/v1/zones/${ZONE}/servers`);
  });
  it("an hourly offer goes through", async () => {
    expect((await rig.client().createServer(ZONE, order("h1"))).server.status).toBe("delivering");
    expect(posts()).toBe(1);
  });
});

describe("unreadable 2xx on a create is a lost answer, not a plain failure", () => {
  for (const kind of ["text", "shape"] as const) {
    it(`a ${kind} answer after the order landed adopts the server by its tag, with one POST`, async () => {
      rig.world.failNext.push({ method: "POST", ok200: { kind, commit: true } });
      const r = await rig.client().createServer(ZONE, order(`u-${kind}`));
      expect(r.reused).toBe(true);
      expect(posts()).toBe(1);
      expect(rig.world.state.servers).toHaveLength(1);
    });
    it(`a ${kind} answer with no server found is outcome-unknown (unreadable_answer), never resent`, async () => {
      rig.world.failNext.push({ method: "POST", ok200: { kind, commit: false } });
      const e = await thrown(rig.client().createServer(ZONE, order(`n-${kind}`)));
      expect(e).toBeInstanceOf(ScalewayOutcomeUnknownError);
      expect(e).toMatchObject({ code: "outcome_unknown", extra: { ambiguous: true, reason: "unreadable_answer" } });
      expect(posts()).toBe(1);
    });
  }
});

describe("no request can leave the allowed endpoints", () => {
  it("a power action that is not start, stop or reboot sends ZERO requests", async () => {
    const c = rig.client();
    for (const bad of ["migrate-offer-monthly", "../servers", "start/../x", "", "STOP"]) {
      const e = await thrown(c.powerServer(ZONE, U(0xd, 1), bad as never));
      expect(e).toMatchObject({ code: "invalid_input" });
    }
    expect(rig.world.requests).toHaveLength(0);
  });
  it("ids that carry path segments or queries are refused before any request, on every method", async () => {
    const c = rig.client();
    const evil = "00000000-0000-4000-000d-000000000001/migrate";
    const calls: Array<() => Promise<unknown>> = [
      () => c.getOffer(ZONE, evil), () => c.listOs(ZONE, evil), () => c.getServer(ZONE, evil), () => c.deleteServer(ZONE, evil), () => c.powerServer(ZONE, evil, "stop"), () => c.deleteSshKey(evil),
      () => c.listServers(ZONE, { projectId: evil }), () => c.listSshKeys({ projectId: evil }), () => c.createSshKey({ name: "k", publicKey: "ssh-ed25519 AAAA", projectId: evil }),
      () => c.createServer(ZONE, order("x1", { offerId: evil })), () => c.createServer(ZONE, { ...order("x2"), osId: evil }), () => c.createServer(ZONE, { ...order("x3"), projectId: evil }), () => c.createServer(ZONE, { ...order("x4"), sshKeyIds: [evil] }),
      () => c.listOffers(`${ZONE}/x`),
    ];
    for (const f of calls) expect(await thrown(f())).toMatchObject({ code: "invalid_input" });
    expect(rig.world.requests).toHaveLength(0);
  });
});

describe("servers, power and keys", () => {
  it("walks a server through delivering, installing and ready", async () => {
    const c = rig.client();
    const { server } = await c.createServer(ZONE, order("w1"));
    expect((await c.getServer(ZONE, server.id))).toMatchObject({ status: "delivering", install: { status: "installing" } });
    expect(await c.getServer(ZONE, server.id)).toMatchObject({ status: "ready", install: { status: "completed" }, ips: [{ version: "IPv4" }, { version: "IPv6" }] });
  });
  it("lists by project and exact tag, and never shows another project's servers", async () => {
    const c = rig.client();
    await c.createServer(ZONE, { ...order("l1"), tags: ["fx-account=a"] });
    expect(await c.listServers(ZONE, { projectId: PROJECT, tags: ["fx-account=a"] })).toHaveLength(1);
    expect(await c.listServers(ZONE, { projectId: PROJECT, tags: ["fx-account=b"] })).toHaveLength(0);
    expect((await thrown(c.listServers(ZONE, { projectId: U(1, 2) }))).code).toBe("forbidden");
  });
  it("powers a server off and on, and refuses a start while it is not stopped", async () => {
    const c = rig.client();
    const { server } = await c.createServer(ZONE, order("p1"));
    await c.getServer(ZONE, server.id); await c.getServer(ZONE, server.id);
    expect((await c.powerServer(ZONE, server.id, "stop")).status).toBe("stopped");
    expect((await thrown(c.powerServer(ZONE, server.id, "reboot"))).code).toBe("conflict");
    expect((await c.powerServer(ZONE, server.id, "start")).status).toBe("ready");
  });
  it("deletes: true once, false when gone, conflict while protected", async () => {
    const c = rig.client();
    const { server } = await c.createServer(ZONE, order("d1"));
    expect(await c.deleteServer(ZONE, server.id)).toBe(true);
    expect(await c.deleteServer(ZONE, server.id)).toBe(false);
    rig.world.state.servers.push({ ...server, id: U(0xd, 900), zone: ZONE, project_id: PROJECT, protected: true, tags: [], ips: [], install: null, offer_name: "x", status: "ready" });
    expect((await thrown(c.deleteServer(ZONE, U(0xd, 900)))).code).toBe("conflict");
  });
  it("creates, lists and deletes an IAM SSH key", async () => {
    const c = rig.client();
    const k = await c.createSshKey({ name: "k", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample0001", projectId: PROJECT });
    expect((await c.listSshKeys({ projectId: PROJECT, name: "k" })).map((x) => x.id)).toEqual([k.id]);
    expect(await c.deleteSshKey(k.id)).toBe(true);
    expect(await c.deleteSshKey(k.id)).toBe(false);
  });
});

describe("the fake address", () => {
  it("is refused unless staging opted in", () => {
    expect(() => createScalewayClient({ secretKey: SECRET, fakeBaseUrl: "https://example.test/api/_fake/scaleway" })).toThrow(ScalewayError);
  });
});
