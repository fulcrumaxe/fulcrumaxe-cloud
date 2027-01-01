import { describe, expect, it } from "vitest";
import { answersFromOutside, certificateRoom, makeTunnel, netName, orderCertificate, removeTunnel, renewCertificate, zoneState, TunnelError } from "../src/machines/tunnel.js";
import { tunnelSettings } from "../src/machines/workspaces.js";
import { fakeCloudflare } from "./helpers/fakeCloudflare.js";

const CONFIG = { domain: "ws.example.test", accountId: "acc1", apiToken: "invented-token", certificateLimit: 90 };
const SERVER = "7b9c2f10-0000-4000-8000-000000000001";
const HOME = { accountId: CONFIG.accountId, zoneId: "z1" };
const N = netName(SERVER);
const HOSTS = [`${N}.ws.example.test`, `files.${N}.ws.example.test`, `preview.${N}.ws.example.test`];
const left = (cf: ReturnType<typeof fakeCloudflare>) => [cf.tunnels.size, cf.records.size, cf.packs.size];
const NAMED = { ...HOME, hosts: HOSTS };
/** A server as a create leaves it: names made, then the certificate ordered. */
const whole = async (cf: ReturnType<typeof fakeCloudflare>) => {
  await makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
  await orderCertificate(CONFIG, SERVER, NAMED, cf.fetchImpl);
};

