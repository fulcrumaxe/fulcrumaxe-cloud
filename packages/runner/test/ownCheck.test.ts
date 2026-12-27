import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ownCheckSentence } from "@fx/core/src/work-items/ownCheck.js";
import { agentSettingsFor } from "../src/agentConfig.js";
import { FX_OWN_CHECK_SCRIPT } from "../src/ownCheckScript.js";

const root = mkdtempSync(path.join(tmpdir(), "fx-own-check-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const script = path.join(root, "own-check.mjs");
writeFileSync(script, FX_OWN_CHECK_SCRIPT);

/** A repository with its own lint and typecheck: each fails while a changed file holds its word. */
function repo(opts: { deps?: boolean; scripts?: Record<string, string> } = {}): { dir: string; limits: string; result: string; write: (name: string, text: string) => void } {
  const dir = mkdtempSync(path.join(root, "repo-"));
  const side = mkdtempSync(path.join(root, "side-"));
  const write = (name: string, text: string): void => {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  };
  write("package.json", JSON.stringify({ scripts: opts.scripts ?? { lint: "eslint .", typecheck: "node typecheck.js" } }));
  write("typecheck.js", "const fs=require('fs'); if (fs.existsSync('src/a.ts') && fs.readFileSync('src/a.ts','utf8').includes('TYPEFAULT')) { console.log('src/a.ts: type error'); process.exit(2); }");
  write(".gitignore", "node_modules\n");
  if (opts.deps !== false) {
    write("node_modules/.bin/eslint", "#!/usr/bin/env node\nconst fs=require('fs'); const bad=process.argv.slice(2).filter((f)=>fs.readFileSync(f,'utf8').includes('LINTFAULT')); if (bad.length) { console.log('lint error in ' + bad.join(' ')); process.exit(1); }\n");
    chmodSync(path.join(dir, "node_modules/.bin/eslint"), 0o755);
  }
  write("src/old.ts", "LINTFAULT, there before this run\n");
  const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=a@b", "-c", "user.name=a", ...args]);
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-qm", "base");
  g("update-ref", "refs/remotes/origin/HEAD", "HEAD");
  const limits = path.join(side, "limits.json");
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(limits, JSON.stringify({ started_epoch_s: now, deadline_epoch_s: now + 3600 }));
  return { dir, limits, result: path.join(side, "result.json"), write };
}

const stop = (r: { dir: string; limits: string; result: string }, active = false, env: Record<string, string> = {}) => {
  // Each repository has a temporary folder of its own, so what is left in it can be told.
  const out = spawnSync("node", [script, r.limits, r.result], { input: JSON.stringify({ cwd: r.dir, stop_hook_active: active }), encoding: "utf8", env: { ...process.env, TMPDIR: path.dirname(r.result), ...env } });
  return { status: out.status, block: out.stdout === "" ? null : (JSON.parse(out.stdout) as { decision: string; reason: string }), note: existsSync(r.result) ? (JSON.parse(readFileSync(r.result, "utf8")) as Record<string, unknown>) : null };
};

describe("the builder's own lint and typecheck", () => {
  it("sends red output back once, on the changed files only, and records the repair", () => {
    const r = repo();
    r.write("src/a.ts", "LINTFAULT TYPEFAULT\n");
    const first = stop(r);
    expect(first.status).toBe(0);
    expect(first.block?.decision).toBe("block");
    expect(first.block?.reason).toContain("lint error in src/a.ts");
    expect(first.block?.reason).toContain("src/a.ts: type error");
    expect(first.block?.reason).not.toContain("old.ts");
    r.write("src/a.ts", "fine\n");
    expect(stop(r, true)).toMatchObject({ block: null, note: { outcome: "repaired" } });
  });

  it("holds the builder back only once, also when the CLI's flag or the marker is gone", () => {
    const r = repo();
    r.write("src/a.ts", "LINTFAULT\n");
    expect(stop(r).block).not.toBeNull();
    expect(stop(r)).toMatchObject({ block: null, note: { outcome: "still_failing", steps: ["lint"] } });
    for (const f of readdirSync(path.dirname(r.result))) if (f.includes(".held-")) unlinkSync(path.join(path.dirname(r.result), f));
    expect(stop(r, true)).toMatchObject({ block: null, note: { outcome: "still_failing" } });
  });

  it("lets a green change finish", () => {
    const r = repo();
    r.write("src/a.ts", "fine\n");
    expect(stop(r)).toMatchObject({ status: 0, block: null, note: { outcome: "passed", steps: ["lint", "typecheck"] } });
  });

  it.each([
    ["the repository has no such script", () => repo({ scripts: {} }), "no_command"],
    ["dependencies are not installed", () => repo({ deps: false }), "no_dependencies"],
    ["a command cannot start", () => repo({ scripts: { typecheck: "no-such-program-here" } }), "could_not_finish"],
  ])("leaves the run as it is when %s", (_why, make, why) => {
    const r = make();
    r.write("src/a.ts", "fine\n");
    expect(stop(r)).toMatchObject({ status: 0, block: null, note: { outcome: "not_run", why } });
  });

  it("does not hold the builder back when the run has too little time or few model calls left", () => {
    const r = repo();
    r.write("src/a.ts", "LINTFAULT\n");
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(r.limits, JSON.stringify({ started_epoch_s: now, deadline_epoch_s: now + 300 }));
    expect(stop(r)).toMatchObject({ block: null, note: { outcome: "failed" } });
    writeFileSync(r.limits, JSON.stringify({ started_epoch_s: now, deadline_epoch_s: now + 3600, model_calls_remaining: 3 }));
    expect(stop(r)).toMatchObject({ block: null, note: { outcome: "failed" } });
    writeFileSync(r.limits, JSON.stringify({ started_epoch_s: now, deadline_epoch_s: now + 60 }));
    expect(stop(r)).toMatchObject({ block: null, note: { outcome: "not_run", why: "no_time" } });
  });

  it("answers and ends although a script left a process of its own behind, holding the output open", () => {
    const r = repo({ scripts: { typecheck: "node leave.js" } });
    r.write("leave.js", "const c=require('child_process').spawn('sleep',['60'],{detached:true,stdio:'inherit'}); require('fs').writeFileSync(process.env.LEFT_PID,String(c.pid)); c.unref(); console.log('left one behind'); process.exitCode=1;");
    r.write("src/a.ts", "fine\n");
    const from = Date.now();
    try {
      process.env.LEFT_PID = `${r.result}.pid`;
      expect(stop(r).block?.reason).toContain("left one behind");
      expect(Date.now() - from).toBeLessThan(20_000);
    } finally {
      // The check ends what still works in its copy; this only matters if it did not.
      try {
        process.kill(Number(readFileSync(`${r.result}.pid`, "utf8")), "SIGKILL");
      } catch {}
      delete process.env.LEFT_PID;
    }
  }, 90_000);

  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args]).toString();
  /** Everything of the builder's repository a command could move. */
  const snapshot = (dir: string) => [git(dir, "status", "--porcelain"), git(dir, "for-each-ref"), git(dir, "symbolic-ref", "HEAD"), git(dir, "stash", "list"), git(dir, "ls-files", "-s"), ...["src/a.ts", "src/old.ts", "typecheck.js"].map((f) => `${readFileSync(path.join(dir, f), "utf8")} ${statSync(path.join(dir, f)).mode}`)].join("\n");
  const copies = (r: { result: string }) => readdirSync(path.dirname(r.result)).filter((n) => n.startsWith("fx-own-copy-"));
  const builderWork = (r: ReturnType<typeof repo>) => {
    r.write("src/a.ts", "committed\n");
    git(r.dir, "add", "src/a.ts");
    r.write("src/a.ts", "committed\nand not yet\n");
  };

  it("runs on a copy: a script that rewrites, deletes and adds files changes none of the builder's, and the run says it was not checked", () => {
    const r = repo({ scripts: { lint: "node fix.js" } });
    r.write("fix.js", "const fs=require('fs'); fs.writeFileSync('src/a.ts','rewritten\\n'); fs.unlinkSync('src/old.ts'); fs.chmodSync('typecheck.js',0o755); fs.writeFileSync('made.txt','new');");
    builderWork(r);
    const was = snapshot(r.dir);
    expect(stop(r)).toMatchObject({ status: 0, block: null, note: { outcome: "not_run", why: "changes_files" } });
    expect(snapshot(r.dir)).toBe(was);
    expect(existsSync(path.join(r.dir, "made.txt"))).toBe(false);
    expect(readFileSync(r.result, "utf8")).not.toContain("touched");
    expect(copies(r)).toEqual([]);
  });

  it("still holds the builder back for a command that fails, whatever it rewrote in its copy", () => {
    const r = repo({ scripts: { lint: "node fix.js && echo still-wrong && exit 1" } });
    r.write("fix.js", "require('fs').writeFileSync('src/a.ts','rewritten\\n');");
    builderWork(r);
    const was = snapshot(r.dir);
    expect(stop(r).block?.reason).toContain("still-wrong");
    expect(snapshot(r.dir)).toBe(was);
  });

  it("keeps a script's commit, stash and branch switch in the copy, which holds the builder's uncommitted and new files", () => {
    const g = "git -c user.email=a@b -c user.name=a";
    const r = repo({ scripts: { lint: `cat src/a.ts src/new.ts && ${g} stash -q && ${g} stash pop -q && git checkout -qb other && git add -A && ${g} commit -qm by-the-script && git branch -f main HEAD && echo done && exit 1` } });
    builderWork(r);
    r.write("src/new.ts", "a new file\n");
    const was = snapshot(r.dir);
    const reason = stop(r).block?.reason ?? "";
    for (const seen of ["and not yet", "a new file", "done"]) expect(reason).toContain(seen);
    expect(snapshot(r.dir)).toBe(was);
    expect(copies(r)).toEqual([]);
  });

  it("leads a link to a package of the repository into the copy, and leaves a folder swapped for a link alone", () => {
    const r = repo({ scripts: { lint: "node fix.js && exit 1" } });
    r.write("packages/lib/index.js", "as written\n");
    r.write("fix.js", "const fs=require('fs'); fs.writeFileSync('node_modules/@w/lib/index.js','through the link'); console.log(fs.realpathSync('node_modules/@w/lib')); fs.rmSync('src',{recursive:true}); fs.symlinkSync(process.env.OUTSIDE,'src');");
    mkdirSync(path.join(r.dir, "node_modules/@w"), { recursive: true });
    symlinkSync("../../packages/lib", path.join(r.dir, "node_modules/@w/lib"));
    r.write("src/a.ts", "mine\n");
    const outside = mkdtempSync(path.join(root, "outside-"));
    writeFileSync(path.join(outside, "a.ts"), "not ours\n");
    const reason = stop(r, false, { OUTSIDE: outside }).block?.reason ?? "";
    // What the command printed of the copy is shown as the place in the project.
    expect(reason).toContain(path.join(r.dir, "packages/lib"));
    expect(reason).not.toContain("fx-own-copy-");
    expect(readFileSync(path.join(r.dir, "packages/lib/index.js"), "utf8")).toBe("as written\n");
    expect(readFileSync(path.join(r.dir, "src/a.ts"), "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(outside, "a.ts"), "utf8")).toBe("not ours\n");
  });

  it("says so when the builder's files changed all the same, and writes nothing back", () => {
    const r = repo({ scripts: { lint: 'echo from-outside > "$ORIGINAL/src/a.ts"' } });
    r.write("src/a.ts", "mine\n");
    expect(stop(r, false, { ORIGINAL: r.dir }).note).toMatchObject({ outcome: "passed", touched: true });
    expect(readFileSync(path.join(r.dir, "src/a.ts"), "utf8")).toBe("from-outside\n");
  });

  it("does not run when the copy cannot be made", () => {
    const r = repo();
    r.write("src/a.ts", "LINTFAULT\n");
    expect(stop(r, false, { TMPDIR: path.join(root, "not-there") })).toMatchObject({ status: 0, block: null, note: { outcome: "not_run", why: "copy_failed" } });
  });

  it("copies the ignored files a check needs, with installed packages and caches left out, into a folder only this user can open", () => {
    const r = repo({ scripts: { typecheck: "node needs.js" } });
    r.write(".gitignore", "node_modules\ndist\n.env\n.next\ncoverage\n");
    r.write("needs.js", "const fs=require('fs'); const seen=['dist/built.js','.env','.next/server.js','.next/cache/c','coverage/c','dist/other/.git/HEAD'].map((f)=>f+'='+fs.existsSync(f)); console.log(seen.join(' ')+' mode='+(fs.statSync('..').mode&0o777).toString(8)); process.exit(1);");
    for (const f of ["dist/built.js", ".env", ".next/server.js", ".next/cache/c", "coverage/c", "dist/other/.git/HEAD"]) r.write(f, "x\n");
    r.write("src/a.ts", "fine\n");
    const reason = stop(r).block?.reason ?? "";
    expect(reason).toContain("dist/built.js=true .env=true .next/server.js=true .next/cache/c=false coverage/c=false dist/other/.git/HEAD=false mode=700");
    expect(copies(r)).toEqual([]);
  });

  it("keeps the files' times, so that a stale build output still looks stale beside a source with a fault", () => {
    const r = repo({ scripts: { typecheck: "node build.js" } });
    r.write(".gitignore", "node_modules\ndist\n");
    // As `tsc -b` does: a source older than the output is taken for built.
    r.write("build.js", "const fs=require('fs'); if (fs.statSync('src/a.ts').mtimeMs > fs.statSync('dist/a.js').mtimeMs && fs.readFileSync('src/a.ts','utf8').includes('TYPEFAULT')) { console.log('TS2322'); process.exit(2); }");
    r.write("dist/a.js", "built\n");
    r.write("src/a.ts", "TYPEFAULT\n");
    const earlier = new Date(Date.now() - 100_000);
    utimesSync(path.join(r.dir, "dist/a.js"), earlier, earlier);
    expect(stop(r).block?.reason).toContain("TS2322");
  });

  it("says how many commands ran when there are more than it runs, and never calls that a pass", () => {
    const r = repo({ scripts: {} });
    for (let i = 0; i < 9; i += 1) {
      r.write(`packages/p${i}/package.json`, JSON.stringify({ scripts: { typecheck: i === 8 ? "exit 1" : "true" } }));
      r.write(`packages/p${i}/a.ts`, "x\n");
    }
    expect(stop(r).note).toMatchObject({ outcome: "not_run", why: "partly", ran: 8, of: 9 });
    expect(ownCheckSentence(readFileSync(r.result, "utf8"))).toBe("The builder's own lint and typecheck partly ran: what ran passed. Only 8 of 9 commands ran. Submodules and caches were not copied for it.");
  });

  it.each([
    ["more than the file limit", "too_many_to_copy", (r: ReturnType<typeof repo>) => { mkdirSync(path.join(r.dir, "dist")); for (let i = 0; i <= 50_000; i += 1) writeFileSync(path.join(r.dir, "dist", String(i)), ""); }],
    ["more than the size limit", "too_large_to_copy", (r: ReturnType<typeof repo>) => { r.write("dist/big", ""); truncateSync(path.join(r.dir, "dist/big"), 1024 ** 3 + 1); }],
  ])("does not copy %s", (_what, why, fill) => {
    const r = repo();
    r.write(".gitignore", "node_modules\ndist\n");
    r.write("src/a.ts", "LINTFAULT\n");
    fill(r);
    expect(stop(r)).toMatchObject({ block: null, note: { outcome: "not_run", why } });
    expect(copies(r)).toEqual([]);
  }, 60_000);

  it("removes a copy a killed step left behind, and only one whose process is gone", () => {
    const r = repo();
    r.write("src/a.ts", "fine\n");
    const side = path.dirname(r.result);
    for (const name of ["fx-own-copy-999999999-old", `fx-own-copy-${process.pid}-busy`, "someone-else"]) mkdirSync(path.join(side, name));
    stop(r);
    expect(readdirSync(side).filter((n) => n.startsWith("fx-own-copy-") || n === "someone-else").sort()).toEqual([`fx-own-copy-${process.pid}-busy`, "someone-else"]);
  });

  it("keeps a script's flags when it narrows eslint to the changed files, and runs anything else as written", () => {
    const plan = (lint: string) => {
      const r = repo({ scripts: { lint } });
      r.write("src/a.ts", "x\n");
      return (JSON.parse(spawnSync("node", [script, "--plan", r.dir, "src/a.ts"], { encoding: "utf8" }).stdout) as Array<{ cmd: string; args: string[] }>).map((s) => [path.basename(s.cmd), ...s.args].join(" "));
    };
    expect(plan("eslint --max-warnings 0 --ext .ts,.tsx src test")).toEqual(["eslint --max-warnings 0 --ext .ts,.tsx src/a.ts"]);
    expect(plan("eslint --max-warnings=0 'src/**/*.ts'")).toEqual(["eslint --max-warnings=0 src/a.ts"]);
    for (const asWritten of ["eslint . && prettier --check .", "eslint --fix .", "eslint --something-new x .", "next lint"]) expect(plan(asWritten)).toEqual(["npm run lint"]);
  });

  // The second shell is a bash without completion, as a Nix build shell's is: it has no compgen.
  it.each([["as it is here", false], ["without completion", true]])("starts the project's commands without the names that look like a key or a token, in a bash %s", (_bash, bare) => {
    const r = repo({ scripts: { typecheck: "echo seen:$fx_Api_Key$MY_TOKEN$ANTHROPIC_BASE_URL:$FX_PLAIN:$CI; exit 1" } });
    r.write("src/a.ts", "fine\n");
    const names = { fx_Api_Key: "k", MY_TOKEN: "t", ANTHROPIC_BASE_URL: "u", FX_PLAIN: "kept" };
    Object.assign(process.env, names);
    // bash reads BASH_ENV before a -c command: the builtin is switched off there.
    const rc = path.join(path.dirname(r.result), "bare.sh");
    writeFileSync(rc, "enable -n compgen\n");
    try {
      const reason = stop(r, false, bare ? { BASH_ENV: rc, CI: "true" } : {}).block?.reason;
      expect(reason).toContain("seen::kept:1");
      expect(reason).not.toContain("command not found");
    } finally {
      for (const name of Object.keys(names)) delete process.env[name];
    }
  });

  it("never fails the run on its own fault", () => {
    const out = spawnSync("node", [script, "/nowhere", "/nowhere/x"], { input: "not json", encoding: "utf8" });
    expect([out.status, out.stdout]).toEqual([0, ""]);
  });

  it("finds this repository's own commands", () => {
    const here = fileURLToPath(new URL("../../../", import.meta.url));
    const out = spawnSync("node", [script, "--plan", here, "packages/runner/src/agentConfig.ts", "apps/web/lib/worker.ts"], { encoding: "utf8" });
    const steps = JSON.parse(out.stdout) as Array<{ kind: string; dir: string; cmd: string; args: string[] }>;
    expect(steps.map((s) => [s.kind, s.dir, path.basename(s.cmd), s.args.join(" ")])).toEqual([
      ["lint", "", "eslint", "packages/runner/src/agentConfig.ts apps/web/lib/worker.ts"],
      ["typecheck", "packages/runner", "pnpm", "run typecheck"],
      ["typecheck", "apps/web", "pnpm", "run typecheck"],
    ]);
  });

  it("is a Stop hook of the builder's settings only, beside the limit hook", () => {
    const builder = agentSettingsFor("executor") as { hooks: Record<string, unknown[]> };
    expect(Object.keys(builder.hooks)).toEqual(["PostToolUse", "Stop"]);
    expect(Object.keys((agentSettingsFor("code-reviewer") as { hooks: Record<string, unknown> }).hooks)).toEqual(["PostToolUse"]);
  });

  it("is told on the run in fixed words", () => {
    expect(ownCheckSentence('{"outcome":"repaired","steps":["lint"]}')).toBe("The builder's own check found problems; it fixed them before finishing, and lint passed. Submodules and caches were not copied for it.");
    expect(ownCheckSentence('{"outcome":"passed","steps":["lint"],"touched":true}')).toBe("The builder's own lint passed on what it changed. Submodules and caches were not copied for it. The builder's files changed while it ran; nothing was put back.");
    for (const why of ["no_space", "copy_failed", "too_many_to_copy", "too_large_to_copy"]) expect(ownCheckSentence(JSON.stringify({ outcome: "not_run", why }))).not.toContain("could not be run.");
    expect(ownCheckSentence('{"outcome":"not_run","why":"<b>"}')).toBe("The builder's own lint and typecheck did not run: it could not be run.");
    expect(ownCheckSentence("")).toBeNull();
    expect(ownCheckSentence('{"outcome":"anything"}')).toBeNull();
  });
});
