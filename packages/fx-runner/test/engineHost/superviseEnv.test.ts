import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HOST_PATH_VAR, TRUSTED_ROOT_VAR, engineSuperviseEnv, engineSuperviseTrust } from "../../scripts/engine-supervise-host.mjs";
import { engineVenvDirs, trustBelowJudgedRoot } from "../../src/engineHost/venvPath.js";
import { STANDARD_SESSION_NETWORK_ENV } from "../../src/engineSession/standardTier.js";
import type { UserTrust } from "../../src/sandbox/userOwnedTools.js";
import { supervisorJudgedEnv } from "../../src/setup/hostGuest.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";

/**
 * D#587 bug 99: the standard-tier supervisor runs in the outer bubblewrap's user namespace, where root-owned directories show as the overflow uid. Its own entry filter therefore dropped the whole PATH, so the gh shim was never made
 * and the host had no PATH; and no checkout `.venv/bin` could pass the trust rule. The runner now judges both outside and hands them over by name.
 */
const OVERFLOW = 65534;
const ME = 1000;
const DIR = 0o040755;
/** A file system as the supervisor sees it: every directory in `mine` is the login's, everything else shows as the overflow uid (what root's directories look like in the namespace). */
const namespaceTrust = (mine: readonly string[], exists: readonly string[] = mine): UserTrust => ({
  uid: ME,
  io: {
    realPath: (p) => (exists.includes(path.normalize(p)) || mine.includes(path.normalize(p)) || p === "/" ? path.normalize(p) : undefined),
    head: () => undefined,
    stat: (p) => ({ uid: mine.includes(path.normalize(p)) ? ME : OVERFLOW, mode: DIR }),
    readLink: () => undefined,
  },
});
const ROOT = "/home/fx/.cache/fx-runner/engine-sessions/roots/g-1";
const CHECKOUT = `${ROOT}/work`;
const VENV = `${CHECKOUT}/.venv/bin`;
const MINE = ["/home/fx", "/home/fx/.cache", "/home/fx/.cache/fx-runner", "/home/fx/.cache/fx-runner/engine-sessions", "/home/fx/.cache/fx-runner/engine-sessions/roots", ROOT, CHECKOUT, `${CHECKOUT}/.venv`, VENV];

describe("the host environment __engine-supervise builds (D#587 bug 99)", () => {
  it("takes PATH from the runner's FX_ENGINE_HOST_PATH even when the process's own PATH is gone, keeps the microVM table's names, and passes neither judged name on", () => {
    const given: Record<string, string> = { [HOST_PATH_VAR]: "/home/fx/.fx-runner/tool-shims:/usr/bin:/bin", [TRUSTED_ROOT_VAR]: ROOT, HOME: "/h", TMPDIR: "/t", LC_CTYPE: "C.UTF-8", FX_ENGINE_CLAUDE: "/c", FX_ENGINE_LAUNCH_BW: "/bw", SECRET_THING: "x" };
    const env = engineSuperviseEnv((name) => given[name], given[HOST_PATH_VAR]);
    expect(env).toEqual({ PATH: "/home/fx/.fx-runner/tool-shims:/usr/bin:/bin", HOME: "/h", TMPDIR: "/t", LC_CTYPE: "C.UTF-8" });
  });

  it("D#587 bug 112: passes the standard session's network names on to the host (the proxy variables and NO_PROXY the runner held it with), so the engine and its tool shells have a route", () => {
    const given: Record<string, string> = { HOME: "/h", ...STANDARD_SESSION_NETWORK_ENV, ALL_PROXY: "socks5://evil.example:1080" };
    expect(engineSuperviseEnv((name) => given[name], undefined)).toEqual({ HOME: "/h", ...STANDARD_SESSION_NETWORK_ENV });
    expect(Object.keys(STANDARD_SESSION_NETWORK_ENV).length).toBe(6);
  });

  it("D#587 bug 101: passes no gh name from outside (GH_CONFIG_DIR is the supervisor's own, beside the token file; no token travels as a value)", () => {
    const given: Record<string, string> = { HOME: "/h", GH_CONFIG_DIR: "/elsewhere", GH_TOKEN: "ghs_x", GITHUB_TOKEN: "ghs_y", GH_ENTERPRISE_TOKEN: "ghs_z", GH_HOST: "evil.example", GH_REPO: "o/n", GIT_ASKPASS: "/a" };
    expect(engineSuperviseEnv((name) => given[name], undefined)).toEqual({ HOME: "/h" });
  });

  it("without the runner's name keeps whatever PATH the process still has (none: none), and refuses a value with a control character", () => {
    const of = (e: Record<string, string>) => (name: string): string | undefined => e[name];
    expect(engineSuperviseEnv(of({ HOME: "/h" }), undefined)).toEqual({ HOME: "/h" });
    expect(engineSuperviseEnv(of({ PATH: "/usr/bin", HOME: "/h" }), undefined)).toEqual({ PATH: "/usr/bin", HOME: "/h" });
    expect(engineSuperviseEnv(of({ HOME: "/h" }), "/usr/bin\n/evil")).toEqual({ HOME: "/h" });
    expect(engineSuperviseEnv(of({ HOME: "/h" }), "")).toEqual({ HOME: "/h" });
  });

  it("bin/fx-runner.mjs builds the supervisor's env and trust from these two helpers (the code __engine-supervise really runs)", () => {
    const bin = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");
    expect(bin).toContain("env: engineSuperviseEnv((name) => process.env[name], process.env.FX_ENGINE_HOST_PATH),");
    expect(bin).toContain("trust: engineSuperviseTrust(process.env.FX_ENGINE_TRUSTED_ROOT),");
    expect([HOST_PATH_VAR, TRUSTED_ROOT_VAR]).toEqual(["FX_ENGINE_HOST_PATH", "FX_ENGINE_TRUSTED_ROOT"]);
  });
});

