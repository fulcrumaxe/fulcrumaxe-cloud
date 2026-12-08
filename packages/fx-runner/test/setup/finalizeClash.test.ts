import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planFilePaths } from "@fulcrumaxe/runner-protocol";
import { FINALIZE, FINALIZE_PLAN_PATH_EXISTS_EXIT } from "../../src/setup/guestScripts.js";
import { renderPlanFiles } from "../../src/setup/render.js";
import { samplePlan } from "../helpers/machineJobFixture.js";

/**
 * D#845 C-A1: the real FINALIZE script, run by `sh` over a scratch repository and a stub engine (no network, no `claude`, no GitHub). A plan file whose path already holds different content in the base commit
 * is never overwritten: the script ends with `FINALIZE_PLAN_PATH_EXISTS_EXIT` and writes nothing. The same content, and files of other names, are left alone.
 */
const PLAN_FILES = [
  { path: "docs/PRD.md", content: "# Plan\n\nThe plan.\n" },
  { path: "epics/01-A1.md", content: "# Epic 1\n" },
  { path: "epics/02-B2.md", content: "# Epic 2\n" },
  { path: ".autonomous-team/roadmap.json", content: '{"approved":true}\n' },
];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (cwd: string, cmd: string, args: string[], env: Record<string, string> = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } });

