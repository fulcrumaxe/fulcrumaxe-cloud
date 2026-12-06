// apps/workspace/e2e/helpers/onboarding-fleet.ts
//
// What J4 (phishing guard and isolation) needs beyond MockOnboarding: several machines and projects, the placement rule (one project per machine, on every tier), Remove, and the real
// /link page. The J1 machine already hosts project A (a finished J1). Every placement starts from the project step, the way a new setup would. A dry run stands in for the cloud only:
// what a machine itself would see (its job claim, the cross-repo `gh api`, the VM-to-VM probe) is the mock's recorded answer, and the journey labels those numbers `fixture`.
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { LINK_CODE, MACHINE, REPO, ROOT, MockOnboarding, runnerDto, sandboxRow, sandboxesDto, type Reply } from "./onboarding-journey";

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const MACHINE_B = "Second VM";
export const LINK_CODE_B = "WXYZ-5678";
export const PROJECT_A = REPO;
export const PROJECT_B = { id: "99999999-9999-4999-8999-999999999992", name: "acme/gadgets", ghId: 812345680 };
export const PROJECT_C = { id: "99999999-9999-4999-8999-999999999993", name: "acme/sprockets", ghId: 812345681 };
type Project = typeof REPO;
interface Machine { id: string; name: string; revoked: boolean; project: Project | null; code: string }
const err = (status: number, code: string): Reply => ({ status, json: { error: { code, message: "server text that must never be shown", request_id: "r" } } });