describe("the checkout's .venv/bin trust inside the supervisor's user namespace (D#587 bug 99)", () => {
  it("control: with the plain rule nothing passes there, because the directories root owns show as the overflow uid", () => {
    expect(engineVenvDirs(CHECKOUT, namespaceTrust(MINE))).toEqual([]);
  });

  it("with the runner-judged session root the directories above it count as checked, and the venv passes", () => {
    expect(engineVenvDirs(CHECKOUT, trustBelowJudgedRoot(namespaceTrust(MINE), ROOT))).toEqual([VENV]);
    expect(engineVenvDirs(CHECKOUT, engineSuperviseTrust(ROOT, namespaceTrust(MINE)))).toEqual([VENV]);
  });

  it("still judges the root and everything below it: a directory there that is not the login's fails, and only the root's own ancestors are exempt", () => {
    expect(engineVenvDirs(CHECKOUT, trustBelowJudgedRoot(namespaceTrust(MINE.filter((d) => d !== `${CHECKOUT}/.venv`), MINE), ROOT))).toEqual([]);
    expect(engineVenvDirs(CHECKOUT, trustBelowJudgedRoot(namespaceTrust(MINE.filter((d) => d !== ROOT), MINE), ROOT))).toEqual([]);
    // a checkout under a directory that is not above the root (here /opt, shown as the overflow uid) gets no exemption
    const other = "/opt/shared/work";
    const mine = [...MINE, "/opt/shared", other, `${other}/.venv`, `${other}/.venv/bin`];
    expect(engineVenvDirs(other, trustBelowJudgedRoot(namespaceTrust(mine), ROOT))).toEqual([]);
  });

  it("ignores a root that is missing, relative, not normal or the file system root", () => {
    const base = namespaceTrust(MINE);
    for (const root of [undefined, "relative/root", `${ROOT}/../g-1`, "/"]) expect(trustBelowJudgedRoot(base, root)).toBe(base);
  });
});

describe("what the runner judges for a held supervisor (D#587 bug 99)", () => {
  const realTrust = (mine: readonly string[]): UserTrust => ({ uid: ME, io: { realPath: (p) => path.normalize(p), head: () => undefined, stat: (p) => ({ uid: mine.includes(path.normalize(p)) ? ME : 0, mode: DIR }), readLink: () => undefined } });

  it("hands the PATH it built and the session root when the root and every directory above it pass the rule", () => {
    expect(supervisorJudgedEnv({ PATH: "/usr/bin:/bin", HOME: "/h" }, ROOT, realTrust(MINE))).toEqual({ FX_ENGINE_HOST_PATH: "/usr/bin:/bin", FX_ENGINE_TRUSTED_ROOT: ROOT });
  });

  it("names no root another account could change, and no PATH when the command has none", () => {
    const shared: UserTrust = { ...realTrust(MINE), io: { ...realTrust(MINE).io, stat: (p) => ({ uid: path.normalize(p) === "/home/fx/.cache" ? 1234 : ME, mode: DIR }) } };
    expect(supervisorJudgedEnv({ HOME: "/h" }, ROOT, shared)).toEqual({});
    const groupWritable: UserTrust = { ...realTrust(MINE), io: { ...realTrust(MINE).io, stat: (p) => ({ uid: ME, mode: path.normalize(p) === ROOT ? 0o040775 : DIR }) } };
    expect(supervisorJudgedEnv({ PATH: "/usr/bin" }, ROOT, groupWritable)).toEqual({ FX_ENGINE_HOST_PATH: "/usr/bin" });
  });
});
