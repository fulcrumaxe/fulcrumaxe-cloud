import { MachineProviderError, type Machine, type MachineErrorCode, type MachineProvider, type MachineQuote, type MachineSpec, type MachineState } from "@fx/hetzner";
import { ScalewayError, type ScalewayClient } from "./client.js";
import { mulDecimal, type Offer, type Server } from "./parse.js";
import { COUNT_ZONES } from "./probe.js";

/**
 * Scaleway Elastic Metal behind the neutral `MachineProvider` seam. Mapping: `spec.type` is the offer NAME (`EM-A115X-SSD`), `spec.location` the zone, `spec.image` the OS id, `spec.sshKeys` IAM SSH-key ids,
 * `spec.labels` become `key=value` tags, the create key is the tag `fx-create=<key>`. A Machine's id is the server's uuid; the zone is found by asking each configured zone (cached after the first hit).
 * The shape matches the capabilities record the provider seam will carry; it is declared here so this package builds before that record lands.
 */
export interface ScalewayCapabilities {
  snapshots: false; firewalls: false; stop: true; poweredOffBills: true; kvm: "unknown"; userData: true; hourlyBilling: "per_started_hour";
}
export const SCALEWAY_CAPABILITIES: ScalewayCapabilities = { snapshots: false, firewalls: false, stop: true, poweredOffBills: true, kvm: "unknown", userData: true, hourlyBilling: "per_started_hour" };
/** What a quote adds for Scaleway: the one-time setup fee, and that the listed price's VAT basis is not known (UNVERIFIED until recorded), so net and gross carry the same listed figure. */
export type ScalewayQuote = MachineQuote & { setupFee: string; priceBasis: "unverified" };
export interface ScalewayMachineProvider extends MachineProvider {
  readonly capabilities: ScalewayCapabilities;
  quote(type: string, location: string): Promise<ScalewayQuote | null>;
  /** Power off still bills: callers show that. */
  power(id: string, action: "start" | "stop" | "reboot"): Promise<Machine>;
}
export interface ScalewayProviderConfig { projectId: string; zones?: readonly string[] }

const NEUTRAL_TEXT: Record<MachineErrorCode, string> = {
  unavailable: "The machine provider could not do that.", not_found: "The machine provider has no such item.", conflict: "The machine provider reports a conflict.", rate_limited: "The machine provider's request limit was reached.",
  invalid_input: "The machine provider refused the request as invalid.", unauthorized: "The machine provider refused the credentials.", in_use: "The item is still in use.", mismatch: "A machine with this key differs from the one requested.",
};
const CODES: Record<ScalewayError["code"], MachineErrorCode> = {
  unauthorized: "unauthorized", forbidden: "unauthorized", not_found: "not_found", conflict: "conflict", rate_limited: "rate_limited", quota: "unavailable", out_of_stock: "unavailable",
  invalid_input: "invalid_input", unavailable: "unavailable", outcome_unknown: "unavailable",
};
/** Scaleway's code to the neutral one; the provider's own code goes in `extra.providerCode` and none of Scaleway's words are passed on. */
export function toMachineProviderError(e: unknown): unknown {
  if (!(e instanceof ScalewayError)) return e;
  const { status, retryAfter, reason } = e.extra;
  const code: MachineErrorCode = reason === "create_key_mismatch" || reason === "create_key_ambiguous" ? "mismatch" : CODES[e.code];
  return new MachineProviderError(code, NEUTRAL_TEXT[code], { providerCode: e.code, ...(status === undefined ? {} : { status }), ...(retryAfter === undefined ? {} : { retryAfter }), ...(e.ambiguous ? { ambiguous: true } : {}) });
}
const guarded = async <T>(f: () => Promise<T>): Promise<T> => {
  try { return await f(); } catch (e) { throw toMachineProviderError(e); }
};
const unsupported = (what: string): never => { throw new MachineProviderError("unavailable", `${what} is not available on Scaleway Elastic Metal.`, { providerCode: "unsupported" }); };

/** Closed mapping of a server's status; `ready` is running only once the OS install has completed. */
export function stateOf(s: Server): MachineState {
  switch (s.status) {
    case "ordered": case "delivering": case "starting": return "starting";
    case "ready": return s.install === null || s.install.status === "completed" ? "running" : s.install.status === "error" || s.install.status === "unknown" ? "unknown" : "starting";
    case "stopping": case "stopped": return "stopped";
    case "deleting": return "deleting";
    default: return "unknown";
  }
}
const toTags = (labels: Record<string, string> | undefined): string[] => Object.entries(labels ?? {}).map(([k, v]) => `${k}=${v}`);
const toLabels = (tags: readonly string[]): Record<string, string> => Object.fromEntries(tags.filter((t) => t.includes("=")).map((t) => [t.slice(0, t.indexOf("=")), t.slice(t.indexOf("=") + 1)]));
const machine = (s: Server): Machine => ({ id: s.id, name: s.name, state: stateOf(s), type: s.offerName ?? s.offerId, location: s.zone, ipv4: s.ips.find((i) => i.version === "IPv4")?.address ?? null, ipv6: s.ips.find((i) => i.version === "IPv6")?.address ?? null, labels: toLabels(s.tags) });
const orderable = (o: Offer): boolean => o.enable && (o.stock === "available" || o.stock === "low");

