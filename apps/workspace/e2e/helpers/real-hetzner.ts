// apps/workspace/e2e/helpers/real-hetzner.ts
//
// What the machines journeys (journey-machines-real.spec.ts) share: the gate (a real run needs FX_JOURNEY_REAL_HETZNER=1 and a staging host, anything else is a
// dry run that touches nothing real), the ledger (rows say `real` or `dry`), the money sums the page prints, the spend-safety backend (list and delete the servers
// this run made), and MockHz, a stateful stand-in for the servers routes so the same clicks run offline. Nothing here reads a token: the credential already on
// the staging account is used by the page, and the journeys only ever see its 4-character hint.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, Route } from "@playwright/test";
import { isStagingHost } from "./journey";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const REAL = process.env.FX_JOURNEY_REAL_HETZNER === "1";
/** How long one wait for a real Hetzner step may take (a boot to a registered machine is minutes; a stop or start about ten). A dry run waits seconds. */
export const WAIT = REAL ? Number(process.env.JOURNEY_WAIT_MS ?? 25 * 60_000) : 30_000;
/** Seconds between two reads of the server list while a step is waited for. */
export const POLL_MS = REAL ? 10_000 : 250;

/** A real run goes only to a bare https staging origin that is named twice, with a saved sign-in. The dry run needs none of it and refuses a staging host. */
export function realOrigin(): string {
  const o = process.env.JOURNEY_ORIGIN ?? "";
  if (o === "" || o !== process.env.JOURNEY_CONFIRM_ORIGIN) throw new Error("a real run needs JOURNEY_ORIGIN and the same value in JOURNEY_CONFIRM_ORIGIN");
  let u: URL;
  try { u = new URL(o); } catch { throw new Error("JOURNEY_ORIGIN is not a URL"); }
  if (u.protocol !== "https:" || u.port !== "" || u.origin !== o || !isStagingHost(u.hostname)) throw new Error(`refusing ${u.hostname}: a real run goes only to cloud-staging.vercel.app or a preview of that project, as a bare https origin`);
  return o;
}
/** The gate every test starts with: a real run is only ever on a staging host, and a dry run never is (a mock on a staging page would hide what it was pointed at). */
export function gate(baseURL: string | undefined): void {
  const host = (() => { try { return new URL(baseURL ?? "").hostname; } catch { return ""; } })();
  if (REAL && !isStagingHost(host)) throw new Error(`FX_JOURNEY_REAL_HETZNER=1 needs a staging host, got "${host}". Run through playwright.machines-real.config.ts`);
  if (!REAL && isStagingHost(host)) throw new Error("a staging host without FX_JOURNEY_REAL_HETZNER=1: refusing to run a dry run against it");
}

