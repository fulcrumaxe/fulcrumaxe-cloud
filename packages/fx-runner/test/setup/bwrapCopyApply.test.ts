/**
 * D#587 PR 2: running the bubblewrap copy's plans with sudo, on a fake host (a modelled file system and kernel; no sudo, no real `/usr/local`, no real `/etc/apparmor.d`).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { COPY_DIR, COPY_PATH, COPY_PROFILE_PATH, copyRefusalSentence } from "../../src/setup/bwrapCopy.js";
import { chooseNestedProbeBwrap, DECLINED_REASON, NO_TERMINAL_REASON, TRADEOFF_LINE, installBwrapCopy, NO_SUDO_REASON, readRecord, RECORD_PATH, uninstallBwrapCopy } from "../../src/setup/bwrapCopyApply.js";
import { fakeHost, makeToolDir, REFUSED_NAMESPACE, sha, World } from "../helpers/bwrapCopyWorld.js";

const scratch = mkdtempSync(path.join(tmpdir(), "fxbwc-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
/** A fresh tool directory (with or without a `sudo`), and a world whose system bubblewrap is that directory's `bwrap`. */
function rig(opts: { sudo?: boolean; answers?: boolean } = {}) {
  const tools = makeToolDir(path.join(scratch, `t${n++}`), ["install", "rm", "rmdir", "tee", "apparmor_parser", "bwrap", ...(opts.sudo === false ? [] : ["sudo"])]);
  const world = new World(path.join(tools, "bwrap"));
  const { host, asked } = fakeHost(world, { tools, answers: opts.answers ?? true });
  const out: string[] = [];
  return { world, host, asked, out, say: (l: string) => void out.push(l), text: () => out.join("\n") };
}
const nextLine = (steps: ReadonlyArray<{ argv: readonly string[] }>, word: string) => steps.filter((s) => s.argv.some((a) => a === word || a.endsWith(`/${word}`)));