describe("the public address of a server", () => {
  it("makes one tunnel, three proxied records to it and a closed last route, hands out only the run token, and orders the certificate apart", async () => {
    const cf = fakeCloudflare(CONFIG);
    const made = await makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    expect(cf.packs.size).toBe(0);
    await orderCertificate(CONFIG, SERVER, NAMED, cf.fetchImpl);
    expect(N).toMatch(/^w[0-9a-f]{20}$/);
    expect(made.names).toEqual({ app: HOSTS[0], files: HOSTS[1], preview: HOSTS[2] });
    const [id, tunnel] = [...cf.tunnels][0]!;
    expect(made.runToken).toBe(cf.runToken(id));
    expect([...cf.records.values()].map((r) => [r.name, r.content, r.proxied])).toEqual(HOSTS.map((h) => [h, `${id}.cfargotunnel.com`, true]));
    expect([...cf.packs.values()].map((p) => p.hosts)).toEqual([["ws.example.test", HOSTS[0], `*.${HOSTS[0]}`]]);
    expect(tunnel.ingress).toEqual([
      { hostname: made.names.app, service: "http://127.0.0.1:4300" },
      { hostname: made.names.files, service: "http://127.0.0.1:4301" },
      { hostname: made.names.preview, service: "http://127.0.0.1:4303" },
      { service: "http_status:404" },
    ]);
  });

  it("removes records, certificate, connections and tunnel, leaves other certificates, and can be run again", async () => {
    const cf = fakeCloudflare(CONFIG);
    // More than a page of other people's packs, so the one to remove is on the second page.
    for (let i = 0; i < 51; i++) cf.packs.set(`o${i}`, { id: `o${i}`, status: "active", hosts: ["ws.example.test", `other${i}.ws.example.test`] });
    await whole(cf);
    for (const t of cf.tunnels.values()) t.connected = true;
    await removeTunnel(CONFIG, SERVER, NAMED, cf.fetchImpl);
    await removeTunnel(CONFIG, SERVER, NAMED, cf.fetchImpl);
    expect(left(cf)).toEqual([0, 0, 51]);
  });

  it("goes by the names it was given, so names of an older form are removed", async () => {
    const cf = fakeCloudflare(CONFIG);
    const old = [`${N}.ws.example.test`, `${N}-files.ws.example.test`, `${N}-editor.ws.example.test`];
    old.forEach((name, i) => cf.records.set(`x${i}`, { id: `x${i}`, name, content: "t9.cfargotunnel.com", proxied: true }));
    await removeTunnel(CONFIG, SERVER, { ...HOME, hosts: old }, cf.fetchImpl);
    expect(cf.records.size).toBe(0);
  });

  it("is a failure while the certificate stays after its removal was asked for", async () => {
    const cf = fakeCloudflare(CONFIG);
    await whole(cf);
    cf.state.stuck = true;
    await expect(removeTunnel(CONFIG, SERVER, NAMED, cf.fetchImpl)).rejects.toThrow("tunnel_failed");
    cf.state.stuck = false;
    await removeTunnel(CONFIG, SERVER, NAMED, cf.fetchImpl);
    expect(left(cf)).toEqual([0, 0, 0]);
  });

  it("has room for one more certificate below the set limit and the zone's own allowance, and does not guess without a count", async () => {
    const cf = fakeCloudflare(CONFIG);
    expect(await certificateRoom({ ...CONFIG, certificateLimit: 1 }, cf.fetchImpl)).toBe(true);
    cf.packs.set("a", { id: "a", status: "active", hosts: [] });
    expect(await certificateRoom({ ...CONFIG, certificateLimit: 1 }, cf.fetchImpl)).toBe(false);
    cf.state.allocated = 1;
    expect(await certificateRoom(CONFIG, cf.fetchImpl)).toBe(false);
    const silent = (async (url: string) => new Response(JSON.stringify({ success: true, result: url.includes("/quota") ? {} : [{ id: "z1" }] }))) as unknown as typeof fetch;
    await expect(certificateRoom(CONFIG, silent)).rejects.toThrow("tunnel_failed");
    const env = { FX_TUNNEL_DOMAIN: "ws.example.test", FX_TUNNEL_ACCOUNT_ID: "a".repeat(32), FX_TUNNEL_API_TOKEN: "t".repeat(32) };
    expect(["", "12", "no", "-1"].map((v) => tunnelSettings({ ...env, FX_TUNNEL_CERT_LIMIT: v })!.certificateLimit)).toEqual([60, 12, 60, 60]);
  });

  it("removes nothing and says so when the settings lead anywhere but where the names were made", async () => {
    const cf = fakeCloudflare(CONFIG);
    await whole(cf);
    for (const [config, home] of [[{ ...CONFIG, accountId: "acc2" }, NAMED], [CONFIG, { ...NAMED, zoneId: "z9" }], [{ ...CONFIG, domain: "other.example.test" }, NAMED], [CONFIG, null]] as const) {
      await expect(removeTunnel(config, SERVER, home, cf.fetchImpl)).rejects.toThrow("tunnel_elsewhere");
      await expect(renewCertificate(config, home,cf.fetchImpl)).rejects.toThrow("tunnel_elsewhere");
    }
    expect(left(cf)).toEqual([1, 3, 1]);
  });

  it("removes nothing for a row without stored names, rather than guess and leave two records behind", async () => {
    const cf = fakeCloudflare(CONFIG);
    await whole(cf);
    for (const hosts of [undefined, null, []]) await expect(removeTunnel(CONFIG, SERVER, { ...HOME, hosts }, cf.fetchImpl)).rejects.toThrow("tunnel_unnamed");
    expect(left(cf)).toEqual([1, 3, 1]);
  });

  it("asks for a certificate anew unless an active one is there", async () => {
    const cf = fakeCloudflare(CONFIG);
    await whole(cf);
    const first = [...cf.packs.keys()];
    expect(await renewCertificate(CONFIG, NAMED, cf.fetchImpl)).toBe("ordered");
    expect(cf.packs.size).toBe(1);
    expect([...cf.packs.keys()]).not.toEqual(first);
    const [pack] = [...cf.packs.values()];
    pack!.status = "active";
    expect(await renewCertificate(CONFIG, NAMED, cf.fetchImpl)).toBe("there");
    expect([...cf.packs.keys()]).toEqual([pack!.id]);
    cf.packs.clear();
    expect(await renewCertificate(CONFIG, NAMED, cf.fetchImpl)).toBe("ordered");
    expect(cf.packs.size).toBe(1);
  });

  it("says a zone is gone only on a plain no such zone, and carries the status of a refusal", async () => {
    const cf = fakeCloudflare(CONFIG);
    expect(await zoneState(CONFIG, "z1", cf.fetchImpl)).toBe("exists");
    expect(await zoneState(CONFIG, "gone", cf.fetchImpl)).toBe("gone");
    cf.state.forbidOn = "GET /zones";
    expect(await zoneState(CONFIG, "gone", cf.fetchImpl)).toBe("unknown");
    expect(await zoneState(CONFIG, "gone", (async () => { throw new Error("no answer"); }) as unknown as typeof fetch)).toBe("unknown");
    cf.state.forbidOn = "certificate_packs/order";
    await expect(orderCertificate(CONFIG, SERVER, NAMED, cf.fetchImpl)).rejects.toMatchObject({ code: "failed", status: 403 });
  });

  it("leaves nothing behind when a step fails", async () => {
    for (const failOn of ["POST /accounts", "configurations", "POST /zones/z1/dns_records", "/token"]) {
      const cf = fakeCloudflare(CONFIG);
      cf.state.failOn = failOn;
      await expect(makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl), failOn).rejects.toThrow(TunnelError);
      expect(left(cf), failOn).toEqual([0, 0, 0]);
    }
  });

  it("refuses a name that already has a record, makes nothing and leaves the record alone", async () => {
    const cf = fakeCloudflare(CONFIG);
    cf.records.set("x", { id: "x", name: HOSTS[1]!, content: "elsewhere.example.test", proxied: true });
    await expect(makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl)).rejects.toThrow("tunnel_taken");
    expect(left(cf)).toEqual([0, 1, 0]);
    expect(cf.log.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("counts as answering only when all three names answer: the first with 2xx or 3xx, the others below 500", async () => {
    const answer = (by: Array<number | Error>) => (async (url: string) => {
      const status = by[HOSTS.findIndex((h) => url === `https://${h}/`)]!;
      if (status instanceof Error) throw status;
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const got = [];
    for (const by of [[200, 200, 200], [302, 401, 404], [404, 200, 200], [200, 502, 200], [200, 200, 530], [200, new Error("no certificate"), 200]]) got.push(await answersFromOutside(HOSTS, answer(by)));
    expect(got).toEqual([true, true, false, false, false, false]);
  });
});