const LEDGER = process.env.JOURNEY_LEDGER ?? "test-results/machines-ledger.jsonl";
/** One ledger row, appended as a JSON line and echoed. `mode` is `real` against Hetzner and `dry` against the mock. */
export function ledger(journey: string, name: string, value: number | string | boolean): void {
  const row = JSON.stringify({ at: new Date().toISOString(), mode: REAL ? "real" : "dry", journey, name, value });
  mkdirSync(dirname(LEDGER), { recursive: true });
  appendFileSync(LEDGER, row + "\n");
  console.log("LEDGER " + row);
}
export const say = (journey: string, text: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${journey}: ${text}`);

// ── Money, the way the page prints it: whole millionths, two to six decimals, trailing zeros dropped past two ──
const micro = (v: string) => { const [i = "0", f = ""] = v.split("."); return BigInt(i) * 1_000_000n + BigInt((f + "000000").slice(0, 6)) + (f.length > 6 && f.charCodeAt(6) >= 53 ? 1n : 0n); };
const fmt = (m: bigint) => `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0")}`;
export const money = (v: string) => fmt(micro(v));
export const sumMoney = (a: string, b: string) => fmt(micro(a) + micro(b));
/** The hourly cost of one server with its IPv4, in euros, for the "expected cost" line (the IPv4 is billed monthly, spread over 730 hours). */
export const hourlyEur = (q: { hourly_gross: string; ipv4_monthly_gross: string }) => Number(q.hourly_gross) + Number(q.ipv4_monthly_gross) / 730;

// ── The spend-safety backend: what a run created, listed and deleted (real: the staging API as the signed-in owner; dry: the mock) ──
export interface Backend { list(): Promise<Array<{ id: string; name: string; status: string; created_at?: string; server_type?: string; location?: string }>>; del(id: string): Promise<number> }
export async function call(page: Page, method: string, path: string): Promise<{ status: number; body: Obj | null }> {
  return page.evaluate(async ([m, p]) => {
    const r = await fetch(p as string, { method: m as string, headers: { Accept: "application/json" }, credentials: "same-origin" });
    return { status: r.status, body: (await r.json().catch(() => null)) as Obj | null };
  }, [method, path]);
}
export const pageBackend = (page: Page): Backend => ({
  async list() { const r = await call(page, "GET", "/api/v1/machine-servers"); if (r.status !== 200) throw new Error(`listing servers answered ${r.status}`); return (r.body?.servers ?? []) as Array<{ id: string; name: string; status: string; created_at?: string; server_type?: string; location?: string }>; },
  async del(id) { return (await call(page, "DELETE", `/api/v1/machine-servers/${encodeURIComponent(id)}`)).status; },
});
export class Spend {
  /** Servers that were there before the run: the owner's, never touched. */
  baseline = new Set<string>();
  /** Set only after the baseline list succeeded. Without it nothing can be told apart from the owner's servers, so cleanup deletes nothing. */
  started = false;
  made = new Map<string, string>();
  /** Set before a create is sent and cleared when it answers 201 with an id: a create whose answer was lost may have made a server we hold no id for. */
  private lost: { from: number; to: number; type: string; loc: string } | null = null;
  constructor(private backend: () => Promise<Backend>) {}
  async start(): Promise<void> {
    this.baseline = new Set((await (await this.backend()).list()).map((s) => s.id));
    this.started = true;
    say("spend", `${this.baseline.size} server(s) existed before this run; they are never touched`);
  }
  /** Called the moment a create answers, before anything else is asserted, so a failure later still cleans up. */
  register(id: string, name: string): void { this.made.set(id, name); say("spend", `registered ${name} for cleanup`); }
  forget(id: string): void { this.made.delete(id); }
  /** Opens the window of one create: from 2 minutes before the click (clock skew) to the click plus the create's 120 s response timeout plus 2 minutes of skew, for the size and place chosen. */
  beginCreate(type: string, loc: string, now = Date.now()): void { this.lost = { from: now - 120_000, to: now + 240_000, type, loc }; }
  endCreate(): void { this.lost = null; }
  private isLostCreate(s: { status: string; created_at?: string; server_type?: string; location?: string }): boolean {
    const w = this.lost;
    if (!w || s.status === "orphaned" || !s.created_at) return false;
    const at = Date.parse(s.created_at);
    return Number.isFinite(at) && at >= w.from && at <= w.to && s.server_type === w.type && s.location === w.loc;
  }
  /**
   * Deletes only the servers this run registered, plus a lost create's server: the candidates are frozen on the FIRST list (a row inside that create's time window with its size and
   * place, never orphaned, never registered, not from before the run), later retries touch only those ids, and with more than one candidate NONE is deleted and all are reported in
   * `left`. Anything else new since the baseline is never deleted: it is returned in `foreign` so the caller can fail loudly with its name.
   * Throws, deleting nothing, when the baseline was never read.
   */
  async cleanup(keep: (s: { name: string; status: string }) => boolean = () => false): Promise<{ left: string[]; foreign: string[] }> {
    if (!this.started) throw new Error("spend guard: the list of servers from before the run was never read, so nothing can be told apart from the owner's servers; NOTHING was deleted. Check the Servers tab and the Hetzner console for servers this run made.");
    const b = await this.backend();
    let frozen: Set<string> | null = null;
    let left: string[] = [];
    let foreign: string[] = [];
    for (let attempt = 0; attempt < (REAL ? 30 : 4); attempt++) {
      const now = (await b.list()).filter((s) => !this.baseline.has(s.id) && !keep(s));
      frozen ??= new Set(now.filter((s) => !this.made.has(s.id) && this.isLostCreate(s)).map((s) => s.id));
      const ids = frozen;
      const ambiguous = ids.size > 1;
      if (ambiguous) say("spend", `${ids.size} servers match the lost create; deleting NONE of them`);
      // The servers this run registered are always deleted, even when a lost create is ambiguous: the ambiguity only holds back the unregistered candidates.
      const targets = now.filter((s) => this.made.has(s.id) || (!ambiguous && ids.has(s.id)));
      const hold = now.filter((s) => ambiguous && ids.has(s.id));
      foreign = now.filter((s) => !targets.includes(s) && !hold.includes(s)).map((s) => `${s.name} (${s.status})`);
      left = [...targets, ...hold].map((s) => `${s.name} (${s.status})`);
      if (targets.length === 0) return { left: hold.map((s) => `${s.name} (${s.status})`), foreign };
      for (const s of targets) {
        if (s.status === "deleting") continue;
        const code = await b.del(s.id).catch(() => 0);
        say("spend", `delete ${s.name} (${s.status}) answered ${code}`);
      }
      await new Promise((r) => setTimeout(r, REAL ? 20_000 : 300));
    }
    return { left, foreign };
  }
}

// ── The mock: the servers routes, the credential, the quote and catalog (the contract fixtures), the park and start jobs, and a console delete and a sweep ──
const V1 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (op: string, name: string) => JSON.parse(readFileSync(join(V1, op, name), "utf8")) as Obj;
const PARK = ["pausing", "powering_off", "snapshotting", "verifying", "revoking", "deleting", "pruning"];
const START = ["creating", "booting", "registering", "running"];
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const refuse = (route: Route, status: number, code: string) => json(route, status, { error: { code, message: "server text that must never be shown", request_id: "r" } });
const ID = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;

export class MockHz {
  servers: Obj[] = [];
  stepMs = 1200;
  /** JP-3: the next stop fails at this step until cleared. */
  fault: string | null = null;
  quotes = 0;
  /** J6 (dry only): whether a token is connected; a connect of the read-only token is always refused. */
  cred: "connected" | "none" = "connected";
  private n = 0;
  private timers: NodeJS.Timeout[] = [];
  private later(ms: number, fn: () => void) { this.timers.push(setTimeout(fn, ms)); }
  dispose() { for (const t of this.timers) clearTimeout(t); this.timers = []; }
  private set(id: string, over: Obj) { this.servers = this.servers.map((s) => (s.id === id ? { ...s, ...over } : s)); }
  private get(id: string) { return this.servers.find((s) => s.id === id); }
  /** The page's view: deleted rows leave the list, as the real route's filter does. */
  view() { return this.servers.filter((s) => s.status !== "deleted"); }
  async list() { return this.view().map((s) => ({ id: s.id, name: s.name, status: s.status, created_at: s.created_at as string | undefined, server_type: s.server_type as string | undefined, location: s.location as string | undefined })); }
  async del(id: string) { return this.remove(id); }
  remove(id: string): number {
    const s = this.get(id);
    if (!s) return 404;
    if (["parking", "starting"].includes(s.status)) return 409;
    this.set(id, { status: "deleting" });
    this.later(this.stepMs, () => this.set(id, { status: "deleted" }));
    return 202;
  }
  /** The owner's console delete, then the sweep that notices it. */
  consoleDelete(id: string) { this.set(id, { outside: true }); }
  sweep() { this.servers = this.servers.map((s) => (s.outside ? { ...s, status: "deleted" } : s)); }
  /** A server made outside the run's own create (a concurrent create, or a lost one): no route involved. */
  make(name: string, status = "ready", over: Obj = {}): string { const id = ID(++this.n); this.servers = [this.row({ id, name, status, created_at: new Date().toISOString(), ...over }), ...this.servers]; return id; }
  addOrphan(name: string) { this.servers = [{ ...this.row({ id: ID(++this.n), name, status: "orphaned", kept: false, created_at: new Date().toISOString() }) }, ...this.servers]; }
  private row(over: Obj): Obj {
    return { ...(fx("listHetznerServers", "200-list.json").servers[1] as Obj), runner_id: null, claude_signed_in: null, last_seen_at: null, placed_projects: [], job: null, kept: false, ...over };
  }
  private gen = 0;
  /** One job: step i shows from i x stepMs; a fault stops a stop at its step (failed, with a closed code); the end is parked, or ready on a new address. */
  private run(id: string, dir: "park" | "unpark") {
    const steps = dir === "park" ? PARK : START;
    const mine = ++this.gen;
    this.set(id, { gen: mine });
    const live = () => { const s = this.get(id); return s && s.gen === mine ? s : null; };
    steps.forEach((step, i) => this.later(i * this.stepMs, () => {
      if (!live()) return;
      if (dir === "park" && this.fault === step) return this.set(id, { gen: 0, status: "park_failed", failure_code: "snapshot_not_ready", job: { direction: dir, step, failed_step: step, cancel_requested: false } });
      this.set(id, { status: dir === "park" ? "parking" : "starting", job: { direction: dir, step, failed_step: null, cancel_requested: false } });
    }));
    this.later(steps.length * this.stepMs, () => {
      if (live()) this.set(id, dir === "park" ? { status: "parked", job: null, failure_code: null, public_ipv4: null } : { status: "ready", job: null, failure_code: null, public_ipv4: `203.0.113.${20 + this.n}` });
    });
  }
  /** A created server walks creating, booting, installing, registering, ready. */
  private boot(id: string) {
    ["booting", "installing", "registering", "ready"].forEach((status, i) => this.later((i + 1) * this.stepMs, () => { if (this.get(id)?.status !== "deleted") this.set(id, { status, status_at: new Date().toISOString() }); }));
  }
  async install(page: Page): Promise<void> {
    await page.route("**/api/v1/events", () => new Promise<void>(() => {}));
    await page.route((u) => u.pathname === "/api/machines" || u.pathname.startsWith("/api/runners") || (u.pathname.startsWith("/api/v1/") && u.pathname !== "/api/v1/events") || u.pathname === "/api/plans", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const p = url.pathname;
      const m = req.method();
      if (p === "/api/machines") return json(route, 200, { machines: [] });
      if (p === "/api/runners") return json(route, 200, { runners: [], viewer: { role: "owner" }, account: { limit: 16, capacity: 8, running: 0, runner_count: 0, runner_limit: 5 }, copy: {} });
      if (p === "/api/v1/repos") return json(route, 200, { data: [], next_cursor: null });
      if (p === "/api/v1/billing/engine") return json(route, 200, { paid_quantity: 2, live_count: 1, price_usd_month: 13 });
      if (p === "/api/plans") return json(route, 200, { plans: [], engine_plan: { price_usd_month: 13 } });
      if (p === "/api/v1/machine-credentials/hetzner") {
        if (m === "GET") return json(route, 200, fx("getHetznerCredential", this.cred === "none" ? "200-none.json" : "200-connected.json"));
        return refuse(route, 422, "token_read_only"); // a connect of the read-only token: refused, nothing saved
      }
      if (p === "/api/v1/machine-ssh-keys" && m === "GET") return json(route, 200, fx("listHetznerSshKeys", "200-list.json")); // D#587: the one key a create here chooses
      if (p === "/api/v1/machine-servers/catalog") {
        const where = url.searchParams.get("location");
        return json(route, 200, fx("getHetznerCatalog", where === "fsn1" || where === "nbg1" ? `200-${where}.json` : "200-all-locations.json"));
      }
      if (p === "/api/v1/machine-servers/quote") {
        this.quotes++;
        const q = url.searchParams;
        const cat = fx("getHetznerCatalog", "200-fsn1.json");
        const at = (cat.server_types as Obj[]).find((t) => t.name === q.get("server_type"))?.locations.find((l: Obj) => l.location === q.get("location"));
        if (!at) return refuse(route, 503, "price_unavailable");
        return json(route, 200, { ...fx("quoteHetznerServer", "200-cx32-fsn1.json"), server_type: q.get("server_type"), location: q.get("location"), currency: "EUR", hourly_gross: at.hourly_gross, monthly_gross: at.monthly_gross, ipv4_monthly_gross: at.ipv4_monthly_gross });
      }
      if (p === "/api/v1/machine-servers" && m === "GET") return json(route, 200, { servers: this.view() });
      if (p === "/api/v1/machine-servers" && m === "POST") {
        const body = JSON.parse(req.postData() ?? "{}") as Obj;
        // The real create has no default for the sandbox helper answer: a body without true or false is a 422 and nothing is made.
        if (typeof body.bwrap_copy_consent !== "boolean") return json(route, 422, { error: { code: "invalid_request", message: "bwrap_copy_consent is required" } });
        const id = ID(++this.n);
        const s = this.row({ id, name: `fx-${id.slice(-8)}`, status: "creating", server_type: body.server_type, location: body.location, price: body.quoted, public_ipv4: `203.0.113.${10 + this.n}`, ssh_key_id: body.ssh_key_id, bwrap_copy_consent: body.bwrap_copy_consent, created_at: new Date().toISOString(), status_at: new Date().toISOString() });
        this.servers = [s, ...this.servers];
        this.boot(id);
        return json(route, 201, s);
      }
      const sa = p.match(/^\/api\/v1\/machine-servers\/([^/]+)(?:\/(keep|delete-orphan|park|park\/cancel|park\/retry|start|start\/cancel|start\/retry))?$/);
      if (sa) {
        const id = sa[1]!;
        const act = sa[2] ?? "delete";
        const s = this.get(id);
        if (!s) return refuse(route, 404, "not_found");
        if (act === "delete" && m === "DELETE") { const code = this.remove(id); return code === 202 ? json(route, 202, {}) : refuse(route, code, code === 409 ? "park_in_progress" : "not_found"); }
        if (act === "keep") { this.set(id, { kept: true }); return json(route, 200, {}); }
        if (act === "park") {
          this.set(id, { status: "parking", job: { direction: "park", step: "pausing", failed_step: null, cancel_requested: false } });
          this.run(id, "park");
          return json(route, 200, {});
        }
        if (act === "park/retry") {
          this.set(id, { status: "parking", failure_code: null, job: { direction: "park", step: "pausing", failed_step: null, cancel_requested: false } });
          this.run(id, "park");
          return json(route, 200, {});
        }
        if (act === "start") {
          this.set(id, { status: "starting", job: { direction: "unpark", step: "creating", failed_step: null, cancel_requested: false } });
          this.run(id, "unpark");
          return json(route, 200, {});
        }
      }
      return refuse(route, 404, "not_found");
    });
  }
}
