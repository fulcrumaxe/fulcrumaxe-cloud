import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE, NESTED_INNER_ARGS, classifyNested, isBwrapStackProfile, probeNestedBwrap, type NestedProbeInput } from "../../src/sandbox/nestedProbe.js";
import { ROOT_TRUST } from "../helpers/fakeSandboxHost.js";
import { sandboxLaunch, probeSettings, type SandboxHost, type SandboxProbeInput } from "../../src/sandbox/probe.js";
import { APPARMOR_DISABLE_DIR, DOCTOR_PROFILE_PATH, UBUNTU_PROFILE_PATH, nestedFixLines } from "../../src/sandbox/sandboxFix.js";

/** What bubblewrap 0.11.1 printed for the inner level on Ubuntu 26.04 with the stock profile loaded (hosted runner and a real box), as captured. */
const DENIED = readFileSync(path.join(__dirname, "..", "fixtures", "bwrap-0.11.1-nested-denied.stderr.txt"), "utf8");

describe("the nested layer's answer, from captured bubblewrap output", () => {
  it("is blocked when bubblewrap was refused a namespace and the kernel's list names Ubuntu's profile", () => {
    const verdict = classifyNested({ code: 1, output: DENIED, loaded: ["unpriv_bwrap", "bwrap", ":glycin:bwrap"], ubuntuProfileFile: true });
    expect(verdict).toEqual({ kind: "blocked", confirmed: true, detail: APPARMOR_BWRAP_SENTENCE });
  });

  it("is blocked, unconfirmed, when the list cannot be read (it needs root) and Ubuntu's profile file is on disk", () => {
    expect(classifyNested({ code: 1, output: DENIED, loaded: undefined, ubuntuProfileFile: true })).toEqual({ kind: "blocked", confirmed: false, detail: APPARMOR_BWRAP_SENTENCE });
  });

  it("is not blamed on the profile when the list is readable and holds no bubblewrap profile (another program's profile with the word in its name is not it)", () => {
    const verdict = classifyNested({ code: 1, output: DENIED, loaded: [":glycin:bwrap", "firefox"], ubuntuProfileFile: true });
    expect(verdict.kind).toBe("unknown");
  });

  it("is not blamed on the profile when the list cannot be read and Ubuntu's file is not there", () => {
    expect(classifyNested({ code: 1, output: DENIED, loaded: undefined, ubuntuProfileFile: false }).kind).toBe("unknown");
  });

  it("is not blamed on the profile for any other failure, however the machine is set up", () => {
    for (const output of ["", "bwrap: execvp true: No such file or directory\n", "bwrap: Can't mount proc on /newroot/proc: Operation not permitted\n"]) {
      expect(classifyNested({ code: 1, output, loaded: ["bwrap"], ubuntuProfileFile: true }).kind).toBe("unknown");
    }
    expect(classifyNested({ code: null, output: DENIED, loaded: ["bwrap"], ubuntuProfileFile: true }).kind).toBe("unknown");
  });

  it("is ok on exit 0, whatever else is printed", () => {
    expect(classifyNested({ code: 0, output: DENIED, loaded: ["bwrap"], ubuntuProfileFile: true })).toEqual({ kind: "ok" });
  });

  it("knows Ubuntu's profile names as the kernel prints them, and nothing that only contains the word", () => {
    for (const name of ["bwrap", "unpriv_bwrap", "bwrap//&unpriv_bwrap", "firefox//&bwrap//&unpriv_bwrap"]) expect(isBwrapStackProfile(name), name).toBe(true);
    for (const name of [":glycin:bwrap", "glycin.bwrap", "bwrapper", "firefox", ""]) expect(isBwrapStackProfile(name), name).toBe(false);
  });
});

/** A directory with a bubblewrap and a socat that are only files: the tool lookup is real, nothing is started. */
const BIN = mkdtempSync(path.join(os.tmpdir(), "fx-nested-"));
for (const tool of ["bwrap", "socat"]) {
  writeFileSync(path.join(BIN, tool), "#!/bin/sh\n");
  chmodSync(path.join(BIN, tool), 0o755);
}
afterAll(() => rmSync(BIN, { recursive: true, force: true }));

const PATHS = { home: "/home/u", stateDir: "/home/u/.fx-runner", binaryDir: "/home/u/.fx-runner/engine" };
const INPUT: SandboxProbeInput = { platform: "linux", ...PATHS, searchPath: BIN };

/** A host with a bubblewrap and socat in the temp bin directory; nothing else is asked of it. */
const fsHost = (files: string[] = []): Pick<SandboxHost, "isDir" | "isFile" | "readText" | "testOnlyTrust"> => ({ testOnlyTrust: ROOT_TRUST, isDir: () => false, isFile: (target) => [`${BIN}/bwrap`, `${BIN}/socat`, ...files].includes(target), readText: () => undefined });

function input(over: Partial<NestedProbeInput> & { run: NestedProbeInput["run"] }, files: string[] = []): NestedProbeInput {
  const host = fsHost(files) as SandboxHost;
  return {
    launch: (command) => sandboxLaunch(INPUT, probeSettings(INPUT), BIN, command, host),
    bwrap: `${BIN}/bwrap`,
    searchPath: BIN,
    readText: () => undefined,
    isFile: (target) => files.includes(target),
    ...over,
  };
}

