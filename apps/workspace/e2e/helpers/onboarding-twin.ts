// apps/workspace/e2e/helpers/onboarding-twin.ts
//
// What J-TW (the private twin, D#845 ON-17a4) needs beyond MockOnboarding: a public repo and its twin, the twin's own routes (create, read, check, merge, pause, resume, paths, issues) and the three
// jobs a runner takes only when its hello lists `twin_v1` (seed, publish, sync). The page reads the twin's state and counts; the pull requests and the two repos' contents are GitHub's, so a dry
// run takes the mock's recorded answer for them (`engineMergesPr`, `publicEdit`, `engineMergesSync` and the four visibility changes are the fixture's stand-ins for a real engine merge, a real commit
// on the public repo and a real settings change), and a live run has the Team Lead do each one and waits for the page to show it. Every published answer is checked against the api package's schema
// (`failures` must stay empty). The twin's id, repos and shas are made up; nothing here touches a network.
import type { Page } from "@playwright/test";
import { REPO, type Reply } from "./onboarding-journey";
import { Checked } from "./onboarding-b";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const err = (status: number, code: string): Reply => ({ status, json: { error: { code, message: "server text that must never be shown", request_id: "r" } } });
export const PUBLIC = { id: "99999999-9999-4999-8999-999999999994", name: "acme/site", ghId: 812345690 };
/** The private twin is the repo the base mock places, so the survey, plan, install and finish are MockOnboarding's own. */
export const PRIVATE = { id: REPO.id, name: "acme/site-private", ghId: REPO.ghId };
export const TWIN_ID = "55555555-5555-4555-8555-555555555555";
export const PUBLISH_PR = 31;
export const SYNC_PR = 41;
export type TwinJob = "twin_seed" | "twin_publish" | "twin_sync";
type TwinState = "creating" | "seeding" | "ready" | "paused" | "refused";
const sha = (n: number) => n.toString(16).padStart(40, "0");

export class MockTwin extends Checked {
  /** What the runner's hello lists. A twin job is offered only to a runner that lists `twin_v1`; without it none is ever offered (`withheld` counts the ones that were not). */
  capabilities = ["twin_v1"];
  jobs: TwinJob[] = [];
  withheld = 0;
  twinState: TwinState | null = null;
  private seq = 1;
  publishedSha: string | null = null;
  syncedSha: string | null = null;
  publishPr: number | null = null;
  syncPr: number | null = null;
  failure: string | null = null;
  note: string | null = null;
  /** The parity check's counts: null until a check has run, never zero for "not looked". */
  mergedCount: number | null = null;
  newChangesCount: number | null = null;
  /** Merged work on the private repo that is not on the public one yet, and commits on the public repo that are not on the private one. What the next check reads. */
  mergedPending = 0;
  publicPending = 0;
  privateIsPublic = false;
  publicIsPrivate = false;
  twinDelays = { create: 600, seed: 1500, job: 800 };
  /** `manual`: the transitions wait for flush() (unit tests); a browser run lets the timers do them. */
  constructor(manual = false) {
    super(manual);
    this.paid = true;
    this.stage = "linked";
  }
  private offer(kind: TwinJob) {
    if (this.capabilities.includes("twin_v1")) this.jobs.push(kind); else this.withheld++;
  }
  private row(): Obj {
    const now = "2026-12-05T10:00:00.000000Z";
    return {
      id: TWIN_ID, public_repo_id: PUBLIC.id, private_repo_id: this.twinState === "creating" ? null : PRIVATE.id, private_name: "site-private", state: this.twinState, overlay_globs: [],
      published_private_sha: this.publishedSha, synced_public_sha: this.syncedSha, publish_pr: this.publishPr, sync_pr: this.syncPr, failure_code: this.failure,
      merged_count: this.mergedCount, new_changes_count: this.newChangesCount, note: this.note, rule_change: null, created_at: now, updated_at: now,
    };
  }
  /** What the twin sweep does on a parity check: read the two repos' difference, then (a job later) open the publish or the sync pull request. */
  private sweep() {
    this.mergedCount = this.mergedPending;
    this.newChangesCount = this.publicPending;
    if (this.mergedPending > 0 && this.publishPr === null) this.later(this.twinDelays.job, () => { this.offer("twin_publish"); this.publishPr = PUBLISH_PR; });
    if (this.publicPending > 0 && this.syncPr === null) this.later(this.twinDelays.job, () => { this.offer("twin_sync"); this.syncPr = SYNC_PR; });
  }
  // ── GitHub's and the engine's side: the fixture's stand-ins ──
  /** The engine merged one pull request on the private twin. */
  engineMergesPr() { this.mergedPending++; }
  /** Someone committed to the public repo. */
  publicEdit() { this.publicPending++; }
  /** The engine merged the sync pull request on the private twin: the public change is now in the private repo. */
  engineMergesSync() { this.syncPr = null; this.publicPending = 0; this.syncedSha = sha(++this.seq); this.newChangesCount = 0; }
  privateTurnsPublic() { this.privateIsPublic = true; this.twinState = "refused"; this.failure = "twin_not_private"; }
  privateTurnsPrivate() { this.privateIsPublic = false; }
  publicTurnsPrivate() { this.publicIsPrivate = true; this.note = "public_repo_private"; }
  publicTurnsPublic() { this.publicIsPrivate = false; this.note = null; }