describe("setup then uninstall", () => {
  it("installs the copy, the profile and a root-owned record, runs every step through sudo in order, and uninstall leaves nothing behind", async () => {
    const r = rig();
    const before = r.world.snapshot();
    expect(await installBwrapCopy(r.host, r.say)).toBe("installed");
    // every root call is `sudo -- <tool> ...`, found by absolute path; nothing is a shell string
    for (const c of r.world.calls) {
      expect(path.basename(c.argv[0]!)).toBe("sudo");
      expect(c.argv[1]).toBe("--");
      expect(path.isAbsolute(c.argv[2]!)).toBe(true);
    }
    const programs = r.world.calls.map((c) => path.basename(c.argv[2]!));
    expect(programs).toEqual(["install", "install", "install", "install", "tee", "apparmor_parser", "install", "tee"]);
    // the copy, the profile (loaded) and the record exist; the record is root-owned and not writable by others
    expect(r.world.nodes.get(COPY_PATH)).toMatchObject({ uid: 0, gid: 0, mode: 0o755, text: "ELF-bwrap-1" });
    expect(r.world.loaded.has("fx-runner-bwrap")).toBe(true);
    expect(r.world.nodes.get(RECORD_PATH)).toMatchObject({ kind: "file", uid: 0, gid: 0, mode: 0o644 });
    expect(readRecord(r.world.io, r.world.readText).state).toBe("ok");
    // the stock profile and the system bubblewrap are never a target
    expect(JSON.stringify(r.world.calls)).not.toContain("bwrap-userns-restrict");
    expect(r.asked).toHaveLength(1);

    // a second install has nothing to do and runs no root step
    const calls = r.world.calls.length;
    expect(await installBwrapCopy(r.host, r.say)).toBe("already");
    expect(r.world.calls.length).toBe(calls);

    expect(await uninstallBwrapCopy(r.host, r.say)).toBe("removed");
    expect(r.world.snapshot()).toBe(before);
    expect(r.world.nodes.has(COPY_DIR)).toBe(false);
    expect(r.world.nodes.has(COPY_PROFILE_PATH)).toBe(false);

    // and a second uninstall has nothing to remove and runs no root step
    const callsAfter = r.world.calls.length;
    expect(await uninstallBwrapCopy(r.host, r.say)).toBe("nothing");
    expect(r.world.calls.length).toBe(callsAfter);
  });

  it("removes only what the install made: a directory that was already there stays", async () => {
    const r = rig();
    r.world.nodes.set("/usr/local/libexec", { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    const before = r.world.snapshot();
    expect(await installBwrapCopy(r.host, r.say)).toBe("installed");
    expect(await uninstallBwrapCopy(r.host, r.say)).toBe("removed");
    expect(r.world.snapshot()).toBe(before);
  });

  it("the uninstall's record removal comes before the directories go (a directory with the record in it cannot be removed)", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    const start = r.world.calls.length;
    await uninstallBwrapCopy(r.host, r.say);
    const removed = r.world.calls.slice(start).map((c) => c.argv.slice(2).filter((a) => a.startsWith("/")).join(" "));
    const iRecord = removed.findIndex((l) => l.endsWith("install-record.json"));
    const iDir = removed.findIndex((l) => l.endsWith("/fx-runner") && !l.includes("bwrap") && !l.includes("record"));
    expect(iRecord).toBeGreaterThan(-1);
    expect(iDir).toBeGreaterThan(iRecord);
  });
});

describe("without sudo: honest, path-free, and no root step", () => {
  it("no sudo on the machine: nothing runs, the reason uses the copy's own sentence and names no path", async () => {
    const r = rig({ sudo: false });
    const before = r.world.snapshot();
    expect(await installBwrapCopy(r.host, r.say)).toBe("unavailable");
    expect(r.world.calls).toEqual([]);
    expect(r.asked).toEqual([]);
    expect(r.world.snapshot()).toBe(before);
    expect(r.text()).toContain(copyRefusalSentence("missing"));
    expect(r.text()).toContain(NO_SUDO_REASON);
    expect(r.text()).not.toMatch(/\/(usr|etc|tmp|home|var)\b/);
    expect(r.text()).not.toContain(scratch);
  });

  it("the person declines: nothing runs and the reason says so, without a path", async () => {
    const r = rig({ answers: false });
    const before = r.world.snapshot();
    expect(await installBwrapCopy(r.host, r.say)).toBe("declined");
    expect(r.world.calls).toEqual([]);
    expect(r.asked).toHaveLength(1);
    expect(r.world.snapshot()).toBe(before);
    expect(r.text()).toContain(DECLINED_REASON);
    expect(r.text()).not.toMatch(/\/(usr|etc|tmp|home|var)\b/);
  });

  it("uninstall without sudo or when declined makes no root step and removes nothing", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    const snap = r.world.snapshot();
    const calls = r.world.calls.length;
    const declined = fakeHost(r.world, { tools: r.host.searchPath, answers: false });
    expect(await uninstallBwrapCopy(declined.host, r.say)).toBe("declined");
    const noSudo = rig({ sudo: false });
    noSudo.world.nodes = r.world.nodes;
    noSudo.world.loaded = r.world.loaded;
    expect(await uninstallBwrapCopy(noSudo.host, noSudo.say)).toBe("unavailable");
    expect(r.world.calls.length).toBe(calls);
    expect(noSudo.world.calls).toEqual([]);
    expect(r.world.snapshot()).toBe(snap);
  });
});

describe("a failing step stops the rest", () => {
  it("stops at the first failed step, names it, runs nothing after it, and the profile is never loaded", async () => {
    for (const at of [0, 2, 4]) {
      const r = rig();
      r.world.failCall = { at, code: 9 };
      expect(await installBwrapCopy(r.host, r.say), `fail at ${at}`).toBe("failed");
      expect(r.world.calls).toHaveLength(at + 1);
      expect(r.text()).toContain("exit 9");
      expect(r.text()).toContain("The steps after it were not run");
      expect(r.world.loaded.size).toBe(0);
      expect(r.world.nodes.has(RECORD_PATH)).toBe(false);
    }
  });

  it("a step that could not be started stops the run too", async () => {
    const r = rig();
    const host = { ...r.host, run: async () => null };
    expect(await installBwrapCopy(host, r.say)).toBe("failed");
    expect(r.text()).toContain("could not be started");
  });

  it("uninstall stops at its first failed step", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    const start = r.world.calls.length;
    r.world.failCall = { at: start, code: 3 };
    const snap = r.world.snapshot();
    expect(await uninstallBwrapCopy(r.host, r.say)).toBe("failed");
    expect(r.world.calls.length).toBe(start + 1);
    expect(r.world.snapshot()).toBe(snap);
  });
});

