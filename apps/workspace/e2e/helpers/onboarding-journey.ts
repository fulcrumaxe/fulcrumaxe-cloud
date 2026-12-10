// apps/workspace/e2e/helpers/onboarding-journey.ts
//
// What the onboarding journeys (J1 here; J3, J4, J5, J-TW stack on it) share: the gate (a live run needs FX_JOURNEY_ONBOARDING_LIVE=1 and a staging origin, anything else is a dry run that
// touches nothing real), the ledger (rows say `dry` or `live`, with a label), the numbers only the VM can give, and MockOnboarding, a stateful stand-in for the onboarding, machine, setup,
// install-PR and fleet routes, as MockHz is for Hetzner. It moves one setup through machine, survey, plan, install, finish. The staging origin rules are helpers/journey.ts's.
// Every answer is checked against the api package's response schemas where the operation is published (the rest, internal session routes, are listed in `unpublished`).
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { isStagingHost, stagingOrigin, storageStateFile } from "./journey";
import { engineTrack, withEngine, type OnboardingBody } from "./onboarding-body";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const fx = (...p: string[]) => JSON.parse(readFileSync(join(ROOT, "packages", "api", "fixtures", "v1", ...p), "utf8"));
export const LIVE = process.env.FX_JOURNEY_ONBOARDING_LIVE === "1";
/** How long one wait may take: a live setup runs minutes (the install, then Live within 180 s); a dry run waits seconds. */
export const WAIT = LIVE ? Number(process.env.JOURNEY_WAIT_MS ?? 20 * 60_000) : 30_000;

// ── The gate ──
const LIVE_VARS = ["JOURNEY_ORIGIN", "JOURNEY_CONFIRM_ORIGIN", "JOURNEY_STORAGE_STATE", "JOURNEY_MACHINE_FILE"] as const;
/** The live settings, or a throw naming every missing variable (and refusing a non-staging origin or a missing sign-in file). `env` is injectable for tests. */
export function liveSettings(env: Record<string, string | undefined> = process.env): { origin: string; storageState: string; machineFile: string } {
  if (env.FX_JOURNEY_ONBOARDING_LIVE !== "1") throw new Error("a live onboarding run needs FX_JOURNEY_ONBOARDING_LIVE=1");
  const missing = LIVE_VARS.filter((k) => (env[k] ?? "") === "");
  if (missing.length > 0) throw new Error(`a live onboarding run needs ${missing.join(", ")}`);
  return { origin: stagingOrigin(env), storageState: storageStateFile(env), machineFile: env.JOURNEY_MACHINE_FILE! };
}
/** The gate every test starts with: a live run is only ever on a staging host, and a dry run never is (a mock on a staging page would hide what it was pointed at). */
export function gate(baseURL: string | undefined, live = LIVE): void {
  const host = (() => { try { return new URL(baseURL ?? "").hostname; } catch { return ""; } })();
  if (live && !isStagingHost(host)) throw new Error(`FX_JOURNEY_ONBOARDING_LIVE=1 needs a staging host, got "${host}". Run through playwright.onboarding-journeys.config.ts`);
  if (!live && isStagingHost(host)) throw new Error("a staging host without FX_JOURNEY_ONBOARDING_LIVE=1: refusing to run a dry run against it");
}

