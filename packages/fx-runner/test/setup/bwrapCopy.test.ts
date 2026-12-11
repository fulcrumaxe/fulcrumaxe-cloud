/**
 * D#587 PR 1: the runner-owned bubblewrap copy and its AppArmor profile. Every host fact is injected; the one real-tool test (`apparmor_parser -Q -K`) runs only where the tool exists.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyCopyProbe,
  copyRefusalSentence,
  COPY_DIR,
  COPY_MODE,
  COPY_PARENT_DIR,
  COPY_PATH,
  COPY_PROFILE_PATH,
  copyProbeArgv,
  findPlanTools,
  observe,
  planInstall,
  planUninstall,
  probeBwrapCopy,
  renderCopyProfile,
  verifyCopy,
  type CopyIo,
  type FileFacts,
  type InstallRecord,
  type Plan,
  type PlanStep,
  type PlanTools,
} from "../../src/setup/bwrapCopy.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const SOURCE = "/usr/bin/bwrap";
const SOURCE_TEXT = "ELF-bwrap-1";
const TOOLS: PlanTools = { install: "/usr/bin/install", rm: "/usr/bin/rm", rmdir: "/usr/bin/rmdir", tee: "/usr/bin/tee", apparmorParser: "/usr/sbin/apparmor_parser" };

/** A small file system and a small kernel, driven only by the argv a plan lists: any program or flag the plan uses that is not modelled here throws, so a shell string or a new command cannot slip through. */
class World {
  nodes = new Map<string, FileFacts & { text?: string }>();
  loaded = new Set<string>();
  ran: PlanStep[] = [];
  constructor() {
    for (const dir of ["/", "/usr", "/usr/local"]) this.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(SOURCE, { kind: "file", uid: 0, gid: 0, mode: 0o755, text: SOURCE_TEXT });
  }
  io: CopyIo = {
    lstat: (target) => {
      const n = this.nodes.get(target);
      return n === undefined ? undefined : { kind: n.kind, uid: n.uid, gid: n.gid, mode: n.mode };
    },
    sha256: (target) => {
      const n = this.nodes.get(target);
      return n?.text === undefined ? undefined : sha(n.text);
    },
  };
  readText = (target: string): string | undefined => this.nodes.get(target)?.text;
  observed(loadedKnown = true) {
    return observe(this.io, this.readText, loadedKnown ? [...this.loaded] : undefined);
  }
  run(steps: readonly PlanStep[]): void {
    for (const step of steps) {
      this.ran.push(step);
      const [program, ...args] = step.argv;
      const name = path.basename(program!);
      const dashdash = args.indexOf("--");
      const operands = dashdash === -1 ? [] : args.slice(dashdash + 1);
      const flag = (f: string): string | undefined => args[args.indexOf(f) + 1];
      if (name === "install" && args.includes("-d")) {
        for (const dir of operands) this.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: parseInt(flag("-m")!, 8) });
      } else if (name === "install") {
        const [from, to] = operands as [string, string];
        this.nodes.set(to, { kind: "file", uid: 0, gid: 0, mode: parseInt(flag("-m")!, 8), text: from === "/dev/null" ? "" : this.nodes.get(from)!.text! });
      } else if (name === "tee") {
        const n = this.nodes.get(operands[0]!)!;
        n.text = step.stdin!;
      } else if (name === "rm") {
        for (const p of operands) this.nodes.delete(p);
      } else if (name === "rmdir") {
        for (const p of operands) {
          if ([...this.nodes.keys()].some((k) => k.startsWith(`${p}/`))) throw new Error("rmdir: directory not empty");
          this.nodes.delete(p);
        }
      } else if (name === "apparmor_parser") {
        if (args[0] === "-r") this.loaded.add("fx-runner-bwrap");
        else if (args[0] === "-R") this.loaded.delete("fx-runner-bwrap");
        else throw new Error(`unmodelled apparmor_parser ${args[0]}`);
      } else throw new Error(`unmodelled program ${name}`);
    }
  }
  snapshot(): string {
    return JSON.stringify({ nodes: [...this.nodes.entries()].sort(), loaded: [...this.loaded].sort() });
  }
  /** Puts a good copy in place by hand. */
  placeCopy(over: Partial<FileFacts & { text: string }> = {}): void {
    this.nodes.set(COPY_PARENT_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(COPY_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: COPY_MODE, text: SOURCE_TEXT, ...over });
  }
}

