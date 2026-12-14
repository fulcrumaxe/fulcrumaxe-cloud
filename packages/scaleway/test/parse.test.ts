import { describe, expect, it } from "vitest";
import { ShapeError, moneyToDecimal, mulDecimal, parseMoney, parseOffer, parseOs, parsePage, parseServer, parseSshKey } from "../src/parse.js";
import { loadFixtures } from "./helpers/fixtures.js";

const parsers: Record<string, (v: unknown) => unknown> = {
  offers: (v) => parsePage(v, "offers", parseOffer), os: (v) => parsePage(v, "os", parseOs), server: parseServer, ssh_key: parseSshKey,
};

describe("fixtures", () => {
  it("every fixture says where it came from, and SDK-derived ones live in sdk-derived/", () => {
    const all = loadFixtures();
    expect(all.length).toBeGreaterThan(0);
    for (const f of all) {
      expect(["sdk-derived", "recorded"]).toContain(f.source);
      expect(f.source).toBe(f.dir);
    }
  });
  it("every fixture, recorded or SDK-derived, parses", () => {
    for (const f of loadFixtures()) expect(() => parsers[f.kind]!(f.body), f.file).not.toThrow();
  });
});

describe("money: units and nanos to an exact decimal", () => {
  it("is exact where a float is not", () => {
    expect(moneyToDecimal(0n, 91_000_000n)).toBe("0.091");
    expect(moneyToDecimal(0n, 90_000_000n)).toBe("0.09");
    expect(moneyToDecimal(65n, 0n)).toBe("65.00");
    expect(moneyToDecimal(0n, 1n)).toBe("0.000000001");
    // 123456789012 + 0.123456789 does not survive a float (53 bits) but is exact here.
    expect(parseMoney({ currency_code: "EUR", units: 123456789012, nanos: 123456789 }).amount).toBe("123456789012.123456789");
    expect(Number("123456789012.123456789").toString()).not.toBe("123456789012.123456789");
    expect(parseMoney({ currency_code: "EUR", units: "9007199254740993", nanos: 999999999 }).amount).toBe("9007199254740993.999999999");
  });
  it("accepts proto3 JSON that drops zero values", () => {
    expect(parseMoney({ currency_code: "EUR", nanos: 500_000_000 }).amount).toBe("0.50");
    expect(parseMoney({ currency_code: "EUR", units: 3 }).amount).toBe("3.00");
  });
  it("refuses a negative, fractional, oversize or unlabelled amount", () => {
    for (const bad of [{ currency_code: "EUR", units: -1 }, { currency_code: "EUR", nanos: 1_000_000_000 }, { currency_code: "EUR", units: 1.5 }, { currency_code: "euro", units: 1 }, { units: 1 }, "1.00", null]) expect(() => parseMoney(bad)).toThrow(ShapeError);
  });
  it("multiplies a decimal exactly", () => {
    expect(mulDecimal("0.091", 730)).toBe("66.43");
    expect(mulDecimal("0.09", 730)).toBe("65.70");
  });
});

describe("offers", () => {
  const fx = loadFixtures("offers")[0]!.body;
  it("reads every field and ignores unknown ones", () => {
    const { items, total } = parsePage(fx, "offers", parseOffer);
    expect(total).toBe(2);
    expect(items[0]).toMatchObject({ name: "EM-A115X-SSD", stock: "available", enable: true, subscriptionPeriod: "hourly", pricePerHour: { currency: "EUR", amount: "0.091" }, pricePerMonth: { amount: "65.00" }, fee: { amount: "0.00" }, quotaName: "EM-A115X-SSD", memoryBytes: 34359738368n });
    expect(items[0]!.cpus).toEqual([{ name: "Intel Xeon E-2386G", coreCount: 6, threadCount: 12 }]);
    expect(items[0]).not.toHaveProperty("future_field");
  });
  it("turns an unknown enum value into unknown and a missing optional into null or empty", () => {
    const o = parsePage(fx, "offers", parseOffer).items[1]!;
    expect(o).toMatchObject({ stock: "unknown", subscriptionPeriod: "unknown", enable: false, pricePerHour: null, pricePerMonth: null, fee: null, quotaName: null, cpus: [], memoryBytes: 0n, incompatibleOsIds: [], tags: [] });
  });
  it("refuses a missing required field", () => {
    expect(() => parseOffer({ name: "x", enable: true })).toThrow(ShapeError);
    expect(() => parseOffer({ id: "not-a-uuid", name: "x", enable: true })).toThrow(ShapeError);
    expect(() => parseOffer({ id: "00000000-0000-4000-000a-000000000001", name: "x", enable: "yes" })).toThrow(ShapeError);
  });
  it("treats an absent list key as an empty list", () => { expect(parsePage({}, "offers", parseOffer)).toEqual({ items: [], total: 0 }); });
});

describe("os", () => {
  it("reads cloud_init_supported and defaults the optional flags", () => {
    const { items } = parsePage(loadFixtures("os")[0]!.body, "os", parseOs);
    expect(items[0]).toMatchObject({ name: "Debian", version: "13", cloudInitSupported: true, sshRequired: true, licenseRequired: false, allowed: true });
    expect(items[1]).toMatchObject({ enabled: false, cloudInitSupported: false, sshRequired: null, version: null });
  });
});

describe("servers", () => {
  const byFile = (n: string): unknown => loadFixtures("server").find((f) => f.file === `${n}.json`)!.body;
  const [delivering, ready, minimal] = [byFile("server-delivering"), byFile("server-ready"), byFile("server-minimal")];
  it("reads a delivering server and never reads user_data", () => {
    const s = parseServer(delivering);
    expect(s).toMatchObject({ status: "delivering", zone: "fr-par-2", offerName: "EM-A115X-SSD", tags: ["fx-managed=1"], ips: [], protectedFromDelete: false, install: { status: "to_install", hostname: "fx-abc" } });
    expect(JSON.stringify(s)).not.toContain("U0VDUkVU");
    expect(Object.keys(s)).not.toContain("userData");
  });
  it("reads addresses by version and drops an unknown one", () => {
    const s = parseServer(ready);
    expect(s.ips.map((i) => i.version)).toEqual(["IPv4", "IPv6"]);
    expect(s.install?.status).toBe("completed");
  });
  it("reads a server with every optional field missing, and an unknown status as unknown", () => {
    expect(parseServer(minimal)).toMatchObject({ status: "unknown", tags: [], ips: [], install: null, offerName: null, protectedFromDelete: false });
  });
  it("refuses a wrongly typed field", () => {
    expect(() => parseServer({ ...(delivering as object), tags: "x" })).toThrow(ShapeError);
    expect(() => parseServer(null)).toThrow(ShapeError);
  });
});

describe("ssh keys", () => {
  it("reads one", () => { expect(parseSshKey(loadFixtures("ssh_key")[0]!.body)).toMatchObject({ name: "k", fingerprint: "SHA256:x" }); });
});