describe("the probe runs the nested layer through the outer sandbox's own rules", () => {
  it("starts the outer bubblewrap with the inner one (the tier's flags) and a trivial command inside it", async () => {
    const seen: Array<{ command: string; args: readonly string[]; env: Record<string, string> }> = [];
    const verdict = await probeNestedBwrap(input({ run: async (command, args, env) => (seen.push({ command, args, env }), { code: 0, output: "", timedOut: false }) }));
    expect(verdict).toEqual({ kind: "ok" });
    expect(seen).toHaveLength(1);
    const { command, args, env } = seen[0] as (typeof seen)[number];
    expect(command).toBe(`${BIN}/bwrap`);
    const split = args.indexOf("--");
    expect(args.slice(0, split)).toContain("--unshare-user");
    expect(args.slice(split + 1)).toEqual([`${BIN}/bwrap`, ...NESTED_INNER_ARGS, "--", "true"]);
    expect(env).toEqual({ PATH: BIN, LC_ALL: "C" });
  });

  it("answers blocked for the captured output and Ubuntu's file on disk", async () => {
    const verdict = await probeNestedBwrap(input({ run: async () => ({ code: 1, output: DENIED, timedOut: false }) }, [UBUNTU_PROFILE_PATH]));
    expect(verdict).toMatchObject({ kind: "blocked", confirmed: false });
  });

  it("answers unknown, and never throws, when the process cannot be started or does not end", async () => {
    expect((await probeNestedBwrap(input({ run: async () => ({ code: null, output: "", timedOut: true }) }))).kind).toBe("unknown");
    expect((await probeNestedBwrap(input({ run: async () => { throw new Error("spawn EACCES /secret/path"); } }))).kind).toBe("unknown");
  });

  it("answers unknown when there is no bubblewrap to launch", async () => {
    const verdict = await probeNestedBwrap(input({ launch: () => ({ ok: false, result: { ok: false, reason: "bwrap_missing", detail: "x" } }), run: async () => ({ code: 0, output: "", timedOut: false }) }));
    expect(verdict.kind).toBe("unknown");
  });
});

describe("what doctor prints for the blocked nested layer", () => {
  const text = (bwrap: string | undefined, loaded: string[] | undefined, ours = false): string =>
    nestedFixLines(bwrap, { loaded, files: { ubuntu: true, legacy: false, ours } }).join("\n");

  it("names the cause and does not recommend the sysctl as the remedy", () => {
    const out = text("/usr/bin/bwrap", ["bwrap"]);
    expect(out).toContain(UBUNTU_PROFILE_PATH);
    expect(out).toContain("unpriv_bwrap");
    expect(out).toContain("kernel.apparmor_restrict_unprivileged_userns=0 does not help");
    expect(out).not.toMatch(/sudo sysctl/);
  });

  it("gives the verified commands, in order: make the folder, link the profile, unload it, save ours, load ours", () => {
    const lines = text("/usr/bin/bwrap", ["bwrap"]).split("\n").map((l) => l.trim());
    const at = (needle: string): number => lines.findIndex((l) => l.startsWith(needle));
    const order = [`sudo mkdir -p ${APPARMOR_DISABLE_DIR}`, `sudo ln -sf ${UBUNTU_PROFILE_PATH} ${APPARMOR_DISABLE_DIR}/`, `sudo apparmor_parser -R ${UBUNTU_PROFILE_PATH}`, `Then save this as a new file, ${DOCTOR_PROFILE_PATH}`, `Then load it: sudo apparmor_parser -r ${DOCTOR_PROFILE_PATH}`].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(lines).toContain("profile fx-runner-bwrap /usr/bin/bwrap flags=(unconfined) {");
    expect(lines).toContain("userns,");
  });

  it("names the bubblewrap that was tested, and a path with anything unusual in it falls back to the usual one", () => {
    expect(text("/opt/fxprobe/bin/bwrap", ["bwrap"])).toContain("profile fx-runner-bwrap /opt/fxprobe/bin/bwrap flags=(unconfined) {");
    expect(text("/opt/x y/bwrap\n}", ["bwrap"])).toContain("profile fx-runner-bwrap /usr/bin/bwrap flags=(unconfined) {");
  });

  it("never writes over a file of ours that is already there", () => {
    const out = text("/usr/bin/bwrap", ["bwrap"], true);
    expect(out).not.toContain("Then save this as a new file");
    expect(out).toContain(`${DOCTOR_PROFILE_PATH} is already on disk`);
  });

  it("says when the kernel's list could not be read, and that the file on disk is why the cause is likely", () => {
    expect(text("/usr/bin/bwrap", undefined)).toContain("could not read the kernel's loaded-profile list");
    expect(text("/usr/bin/bwrap", ["bwrap"])).not.toContain("could not read");
  });

  it("the closed word is the one the tier, the cloud's reason and the Team page all use", () => {
    expect(APPARMOR_BWRAP_PROFILE).toBe("apparmor_bwrap_profile");
  });
});
