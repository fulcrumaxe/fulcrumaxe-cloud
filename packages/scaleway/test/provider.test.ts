import { describe, expect, it } from "vitest";
import { MachineProviderError, type MachineProvider } from "@fx/hetzner";
import { createScalewayProvider, SCALEWAY_CAPABILITIES, stateOf, type ScalewayMachineProvider } from "../src/provider.js";
import { parseServer } from "../src/parse.js";
import { DEBIAN, OFFER, PROJECT, SECRET, ZONE, thrown, useRig } from "./helpers/harness.js";

const rig = useRig();
const make = (): ScalewayMachineProvider => createScalewayProvider(rig.client(), { projectId: PROJECT, zones: ["fr-par-1", ZONE] });
const spec = (key: string, o: Record<string, unknown> = {}) => ({ name: `fx-${key}`, type: "EM-FAKE-A", location: ZONE, image: DEBIAN, labels: { "fx-managed": "1", "fx-account": "acc1" }, sshKeys: [] as string[], idempotencyKey: key, ...o });
const posts = (): number => rig.world.requests.filter((r) => r.method === "POST").length;

describe("capabilities", () => {
  it("has no snapshots or firewalls, powered-off still bills, KVM unknown", () => {
    const p: MachineProvider = make();
    expect(p.kind).toBe("scaleway_elastic_metal");
    expect((p as ScalewayMachineProvider).capabilities).toEqual({ snapshots: false, firewalls: false, stop: true, poweredOffBills: true, kvm: "unknown", userData: true, hourlyBilling: "per_started_hour" });
    expect(SCALEWAY_CAPABILITIES.snapshots).toBe(false);
  });
  it("refuses snapshot and firewall operations with a neutral error and lists them empty", async () => {
    const p = make();
    const calls: Array<() => Promise<unknown>> = [() => p.createSnapshot("x", { key: "k", description: "d" }), () => p.createFirewall({ name: "f", rules: [] }), () => p.deleteSnapshot("x"), () => p.waitForAction("x")];
    for (const f of calls) {
      const e = await thrown(Promise.resolve().then(f));
      expect(e).toBeInstanceOf(MachineProviderError);
      expect(e).toMatchObject({ code: "unavailable", extra: { providerCode: "unsupported" } });
    }
    expect(await p.listSnapshots()).toEqual([]);
    expect(await p.listFirewalls()).toEqual([]);
  });
});

describe("quote", () => {
  it("prices an hourly offer as exact decimals with the setup fee, and says availability", async () => {
    const q = await make().quote("EM-FAKE-A", ZONE);
    expect(q).toMatchObject({ type: "EM-FAKE-A", location: ZONE, currency: "EUR", hourlyNet: "0.091", hourlyGross: "0.091", monthlyNet: "65.00", available: true, setupFee: "0.00", priceBasis: "unverified" });
    expect((await make().quote("EM-FAKE-LOW", ZONE))?.available).toBe(true);
    expect((await make().quote("EM-FAKE-EMPTY", ZONE))?.available).toBe(false);
    expect((await make().quote("EM-FAKE-OFF", ZONE))?.available).toBe(false);
  });
  it("is null for an unknown, priceless or monthly offer", async () => {
    for (const t of ["EM-NOPE", "EM-FAKE-NOPRICE", "EM-FAKE-MONTHLY"]) expect(await make().quote(t, ZONE)).toBeNull();
  });
});

