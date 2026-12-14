import { describe, expect, it } from "vitest";
import { FAKE_LIMITS, FAKE_PROJECT, emptyFakeState, fakeAuthOk, handleFake, type FakeReply, type FakeState } from "../src/fake.js";
import { fakeProviderAllowed, fakeProviderInProduction } from "../src/fakeGate.js";
import { DEBIAN, OFFER, U } from "./helpers/harness.js";

/** The fake as a pure function, driven directly: every request shape the real API requires is enforced, and unknown fields are refused. */
const TOKEN = "fxtest-token-123456";
const Z = "/baremetal/v1/zones/fr-par-2";
const call = (s: FakeState, method: string, path: string, body: Record<string, unknown> = {}, token: string | null = TOKEN): FakeReply => handleFake(s, method, new URL(path, "https://api.scaleway.com"), body, token);
const okOrder = (o: Record<string, unknown> = {}) => ({ offer_id: OFFER(1), project_id: FAKE_PROJECT, name: "fx-a", install: { os_id: DEBIAN, hostname: "fx-a", ssh_key_ids: [] }, ...o });
const type = (r: FakeReply): unknown => (r.body as { type?: string } | undefined)?.type;

describe("auth and shape", () => {
  it("requires a token, and refuses one shaped like a real secret key", () => {
    expect(call(emptyFakeState(), "GET", `${Z}/offers`, {}, null).status).toBe(401);
    expect(call(emptyFakeState(), "GET", `${Z}/offers`, {}, "11111111-2222-4333-8444-555555555555").status).toBe(401);
    expect(fakeAuthOk("fxtest-x")).toBe(true);
  });
  it("refuses unknown query parameters, bad zones and ids, and wrong methods", () => {
    const s = emptyFakeState();
    expect(call(s, "GET", `${Z}/offers?bogus=1`).status).toBe(400);
    expect(call(s, "GET", `${Z}/offers?page_size=0`).status).toBe(400);
    expect(call(s, "GET", `${Z}/offers?subscription_period=weekly`).status).toBe(400);
    expect(call(s, "GET", "/baremetal/v1/zones/nowhere/offers").status).toBe(400);
    expect(call(s, "GET", `${Z}/servers/not-a-uuid`).status).toBe(400);
    expect(call(s, "PUT", `${Z}/offers`).status).toBe(405);
    expect(call(s, "GET", "/nope").status).toBe(404);
  });
  it("answers an empty list for a zone that stocks nothing", () => {
    expect(call(emptyFakeState(), "GET", "/baremetal/v1/zones/pl-waw-3/offers").body).toEqual({ offers: [], total_count: 0 });
  });
});

describe("create validation", () => {
  it("accepts a valid order", () => { expect(call(emptyFakeState(), "POST", `${Z}/servers`, okOrder()).status).toBe(200); });
  it("refuses unknown fields at the top level and inside install", () => {
    const s = emptyFakeState();
    expect(call(s, "POST", `${Z}/servers`, okOrder({ labels: {} })).status).toBe(400);
    expect(call(s, "POST", `${Z}/servers`, okOrder({ install: { os_id: DEBIAN, hostname: "a", bogus: 1 } })).status).toBe(400);
    expect(s.servers).toHaveLength(0);
  });
  it("refuses each missing or malformed required piece", () => {
    const s = emptyFakeState();
    const bad: Array<Record<string, unknown>> = [
      { offer_id: undefined }, { project_id: undefined }, { name: undefined }, { name: "has space" }, { offer_id: "x" }, { tags: "a" }, { tags: [1] }, { protected: "no" }, { description: "x".repeat(256) },
      { install: { hostname: "a" } }, { install: { os_id: DEBIAN } }, { install: { os_id: DEBIAN, hostname: "-bad-" } }, { install: { os_id: U(0xb, 99), hostname: "a" } },
      { install: { os_id: DEBIAN, hostname: "a", ssh_key_ids: [U(0xf, 5)] } }, { user_data: "not base64!" }, { user_data: "QQ==", install: undefined },
    ];
    for (const b of bad) expect(call(s, "POST", `${Z}/servers`, okOrder(b)).status, JSON.stringify(b)).toBe(400);
    expect(s.servers).toHaveLength(0);
  });
  it("refuses user_data on an OS without cloud-init, and an OS incompatible with the offer", () => {
    const s = emptyFakeState();
    expect(call(s, "POST", `${Z}/servers`, okOrder({ user_data: "QQ==", install: { os_id: U(0xb, 3), hostname: "a" } })).status).toBe(400);
    expect(call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(2), install: { os_id: U(0xb, 2), hostname: "a" } })).status).toBe(400);
  });
  it("refuses a project the key does not cover, and an offer that is not in the zone", () => {
    const s = emptyFakeState();
    expect(call(s, "POST", `${Z}/servers`, okOrder({ project_id: U(1, 9) })).status).toBe(403);
    expect(call(s, "POST", "/baremetal/v1/zones/pl-waw-3/servers", okOrder()).status).toBe(404);
  });
});