describe("the check after the plan ran", () => {
  it("a copy whose hash is not the file that was installed is a failed install, not a success", async () => {
    const r = rig();
    const host = {
      ...r.host,
      run: async (argv: readonly string[], stdin?: string) => {
        const code = r.world.runRoot(argv, stdin);
        // as if the file were swapped right after it was copied
        if (argv.includes(COPY_PATH) && argv.some((a) => a.endsWith("/install"))) r.world.nodes.get(COPY_PATH)!.text = "ELF-planted";
        return code;
      },
    };
    expect(await installBwrapCopy(host, r.say)).toBe("failed");
    expect(r.text()).toContain(copyRefusalSentence("hash_mismatch"));
  });

  it("a nested test that is still refused after the install is reported, not hidden", async () => {
    const r = rig();
    const host = { ...r.host, probe: async () => ({ code: 1, output: REFUSED_NAMESPACE, timedOut: false }) };
    expect(await installBwrapCopy(host, r.say)).toBe("blocked");
    expect(r.text()).toContain("AppArmor still refused");
  });
});

describe("a stale copy (the system bubblewrap was upgraded)", () => {
  it("is not used by the probe, and install refreshes it from the record, then the probe uses it again", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    const pick = () => chooseNestedProbeBwrap({ io: r.world.io, readText: r.world.readText, system: r.world.source, systemSha256: r.world.io.sha256(r.world.source) });
    expect(pick()).toEqual({ bwrap: COPY_PATH, copy: true, stale: false });
    r.world.upgradeSource("ELF-bwrap-2");
    expect(pick()).toEqual({ bwrap: r.world.source, copy: false, stale: true });
    const calls = r.world.calls.length;
    expect(await installBwrapCopy(r.host, r.say)).toBe("installed");
    expect(r.world.calls.slice(calls).some((c) => c.argv.includes(COPY_PATH) && c.argv.some((a) => a.endsWith("/install")))).toBe(true);
    expect(r.world.nodes.get(COPY_PATH)!.text).toBe("ELF-bwrap-2");
    expect(pick()).toEqual({ bwrap: COPY_PATH, copy: true, stale: false });
    // and uninstall still takes it all out
    const fresh = rig();
    expect(fresh.world.snapshot()).not.toBe(r.world.snapshot());
    expect(await uninstallBwrapCopy(r.host, r.say)).toBe("removed");
  });

  it("a copy this tool did not make (no record) is never replaced", async () => {
    const r = rig();
    r.world.placeCopy({ text: "ELF-other" });
    expect(await installBwrapCopy(r.host, r.say)).toBe("refused");
    expect(r.world.calls).toEqual([]);
    expect(r.text()).toContain("did not make");
  });
});

describe("the record is root-owned or it is not believed", () => {
  it("a record owned by a login, group-writable, a link, or not JSON is ignored: install and uninstall refuse and no root step runs", async () => {
    for (const bad of [{ uid: 1000 }, { gid: 1000 }, { mode: 0o664 }, { mode: 0o666 }, { kind: "symlink" as const }, { text: "not json" }, { text: JSON.stringify({ copySha256: "x" }) }]) {
      const r = rig();
      await installBwrapCopy(r.host, r.say);
      const rec = r.world.nodes.get(RECORD_PATH)!;
      r.world.nodes.set(RECORD_PATH, { ...rec, ...bad });
      const calls = r.world.calls.length;
      expect(readRecord(r.world.io, r.world.readText).state, JSON.stringify(bad)).toBe("untrusted");
      expect(await installBwrapCopy(r.host, r.say), JSON.stringify(bad)).toBe("refused");
      expect(await uninstallBwrapCopy(r.host, r.say), JSON.stringify(bad)).toBe("refused");
      expect(r.world.calls.length).toBe(calls);
    }
  });

  it("a record in a directory a login can write is ignored", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    r.world.nodes.set(COPY_DIR, { ...r.world.nodes.get(COPY_DIR)!, uid: 1000 });
    expect(readRecord(r.world.io, r.world.readText).state).toBe("untrusted");
  });

  it("no record at all is 'absent'", () => {
    const r = rig();
    expect(readRecord(r.world.io, r.world.readText)).toEqual({ state: "absent" });
  });
});

