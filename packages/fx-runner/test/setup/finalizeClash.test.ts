import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLASHING_CLASSES, PLAN_PATH_CASES, gitBlobId, planFilePaths } from "@fulcrumaxe/runner-protocol";
import { FINALIZE, FINALIZE_PLAN_PATH_EXISTS_EXIT, UPDATE_COMMIT } from "../../src/setup/guestScripts.js";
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
const blobOf = (text: string): string => gitBlobId(text);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (cwd: string, cmd: string, args: string[], env: Record<string, string> = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } });

function rig(existing: Record<string, string | { link: string } | { exec: string }> = {}) {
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
    else if ("exec" in v) {
      writeFileSync(path.join(W, p), v.exec);
      chmodSync(path.join(W, p), 0o755);
    } else symlinkSync(v.link, path.join(W, p));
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
    // the marker is kept, and now records the ids of the plan files written (bug 7)
    expect(JSON.parse(readFileSync(path.join(r.W, ".autonomous-team/engine-install.json"), "utf8"))).toEqual({ plan_files: { "docs/PRD.md": `git:${blobOf("# Plan\n\nThe plan.\n")}`, "epics/01-A1.md": `git:${blobOf("# Epic 1\n")}`, "epics/02-B2.md": `git:${blobOf("# Epic 2\n")}` } });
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

const MARKER = ".autonomous-team/engine-install.json";
const manifest = (ids: Record<string, string> | null): string => JSON.stringify(ids === null ? { engine_commit: "a".repeat(40) } : { engine_commit: "a".repeat(40), plan_files: Object.fromEntries(Object.entries(ids).map(([p, c]) => [p, `git:${gitBlobId(c)}`])) }) + "\n";

describe("FINALIZE and a re-place over our own install (bug 7)", () => {
  it("the shared plan path table: the script ends 0 for absent, same and ours_unchanged, and 73 for ours_edited, no_hash and foreign", () => {
    for (const c of PLAN_PATH_CASES) {
      const existing: Record<string, string | { link: string }> = {};
      if (c.existing.kind === "file") existing[c.path] = c.existing.content;
      else if (c.existing.kind === "symlink") existing[c.path] = { link: "../README.md" };
      else if (c.existing.kind === "folder") existing[`${c.path}/inner.txt`] = "x\n";
      if (c.marker.kind === "symlink") existing[MARKER] = { link: "../README.md" };
      else if (c.marker.kind === "old") existing[MARKER] = manifest(null);
      else if (c.marker.kind === "ids") existing[MARKER] = manifest({ [c.marker.at ?? c.path]: c.marker.content });
      const r = rig(existing);
      const done = r.finalize();
      expect(done.status, `${c.name}: ${done.stderr}`).toBe(CLASHING_CLASSES.includes(c.expected) ? FINALIZE_PLAN_PATH_EXISTS_EXIT : 0);
      if (CLASHING_CLASSES.includes(c.expected)) {
        // the reason carries the first path, as before; nothing is written or committed
        expect(done.stderr).toContain(`fx-setup: plan_path_exists: ${c.path}`);
        expect(r.g("rev-parse", "HEAD").stdout.trim()).toBe(r.base);
      }
    }
  });

  it("the marker's git mode: 100644 and 100755 are read as a regular blob and its ids are honoured; 120000 is refused and the base is left as it was", () => {
    const old = { "docs/PRD.md": "# the old PRD\n" };
    const ids = manifest(old);
    for (const [mode, marker] of [["100644", ids], ["100755", { exec: ids }]] as const) {
      const r = rig({ ...old, [MARKER]: marker });
      expect(r.g("ls-tree", "HEAD", "--", MARKER).stdout.slice(0, 6), mode).toBe(mode);
      const done = r.finalize();
      expect(done.status, `${mode}: ${done.stderr}`).toBe(0);
      // our unchanged PRD is replaced only if the marker's recorded ids were read
      expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8"), mode).toBe("# Plan\n\nThe plan.\n");
      expect(r.g("rev-list", "--count", `${r.base}..HEAD`).stdout.trim(), mode).toBe("1");
    }
    // the link's target text is itself a valid manifest naming our old PRD's id: only the mode keeps a `show` of it from being believed
    const link = rig({ ...old, [MARKER]: { link: ids.trim() } });
    expect(link.g("ls-tree", "HEAD", "--", MARKER).stdout.slice(0, 6)).toBe("120000");
    const refused = link.finalize();
    expect(refused.status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(readFileSync(path.join(link.W, "docs/PRD.md"), "utf8")).toBe("# the old PRD\n");
    expect(link.g("rev-parse", "HEAD").stdout.trim()).toBe(link.base);
  });

  it("S2: our unchanged files are replaced in one commit, and the manifest then holds the NEW ids (and keeps its other keys)", () => {
    const r = rig({ "docs/PRD.md": "# the old PRD\n", "epics/01-A1.md": "# old epic\n", [MARKER]: manifest({ "docs/PRD.md": "# the old PRD\n", "epics/01-A1.md": "# old epic\n" }) });
    const done = r.finalize();
    expect(done.status, done.stderr).toBe(0);
    expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8")).toBe("# Plan\n\nThe plan.\n");
    expect(r.g("rev-list", "--count", `${r.base}..HEAD`).stdout.trim()).toBe("1");
    const written = JSON.parse(readFileSync(path.join(r.W, MARKER), "utf8"));
    expect(written.engine_commit).toBe("a".repeat(40));
    // the ids are the ones `git hash-object` gives the files now on disk
    for (const [p, id] of Object.entries(written.plan_files as Record<string, string>)) expect(id).toBe(`git:${r.g("hash-object", "--", p).stdout.trim()}`);
    expect(Object.keys(written.plan_files).sort()).toEqual(["docs/PRD.md", "epics/01-A1.md", "epics/02-B2.md"]);
    expect(written.plan_files["docs/PRD.md"]).toBe(`git:${blobOf("# Plan\n\nThe plan.\n")}`);
    // the committed tree holds the same manifest
    expect(JSON.parse(r.g("show", `HEAD:${MARKER}`).stdout)).toEqual(written);
  });

  it("S3: an epic edited by a person is kept, byte for byte, and nothing else is written; S4: a foreign PRD with no marker is too", () => {
    const edited = rig({ "docs/PRD.md": "# the old PRD\n", "epics/02-B2.md": "# edited by a person\n", [MARKER]: manifest({ "docs/PRD.md": "# the old PRD\n", "epics/02-B2.md": "# what we wrote\n" }) });
    const done = edited.finalize();
    expect(done.status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(done.stderr).toContain("plan_path_exists: epics/02-B2.md\n");
    expect(done.stderr).not.toContain("docs/PRD.md");
    expect(readFileSync(path.join(edited.W, "epics/02-B2.md"), "utf8")).toBe("# edited by a person\n");
    expect(readFileSync(path.join(edited.W, "docs/PRD.md"), "utf8")).toBe("# the old PRD\n");
    expect(edited.g("status", "--porcelain").stdout).toBe("");
    const foreign = rig({ "docs/PRD.md": "# not ours\n" });
    expect(foreign.finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(readFileSync(path.join(foreign.W, "docs/PRD.md"), "utf8")).toBe("# not ours\n");
  });

  it("S6: an old marker (no plan_files, or one that is not valid) and a differing PRD is refused; the files stay as they were", () => {
    for (const m of [manifest(null), "{}\n", "not json\n", JSON.stringify({ plan_files: { "docs/PRD.md": "sha1:nope" } }) + "\n", JSON.stringify({ plan_files: ["docs/PRD.md"] }) + "\n"]) {
      const r = rig({ "docs/PRD.md": "# the old PRD\n", [MARKER]: m });
      const done = r.finalize();
      expect(done.status, m).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
      expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8")).toBe("# the old PRD\n");
    }
  });

  it("same content: identical PRD and epics are no clash in either check, with or without a marker", () => {
    const r = rig({ "docs/PRD.md": "# Plan\n\nThe plan.\n", "epics/01-A1.md": "# Epic 1\n", "epics/02-B2.md": "# Epic 2\n" });
    expect(r.finalize().status).toBe(0);
  });

  it("mixed: one clash refuses the whole install: no file is written even when other paths could be", () => {
    const r = rig({ "docs/PRD.md": "# the old PRD\n", "epics/01-A1.md": "# edited\n", [MARKER]: manifest({ "docs/PRD.md": "# the old PRD\n", "epics/01-A1.md": "# written\n" }) });
    expect(r.finalize().status).toBe(FINALIZE_PLAN_PATH_EXISTS_EXIT);
    expect(readFileSync(path.join(r.W, "docs/PRD.md"), "utf8")).toBe("# the old PRD\n");
    expect(existsSync(path.join(r.W, "epics/02-B2.md"))).toBe(false);
  });

  it("ids the base recorded for a file that is still there are carried over; ones for a file that is gone are dropped", () => {
    const r = rig({ "epics/09-OLD.md": "# an older epic\n", "docs/PRD.md": "# the old PRD\n", [MARKER]: manifest({ "docs/PRD.md": "# the old PRD\n", "epics/09-OLD.md": "# an older epic\n", "epics/08-GONE.md": "# gone\n" }) });
    expect(r.finalize().status).toBe(0);
    const written = JSON.parse(readFileSync(path.join(r.W, MARKER), "utf8")).plan_files as Record<string, string>;
    expect(written["epics/09-OLD.md"]).toBe(`git:${blobOf("# an older epic\n")}`);
    expect(written).not.toHaveProperty("epics/08-GONE.md");
  });
});

describe("UPDATE_COMMIT keeps the plan files' ids (bug 7)", () => {
  it("an engine update that rewrote the marker without plan_files leaves them as the base recorded them", () => {
    const ids = { "docs/PRD.md": "# the old PRD\n" };
    const r = rig({ "docs/PRD.md": "# the old PRD\n", [MARKER]: manifest(ids) });
    // the engine's own bootstrap refreshed the marker and dropped the key it does not know
    writeFileSync(path.join(r.W, MARKER), JSON.stringify({ engine_commit: "b".repeat(40) }) + "\n");
    const S = path.join(path.dirname(r.W), "stage");
    const done = run(path.dirname(r.W), "sh", ["-c", UPDATE_COMMIT, "fx-setup", r.W, S, "9.9.9", "1700000000 +0000", r.base], { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" });
    expect(done.status, done.stderr).toBe(0);
    const committed = JSON.parse(r.g("show", `HEAD:${MARKER}`).stdout);
    expect(committed.engine_commit).toBe("b".repeat(40));
    expect(committed.plan_files).toEqual({ "docs/PRD.md": `git:${blobOf("# the old PRD\n")}` });
  });

  it("an update that kept plan_files, or a base with none, changes nothing about them", () => {
    const kept = rig({ [MARKER]: manifest({ "docs/PRD.md": "# the old PRD\n" }) });
    const S = path.join(path.dirname(kept.W), "stage");
    const same = JSON.stringify({ engine_commit: "c".repeat(40), plan_files: { "docs/PRD.md": `git:${"d".repeat(40)}` } }) + "\n";
    writeFileSync(path.join(kept.W, MARKER), same);
    expect(run(path.dirname(kept.W), "sh", ["-c", UPDATE_COMMIT, "fx-setup", kept.W, S, "9.9.9", "1700000000 +0000", kept.base], { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" }).status).toBe(0);
    expect(kept.g("show", `HEAD:${MARKER}`).stdout).toBe(same);
    const old = rig({ [MARKER]: manifest(null) });
    const S2 = path.join(path.dirname(old.W), "stage");
    writeFileSync(path.join(old.W, MARKER), JSON.stringify({ engine_commit: "e".repeat(40) }) + "\n");
    expect(run(path.dirname(old.W), "sh", ["-c", UPDATE_COMMIT, "fx-setup", old.W, S2, "9.9.9", "1700000000 +0000", old.base], { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost" }).status).toBe(0);
    expect(JSON.parse(old.g("show", `HEAD:${MARKER}`).stdout)).toEqual({ engine_commit: "e".repeat(40) });
  });
});