export function createScalewayProvider(client: ScalewayClient, config: ScalewayProviderConfig): ScalewayMachineProvider {
  const zones = config.zones ?? COUNT_ZONES;
  const zoneOf = new Map<string, string>();
  const note = (s: Server): Server => { zoneOf.set(s.id, s.zone); return s; };
  const hourly = async (type: string, zone: string): Promise<Offer | undefined> => (await client.listOffers(zone, { subscriptionPeriod: "hourly" })).find((o) => o.name === type && o.subscriptionPeriod === "hourly");
  const locate = async (id: string): Promise<Server | null> => {
    for (const zone of [...new Set([zoneOf.get(id), ...zones])].filter((z): z is string => z !== undefined)) {
      try { return note(await client.getServer(zone, id)); } catch (e) {
        if (!(e instanceof ScalewayError && (e.code === "not_found" || e.code === "invalid_input"))) throw e;
      }
    }
    return null;
  };
  return {
    kind: "scaleway_elastic_metal",
    capabilities: SCALEWAY_CAPABILITIES,
    quote: (type, location) => guarded(async () => {
      const o = await hourly(type, location);
      if (!o?.pricePerHour) return null;
      const h = o.pricePerHour;
      return { type, location, currency: h.currency, hourlyNet: h.amount, hourlyGross: h.amount, monthlyNet: o.pricePerMonth?.amount ?? mulDecimal(h.amount, 730), monthlyGross: o.pricePerMonth?.amount ?? mulDecimal(h.amount, 730), available: orderable(o), setupFee: o.fee?.amount ?? "0.00", priceBasis: "unverified" as const };
    }),
    create: (spec: MachineSpec) => guarded(async () => {
      const o = await hourly(spec.type, spec.location);
      if (!o) throw new ScalewayError("invalid_input", "That offer is not sold hourly in this zone.");
      if (!orderable(o)) throw new ScalewayError("out_of_stock", "The offer is out of stock.");
      const r = await client.createServer(spec.location, { offerId: o.id, projectId: config.projectId, name: spec.name, tags: toTags(spec.labels), osId: spec.image, hostname: spec.name, sshKeyIds: spec.sshKeys ?? [], ...(spec.userData === undefined ? {} : { userData: spec.userData }), idempotencyKey: spec.idempotencyKey });
      note(r.server);
      return { machine: machine(r.server), reused: r.reused, settled: r.server.status === "ready" && r.server.install?.status === "completed" };
    }),
    get: (id) => guarded(async () => { const s = await locate(id); return s === null ? null : machine(s); }),
    delete: (id) => guarded(async () => {
      const s = await locate(id);
      if (s === null) return false;
      zoneOf.delete(id);
      return client.deleteServer(s.zone, s.id);
    }),
    listByLabel: (selector) => guarded(async () => {
      const tags = selector.split(",").map((t) => t.trim()).filter((t) => t !== "");
      if (tags.length === 0 || tags.some((t) => !/^[^=!,]+=[^=!,]*$/.test(t))) throw new ScalewayError("invalid_input", "Only key=value selectors are supported.");
      const perZone = await Promise.all(zones.map(async (zone) => {
        try { return await client.listServers(zone, { projectId: config.projectId, tags }); } catch (e) {
          if (e instanceof ScalewayError && e.code === "not_found") return [];
          throw e;
        }
      }));
      return perZone.flat().filter((s) => tags.every((t) => s.tags.includes(t))).map((s) => machine(note(s)));
    }),
    power: (id, action) => guarded(async () => {
      const s = await locate(id);
      if (s === null) throw new ScalewayError("not_found", "No such server.");
      return machine(note(await client.powerServer(s.zone, s.id, action)));
    }),
    createFirewall: () => unsupported("A provider firewall"),
    listFirewalls: () => Promise.resolve([]),
    deleteFirewall: () => unsupported("A provider firewall"),
    createSnapshot: () => unsupported("A snapshot"),
    waitForAction: () => unsupported("Waiting on a provider action"),
    listSnapshots: () => Promise.resolve([]),
    getSnapshot: () => Promise.resolve(null),
    deleteSnapshot: () => unsupported("A snapshot"),
    createFromSnapshot: () => unsupported("A snapshot"),
  };
}