describe("the nested probe picks the copy only when it is verified", () => {
  const pick = (r: ReturnType<typeof rig>) => chooseNestedProbeBwrap({ io: r.world.io, readText: r.world.readText, system: r.world.source, systemSha256: r.world.io.sha256(r.world.source) });

  it("picks the copy when installed and verified", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    expect(pick(r).bwrap).toBe(COPY_PATH);
  });

  it("picks the system bubblewrap with no copy, with a copy but no record, and for any copy that fails a check", async () => {
    const none = rig();
    expect(pick(none)).toEqual({ bwrap: none.world.source, copy: false, stale: false });
    const unrecorded = rig();
    unrecorded.world.placeCopy();
    expect(pick(unrecorded).copy).toBe(false);
    for (const [label, over] of [["owner", { uid: 1000 }], ["group-writable", { mode: 0o775 }], ["set-user-id", { mode: 0o4755 }], ["link", { kind: "symlink" as const }], ["content", { text: "ELF-planted" }]] as const) {
      const r = rig();
      await installBwrapCopy(r.host, r.say);
      r.world.nodes.set(COPY_PATH, { ...r.world.nodes.get(COPY_PATH)!, ...over });
      expect(pick(r), label).toEqual({ bwrap: r.world.source, copy: false, stale: false });
    }
    // an unsafe directory above it
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    r.world.nodes.set(COPY_DIR, { ...r.world.nodes.get(COPY_DIR)!, mode: 0o777 });
    expect(pick(r).copy).toBe(false);
  });

  it("never names the hash of a copy it could not read", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    expect(chooseNestedProbeBwrap({ io: r.world.io, readText: r.world.readText, system: r.world.source, systemSha256: undefined }).copy).toBe(false);
    expect(sha("x")).toHaveLength(64);
  });
});

describe("no step names the stock profile", () => {
  it("lists only the runner's own files", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    await uninstallBwrapCopy(r.host, r.say);
    const named = r.world.calls.flatMap((c) => c.argv.filter((a) => a.startsWith("/etc") || a.startsWith("/usr/local")));
    expect(new Set(named)).toEqual(new Set(["/usr/local/libexec", COPY_DIR, COPY_PATH, COPY_PROFILE_PATH, RECORD_PATH]));
    expect(nextLine(r.world.calls, "bwrap-userns-restrict")).toEqual([]);
  });
});

describe("what the person is told before the question", () => {
  it("install says, before the question, that any local user or program can then create user namespaces with the copy, and names no path", async () => {
    const r = rig();
    const order: string[] = [];
    const host = { ...r.host, confirm: async (q: string) => (order.push(`ask:${q}`), true) };
    await installBwrapCopy(host, (l) => (order.push(l), r.say(l)));
    const at = order.findIndex((l) => l === TRADEOFF_LINE);
    expect(at).toBeGreaterThan(-1);
    expect(order.findIndex((l) => l.startsWith("ask:"))).toBeGreaterThan(at);
    expect(TRADEOFF_LINE).toMatch(/any local user or program can create user namespaces/);
    expect(TRADEOFF_LINE).toMatch(/unconfined/);
    expect(TRADEOFF_LINE).not.toContain("/");
    // the intro no longer claims the profile lets "only that copy" do it
    expect(r.text()).not.toContain("lets only that copy");
  });
  it("with no terminal nothing is asked and no root step runs; the sentence is its own, not 'you answered no'", async () => {
    const r = rig();
    const none = fakeHost(r.world, { tools: r.host.searchPath, canAsk: false });
    expect(await installBwrapCopy(none.host, r.say)).toBe("no_terminal");
    expect(none.asked).toEqual([]);
    expect(r.world.calls).toEqual([]);
    expect(r.text()).toContain(NO_TERMINAL_REASON);
    expect(r.text()).toContain("there was no terminal to ask on");
    expect(r.text()).toContain("run `fx-runner sandbox-copy install` from a terminal");
    expect(r.text()).not.toContain("you answered no");
    // uninstall has its own sentence too
    await installBwrapCopy(r.host, r.say);
    const out: string[] = [];
    expect(await uninstallBwrapCopy(none.host, (l) => void out.push(l))).toBe("no_terminal");
    expect(out.join("\n")).toContain("there was no terminal to ask on; run `fx-runner sandbox-copy uninstall` from a terminal");
    expect(out.join("\n")).not.toContain("you answered no");
  });
  it("the fake install honours -o and -g, and the plan asks for root:root on the record", async () => {
    const r = rig();
    await installBwrapCopy(r.host, r.say);
    const create = r.world.calls.find((c) => c.argv.includes(RECORD_PATH) && path.basename(c.argv[2]!) === "install")!;
    expect(create.argv).toEqual(expect.arrayContaining(["-o", "root", "-g", "root"]));
    const stray = new World("/usr/bin/bwrap");
    expect(stray.runRoot(["sudo", "--", "install", "-m", "0644", "-o", "nobody", "--", "/dev/null", "/x"], undefined)).toBe(0);
    expect(stray.nodes.get("/x")).toMatchObject({ uid: 4242 });
  });
  it("tee's output is not shown: the host sends the standard output of a step with input to nowhere", () => {
    const source = readFileSync(path.join(__dirname, "..", "..", "bin", "fx-runner.mjs"), "utf8");
    expect(source).toContain('["pipe", "ignore", "inherit"]');
  });
});
