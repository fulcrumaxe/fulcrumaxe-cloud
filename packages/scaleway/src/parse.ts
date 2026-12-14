/**
 * Strict parsers for the Scaleway baremetal v1 and IAM v1alpha1 responses. Contract source: Scaleway's generated Go SDK (`api/baremetal/v1`, `api/iam/v1alpha1`).
 * UNVERIFIED against the live API until the read-only recording step: the fixtures under test/fixtures/sdk-derived are written from the SDK, not captured.
 * Each parser reads only the fields the cloud uses, refuses a missing or wrongly typed required one, treats a missing optional one as null or empty, and ignores
 * the rest. An unknown enum value becomes "unknown" rather than a crash. A server's `user_data` is never read (it can carry a provisioning token): the parsed type has no such field.
 */
export class ShapeError extends Error {}

type Rec = Record<string, unknown>;
const fail = (at: string, want: string): never => {
  throw new ShapeError(`${at}: expected ${want}`);
};
export const rec = (v: unknown, at: string): Rec => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : fail(at, "an object"));
const str = (v: unknown, at: string): string => (typeof v === "string" ? v : fail(at, "a string"));
const bool = (v: unknown, at: string): boolean => (typeof v === "boolean" ? v : fail(at, "a boolean"));
const arr = (v: unknown, at: string): unknown[] => (Array.isArray(v) ? v : fail(at, "an array"));
const opt = <T>(v: unknown, f: (x: unknown, at: string) => T, at: string): T | null => (v === null || v === undefined ? null : f(v, at));
const optStr = (v: unknown, at: string): string | null => opt(v, str, at);
const strList = (v: unknown, at: string): string[] => (v === null || v === undefined ? [] : arr(v, at).map((x, i) => str(x, `${at}[${i}]`)));
const nonNegInt = (v: unknown, at: string): bigint => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d{1,20}$/.test(v)) return BigInt(v);
  return fail(at, "a non-negative integer");
};
const enumOf = <T extends string>(v: unknown, known: readonly T[]): T | "unknown" => (typeof v === "string" && (known as readonly string[]).includes(v) ? (v as T) : "unknown");

/**
 * Scaleway money is `{currency_code, units, nanos}`: whole units plus billionths. This is exact decimal arithmetic on integers, never a float: 91000000 nanos is "0.091".
 * The result drops trailing zeros but keeps at least two decimals ("0.09", "12.00"), the same text shape the cloud's price strings use.
 */
