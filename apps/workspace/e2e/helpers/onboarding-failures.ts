// apps/workspace/e2e/helpers/onboarding-failures.ts
//
// What J3 (the seven failure families) needs beyond MockOnboarding: a project in one broken state at a time, and a repair that is pushed to the open page the way the cloud does it (a
// `setup.changed` notice, so the page reads again with no reload). Every onboarding answer is checked against the api package's published schema, as the base mock's are (`failures` must stay
// empty). What only a machine can say (that a project with no microVM helper claims nothing) is the mock's recorded answer, labelled `fixture` in the ledger; a live run reads it from JOURNEY_MACHINE_FILE.
import { MockOnboarding, contractError, type Reply } from "./onboarding-journey";
import { engineTrack } from "./onboarding-body";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const FAMILIES = ["claude_signed_out", "microvm_helper_missing", "vm_memory_low", "machine_offline", "pr_closed", "engine_checksum", "bundle_refused"] as const;
export type Family = (typeof FAMILIES)[number];
/** The runner's own fixed line for low memory (the cloud passes it through; the page words it in the closed §4 copy). */
export const MEMORY_FIX = "This machine has less than 4 GB of free memory; an engine needs 4 GB. Stop another engine or add memory";
/** The free memory the mock's low-memory machine reports (GB); the spec expects the page to show exactly this figure. */
export const MOCK_FREE_GB = 2.1;
/** How long the offline machine has been silent. The mock adds half a minute, so the page's rounded-down figure is this one however slow the run. */
export const OFFLINE_MIN = 14;
const ALL_DONE = { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done", install: "done", live: "done" };
const BEFORE_INSTALL = { machine: "done", claude: "done", github_app: "done", project: "done", plan: "done" };

export class MockFailures extends MockOnboarding {
  family: Family = "claude_signed_out";
  broken = true;
  constructor() { super(); this.paid = true; }
  /** Puts the project in `family`'s broken state, on the stage whose screen shows it. */
  begin(family: Family): void {
    this.family = family;
    this.broken = true;
    this.stage = family === "pr_closed" ? "await_merge" : family === "engine_checksum" || family === "bundle_refused" ? "installing" : "live";
  }
  /** What the person (or the Team Lead, live) does to put it right, as the cloud then tells the open page. */
  repair(): void { this.broken = false; this.go(this.stage); }
  private check(method: string, published: string, json: unknown): void {
    const bad = contractError(method, published, 200, json);
    if (bad) this.failures.push(`${method} ${published}: ${bad}`); else this.validated.push(`${method} ${published}`);
  }
  private steps(): Obj[] {
    const f = this.family;
    const extra: Obj = { tier: f === "microvm_helper_missing" && this.broken ? "standard" : "microvm", kvm: "present", ...(f === "microvm_helper_missing" && this.broken ? { helper_missing: true } : {}) };
    let states: Record<string, string> = ALL_DONE;
    if (this.broken && f !== "pr_closed" && f !== "engine_checksum" && f !== "bundle_refused") states = { machine: "done", claude: "active" };
    if (f === "pr_closed") { states = { ...BEFORE_INSTALL, install: "active" }; extra.install = { setup_id: this.setupId(), pr_number: 12, pr_state: this.broken ? "closed" : "open" }; }
    if (f === "engine_checksum" || f === "bundle_refused") { states = { ...BEFORE_INSTALL, install: this.broken ? "failed" : "active" }; extra.code = f; }
    return engineTrack(states, extra).map((s) => {
      if (s.step === "machine") return { ...s, mem_free_gb: f === "vm_memory_low" && this.broken ? MOCK_FREE_GB : 7.9, ...(f === "vm_memory_low" && this.broken ? { preflight: [{ code: "vm_memory_low", fix: MEMORY_FIX }] } : {}) };
      return s.step === "install" && f === "bundle_refused" && this.broken ? { ...s, failure: { ...(s.failure as Obj), reason: "workflow" } } : s;
    });
  }
  private setupId = () => "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f";
  handle(method: string, path: string, search = "", body: Obj = {}): Reply | null {
    const r = super.handle(method, path, search, body);
    if (r === null || method !== "GET") return r;
    const j = r.json as Obj;
    if (path === "/api/v1/onboarding") {
      const install = this.family === "engine_checksum" || this.family === "bundle_refused";
      const setup = install && j.tracks[1].setup ? { ...j.tracks[1].setup, state: this.broken ? "failed" : "started" } : j.tracks[1].setup;
      j.tracks = [j.tracks[0], { ...j.tracks[1], steps: this.steps(), ...(setup ? { setup } : {}) }];
      this.check(method, "/api/v1/onboarding", j);
    } else if (path === "/api/runners") {
      const run = j.runners[0];
      if (this.family === "machine_offline" && this.broken) Object.assign(run, { state: "offline", last_seen_at: new Date(Date.now() - (OFFLINE_MIN * 60 + 30) * 1000).toISOString() });
      if (this.family === "microvm_helper_missing" && this.broken) run.facts = { ...run.facts, engine: "standard" };
      if (this.family === "vm_memory_low" && this.broken) run.facts = { ...run.facts, preflight: [...run.facts.preflight, { code: "vm_memory_low", fix: MEMORY_FIX }] };
    } else if (path === "/api/machines") {
      const m = j.machines[0];
      if (this.family === "machine_offline" && this.broken) m.live = false;
      if (this.family === "microvm_helper_missing" && this.broken) Object.assign(m, { tier: "standard", running: null });
    }
    return r;
  }
}