export class MockFleet extends MockOnboarding {
  machines: Machine[] = [{ id: "44444444-4444-4444-8444-444444444441", name: MACHINE, revoked: false, project: PROJECT_A, code: LINK_CODE }];
  /** Every answer the place route gave, in order: the status and the closed code. */
  placements: Array<{ repo: string; machine: string; status: number; code: string }> = [];
  /** Work waiting for a machine: one job for project A. A machine claims only the jobs of the project it hosts. */
  jobs = [{ repo: PROJECT_A.id }];
  /** The probes the guest isolation answers: a session VM against the address of a concurrent job VM on its own machine (B-4). */
  probes: Array<{ from: string; to: string; answer: string }> = [];
  constructor() {
    super(true);
    this.paid = true;
    this.stage = "linked";
  }
  private machine = (id: string) => this.machines.find((m) => m.id === id);
  private live = () => this.machines.filter((m) => !m.revoked);
  /** What the machine's own claim would answer: the jobs of the project it hosts, and none for a revoked machine. */
  claimable(id: string): number {
    const m = this.machine(id);
    return m && !m.revoked && m.project ? this.jobs.filter((j) => j.repo === m.project!.id).length : 0;
  }
  /** B-4: the session VM of a machine reaching a job VM of the same machine. The guest network refuses it; a dry run only records that answer. */
  probe(id: string): string {
    const answer = "refused";
    this.probes.push({ from: `session@${id}`, to: `job-vm@${id}`, answer });
    return answer;
  }
  private runnerOf(m: Machine): Obj {
    const gone = m.revoked;
    return runnerDto({
      id: m.id, name: m.name, state: gone ? "revoked" : "online_idle", state_note: gone ? "Revoked" : null, controls: gone ? null : runnerDto().controls, capacity: gone ? null : runnerDto().capacity,
      repos: m.project && !gone ? [{ id: m.project.id, name: m.project.name }] : [], linked_at: "2026-12-05T10:00:00.000Z", linked_from_ip: "203.0.113.9",
      sandboxes: sandboxesDto(m.project && !gone ? [sandboxRow(`fx-engine-${m.project.ghId}`, 1)] : []),
    });
  }
  handle(method: string, path: string, search = "", body: Obj = {}): Reply | null {
    const ok = (json: unknown, status = 200): Reply => { this.requests.push(`${method} ${path}`); return { status, json }; };
    const at = path.match(/^\/api\/runners\/repos\/([^/]+)\/place$/);
    const rm = path.match(/^\/api\/runners\/([^/]+)\/remove$/);
    if (path === "/api/runners" && method === "GET") {
      return ok({ runners: this.machines.map((m) => this.runnerOf(m)), viewer: { role: "owner" }, account: { limit: 16, capacity: 16, running: 0, runner_count: this.live().length, runner_limit: 5 }, copy: {} });
    }
    if (path === "/api/machines") return ok({ machines: this.live().map((m) => ({ id: m.id, name: m.name, tier: "microvm", kvm: "present", live: true, claude: true, running: m.project ? { name: m.project.name, repo_id: m.project.id } : null })) });
    if (path === "/api/runners/repos/picker") {
      const placed = this.machines.filter((m) => !m.revoked).map((m) => m.project?.id);
      return ok({ repos: [PROJECT_B, PROJECT_C, PROJECT_A].filter((p) => !placed.includes(p.id)).map((p) => ({ id: p.id, name: p.name, visibility: "private", active_preset: null })), owners: [], owners_unknown: false });
    }
    if (at) {
      const m = this.machine(String(body.runner_id));
      const repo = [PROJECT_A, PROJECT_B, PROJECT_C].find((p) => p.id === at[1]);
      this.requests.push(`${method} ${path}`);
      const answer = !m || !repo ? err(404, "not_found") : m.revoked ? err(409, "machine_not_eligible") : m.project ? err(409, "machine_single_project") : null;
      if (answer === null) { m!.project = repo!; }
      this.placements.push({ repo: repo?.name ?? "", machine: m?.name ?? "", status: answer?.status ?? 200, code: answer ? (answer.json as Obj).error.code : "" });
      return answer ?? { status: 200, json: { setup_id: "3c1c0b7e-5f0a-4c1e-9b1f-0a1b2c3d4e5f", repo_id: repo!.id, runner_id: m!.id, kind: "existing", phase: "survey", operate_enabled: false } };
    }
    if (path === "/api/v1/runners/device/lookup") {
      return body.user_code === LINK_CODE_B ? ok({ facts: { hostname: MACHINE_B, os: "linux", arch: "x64", kvm: true }, warning: "Only link a machine you control." }) : (this.requests.push(`${method} ${path}`), err(404, "code_not_found"));
    }
    if (path === "/api/v1/runners/device/approve") {
      if (body.user_code !== LINK_CODE_B || body.confirm !== true || this.machines.some((m) => m.code === LINK_CODE_B)) return err(404, "code_not_found");
      const id = "44444444-4444-4444-8444-444444444442";
      this.machines.push({ id, name: MACHINE_B, revoked: false, project: null, code: LINK_CODE_B });
      return ok({ runner_id: id });
    }
    if (rm && method === "POST") {
      const m = this.machine(rm[1]);
      if (!m) return err(404, "not_found");
      if (m.revoked) return err(409, "runner_revoked");
      m.revoked = true;
      return ok({ id: m.id, revoked: true });
    }
    return super.handle(method, path, search, body);
  }
}

// ── The real /link page ──
let linkBundle: Promise<string> | null = null;
/** The page's own component (apps/web/app/link/page.tsx and LinkForm.tsx), bundled for the browser, so the dry run reads the real field and the real buttons. */
function bundleLinkPage(): Promise<string> {
  if (linkBundle) return linkBundle;
  const web = join(ROOT, "apps", "web");
  const { build } = createRequire(join(web, "package.json"))("esbuild") as typeof import("esbuild");
  const entry = `import { createElement as h } from "react";import { createRoot } from "react-dom/client";import Page from "./app/link/page.tsx";createRoot(document.getElementById("root")).render(h(Page));`;
  linkBundle = build({ stdin: { contents: entry, resolveDir: web, loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' } })
    .then((r) => r.outputFiles[0]!.text);
  return linkBundle;
}
/** Serves /link as the real component with no input from its address; the device routes it calls are the mock's. */
export async function installLinkPage(page: Page): Promise<void> {
  const js = await bundleLinkPage();
  await page.route((u) => u.pathname === "/link.js", (route) => route.fulfill({ contentType: "text/javascript", body: js }));
  await page.route((u) => u.pathname === "/link", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Link a machine</title><div id="root"></div><script src="/link.js"></script>` }));
}