// ── The ledger and the VM's numbers ──
const LEDGER = process.env.JOURNEY_LEDGER ?? "test-results/onboarding-ledger.jsonl";
const LABEL = LIVE ? process.env.JOURNEY_LABEL ?? "nested" : "mock";
/** One ledger row, appended as a JSON line and echoed. `label` is `nested`, `real-hetzner` or `dev install` live, and `mock` in a dry run. */
export function ledger(journey: string, name: string, value: number | string | boolean, source: "ui" | "machine" | "fixture" | "api" = "ui"): void {
  const row = JSON.stringify({ at: new Date().toISOString(), mode: LIVE ? "live" : "dry", label: LABEL, journey, name, value, source });
  mkdirSync(dirname(LEDGER), { recursive: true });
  appendFileSync(LEDGER, row + "\n");
  console.log("LEDGER " + row);
}
/** A number only the VM can give (preflight counts, `fx-engine-<id>` names). Live: JOURNEY_MACHINE_FILE's `<journey>.<name>`, and its absence fails the journey. Dry: the mock's value. */
export function machineNumber(journey: string, name: string, dry: number | string, env: Record<string, string | undefined> = process.env, live = LIVE): number | string {
  let v: number | string = dry;
  if (live) {
    const file = env.JOURNEY_MACHINE_FILE ?? "";
    const given = file === "" ? undefined : (JSON.parse(readFileSync(file, "utf8")) as Obj)[`${journey}.${name}`];
    if (given === undefined) throw new Error(`machine number ${journey}.${name} was not supplied in JOURNEY_MACHINE_FILE`);
    v = given;
  }
  ledger(journey, name, v, live ? "machine" : "fixture");
  return v;
}
export const say = (journey: string, text: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${journey}: ${text}`);

// ── The contract: each answer is validated against the api package's published response schema ──
const apiRequire = createRequire(join(ROOT, "packages", "api", "package.json"));
const OPENAPI = JSON.parse(readFileSync(join(ROOT, "packages", "api", "openapi.json"), "utf8")) as Obj;
const ajv = new (apiRequire("ajv/dist/2020.js").Ajv2020)({ strict: false, logger: false });
const compiled = new Map<string, (d: unknown) => boolean>();
/** The error text for `body` against the published `status` response of `METHOD path`, or "" when it fits. A path or status the document does not publish is itself an error. */
export function contractError(method: string, path: string, status: number, body: unknown): string {
  const schema = OPENAPI.paths?.[path]?.[method.toLowerCase()]?.responses?.[String(status)]?.content?.["application/json"]?.schema;
  if (!schema) return `${method} ${path} ${status} is not a published response`;
  const key = `${method} ${path} ${status}`;
  if (!compiled.has(key)) compiled.set(key, ajv.compile(schema));
  const check = compiled.get(key)!;
  return check(body) ? "" : ajv.errorsText((check as unknown as { errors?: unknown[] }).errors as never);
}

// ── The mock ──
const IDS = {
  runner: "44444444-4444-4444-8444-444444444441", repo: "99999999-9999-4999-8999-999999999991", setup: "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f", draft: "66666666-6666-4666-8666-666666666666",
  run: "77777777-7777-4777-8777-777777777777", me: "33333333-3333-4333-8333-333333333333",
};
export const REPO = { id: IDS.repo, name: "acme/widgets", ghId: 812345679 };
export const MACHINE = "Nested VM";
export const SANDBOX = `fx-engine-${REPO.ghId}`;
export const LINK_CODE = "ABCD-1234";
/** The clock fix line of the runner's preflight (the cloud's one fixed sentence), the one expected warning of a fresh VM. */
export const CLOCK_FIX = "This machine's clock is off. Turn on time sync (`timedatectl set-ntp true`)";
export const PREFLIGHT = { total: 16, ok: 15, warn: 1, fail: 0 };
export const PR_NUMBER = 12;
export const PR_URL = "https://github.com/acme/widgets/pull/12";
const PLANS = JSON.parse(readFileSync(join(ROOT, "apps", "workspace", "e2e", "plans-fixture.json"), "utf8"));
const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
const err = (status: number, code: string) => ({ status, json: { error: { code, message: "server text that must never be shown", request_id: "r" } } });
export type Reply = { status: number; json: unknown };
export type Stage = "unlinked" | "linking" | "linked" | "placed" | "surveying" | "draft" | "installing" | "await_merge" | "finishing" | "live" | "removing" | "removed";
const ORDER: Stage[] = ["unlinked", "linking", "linked", "placed", "surveying", "draft", "installing", "await_merge", "finishing", "live", "removing", "removed"];

/** A sandbox row as the runner reports it. */
export const sandboxRow = (name: string, snapshots: number): Obj => ({ name, state: "running", created_at: new Date().toISOString(), last_used_at: new Date().toISOString(), disk_bytes: 1_500_000_000, snapshot_count: snapshots, snapshot_newest_secs: 60 });
export const sandboxesDto = (box: Obj[]): Obj => ({ status: "current", seen_at: new Date().toISOString(), can_command: true, limits: { vms: 4, vcpus: 16, memory_mb: 32768, templates: [] }, sandboxes: box, commands: [] });
/** One runner as GET /api/runners lists it (defaults: the J1 machine, online, no repos); `over` replaces any field. */
export function runnerDto(over: Obj = {}): Obj {
  const ok = { allowed: true, reason: null };
  return {
    id: IDS.runner, credential_mode: "subscription", registered_by: { id: IDS.me, name: "Owner" }, binary_version: "0.9.1", last_seen_at: new Date().toISOString(), state: "online_idle", state_note: null, revoked_reason: null, sandbox_unavailable: null,
    plan_consent: { granted: false, changed_at: null }, can_change_plan_consent: true, repos: [], running: { light: 0, heavy: 0 },
    capacity: { light: { limit: 8, in_use: 0 }, heavy: { limit: 4, in_use: 0 }, total_limit: 8, limited_by: null }, load_label: null, provisioning: null, name: MACHINE, has_name: true, labels: [],
    facts: { os: "linux", arch: "x64", engine: "microvm", preflight: [{ code: "clock_skew", fix: CLOCK_FIX }] }, current_runs: [], paused: false, draining: false,
    controls: { pause: ok, drain: ok, resume: { allowed: false, reason: "Not paused." }, rename: ok, remove: ok }, register_again: null, sandboxes: sandboxesDto([]), ...over,
  };
}

export class MockOnboarding {
  stage: Stage = "unlinked";
  paid = false;
  admin = true;
  delays = { link: 1500, survey: 1500, install: 1500, finish: 4000, remove: 1500 };
  /** The approval, merge and finish instants the journeys time. */
  at: Record<string, number> = {};
  checkout: string | null = null;
  prd = "# Widgets\n\nWhat the survey read from the repository.";
  rows = [["A1", "Set up the build", "S"], ["B2", "Add the first feature", "M"], ["C3", "Document it", "S"]].map(([k, t, s]) => ({ row_key: k, title: t, summary: `Does ${k}`, size: s, depends_on: [], keep: true }));
  version = 1;
  discussions: Obj[] = [];
  /** The install job's progress rows, as the runner reports them (the page does not list them): every one `ok` before the pull request opens. */
  subSteps: Array<{ id: string; state: string }> = [];
  /** Every request (method and path) and every answer checked against a published schema; `failures` must stay empty. */
  requests: string[] = [];
  validated: string[] = [];
  unpublished = new Set<string>();
  failures: string[] = [];
  private timers: NodeJS.Timeout[] = [];
  private queue: Array<() => void> = [];
  private frame: string | null = null;
  private pokeTimer: NodeJS.Timeout | null = null;
  constructor(private manual = false) {}
  private reached = (s: Stage) => ORDER.indexOf(this.stage) >= ORDER.indexOf(s);
  protected go(s: Stage) { this.stage = s; this.frame = `id: c-${Date.now()}\nevent: setup.changed\ndata: ${JSON.stringify({ id: "e1", type: "setup.changed", created_at: new Date().toISOString(), data: { setup_id: IDS.setup } })}\n\n`; }
  protected later(ms: number, fn: () => void) {
    if (this.manual) { this.queue.push(fn); return; }
    this.timers.push(setTimeout(fn, ms));
  }
  subStepsOk = () => this.subSteps.filter((x) => x.state === "ok").length;
  subStepsFailed = () => this.subSteps.filter((x) => x.state !== "ok").length;
  /** Runs every waiting transition now (unit tests; a browser run lets the timers do it). */
  flush() { while (this.queue.length > 0) this.queue.shift()!(); }
  dispose() { for (const t of this.timers) clearTimeout(t); if (this.pokeTimer) clearInterval(this.pokeTimer); this.timers = []; }

  private get placed() { return this.reached("placed") && this.stage !== "removed"; }
  private get gate() { return this.paid ? undefined : "plan_required"; }
  private onboarding(): Obj {
    const s = this.stage;
    const live = s === "live" || s === "removing";
    const states: Record<string, string> = {};
    if (s === "unlinked" || s === "linking") states.machine = "active";
    else Object.assign(states, { machine: "done", claude: "done", github_app: "done" });
    if (!this.placed) { if (this.reached("linked")) states.project = "active"; }
    else {
      states.project = "done";
      if (["placed", "surveying", "draft"].includes(s)) states.plan = "active";
      else Object.assign(states, { plan: "done", install: s === "installing" || s === "await_merge" ? "active" : "done", live: live ? "done" : s === "finishing" ? "active" : "pending" });
      if (live) Object.assign(states, { install: "done" });
    }
    const install = s === "await_merge" ? { setup_id: IDS.setup, pr_number: PR_NUMBER, pr_state: "open" } : s === "finishing" || live ? { setup_id: IDS.setup, pr_number: PR_NUMBER, pr_state: "merged" } : undefined;
    const steps = engineTrack(states, { tier: this.reached("linked") && s !== "linking" ? "microvm" : null, ...(this.reached("linked") && s !== "linking" ? { kvm: "present" as const } : {}), ...(install ? { install } : {}) })
      .map((x) => (x.step === "project" && x.state === "active" && this.gate ? { ...x, plan_gate: this.gate } : x));
    const phase = { placed: "survey", surveying: "survey", draft: "plan", installing: "install", await_merge: "await_merge", finishing: "finish", live: "done", removing: "done", removed: "removed" }[s as string];
    const setup = phase ? { id: IDS.setup, phase, state: phase === "survey" ? "started" : "ok", survey_run_id: s === "surveying" || s === "draft" ? IDS.run : null, repo_id: IDS.repo, kind: "existing", failure_reason: null } : undefined;
    const body = withEngine(fx("getOnboarding", "200-new.json") as OnboardingBody, steps);
    return { ...body, tracks: [body.tracks[0], { ...body.tracks[1], ...(setup ? { setup } : {}) }] };
  }
  private runner(): Obj {
    const box = !this.reached("finishing") || this.stage === "removed" ? [] : [sandboxRow(SANDBOX, 1)];
    return runnerDto({ repos: this.placed ? [{ id: IDS.repo, name: REPO.name }] : [], sandboxes: sandboxesDto(box) });
  }
  private repos(): Obj {
    const removal = this.stage === "removing" ? { state: "removing", machine_name: MACHINE, failure_code: null } : null;
    return { data: [{ id: IDS.repo, product: "widgets", gh_repo_id: REPO.ghId, install_state: "installed", app_kind: "team", full_name: REPO.name, removal, github_identity: "app", carry: null }], next_cursor: null };
  }
  private draft(): Obj {
    return { setup: { phase: this.stage === "draft" ? "plan" : "install", state: "ok" }, draft: { id: IDS.draft, version: this.version, source: "survey", status: this.stage === "draft" ? "draft" : "approved", prd_md: this.prd, roadmap: this.rows, created_at: "2026-12-05T10:00:00.000Z" }, review_mode: "standard" };
  }
  private summary(): Obj {
    const cat = (id: string, label: string, n: number) => ({ id, label, files: n, added_files: n, changed_files: 0, additions: n * 10, deletions: 0 });
    return { setup_id: IDS.setup, pr_number: PR_NUMBER, head_sha: "a".repeat(40), merged: this.stage !== "await_merge", pr_url: PR_URL, totals: { files: 6, added_files: 6, changed_files: 0, additions: 60, deletions: 0 },
      categories: [cat("plan", "Your project plan (`docs/PRD.md`, roadmap)", 3), cat("team", "The team's settings (`.autonomous-team/`)", 2), cat("hook", "The sandbox hook", 1)], paths: ["docs/PRD.md", ".autonomous-team/config.json", "hooks/sandbox.py"] };
  }

  /** The route table. Returns null for a path that is not this mock's. `published` is the api path template to check the answer against, or none for an internal session route. */
  handle(method: string, path: string, _search = "", body: Obj = {}): Reply | null {
    this.requests.push(`${method} ${path}`);
    const ok = (json: unknown, published?: string, status = 200): Reply => {
      if (published) {
        const bad = contractError(method, published, status, json);
        if (bad) this.failures.push(`${method} ${published}: ${bad}`); else this.validated.push(`${method} ${published}`);
      } else this.unpublished.add(`${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`);
      return { status, json };
    };
    const m = (re: RegExp) => path.match(re);
    if (path === "/api/v1/onboarding" && method === "GET") return ok(this.onboarding(), "/api/v1/onboarding");
    if (path === "/api/v1/onboarding/track") return ok({ ok: true });
    if (path === "/api/plans") return ok({ ...PLANS, plans: PLANS.plans, engine_plan: { price_usd_month: 31 }, viewer: { is_owner: true, partner_billed: false } });
    if (path === "/api/runners") return ok({ runners: this.reached("linked") ? [this.runner()] : [], viewer: { role: "owner" }, account: { limit: 16, capacity: 8, running: 0, runner_count: this.reached("linked") ? 1 : 0, runner_limit: 5 }, copy: {} });
    if (path === "/api/machines") return ok({ machines: this.reached("linked") ? [{ id: IDS.runner, name: MACHINE, tier: "microvm", kvm: "present", live: true, claude: true, running: this.placed ? { name: REPO.name, repo_id: IDS.repo } : null }] : [] });
    if (path === "/api/runners/repos/picker") return ok({ repos: this.placed ? [] : [{ id: IDS.repo, name: REPO.name, visibility: "private", active_preset: null }], owners: [], owners_unknown: false });
    if (path === "/api/v1/engine/settings") return ok({ watch_enabled: true, operate_enabled: true, can_edit: true, repos: [] }, "/api/v1/engine/settings");
    if (path === "/api/v1/repos" && method === "GET") return ok(this.repos(), "/api/v1/repos");
    if (m(/^\/api\/v1\/repos\/[^/]+\/settings$/)) return ok(fx("getRepoSettings", "200-ok.json"), "/api/v1/repos/{id}/settings");
    if (m(/^\/api\/v1\/repos\/[^/]+\/twin$/)) return err(404, "not_found");
    if (path === "/api/v1/machine-servers") return ok({ servers: [] });
    if (path === "/api/v1/discussions") return ok({ data: this.discussions, next_cursor: null }, "/api/v1/discussions");
    if (path === "/api/v1/billing/checkout-session") {
      this.checkout = `cs_test_${Date.now()}`;
      return ok({ url: `https://checkout.stripe.com/c/pay/${this.checkout}` }, "/api/v1/billing/checkout-session");
    }
    if (path === "/api/v1/runners/device/lookup") return body.user_code === LINK_CODE ? ok({ facts: { hostname: MACHINE, os: "linux", arch: "x64", kvm: true }, warning: "Only link a machine you control." }) : err(404, "code_not_found");
    if (path === "/api/v1/runners/device/approve") {
      if (body.user_code !== LINK_CODE || body.confirm !== true) return err(404, "code_not_found");
      this.at.approve = Date.now();
      this.go("linking");
      this.later(this.delays.link, () => { this.at.machine = Date.now(); this.go("linked"); });
      return ok({ runner_id: IDS.runner });
    }
    if (m(/^\/api\/runners\/repos\/[^/]+\/place$/)) {
      if (!this.paid) return err(402, "engine_quantity");
      this.go("placed");
      return ok({ setup_id: IDS.setup });
    }
    const s = m(/^\/api\/v1\/setups\/[^/]+\/(.*)$/)?.[1];
    if (s === "survey/start") {
      this.go("surveying");
      this.later(this.delays.survey, () => this.go("draft"));
      return ok({ run_id: IDS.run });
    }
    if (s === "draft" && method === "GET") return this.reached("draft") && this.stage !== "surveying" ? ok(this.draft()) : err(404, "not_found");
    if (s === "draft" && method === "PUT") {
      if (body.version !== this.version) return err(409, "draft_conflict");
      this.prd = body.prd_md; this.rows = body.roadmap; this.version++;
      return ok({ version: this.version });
    }
    if (s === "draft/approve") {
      this.go("installing");
      this.later(this.delays.install, () => {
        this.at.pr = Date.now();
        this.subSteps = ["engine_fetch", "plan_fetch", "sandbox_boot", "workspace_in", "bootstrap", "preflight", "wiring", "deps", "labels", "sandbox_hook", "bundle", "push", "pr_open"].map((id) => ({ id, state: "ok" }));
        this.go("await_merge");
      });
      return ok({ approved: true, draft_id: IDS.draft, version: this.version, review_mode: "standard", install: { job_id: "j1", attempt: 1 }, gate: null, install_error: null });
    }
    if (s === "install/summary") return ok(this.summary());
    if (s === "install/merge") {
      this.at.merge = Date.now();
      this.go("finishing");
      this.later(this.delays.finish, () => {
        this.at.live = Date.now();
        this.discussions = this.rows.filter((r) => r.keep).map((r, i) => ({ id: `11111111-1111-4111-8111-11111111111${i}`, number: i + 1, root_work_item_id: `22222222-2222-4222-8222-22222222222${i}`, kind: "feature", title: r.title, visibility: "private", security: false, provenance: "internal", created_at: new Date().toISOString() }));
        this.go("live");
      });
      return ok({ setup_id: IDS.setup, pr_number: PR_NUMBER, merged: true, already: false });
    }
    if (m(/^\/api\/runners\/repos\/[^/]+\/remove$/)) {
      this.go("removing");
      this.later(this.delays.remove, () => { this.discussions = []; this.go("removed"); });
      return ok({ repo_id: IDS.repo, runner_id: IDS.runner, machine_parts: "queued", already_removed: false, pr: null });
    }
    return null;
  }
  /** What a click on the strict stand-in checkout page may do: only the session this mock issued, and only after the test card. */
  pay(session: string, card: string): boolean {
    if (this.checkout !== null && session === this.checkout && card.replace(/\s/g, "") === "4242424242424242") { this.paid = true; return true; }
    return false;
  }
  async install(page: Page): Promise<void> {
    await page.route((u) => u.pathname.startsWith("/api/") && u.pathname !== "/api/cloud/auth/me" && !u.pathname.startsWith("/api/v1/events"), (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const r = this.handle(req.method(), u.pathname, u.search, req.method() === "GET" ? {} : ((req.postDataJSON() ?? {}) as Obj));
      if (r) return route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.json) });
      return u.pathname.startsWith("/api/v1/") ? route.fulfill({ json: { data: [], next_cursor: null } }) : route.fallback();
    });
    await page.route("**/api/cloud/auth/me", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), workspace_access: this.paid ? "open" : "no_subscription", is_admin: this.admin } });
    });
    // The live stream: a queued frame is handed over once, and a poke makes the page reopen the stream (the same trick the Team specs use).
    await page.route("**/api/v1/events", (route) => {
      const body = this.frame ?? "event: idle\ndata: {}\n\n";
      this.frame = null;
      return route.fulfill({ status: 200, contentType: "text/event-stream", headers: { "cache-control": "no-store" }, body });
    });
    this.pokeTimer = setInterval(() => { if (this.frame !== null) page.evaluate(() => window.dispatchEvent(new Event("pointerdown"))).catch(() => {}); }, 250);
    // The document carries the production CSP, and a return from the stand-in checkout is what makes the account pay.
    await page.route((u) => u.pathname === "/", async (route) => {
      const sid = new URL(route.request().url()).searchParams.get("checkout_session");
      if (sid) this.paid = this.paid || (this.checkout !== null && sid === this.checkout);
      const res = await route.fetch();
      await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
    });
    // The strict stand-in for the provider's page: test mode only, the one test card, and it returns to the app with the session it was opened for.
    await page.route("https://checkout.stripe.com/**", (route) => {
      const sid = new URL(route.request().url()).pathname.split("/").pop();
      const back = new URL("/", page.url()).href + "?checkout_session=" + sid;
      return route.fulfill({ contentType: "text/html", body: `<title>Test mode checkout</title><p>Test mode</p><input id="card" aria-label="Card number"><button id="pay" type="button">Pay</button><script>document.getElementById("pay").onclick=()=>{if(document.getElementById("card").value.replace(/\\s/g,"")==="4242424242424242")location.href=${JSON.stringify(back)}};</script>` });
    });
  }
}

// ── What the journey specs share on the page ──
/** A call to the app's own API from the page, with its session (a live run) or through the mock's routes (a dry run). */
export async function api(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return page.evaluate(async ([m, p, b]) => {
    const r = await fetch(p as string, { method: m as string, headers: { Accept: "application/json", "Content-Type": "application/json" }, credentials: "same-origin", body: b === null ? undefined : JSON.stringify(b) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, path, body ?? null] as const).then((r) => r as { status: number; body: any }); // eslint-disable-line @typescript-eslint/no-explicit-any
}
/** Opens an app's window and waits for it to settle (the shell puts the saved windows back 200 ms after the desktop is up, so a window is never pressed before that). */
export async function openApp(page: Page, id: string) {
  await page.evaluate(() => new Promise<void>((done) => setTimeout(done, 400)));
  await page.evaluate((a) => (window as unknown as { FULCWM: { open: (x: string) => void } }).FULCWM.open(a), id);
  await expect(page.locator(`#windows-container .fulc-window[data-app-id="${id}"]`)).toBeVisible();
  await expect(page.locator(`#windows-container .fulc-window[data-app-id="${id}"]`)).not.toHaveClass(/opening/);
}