function rig(existing: Record<string, string | { link: string }> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "fx-finalize-"));
  dirs.push(root);
  const W = path.join(root, "work");
  const S = path.join(root, "stage");
  mkdirSync(W, { recursive: true });
  mkdirSync(path.join(S, "engine", "scripts", "coldstart-interview"), { recursive: true });
  mkdirSync(path.join(S, "state", "p", "coldstart"), { recursive: true });
  writeFileSync(path.join(S, "engine", "scripts", "coldstart-interview", "generate.py"), "import sys\nsys.exit(0)\n");
  writeFileSync(path.join(S, "state", "p", "coldstart", "answers.json"), "{}");
  writeFileSync(path.join(S, "plan.lst"), PLAN_FILES.map((f, i) => `${i}\t${f.path}\n`).join(""));
  PLAN_FILES.forEach((f, i) => writeFileSync(path.join(S, `plan-${i}`), f.content));
  const g = (...a: string[]) => run(W, "git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a]);
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(W, "README.md"), "hello\n");
  for (const [p, v] of Object.entries(existing)) {
    mkdirSync(path.dirname(path.join(W, p)), { recursive: true });
    if (typeof v === "string") writeFileSync(path.join(W, p), v);
    else symlinkSync(v.link, path.join(W, p));
  }
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD").stdout.trim();
  const finalize = () => run(root, "sh", ["-c", FINALIZE, "fx-setup", W, S, "9.9.9", "1700000000 +0000", base], { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" });
  return { W, base, g, finalize };
}

describe("FINALIZE and a plan file that already exists (D#845 C-A1)", () => {
  it("a clean repository gets the plan files in one commit on the base", () => {
    const r = rig();
    const done = r.finalize();
    expect(done.status, done.stderr).toBe(0);
    expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8")).toBe("# Plan\n\nThe plan.\n");
    expect(readFileSync(path.join(r.W, "epics/02-B2.md"), "utf8")).toBe("# Epic 2\n");
    expect(r.g("rev-list", "--count", `${r.base}..HEAD`).stdout.trim()).toBe("1");
  });

  it("an existing docs/PRD.md with different content is kept and nothing is written or committed", () => {
    const r = rig({ "docs/PRD.md": "# My own PRD\n" });
    const done = r.finalize();
    expect(done.status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8")).toBe("# My own PRD\n");
    expect(existsSync(path.join(r.W, "epics"))).toBe(false);
    expect(r.g("rev-parse", "HEAD").stdout.trim()).toBe(r.base);
    expect(r.g("status", "--porcelain").stdout).toBe("");
  });

  it("the first clash is named on stderr, by its path and nothing else", () => {
    const r = rig({ "docs/PRD.md": "# My own PRD\n SECRET-BODY\n" });
    const done = r.finalize();
    expect(done.status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(done.stderr).toContain("fx-setup: plan_path_exists: docs/PRD.md\n");
    expect(done.stderr).not.toContain("SECRET-BODY");
    expect(r.finalize().stderr.match(/plan_path_exists:/g)).toHaveLength(1);
  });

  it("a folder that is a file names the folder", () => {
    expect(rig({ docs: "i am a file\n" }).finalize().stderr).toContain("fx-setup: plan_path_exists: docs\n");
  });

  it(".autonomous-team/roadmap.json already in the base is no clash: the cloud's layout check exempts the engine's folder, and the approved plan's roadmap replaces it", () => {
    const r = rig({ ".autonomous-team/roadmap.json": '{"mine":true}\n', ".autonomous-team/engine-install.json": "{}\n" });
    const done = r.finalize();
    expect(done.status, done.stderr).toBe(0);
    expect(readFileSync(path.join(r.W, ".autonomous-team/roadmap.json"), "utf8")).toBe('{"approved":true}\n');
    expect(readFileSync(path.join(r.W, ".autonomous-team/engine-install.json"), "utf8")).toBe("{}\n");
    expect(r.g("rev-list", "--count", `${r.base}..HEAD`).stdout.trim()).toBe("1");
  });

  it(".autonomous-team/roadmap.json that is a link in the base is a clash: nothing is written through it, and the path is named", () => {
    for (const target of ["../README.md", "nowhere"]) {
      const r = rig({ ".autonomous-team/roadmap.json": { link: target } });
      const done = r.finalize();
      expect(done.status, target).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
      expect(done.stderr).toContain("fx-setup: plan_path_exists: .autonomous-team/roadmap.json\n");
      expect(readFileSync(path.join(r.W, "README.md"), "utf8")).toBe("hello\n");
      expect(r.g("rev-parse", "HEAD").stdout.trim()).toBe(r.base);
    }
  });

  it("an .autonomous-team that is a link or a file in the base is a clash, like docs and epics", () => {
    for (const target of [".", "README.md", "nowhere"]) {
      const r = rig({ ".autonomous-team": { link: target } });
      const done = r.finalize();
      expect(done.status, target).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
      expect(done.stderr).toContain("fx-setup: plan_path_exists: .autonomous-team\n");
      expect(r.g("rev-parse", "HEAD").stdout.trim()).toBe(r.base);
    }
    expect(rig({ ".autonomous-team": "i am a file\n" }).finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
  });

  it("an existing epics file with different content is kept the same way, and an unrelated file in epics does not matter", () => {
    const r = rig({ "epics/02-B2.md": "# mine\n", "epics/notes.md": "n\n" });
    expect(r.finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(readFileSync(path.join(r.W, "epics/02-B2.md"), "utf8")).toBe("# mine\n");
    expect(existsSync(path.join(r.W, "docs/PRD.md"))).toBe(false);
    const other = rig({ "epics/notes.md": "n\n", "docs/guide.md": "g\n" });
    const done = other.finalize();
    expect(done.status, done.stderr).toBe(0);
    expect(readFileSync(path.join(other.W, "epics/notes.md"), "utf8")).toBe("n\n");
    expect(readFileSync(path.join(other.W, "docs/PRD.md"), "utf8")).toBe("# Plan\n\nThe plan.\n");
  });

  it("the same content is no clash, and a link at a plan path is one", () => {
    const same = rig({ "docs/PRD.md": "# Plan\n\nThe plan.\n" });
    const done = same.finalize();
    expect(done.status, done.stderr).toBe(0);
    const linked = rig({ "docs/PRD.md": { link: "../README.md" } });
    expect(linked.finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
  });
});

describe("FINALIZE and a docs or epics that is not a folder in the base", () => {
  it("a symlinked docs or epics (to a folder, to a file, or dangling) is a clash: nothing is written through it", () => {
    for (const name of ["docs", "epics"]) {
      for (const target of [".", "README.md", "nowhere"]) {
        const r = rig({ [name]: { link: target } });
        const done = r.finalize();
        expect(done.status, `${name} -> ${target}`).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
        expect(r.g("rev-parse", "HEAD").stdout.trim()).toBe(r.base);
        expect(existsSync(path.join(r.W, "docs", "PRD.md")), `${name} -> ${target}`).toBe(false);
      }
    }
  });

  it("a docs or epics that is a plain file is a clash too, and a real folder is not", () => {
    expect(rig({ docs: "i am a file\n" }).finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(rig({ epics: "i am a file\n" }).finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(rig({ "docs/guide.md": "g\n", "epics/notes.md": "n\n" }).finalize().status).toBe(0);
  });
});

describe("the paths the cloud checks are the paths the runner writes", () => {
  it("planFilePaths equals the docs and epics files renderPlanFiles makes, in order", () => {
    const plan = samplePlan();
    const written = renderPlanFiles(plan, ["Context"]).map((f) => f.path).filter((p) => p.startsWith("docs/") || p.startsWith("epics/"));
    expect(planFilePaths(plan)).toEqual(written);
    const many = samplePlan({ roadmap: Array.from({ length: 120 }, (_, i) => ({ ...plan.roadmap[0]!, row_key: `K${i}` })) });
    expect(planFilePaths(many)).toEqual(renderPlanFiles(many, ["Context"]).map((f) => f.path).filter((p) => p.startsWith("docs/") || p.startsWith("epics/")));
  });
});