describe("stock, quota, monthly, limits and rate limit", () => {
  it("models stock: empty, disabled and the out-of-stock fault refuse a create", () => {
    const s = emptyFakeState();
    for (const n of [3, 4, 6]) { const r = call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(n) })); expect([r.status, type(r)]).toEqual([400, "out_of_stock"]); }
    expect(call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(2), install: { os_id: DEBIAN, hostname: "a" } })).status).toBe(200);
  });
  it("models a quota of zero and the server limit as 403 quota_exceeded", () => {
    const s = emptyFakeState();
    expect([call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(8) })).status, type(call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(8) })))]).toEqual([403, "quota_exceeded"]);
    for (let i = 0; i < FAKE_LIMITS.servers; i++) expect(call(s, "POST", `${Z}/servers`, okOrder({ name: `fx-${i}` })).status).toBe(200);
    expect(call(s, "POST", `${Z}/servers`, okOrder({ name: "fx-over" })).status).toBe(403);
  });
  it("REJECTS a create whose offer is monthly (a contract check that mirrors the client's guard)", () => {
    const s = emptyFakeState();
    expect(call(s, "GET", `${Z}/offers/${OFFER(5)}`).body).toMatchObject({ subscription_period: "monthly" });
    const r = call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(5) }));
    expect(r.status).toBe(400);
    expect(s.servers).toHaveLength(0);
  });
  it("models rate limiting with Retry-After", () => {
    const s = emptyFakeState();
    s.rate = { remaining: 1, retryAfter: 7 };
    expect(call(s, "GET", `${Z}/offers`).status).toBe(200);
    const r = call(s, "GET", `${Z}/offers`);
    expect([r.status, r.headers]).toEqual([429, { "retry-after": "7" }]);
  });
});

describe("status machine", () => {
  const poll = (s: FakeState, id: string) => (call(s, "GET", `${Z}/servers/${id}`).body as { status: string; install: { status: string }; ips: unknown[] });
  it("delivering/to_install, then installing, then ready/completed with addresses", () => {
    const s = emptyFakeState();
    const made = call(s, "POST", `${Z}/servers`, okOrder()).body as { id: string; status: string; install: { status: string }; ips: unknown[] };
    expect([made.status, made.install.status, made.ips.length]).toEqual(["delivering", "to_install", 0]);
    expect(poll(s, made.id)).toMatchObject({ status: "delivering", install: { status: "installing" } });
    expect(poll(s, made.id)).toMatchObject({ status: "ready", install: { status: "completed" } });
    expect(poll(s, made.id).ips).toHaveLength(2);
  });
  it("the install-failure fault ends in error", () => {
    const s = emptyFakeState();
    const id = (call(s, "POST", `${Z}/servers`, okOrder({ offer_id: OFFER(7) })).body as { id: string }).id;
    poll(s, id);
    expect(poll(s, id)).toMatchObject({ status: "error", install: { status: "error" } });
  });
  it("delete is refused while protected, and 404 after", () => {
    const s = emptyFakeState();
    const id = (call(s, "POST", `${Z}/servers`, okOrder({ protected: true })).body as { id: string }).id;
    expect(call(s, "DELETE", `${Z}/servers/${id}`).status).toBe(409);
    s.servers[0]!.protected = false;
    expect(call(s, "DELETE", `${Z}/servers/${id}`).status).toBe(200);
    expect(call(s, "GET", `${Z}/servers/${id}`).status).toBe(404);
  });
  it("power actions refuse unknown body fields and wrong states", () => {
    const s = emptyFakeState();
    const id = (call(s, "POST", `${Z}/servers`, okOrder()).body as { id: string }).id;
    expect(call(s, "POST", `${Z}/servers/${id}/stop`).status).toBe(409);
    poll(s, id); poll(s, id);
    expect(call(s, "POST", `${Z}/servers/${id}/stop`, { force: true }).status).toBe(400);
    expect(call(s, "POST", `${Z}/servers/${id}/reboot`, { boot_type: "weird" }).status).toBe(400);
    expect(call(s, "POST", `${Z}/servers/${id}/reboot`, { boot_type: "normal" }).status).toBe(200);
  });
});

