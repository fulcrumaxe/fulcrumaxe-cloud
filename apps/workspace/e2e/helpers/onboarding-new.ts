// apps/workspace/e2e/helpers/onboarding-new.ts
//
// What J2 (a new project, planned by the project interview) needs beyond MockOnboarding: Create through GitHub's authorization, the placement as `new`, and the interview's routes, which end by
// moving the setup to an interview-sourced draft. Published answers are checked against the api package's schemas, as the base mock's are (`failures` must stay empty).
import { REPO, type Reply } from "./onboarding-journey";
import { Checked } from "./onboarding-b";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const err = (status: number, code: string): Reply => ({ status, json: { error: { code, message: "server text that must never be shown", request_id: "r" } } });
export const NEW_REPO = { name: "acme/fresh", owner: { gh_id: 5, login: "acme" } };
export const INTERVIEW = { session: "88888888-8888-4888-8888-888888888888", question: { section_id: "purpose", heading: "Purpose", required: true, question_id: "purpose_one", prompt: "What is this project for?", why: "The plan starts from its goal.", max_bytes: 4000, position: 1, total: 1 } };
/** A new project: created through GitHub's authorization, placed as `new`, planned by the interview, then installed as J1's is. */
export class MockNew extends Checked {
  created = false;
  /** The live interview: none, active (a question waits), finished. */
  interview: "none" | "active" | "finished" = "none";
  answer = "";
  rev = 1;
  intents: Obj[] = [];
  constructor() { super(); this.paid = true; this.stage = "linked"; this.delays.finish = 1500; }
  private session = (): Obj => ({ id: INTERVIEW.session, created_by: REPO.id, status: this.interview === "finished" ? "finished" : "active", manifest_id: "prd", manifest_version: "1", repo_id: REPO.id, setup_id: this.setupId(), project_draft_id: null, rev: this.rev,
    answers: this.answer ? { purpose: { purpose_one: { status: "answered", text: this.answer, source: "user", at: "2026-12-06T10:00:00.000Z" } } } : {}, started_at: "2026-12-06T10:00:00.000Z", finished_at: null, updated_at: "2026-12-06T10:00:00.000Z" });
  private setupId = () => "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f"; // the base mock's one setup
  private prdText = () => `## Purpose\n\n${this.answer}\n`;
  handle(method: string, path: string, search = "", body: Obj = {}): Reply | null {
    if (path === "/api/runners/repos/picker") return { status: 200, json: { repos: this.created && (this.stage === "linked" || this.stage === "removed") ? [{ id: REPO.id, name: NEW_REPO.name, visibility: "private", active_preset: null }] : [], owners: [NEW_REPO.owner], owners_unknown: false, ...(this.created ? { new_check: { id: REPO.id, newness: "new" } } : {}) } };
    if (path === "/api/v1/repos/create-intent") {
      this.intents.push(body);
      return this.check("POST", "/api/v1/repos/create-intent", { authorize_url: "https://github.com/login/oauth/authorize?client_id=Iv1.teamclient&state=journey" });
    }
    if (path === "/api/v1/interview-manifests") return this.check("GET", "/api/v1/interview-manifests", { manifests: [{ id: "prd", version: "1", title: "Product requirements" }] });
    if (path === "/api/v1/interview-sessions" && method === "GET") return this.check("GET", "/api/v1/interview-sessions", { sessions: this.interview === "active" ? [this.session()] : [] });
    if (path === "/api/v1/interview-sessions" && method === "POST") { this.interview = "active"; return this.check("POST", "/api/v1/interview-sessions", this.session(), 201); }
    const s = path.match(/^\/api\/v1\/interview-sessions\/[^/]+(?:\/(.*))?$/);
    if (s) {
      const slug = s[1] ?? "";
      const open = this.interview !== "none";
      if (!open) return err(404, "not_found");
      if (slug === "") return this.check("GET", "/api/v1/interview-sessions/{id}", this.session());
      if (slug === "question") return this.check("GET", "/api/v1/interview-sessions/{id}/question", { session_id: INTERVIEW.session, rev: this.rev, status: this.interview === "finished" ? "finished" : "active", question: this.answer ? null : INTERVIEW.question, finish_ready: this.answer !== "", unanswered_required: this.answer ? [] : ["purpose"] });
      if (slug === "prd") return this.check("GET", "/api/v1/interview-sessions/{id}/prd", { session_id: INTERVIEW.session, rev: this.rev, status: this.interview === "finished" ? "finished" : "active", markdown: this.prdText(), title: "Product requirements", unanswered_required: this.answer ? [] : ["purpose"], finish_ready: this.answer !== "", sections: [{ section_id: "purpose", heading: "Purpose", required: true, question_ids: ["purpose_one"] }] });
      if (slug === "signals") return this.check("POST", "/api/v1/interview-sessions/{id}/signals", { outcome: "skipped", reason: "write_app_only", note: "This repository is connected with write access only, so we skip suggestions from it.", facts: [], suggestions: [] });
      if (slug === "answer") { this.answer = String(body.text ?? ""); this.rev++; return this.check("POST", "/api/v1/interview-sessions/{id}/answer", this.session()); }
      if (slug === "finish") {
        if (this.answer === "") return err(409, "finish_incomplete");
        this.interview = "finished"; this.rev++;
        this.prd = this.prdText();
        this.rows = [{ row_key: "FIRST", title: "Start the project", summary: "The first row of the plan", size: "S", depends_on: [], keep: true }];
        this.go("draft");
        return this.check("POST", "/api/v1/interview-sessions/{id}/finish", { session: this.session(), project_draft_id: "66666666-6666-4666-8666-666666666666" });
      }
      return err(404, "not_found");
    }
    const r = super.handle(method, path, search, body);
    if (!r) return r;
    const j = r.json as Obj;
    if (path === "/api/v1/onboarding" && j.tracks) {
      const setup = j.tracks[1].setup;
      // A new project's setup has no survey: it waits at the plan step, with no run and no draft until the interview is finished.
      if (setup) Object.assign(setup, { kind: "new", survey_run_id: null }, this.stage === "placed" ? { phase: "plan", state: "started" } : {});
    }
    if (path === "/api/v1/repos" && method === "GET") for (const x of j.data) x.full_name = NEW_REPO.name;
    if (/\/draft$/.test(path) && method === "GET" && r.status === 200) j.draft.source = "interview";
    if (path === "/api/runners/repos/" + REPO.id + "/place" && method === "POST") this.created = true;
    return r;
  }
  /** What the repo's history says: the PRD is the first commit on main (the install PR's own file list, from the fixture). A machine's answer live. */
  firstCommitPath = () => (this.stage === "live" || this.stage === "removing" ? "docs/PRD.md" : "");
}