export function moneyToDecimal(units: bigint, nanos: bigint): string {
  if (units < 0n || nanos < 0n || nanos > 999_999_999n) throw new ShapeError("money: units and nanos must be non-negative, nanos below 10^9");
  const frac = nanos.toString().padStart(9, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${units}.${frac}`;
}
/** A decimal string times a whole number, exact (used for a derived monthly price). */
export function mulDecimal(v: string, n: number): string {
  const m = /^(\d+)\.(\d{2,9})$/.exec(v);
  if (!m || !Number.isSafeInteger(n) || n < 0) throw new ShapeError("not a decimal string");
  const scale = 10n ** BigInt(m[2]!.length);
  const total = BigInt(m[1]! + m[2]!) * BigInt(n);
  return moneyToDecimal(total / scale, ((total % scale) * 10n ** 9n) / scale);
}
export interface Money { currency: string; amount: string }
export const parseMoney = (v: unknown, at = "money"): Money => {
  const o = rec(v, at);
  const currency = str(o.currency_code, `${at}.currency_code`);
  if (!/^[A-Z]{3}$/.test(currency)) fail(`${at}.currency_code`, "a three-letter currency code");
  // proto3 JSON drops zero values: a price of exactly N units has no `nanos`, and a sub-unit price has no `units`.
  return { currency, amount: moneyToDecimal(nonNegInt(o.units ?? 0, `${at}.units`), nonNegInt(o.nanos ?? 0, `${at}.nanos`)) };
};

export type Stock = "empty" | "low" | "available" | "unknown";
export interface Offer {
  id: string; name: string; stock: Stock; enable: boolean; subscriptionPeriod: "hourly" | "monthly" | "unknown";
  pricePerHour: Money | null; pricePerMonth: Money | null; fee: Money | null; quotaName: string | null;
  cpus: Array<{ name: string; coreCount: number; threadCount: number }>; memoryBytes: bigint; incompatibleOsIds: string[]; tags: string[];
}
export interface Os { id: string; name: string; version: string | null; enabled: boolean; allowed: boolean; licenseRequired: boolean; cloudInitSupported: boolean; sshRequired: boolean | null }
export type ServerStatus = "unknown" | "delivering" | "ready" | "stopping" | "stopped" | "starting" | "error" | "deleting" | "locked" | "out_of_stock" | "ordered" | "resetting" | "migrating";
export type InstallStatus = "unknown" | "to_install" | "installing" | "completed" | "error";
export interface ServerIp { id: string; address: string; version: "IPv4" | "IPv6" }
export interface Server {
  id: string; name: string; projectId: string; offerId: string; offerName: string | null; zone: string; status: ServerStatus; tags: string[]; protectedFromDelete: boolean;
  ips: ServerIp[]; install: { status: InstallStatus; osId: string | null; hostname: string | null; sshKeyIds: string[] } | null;
}
export interface SshKey { id: string; name: string; publicKey: string | null; fingerprint: string | null; projectId: string }
export interface Page<T> { items: T[]; total: number }

const STOCKS = ["empty", "low", "available"] as const;
const SERVER_STATUSES = ["unknown", "delivering", "ready", "stopping", "stopped", "starting", "error", "deleting", "locked", "out_of_stock", "ordered", "resetting", "migrating"] as const;
const INSTALL_STATUSES = ["unknown", "to_install", "installing", "completed", "error"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v: unknown, at: string): string => (typeof v === "string" && UUID.test(v) ? v : fail(at, "a uuid"));

export const parseOffer = (v: unknown, at = "offer"): Offer => {
  const o = rec(v, at);
  const count = (x: unknown, p: string): number => Number(nonNegInt(x ?? 0, p));
  return {
    id: uuid(o.id, `${at}.id`), name: str(o.name, `${at}.name`), stock: enumOf(o.stock, STOCKS), enable: bool(o.enable, `${at}.enable`),
    subscriptionPeriod: enumOf(o.subscription_period, ["hourly", "monthly"] as const),
    pricePerHour: opt(o.price_per_hour, parseMoney, `${at}.price_per_hour`), pricePerMonth: opt(o.price_per_month, parseMoney, `${at}.price_per_month`), fee: opt(o.fee, parseMoney, `${at}.fee`),
    quotaName: optStr(o.quota_name, `${at}.quota_name`),
    cpus: o.cpus === undefined || o.cpus === null ? [] : arr(o.cpus, `${at}.cpus`).map((x, i) => { const c = rec(x, `${at}.cpus[${i}]`); return { name: str(c.name, `${at}.cpus[${i}].name`), coreCount: count(c.core_count, `${at}.cpus[${i}].core_count`), threadCount: count(c.thread_count, `${at}.cpus[${i}].thread_count`) }; }),
    memoryBytes: o.memories === undefined || o.memories === null ? 0n : arr(o.memories, `${at}.memories`).reduce<bigint>((sum, x, i) => sum + nonNegInt(rec(x, `${at}.memories[${i}]`).capacity ?? 0, `${at}.memories[${i}].capacity`), 0n),
    incompatibleOsIds: strList(o.incompatible_os_ids, `${at}.incompatible_os_ids`), tags: strList(o.tags, `${at}.tags`),
  };
};
export const parseOs = (v: unknown, at = "os"): Os => {
  const o = rec(v, at);
  const ssh = o.ssh === undefined || o.ssh === null ? null : rec(o.ssh, `${at}.ssh`);
  return {
    id: uuid(o.id, `${at}.id`), name: str(o.name, `${at}.name`), version: optStr(o.version, `${at}.version`), enabled: bool(o.enabled, `${at}.enabled`), allowed: o.allowed === undefined ? true : bool(o.allowed, `${at}.allowed`),
    licenseRequired: o.license_required === undefined ? false : bool(o.license_required, `${at}.license_required`), cloudInitSupported: o.cloud_init_supported === undefined ? false : bool(o.cloud_init_supported, `${at}.cloud_init_supported`),
    sshRequired: ssh === null || ssh.required === undefined ? null : bool(ssh.required, `${at}.ssh.required`),
  };
};
export const parseServer = (v: unknown, at = "server"): Server => {
  const o = rec(v, at);
  const ips = o.ips === undefined || o.ips === null ? [] : arr(o.ips, `${at}.ips`).map((x, i): ServerIp | null => {
    const ip = rec(x, `${at}.ips[${i}]`);
    const version = enumOf(ip.version, ["IPv4", "IPv6"] as const);
    return version === "unknown" ? null : { id: str(ip.id, `${at}.ips[${i}].id`), address: str(ip.address, `${at}.ips[${i}].address`), version };
  }).filter((x): x is ServerIp => x !== null);
  const inst = o.install === undefined || o.install === null ? null : rec(o.install, `${at}.install`);
  return {
    id: uuid(o.id, `${at}.id`), name: str(o.name, `${at}.name`), projectId: uuid(o.project_id, `${at}.project_id`), offerId: uuid(o.offer_id, `${at}.offer_id`), offerName: optStr(o.offer_name, `${at}.offer_name`),
    zone: str(o.zone, `${at}.zone`), status: enumOf(o.status, SERVER_STATUSES), tags: strList(o.tags, `${at}.tags`), protectedFromDelete: o.protected === undefined ? false : bool(o.protected, `${at}.protected`), ips,
    install: inst === null ? null : { status: enumOf(inst.status, INSTALL_STATUSES), osId: optStr(inst.os_id, `${at}.install.os_id`), hostname: optStr(inst.hostname, `${at}.install.hostname`), sshKeyIds: strList(inst.ssh_key_ids, `${at}.install.ssh_key_ids`) },
  };
};
export const parseSshKey = (v: unknown, at = "ssh_key"): SshKey => {
  const o = rec(v, at);
  return { id: uuid(o.id, `${at}.id`), name: str(o.name, `${at}.name`), publicKey: optStr(o.public_key, `${at}.public_key`), fingerprint: optStr(o.fingerprint, `${at}.fingerprint`), projectId: uuid(o.project_id, `${at}.project_id`) };
};
/** A list answer: the items under `key` plus `total_count` (a missing key is an empty list, as proto3 JSON drops empty repeated fields). */
export const parsePage = <T>(v: unknown, key: string, f: (x: unknown, at: string) => T): Page<T> => {
  const o = rec(v, "page");
  const items = o[key] === undefined || o[key] === null ? [] : arr(o[key], key).map((x, i) => f(x, `${key}[${i}]`));
  return { items, total: o.total_count === undefined ? items.length : Number(nonNegInt(o.total_count, "total_count")) };
};