describe("IAM keys and project isolation", () => {
  const key = (n: number) => ({ name: `k${n}`, public_key: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample${String(n).padStart(4, "0")}`, project_id: FAKE_PROJECT });
  it("validates fields, refuses a duplicate key, and deletes", () => {
    const s = emptyFakeState();
    expect(call(s, "POST", "/iam/v1alpha1/ssh-keys", { ...key(1), extra: 1 }).status).toBe(400);
    expect(call(s, "POST", "/iam/v1alpha1/ssh-keys", { ...key(1), public_key: "garbage" }).status).toBe(400);
    const made = call(s, "POST", "/iam/v1alpha1/ssh-keys", key(1));
    expect(made.status).toBe(200);
    expect(call(s, "POST", "/iam/v1alpha1/ssh-keys", key(1)).status).toBe(409);
    expect(call(s, "DELETE", `/iam/v1alpha1/ssh-keys/${(made.body as { id: string }).id}`).status).toBe(204);
  });
  it("a key used by a server cannot be deleted", () => {
    const s = emptyFakeState();
    const k = (call(s, "POST", "/iam/v1alpha1/ssh-keys", key(2)).body as { id: string }).id;
    call(s, "POST", `${Z}/servers`, okOrder({ install: { os_id: DEBIAN, hostname: "a", ssh_key_ids: [k] } }));
    expect(call(s, "DELETE", `/iam/v1alpha1/ssh-keys/${k}`).status).toBe(409);
  });
  it("two projects never see each other's servers", () => {
    const s = emptyFakeState();
    const other = U(1, 2);
    s.projectIds.push(other);
    call(s, "POST", `${Z}/servers`, okOrder());
    call(s, "POST", `${Z}/servers`, okOrder({ project_id: other, name: "fx-b" }));
    const names = (p: string) => (call(s, "GET", `${Z}/servers?project_id=${p}`).body as { servers: Array<{ name: string }> }).servers.map((x) => x.name);
    expect(names(FAKE_PROJECT)).toEqual(["fx-a"]);
    expect(names(other)).toEqual(["fx-b"]);
  });
  it("tag filters are exact", () => {
    const s = emptyFakeState();
    call(s, "POST", `${Z}/servers`, okOrder({ tags: ["fx-create=abc"] }));
    const n = (t: string) => (call(s, "GET", `${Z}/servers?tags=${t}`).body as { servers: unknown[] }).servers.length;
    expect([n("fx-create=abc"), n("fx-create=ab"), n("fx-create")]).toEqual([1, 0, 0]);
  });
  it("the key limit is 403 quota_exceeded", () => {
    const s = emptyFakeState();
    for (let i = 0; i < FAKE_LIMITS.sshKeys; i++) call(s, "POST", "/iam/v1alpha1/ssh-keys", key(i));
    expect(call(s, "POST", "/iam/v1alpha1/ssh-keys", key(99)).status).toBe(403);
  });
});

describe("the production gate", () => {
  it("allows the fake only when both switches say staging", () => {
    expect(fakeProviderAllowed({ FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging" })).toBe(true);
    for (const env of [{}, { FX_MACHINE_PROVIDER_FAKE: "1" }, { FX_DEPLOY_KIND: "staging" }, { FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "production" }, { FX_MACHINE_PROVIDER_FAKE: "true", FX_DEPLOY_KIND: "staging" }]) expect(fakeProviderAllowed(env)).toBe(false);
    expect(fakeProviderInProduction({ FX_MACHINE_PROVIDER_FAKE: "1" })).toBe(true);
    expect(fakeProviderInProduction({ FX_MACHINE_PROVIDER_FAKE: "1", FX_DEPLOY_KIND: "staging" })).toBe(false);
    expect(fakeProviderInProduction({})).toBe(false);
  });
});
