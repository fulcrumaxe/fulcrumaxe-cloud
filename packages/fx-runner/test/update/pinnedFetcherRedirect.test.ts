import { afterEach, describe, expect, it } from "vitest";
import { FetchRefusal, PinnedFetcher, checkRedirectTarget } from "../../src/update/pinnedFetcher.js";
import { buildRepo, makeKeys } from "../fixtures/tufRepo.js";
import { startTufServer, type TufServer } from "../fixtures/tufServer.js";

/** PH-4.1b F8: a redirect hop may only go to a public host. The resolver is a stub, so no test makes a DNS query. */

let server: TufServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

type Table = Record<string, string[]>;
const resolver =
  (table: Table, seen: string[] = []) =>
  async (host: string): Promise<Array<{ address: string; family: number }>> => {
    seen.push(host);
    const found = table[host];
    if (found === undefined) throw new Error("no such host");
    return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };

const refused = async (location: string, table: Table = {}): Promise<unknown> => {
  server = await startTufServer(buildRepo({ root: { version: 1, keys: makeKeys() }, targets: [{ path: "v1/a", content: Buffer.from("a") }] }));
  const fetcher = new PinnedFetcher({ allowedBases: [server.metadataBase, server.targetBase], ca: server.ca, resolveHost: resolver(table) });
  server.redirects.set("/targets/hop", location);
  const before = server.requests.length;
  const error = await fetcher.fetch(`${server.targetBase}hop`).then(() => undefined, (e: unknown) => e);
  expect(server.requests.length - before).toBe(1); // the first request only: nothing was sent to the hop
  return error;
};

describe("a redirect to a non-public host is refused before any connection", () => {
  it.each([
    ["an IPv4 loopback literal", "https://127.0.0.1:8443/x"],
    ["a private IPv4 literal", "https://10.0.0.5/x"],
    ["a link-local literal (the cloud metadata address)", "https://169.254.169.254/latest"],
    ["an IPv6 loopback literal", "https://[::1]/x"],
    ["a unique-local IPv6 literal", "https://[fd00::1]/x"],
    ["a public IP literal (any IP literal is refused)", "https://93.184.216.34/x"],
    ["a decimal-encoded loopback literal", "https://2130706433/x"],
  ])("%s", async (_name, location) => {
    expect(await refused(location)).toMatchObject({ code: "redirect_refused" });
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["10/8", "10.1.2.3"],
    ["172.16/12", "172.20.0.1"],
    ["192.168/16", "192.168.1.1"],
    ["link-local", "169.254.169.254"],
    ["carrier-grade NAT", "100.64.0.1"],
    ["IPv6 loopback", "::1"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 unique-local", "fc00::1"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
  ])("a name that resolves to %s", async (_name, address) => {
    const error = await refused("https://cdn.example.test/x", { "cdn.example.test": [address] });
    expect(error).toBeInstanceOf(FetchRefusal);
    expect(error).toMatchObject({ code: "redirect_refused" });
    expect((error as Error).message).not.toContain(address);
  });

  it("a name with one public and one private answer, and a name that does not resolve", async () => {
    expect(await refused("https://mixed.example.test/x", { "mixed.example.test": ["93.184.216.34", "10.0.0.1"] })).toMatchObject({ code: "redirect_refused" });
    expect(await refused("https://nowhere.example.test/x")).toMatchObject({ code: "redirect_refused" });
  });

  it("a redirect to http is still refused", async () => {
    expect(await refused("http://cdn.example.test/x", { "cdn.example.test": ["93.184.216.34"] })).toMatchObject({ code: "redirect_refused" });
  });
});

describe("a redirect to a public host passes the check", () => {
  it("returns the checked addresses so the connection goes to them", async () => {
    const seen: string[] = [];
    const addresses = await checkRedirectTarget(new URL("https://objects.example.test/f"), resolver({ "objects.example.test": ["93.184.216.34", "2606:2800:220:1::1"] }, seen));
    expect(addresses).toEqual(["93.184.216.34", "2606:2800:220:1::1"]);
    expect(seen).toEqual(["objects.example.test"]);
  });

  it("the check is re-made on every hop, and a public answer from a resolver is not cached", async () => {
    const seen: string[] = [];
    const l = resolver({ "a.example.test": ["93.184.216.34"] }, seen);
    await checkRedirectTarget(new URL("https://a.example.test/1"), l);
    await checkRedirectTarget(new URL("https://a.example.test/2"), l);
    expect(seen).toHaveLength(2);
  });
});