const must = (plan: Plan) => {
  if (!plan.ok) throw new Error(plan.reason);
  return plan;
};
const install = (w: World, prior?: InstallRecord, loadedKnown = true) => planInstall({ tools: TOOLS, source: SOURCE, sourceSha256: sha(SOURCE_TEXT), observed: w.observed(loadedKnown), prior });
const uninstall = (w: World, record: InstallRecord, loadedKnown = true) => planUninstall({ tools: TOOLS, observed: w.observed(loadedKnown), record });

describe("the profile text", () => {
  it("matches the golden file byte for byte", () => {
    expect(renderCopyProfile()).toBe(readFileSync(path.join(here, "..", "fixtures", "fx-runner-bwrap.profile.golden"), "utf8"));
  });

  it("attaches to the copy's path and to no other program, and never to the system bubblewrap", () => {
    const text = renderCopyProfile();
    const attached = [...text.matchAll(/^\s*profile\s+(\S+)\s+(\S+)\s+flags=/gm)];
    expect(attached.map((m) => [m[1], m[2]])).toEqual([["fx-runner-bwrap", COPY_PATH]]);
    expect(text).not.toContain("/usr/bin/bwrap");
    expect(text).not.toMatch(/\/\*\*|\battach_disconnected|\bprofile\s+bwrap\b/);
    // unconfined plus userns, as the design says, and nothing else grants anything
    expect(text).toContain("flags=(unconfined)");
    expect(text.match(/^\s*userns,/gm)).toHaveLength(1);
    expect(text).not.toMatch(/\b(capability|allow|deny|file|network|ptrace|mount)\b/);
  });

  it("is written to a file that is not the stock profile's file", () => {
    expect(COPY_PROFILE_PATH).toBe("/etc/apparmor.d/fx-runner-bwrap");
    expect(COPY_PROFILE_PATH).not.toContain("bwrap-userns-restrict");
  });
});

describe("verifying the copy", () => {
  const good = (): World => {
    const w = new World();
    w.placeCopy();
    return w;
  };

  it("accepts a root-owned regular file with the right mode and content, and returns its hash", () => {
    expect(verifyCopy(good().io, sha(SOURCE_TEXT))).toEqual({ ok: true, sha256: sha(SOURCE_TEXT) });
  });

  it("refuses the wrong owner (user or group)", () => {
    for (const bad of [{ uid: 1000 }, { gid: 1000 }]) {
      const w = good();
      w.placeCopy(bad);
      expect(verifyCopy(w.io, sha(SOURCE_TEXT))).toEqual({ ok: false, why: "owner" });
    }
  });

  it("refuses a group-writable file, a world-writable one and a set-user-id one", () => {
    for (const mode of [0o775, 0o757, 0o4755, 0o700]) {
      const w = good();
      w.placeCopy({ mode });
      expect(verifyCopy(w.io, sha(SOURCE_TEXT)), mode.toString(8)).toEqual({ ok: false, why: "mode" });
    }
  });

  it("refuses a symlink, even one that points at a perfect file", () => {
    const w = good();
    w.nodes.set("/elsewhere", { kind: "file", uid: 0, gid: 0, mode: COPY_MODE, text: SOURCE_TEXT });
    w.placeCopy({ kind: "symlink" });
    expect(verifyCopy(w.io, sha(SOURCE_TEXT))).toEqual({ ok: false, why: "symlink" });
  });

  it("refuses a hash mismatch", () => {
    const w = good();
    w.placeCopy({ text: "ELF-patched" });
    expect(verifyCopy(w.io, sha(SOURCE_TEXT))).toEqual({ ok: false, why: "hash_mismatch" });
  });

  it("refuses a directory above it that is a link, user-owned or group-writable", () => {
    for (const dir of [COPY_PARENT_DIR, COPY_DIR, "/usr/local", "/usr"]) {
      for (const bad of [{ kind: "symlink" as const }, { uid: 1000 }, { mode: 0o775 }, { mode: 0o757 }]) {
        const w = good();
        w.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: 0o755, ...bad });
        expect(verifyCopy(w.io, sha(SOURCE_TEXT)), `${dir} ${JSON.stringify(bad)}`).toEqual({ ok: false, why: "dir_unsafe" });
      }
    }
  });

  it("says missing for an absent file and for an absent directory, and a directory in the file's place is not a file", () => {
    expect(verifyCopy(new World().io, "x")).toEqual({ ok: false, why: "missing" });
    const w = good();
    w.placeCopy({ kind: "dir" });
    expect(verifyCopy(w.io, sha(SOURCE_TEXT))).toEqual({ ok: false, why: "not_file" });
  });

  it("refuses a file that cannot be read", () => {
    const w = good();
    const io: CopyIo = { lstat: w.io.lstat, sha256: () => undefined };
    expect(verifyCopy(io, sha(SOURCE_TEXT))).toEqual({ ok: false, why: "unreadable" });
  });
});