describe("create, get, list, delete through the MachineProvider interface", () => {
  it("creates a machine that is starting, then reads it running with addresses", async () => {
    const p: MachineProvider = make();
    const r = await p.create(spec("c1", { userData: "#cloud-config\n" }));
    expect(r).toMatchObject({ reused: false, settled: false, machine: { state: "starting", type: "EM-FAKE-A", location: ZONE, ipv4: null, labels: { "fx-managed": "1", "fx-account": "acc1", "fx-create": "c1" } } });
    expect((await p.get(r.machine.id))!.state).toBe("starting");
    const ready = (await p.get(r.machine.id))!;
    expect(ready).toMatchObject({ state: "running", ipv4: expect.stringMatching(/^203\.0\.113\./), ipv6: expect.stringContaining("2001:db8") });
  });
  it("is idempotent, and adopts exactly one; a differing server under the key is `mismatch`", async () => {
    const p = make();
    const a = await p.create(spec("c2"));
    const b = await p.create(spec("c2"));
    expect(b).toMatchObject({ reused: true, machine: { id: a.machine.id } });
    expect(posts()).toBe(1);
    expect(await thrown(p.create(spec("c2", { name: "other" })))).toMatchObject({ code: "mismatch" });
  });
  it("maps stock, quota, bad input and a lost answer to the closed codes, never passing Scaleway's words", async () => {
    const p = make();
    expect(await thrown(p.create(spec("e1", { type: "EM-FAKE-EMPTY" })))).toMatchObject({ code: "unavailable", extra: { providerCode: "out_of_stock" } });
    expect(await thrown(p.create(spec("e2", { type: "EM-FAKE-OUTOFSTOCK" })))).toMatchObject({ code: "unavailable", extra: { providerCode: "out_of_stock" } });
    expect(await thrown(p.create(spec("e3", { type: "EM-FAKE-QUOTA" })))).toMatchObject({ code: "unavailable", extra: { providerCode: "quota" } });
    expect(await thrown(p.create(spec("e4", { type: "EM-NOPE" })))).toMatchObject({ code: "invalid_input" });
    expect(await thrown(p.create(spec("e5", { type: "EM-FAKE-MONTHLY" })))).toMatchObject({ code: "invalid_input" });
    rig.world.failNext.push({ method: "POST", drop: true });
    const before = posts();
    const lost = await thrown(p.create(spec("e6")));
    expect(lost).toBeInstanceOf(MachineProviderError);
    expect(lost).toMatchObject({ code: "unavailable", extra: { providerCode: "outcome_unknown", ambiguous: true } });
    expect(lost.message).toBe("The machine provider could not do that.");
    expect(posts() - before).toBe(1);
  });
  it("a bad credential is `unauthorized`; a rate limit is `rate_limited` with retryAfter", async () => {
    rig.world.tokens.clear();
    expect(await thrown(make().get("00000000-0000-4000-000d-000000000001"))).toMatchObject({ code: "unauthorized" });
    rig.world.tokens.add(SECRET);
    rig.world.failNext.push({ status: 429, headers: { "retry-after": "90" } });
    expect(await thrown(createScalewayProvider(rig.client({ maxWaitMs: 1000 }), { projectId: PROJECT, zones: [ZONE] }).get("00000000-0000-4000-000d-000000000001"))).toMatchObject({ code: "rate_limited", extra: { retryAfter: 90 } });
  });
  it("lists by key=value selector within the project, and refuses other selector syntax", async () => {
    const p = make();
    const a = await p.create(spec("l1"));
    await p.create(spec("l2", { labels: { "fx-managed": "1", "fx-account": "acc2" } }));
    expect((await p.listByLabel("fx-managed=1,fx-account=acc1")).map((m) => m.id)).toEqual([a.machine.id]);
    expect(await p.listByLabel("fx-managed=1")).toHaveLength(2);
    expect(await thrown(p.listByLabel("fx-managed!=1"))).toMatchObject({ code: "invalid_input" });
  });
  it("deletes: true, then false; get is null after; an unknown id is false", async () => {
    const p = make();
    const a = await p.create(spec("d1"));
    expect(await p.delete(a.machine.id)).toBe(true);
    expect(await p.delete(a.machine.id)).toBe(false);
    expect(await p.get(a.machine.id)).toBeNull();
    expect(await p.delete("00000000-0000-4000-000d-000000000099")).toBe(false);
  });
  it("finds a server in another zone by asking each configured zone", async () => {
    rig.world.state.servers.push({ id: "00000000-0000-4000-000d-000000000050", project_id: PROJECT, name: "x", offer_id: "00000000-0000-4000-000a-000000000001", offer_name: "EM-FAKE-A", zone: "fr-par-1", status: "ready", tags: [], protected: false, ips: [], install: null });
    expect((await make().get("00000000-0000-4000-000d-000000000050"))).toMatchObject({ location: "fr-par-1", state: "running" });
  });
  it("powers off and on, and says nothing about billing in the type (callers do)", async () => {
    const p = make();
    const a = await p.create(spec("pw1"));
    await p.get(a.machine.id); await p.get(a.machine.id);
    expect((await p.power(a.machine.id, "stop")).state).toBe("stopped");
    expect((await p.power(a.machine.id, "start")).state).toBe("running");
    expect(await thrown(p.power("00000000-0000-4000-000d-000000000098", "stop"))).toMatchObject({ code: "not_found" });
  });
  it("settles once the install is complete", async () => {
    const p = make();
    const a = await p.create(spec("s1"));
    await p.get(a.machine.id); await p.get(a.machine.id);
    expect(await p.create(spec("s1"))).toMatchObject({ reused: true, settled: true });
  });
});

describe("hourly-only lookup", () => {
  it("picks the hourly offer when a monthly one has the same name (create and quote)", async () => {
    const p = make();
    expect((await p.quote("EM-FAKE-A", ZONE))?.hourlyNet).toBe("0.091");
    await p.create(spec("h1"));
    const post = rig.world.requests.find((r) => r.method === "POST" && r.path.endsWith("/servers"))!;
    expect(JSON.parse(post.body).offer_id).toBe(OFFER(1));
    expect(rig.world.requests.some((r) => r.path.includes(`/offers/${OFFER(10)}`))).toBe(false);
    expect(rig.world.state.servers[0]!.offer_id).toBe(OFFER(1));
  });
});

describe("power through the provider", () => {
  it("an action that is not start, stop or reboot sends zero requests", async () => {
    const p = make();
    const a = await p.create(spec("pa1"));
    const before = rig.world.requests.length;
    expect(await thrown(p.power(a.machine.id, "migrate-offer-monthly" as never))).toMatchObject({ code: "invalid_input" });
    expect(rig.world.requests.slice(before).filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("state mapping", () => {
  const base = { id: "00000000-0000-4000-000d-000000000001", name: "n", project_id: PROJECT, offer_id: "00000000-0000-4000-000a-000000000001", zone: ZONE };
  const st = (status: string, install?: string) => stateOf(parseServer({ ...base, status, ...(install ? { install: { status: install } } : {}) }));
  it("maps every server and install status", () => {
    expect(["ordered", "delivering", "starting"].map((s) => st(s))).toEqual(["starting", "starting", "starting"]);
    expect([st("ready"), st("ready", "completed"), st("ready", "installing"), st("ready", "to_install")]).toEqual(["running", "running", "starting", "starting"]);
    expect([st("ready", "error"), st("ready", "unknown")]).toEqual(["unknown", "unknown"]);
    expect([st("stopping"), st("stopped"), st("deleting")]).toEqual(["stopped", "stopped", "deleting"]);
    for (const s of ["error", "locked", "out_of_stock", "resetting", "migrating", "unknown", "from_the_future"]) expect(st(s)).toBe("unknown");
  });
});
