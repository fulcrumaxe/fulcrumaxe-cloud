import { describe, expect, it } from "vitest";
import { answersFromOutside, makeTunnel, netName, removeTunnel, TunnelError } from "../src/machines/tunnel.js";
import { fakeCloudflare } from "./helpers/fakeCloudflare.js";

const CONFIG = { domain: "ws.example.test", accountId: "acc1", apiToken: "invented-token" };
const SERVER = "7b9c2f10-0000-4000-8000-000000000001";
const HOME = { accountId: CONFIG.accountId, zoneId: "z1" };

describe("the public address of a server", () => {
  it("makes one tunnel, three proxied records to it and a closed last route, and hands out only the run token", async () => {
    const cf = fakeCloudflare(CONFIG);
    const made = await makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    const n = netName(SERVER);
    expect(n).toMatch(/^w[0-9a-f]{20}$/);
    expect(made.names).toEqual({ app: `${n}.ws.example.test`, files: `${n}-files.ws.example.test`, editor: `${n}-editor.ws.example.test` });
    const [id, tunnel] = [...cf.tunnels][0]!;
    expect(made.runToken).toBe(cf.runToken(id));
    expect([...cf.records.values()].map((r) => [r.name, r.content, r.proxied])).toEqual(Object.values(made.names).map((h) => [h, `${id}.cfargotunnel.com`, true]));
    expect(tunnel.ingress).toEqual([
      { hostname: made.names.app, service: "http://127.0.0.1:4300" },
      { hostname: made.names.files, service: "http://127.0.0.1:4301" },
      { hostname: made.names.editor, service: "http://127.0.0.1:4302" },
      { service: "http_status:404" },
    ]);
  });

  it("removes records, connections and tunnel, and can be run again", async () => {
    const cf = fakeCloudflare(CONFIG);
    await makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    for (const t of cf.tunnels.values()) t.connected = true;
    await removeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    await removeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    expect([cf.tunnels.size, cf.records.size]).toEqual([0, 0]);
  });

  it("removes nothing and says so when the settings lead anywhere but where the names were made", async () => {
    const cf = fakeCloudflare(CONFIG);
    await makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl);
    for (const [config, home] of [[{ ...CONFIG, accountId: "acc2" }, HOME], [CONFIG, { ...HOME, zoneId: "z9" }], [{ ...CONFIG, domain: "other.example.test" }, HOME], [CONFIG, null]] as const) {
      await expect(removeTunnel(config, SERVER, home, cf.fetchImpl)).rejects.toThrow("tunnel_elsewhere");
    }
    expect([cf.tunnels.size, cf.records.size]).toEqual([1, 3]);
  });

  it("leaves nothing behind when a step fails", async () => {
    for (const failOn of ["POST /accounts", "configurations", "POST /zones", "/token"]) {
      const cf = fakeCloudflare(CONFIG);
      cf.state.failOn = failOn;
      await expect(makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl), failOn).rejects.toThrow(TunnelError);
      expect([cf.tunnels.size, cf.records.size], failOn).toEqual([0, 0]);
    }
  });

  it("refuses a name that already has a record, makes nothing and leaves the record alone", async () => {
    const cf = fakeCloudflare(CONFIG);
    cf.records.set("x", { id: "x", name: `${netName(SERVER)}-files.ws.example.test`, content: "elsewhere.example.test", proxied: true });
    await expect(makeTunnel(CONFIG, SERVER, HOME, cf.fetchImpl)).rejects.toThrow("tunnel_taken");
    expect([cf.tunnels.size, cf.records.size]).toEqual([0, 1]);
    expect(cf.log.filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("counts as answering only a 2xx or 3xx from the public name", async () => {
    const asked: string[] = [];
    const answer = (status: number | Error) => (async (url: string) => {
      asked.push(url);
      if (status instanceof Error) throw status;
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const got = [];
    for (const s of [200, 302, 404, 502, 530, new Error("no certificate")]) got.push(await answersFromOutside(SERVER, CONFIG.domain, answer(s)));
    expect(got).toEqual([true, true, false, false, false, false]);
    expect(new Set(asked)).toEqual(new Set([`https://${netName(SERVER)}.ws.example.test/`]));
  });
});