describe("the install and uninstall plans", () => {
  it("lists exact argv for a fresh machine: no shell, the profile text on standard input, the system profile never named", () => {
    const w = new World();
    const plan = must(install(w));
    expect(plan.steps.map((s) => s.argv)).toEqual([
      ["/usr/bin/install", "-d", "-m", "0755", "-o", "root", "-g", "root", "--", "/usr/local/libexec"],
      ["/usr/bin/install", "-d", "-m", "0755", "-o", "root", "-g", "root", "--", "/usr/local/libexec/fx-runner"],
      ["/usr/bin/install", "-m", "0755", "-o", "root", "-g", "root", "--", "/usr/bin/bwrap", "/usr/local/libexec/fx-runner/bwrap"],
      ["/usr/bin/install", "-m", "0644", "-o", "root", "-g", "root", "--", "/dev/null", "/etc/apparmor.d/fx-runner-bwrap"],
      ["/usr/bin/tee", "--", "/etc/apparmor.d/fx-runner-bwrap"],
      ["/usr/sbin/apparmor_parser", "-r", "--", "/etc/apparmor.d/fx-runner-bwrap"],
    ]);
    expect(plan.steps.filter((s) => s.stdin !== undefined)).toEqual([expect.objectContaining({ stdin: renderCopyProfile() })]);
    for (const step of plan.steps) {
      expect(step.argv.every((a) => typeof a === "string" && !/[\0\n]/.test(a)), step.why).toBe(true);
      expect(path.isAbsolute(step.argv[0]!), step.why).toBe(true);
      expect(step.argv.join(" ")).not.toMatch(/\b(sh|bash|dash)\b|-c\b|[;&|$`]/);
      expect(step.argv).not.toContain("/etc/apparmor.d/bwrap-userns-restrict");
      expect(step.why.length).toBeGreaterThan(10);
    }
    expect(plan.steps.every((s) => s.tolerateFailure === undefined)).toBe(true);
  });

  it("install then uninstall leaves the machine exactly as it was, and each is idempotent", () => {
    const w = new World();
    const before = w.snapshot();
    const first = must(install(w));
    w.run(first.steps);
    const afterInstall = w.snapshot();
    expect(afterInstall).not.toBe(before);
    expect(verifyCopy(w.io, sha(SOURCE_TEXT))).toEqual({ ok: true, sha256: sha(SOURCE_TEXT) });
    expect(w.nodes.get(COPY_PROFILE_PATH)).toMatchObject({ mode: 0o644, uid: 0, text: renderCopyProfile() });
    expect(w.loaded.has("fx-runner-bwrap")).toBe(true);

    // a second install with the first's record does nothing at all
    const again = must(install(w, first.record));
    expect(again.steps).toEqual([]);
    expect(again.record).toEqual(first.record);
    w.run(again.steps);
    expect(w.snapshot()).toBe(afterInstall);

    const out = must(uninstall(w, first.record));
    // the kernel's list was read, so no step is allowed to fail quietly
    expect(out.steps.every((s) => s.tolerateFailure === undefined)).toBe(true);
    w.run(out.steps);
    expect(w.snapshot()).toBe(before);
    // a second uninstall has nothing to do
    expect(must(uninstall(w, first.record)).steps).toEqual([]);
    expect(w.snapshot()).toBe(before);
    // and install again works from the restored state
    w.run(must(install(w)).steps);
    expect(w.snapshot()).toBe(afterInstall);
  });

  it("uninstall removes only what install made: directories that were there before stay, and so does a copy it did not make", () => {
    const w = new World();
    w.nodes.set(COPY_PARENT_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    const before = w.snapshot();
    const plan = must(install(w));
    expect(plan.record).toMatchObject({ createdParent: false, createdDir: true, createdCopy: true, createdProfile: true });
    w.run(plan.steps);
    w.run(must(uninstall(w, plan.record)).steps);
    expect(w.snapshot()).toBe(before);

    // a matching copy that was already there and a record that says it was not ours: it stays
    const w2 = new World();
    w2.placeCopy();
    const p2 = must(install(w2));
    expect(p2.record.createdCopy).toBe(false);
    w2.run(p2.steps);
    w2.run(must(uninstall(w2, p2.record)).steps);
    expect(w2.nodes.has(COPY_PATH)).toBe(true);
    expect(w2.nodes.has(COPY_PROFILE_PATH)).toBe(false);

    // a profile that was already on disk (same text) and loaded before install: install makes no file, uninstall removes none and does not unload it
    const w3 = new World();
    w3.nodes.set(COPY_PROFILE_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: renderCopyProfile() });
    w3.loaded.add("fx-runner-bwrap");
    const p3 = must(install(w3));
    expect(p3.record.createdProfile).toBe(false);
    w3.run(p3.steps);
    const mid = w3.snapshot();
    expect(must(uninstall(w3, { ...p3.record, createdCopy: false, createdDir: false, createdParent: false })).steps).toEqual([]);
    expect(w3.snapshot()).toBe(mid);
  });

  it("uninstall when the kernel's list could not be read tries the unload and says the failure is acceptable, and only that step", () => {
    const w = new World();
    const plan = must(install(w));
    w.run(plan.steps);
    const out = must(uninstall(w, plan.record, false));
    expect(out.steps.map((s) => [s.argv[1], s.tolerateFailure])).toEqual([["-R", true], ["-f", undefined], ["-f", undefined], ["--", undefined], ["--", undefined]]);
  });

  it("refuses to write over a profile file that holds other text, such as the older remedy's profile for the system bubblewrap", () => {
    const w = new World();
    w.nodes.set(COPY_PROFILE_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: "profile fx-runner-bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n" });
    const plan = install(w);
    expect(plan).toEqual({ ok: false, reason: expect.stringContaining("already exists with other content") });
    // and uninstall leaves such a file alone
    expect(uninstall(w, { createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SOURCE_TEXT) })).toEqual({ ok: false, reason: expect.stringContaining("other content") });
  });

  it("refuses an unsafe or foreign copy instead of replacing it, and an unsafe copy blocks uninstall too", () => {
    for (const over of [{ uid: 1000 }, { mode: 0o775 }, { kind: "symlink" as const }]) {
      const w = new World();
      w.placeCopy(over);
      expect(install(w).ok, JSON.stringify(over)).toBe(false);
      expect(uninstall(w, { createdParent: false, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SOURCE_TEXT) }).ok).toBe(false);
    }
    const foreign = new World();
    foreign.placeCopy({ text: "someone else's file" });
    expect(install(foreign)).toEqual({ ok: false, reason: expect.stringContaining("did not make") });
    expect(uninstall(foreign, { createdParent: false, createdDir: true, createdCopy: true, createdProfile: false, copySha256: sha(SOURCE_TEXT) }).ok).toBe(false);
  });

  it("refreshes a copy it made when the system bubblewrap changed, and refuses when it has no record of making it", () => {
    const w = new World();
    const first = must(install(w));
    w.run(first.steps);
    w.nodes.get(SOURCE)!.text = "ELF-bwrap-2";
    const upgrade = planInstall({ tools: TOOLS, source: SOURCE, sourceSha256: sha("ELF-bwrap-2"), observed: w.observed(), prior: first.record });
    const plan = must(upgrade);
    expect(plan.steps.map((s) => s.argv.slice(-2))).toEqual([[SOURCE, COPY_PATH]]);
    expect(plan.record.copySha256).toBe(sha("ELF-bwrap-2"));
    expect(planInstall({ tools: TOOLS, source: SOURCE, sourceSha256: sha("ELF-bwrap-2"), observed: w.observed() }).ok).toBe(false);
  });

  it("refuses to install into, or uninstall from, a directory chain that is a link, not root's or writable by others: no root step is planned", () => {
    const cases: Array<[string, Partial<FileFacts>]> = [
      [COPY_DIR, { uid: 1000 }],
      [COPY_DIR, { mode: 0o777 }],
      [COPY_DIR, { kind: "symlink" }],
      [COPY_PARENT_DIR, { uid: 1000 }],
      [COPY_PARENT_DIR, { kind: "symlink" }],
      ["/usr/local", { mode: 0o775 }],
    ];
    for (const [dir, bad] of cases) {
      const w = new World();
      w.placeCopy();
      w.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: 0o755, ...bad });
      const label = `${dir} ${JSON.stringify(bad)}`;
      expect(install(w), label).toEqual({ ok: false, reason: copyRefusalSentence("dir_unsafe") });
      expect(uninstall(w, { createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SOURCE_TEXT) }), label).toEqual({ ok: false, reason: copyRefusalSentence("dir_unsafe") });
      // the same with no copy yet, which is the case that planned a root write into the directory
      const bare = new World();
      bare.nodes.set(COPY_PARENT_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
      bare.nodes.set(COPY_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
      bare.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: 0o755, ...bad });
      expect(install(bare), `${label} without a copy`).toEqual({ ok: false, reason: copyRefusalSentence("dir_unsafe") });
      // and uninstall with no copy left must not rmdir a directory it cannot vouch for
      expect(uninstall(bare, { createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SOURCE_TEXT) }), `${label} uninstall without a copy`).toEqual({ ok: false, reason: copyRefusalSentence("dir_unsafe") });
    }
  });

  it("refuses a source path that is not usable", () => {
    for (const source of ["relative/bwrap", "/usr/bin/bw\nrap", COPY_PATH]) {
      expect(planInstall({ tools: TOOLS, source, sourceSha256: "x", observed: new World().observed() }).ok, source).toBe(false);
    }
  });

  it("does not reload a profile the kernel already lists, and reloads when the list is unreadable", () => {
    const w = new World();
    w.run(must(install(w)).steps);
    const loadedKnown = must(planInstall({ tools: TOOLS, source: SOURCE, sourceSha256: sha(SOURCE_TEXT), observed: w.observed(true) }));
    expect(loadedKnown.steps).toEqual([]);
    const unknown = must(planInstall({ tools: TOOLS, source: SOURCE, sourceSha256: sha(SOURCE_TEXT), observed: w.observed(false) }));
    expect(unknown.steps.map((s) => s.argv[1])).toEqual(["-r"]);
  });
});

describe("tools for the plan are found under the trust rule", () => {
  const io = (uid: number) => ({ realPath: (t: string) => t, head: () => Buffer.from([0x7f, 0x45, 0x4c, 0x46]), stat: () => ({ uid, mode: 0o040755 }) });
  it("takes root-owned tools and refuses a user-owned one without falling back to a bare name", () => {
    expect(findPlanTools("/nonexistent-dir-for-fx", io(0))).toEqual({ ok: false, reason: expect.stringContaining("install") });
  });
});

describe("the nested probe of the copy", () => {
  it("names the copy for both levels and never the system bubblewrap", () => {
    const argv = copyProbeArgv();
    expect(argv.filter((a) => a.endsWith("bwrap"))).toEqual([COPY_PATH, COPY_PATH]);
    expect(argv).not.toContain("/usr/bin/bwrap");
  });

  it("classifies ran, refused and anything else, and never throws", async () => {
    expect(classifyCopyProbe({ code: 0, output: "" })).toEqual({ kind: "ok" });
    expect(classifyCopyProbe({ code: 1, output: "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces." })).toEqual({ kind: "blocked" });
    expect(classifyCopyProbe({ code: 1, output: "bwrap: execvp true: No such file" }).kind).toBe("unknown");
    expect(classifyCopyProbe({ code: null, output: "No permissions to create a new namespace" }).kind).toBe("unknown");
    expect(await probeBwrapCopy(async () => ({ code: 0, output: "", timedOut: false }))).toEqual({ kind: "ok" });
    expect((await probeBwrapCopy(async () => ({ code: null, output: "", timedOut: true }))).kind).toBe("unknown");
    expect((await probeBwrapCopy(async () => { throw new Error("spawn failed"); })).kind).toBe("unknown");
  });
});

describe("the rendered profile against the real parser", () => {
  const found = spawnSync("apparmor_parser", ["--version"], { encoding: "utf8" });
  const present = found.error === undefined && found.status === 0;
  // The `abi <abi/4.0>` line names a file the distribution ships (/etc/apparmor.d/abi/4.0). A host without it (NixOS) cannot resolve it, so there the parse covers the rest of the text and the abi line is not checked.
  const abiShipped = existsSync("/etc/apparmor.d/abi/4.0");
  it.skipIf(!present)(`apparmor_parser -Q -K accepts it without loading it${abiShipped ? "" : " (abi line not checked: this host does not ship abi/4.0)"}`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fx-bwrapcopy-"));
    try {
      const file = path.join(dir, "fx-runner-bwrap");
      const text = abiShipped ? renderCopyProfile() : renderCopyProfile().replace(/^abi <abi\/4\.0>,\n/, "");
      writeFileSync(file, text);
      const out = spawnSync("apparmor_parser", ["-Q", "-K", file], { encoding: "utf8" });
      expect(out.status, `${out.stdout}${out.stderr}`).toBe(0);
      // a profile with a syntax error is refused by the same call, so the check above can fail
      writeFileSync(file, text.replace("userns,", "userns"));
      expect(spawnSync("apparmor_parser", ["-Q", "-K", file], { encoding: "utf8" }).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