  private reposList(): Obj[] {
    const item = (r: { id: string; name: string; ghId: number }) => ({ id: r.id, product: r.name.split("/")[1], gh_repo_id: r.ghId, install_state: "installed", app_kind: "team", full_name: r.name, removal: null, github_identity: "app", carry: null });
    return [item(PUBLIC), ...(this.twinState && this.twinState !== "creating" ? [item(PRIVATE)] : [])];
  }
  private answer(method: string, published: string, json: unknown, status = 200): Reply {
    return this.check(method, published, json, status);
  }
  handle(method: string, path: string, search = "", body: Obj = {}): Reply | null {
    const twinOf = path.match(/^\/api\/v1\/repos\/([^/]+)\/twin$/);
    const on = path.match(/^\/api\/v1\/twins\/([^/]+)(?:\/([a-z-]+))?$/);
    if (path === "/api/runners/repos/picker" && this.stage === "linked") {
      this.requests.push(`${method} ${path}`);
      const pick = (r: { id: string; name: string }, priv: boolean) => ({ id: r.id, name: r.name, visibility: priv ? "private" : "public", active_preset: null });
      const repos = [pick(PUBLIC, this.publicIsPrivate), ...(this.twinState && this.twinState !== "creating" ? [pick(PRIVATE, !this.privateIsPublic)] : [])];
      return { status: 200, json: { repos, owners: [{ gh_id: 77, login: "acme" }], owners_unknown: false } };
    }
    if (path === "/api/v1/repos" && method === "GET") {
      this.requests.push(`${method} ${path}`);
      return this.answer(method, path, { data: this.reposList(), next_cursor: null });
    }
    if (twinOf) {
      this.requests.push(`${method} ${path}`);
      const [, id] = twinOf;
      if (method === "POST") {
        if (id !== PUBLIC.id) return err(404, "not_found");
        if (this.twinState) return err(409, "twin_exists");
        if (body.name !== "site-private") return err(422, "validation_failed");
        this.twinState = "creating";
        this.later(this.twinDelays.create, () => { this.twinState = "seeding"; this.offer("twin_seed"); });
        this.later(this.twinDelays.create + this.twinDelays.seed, () => { this.twinState = "ready"; this.publishedSha = sha(1); this.syncedSha = sha(1); });
        return this.answer(method, "/api/v1/repos/{id}/twin", { authorize_url: "https://github.com/login/oauth/authorize?state=jtw" });
      }
      if (id !== PUBLIC.id && id !== PRIVATE.id) return err(404, "not_found");
      return this.answer(method, "/api/v1/repos/{id}/twin", { twin: this.twinState ? this.row() : null });
    }
    if (on && on[1] === TWIN_ID) {
      this.requests.push(`${method} ${path}`);
      const act = on[2] ?? "";
      const live = this.twinState === "ready";
      if (act === "paths" && method === "GET") return this.answer(method, "/api/v1/twins/{id}/paths", { overlay_globs: [], binary_globs: [], install_paths: [], fixed_roots: [], identifier_rules_path: null, plan_data_rules_path: null, revision: "r1" });
      if (act === "issues" && method === "GET") return this.answer(method, "/api/v1/twins/{id}/issues", { issues: [], can_bring: false });
      if (act === "check" && method === "POST") {
        if (!live) return err(409, "twin_state");
        this.sweep();
        return this.answer(method, "/api/v1/twins/{id}/check", this.row());
      }
      if (act === "merge" && method === "POST") {
        if (!live) return err(409, "twin_state");
        if (body.pr !== "publish" || this.publishPr === null) return err(409, "twin_no_pr");
        const pr = this.publishPr;
        this.publishPr = null;
        this.mergedPending = 0;
        this.mergedCount = 0;
        this.publishedSha = sha(++this.seq);
        return this.answer(method, "/api/v1/twins/{id}/merge", { merged: true, already: false, pr });
      }
      if (act === "pause" && method === "POST") {
        if (this.twinState !== "ready" && this.twinState !== "refused") return err(409, "twin_state");
        this.twinState = "paused";
        this.failure = null;
        return this.answer(method, "/api/v1/twins/{id}/pause", this.row());
      }
      if (act === "resume" && method === "POST") {
        if (this.twinState !== "paused") return err(409, "twin_state");
        // A resume looks at the private repo again: one that is still public holds the twin.
        if (this.privateIsPublic) { this.twinState = "refused"; this.failure = "twin_not_private"; } else this.twinState = "ready";
        return this.answer(method, "/api/v1/twins/{id}/resume", this.row());
      }
    }
    return super.handle(method, path, search, body);
  }
  /** The stand-in for GitHub's own authorize page: nothing is typed there, it sends the browser straight back to the app with the word the create adds (the way GitHub does once the owner approves). */
  async install(page: Page): Promise<void> {
    await super.install(page);
    await page.route("https://github.com/**", (route) => {
      const back = `${new URL("/", page.url()).origin}/?create=ok&repo=${PRIVATE.id}&twin=ok`;
      return route.fulfill({ contentType: "text/html", body: `<title>GitHub (stand-in)</title><p>Approved.</p><script>location.replace(${JSON.stringify(back)})</script>` });
    });
  }
}
