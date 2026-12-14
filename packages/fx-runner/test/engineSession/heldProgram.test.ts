import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { SESSION_READY_LINE } from "../../src/engineHost/guestSession.js";
import { innerLaunchOf, loadInnerLaunch } from "../../scripts/engine-supervise-host.mjs";
import { bindRefused, cliFile, heldProgram, STANDARD_SESSION_NETWORK_ENV } from "../../src/engineSession/standardTier.js";
import { STANDARD_MODEL_URL } from "../../src/engineSession/standardRelay.js";
import { EGRESS_FORWARD_PORT } from "../../src/setup/egressServe.js";
import { MICROVM_ENV_NAMES, MICROVM_GIT_ENV, MICROVM_NETWORK_ENV, REVERSE_HOSTS } from "../../src/vm/sandboxd/guestEnv.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";

/** D#845 ON-13b1, the standard tier: the session's unit holds the supervisor (the runner's own hidden command) in place of the idle holder. */
describe("the program a standard-tier session's unit holds", () => {
  it("is the runner's own __engine-supervise, started the way the egress forwarder is (the self command's words, then the hidden command), with the CLI's path in its environment", () => {
    expect(heldProgram(["/opt/fictional-runner/node", "/opt/fictional-runner/fx-runner.mjs"], { claudePath: "/opt/fictional-bin/claude" })).toEqual({
      cmd: "/opt/fictional-runner/node",
      args: ["/opt/fictional-runner/fx-runner.mjs", "__engine-supervise"],
      env: { FX_ENGINE_CLAUDE: "/opt/fictional-bin/claude", ...STANDARD_SESSION_NETWORK_ENV },
      mode: "supervisor",
      readPaths: ["/opt/fictional-bin/claude"],
    });
    expect(heldProgram(["/opt/fictional-runner/fx-runner"], { claudePath: "/c" }).args).toEqual(["__engine-supervise"]);
  });

  it("D#587 bug 112: the supervisor is held with the guest table's proxy variables (the CONNECT forwarder's loopback port) and a loopback-only NO_PROXY, with or without the model relay", () => {
    const relay = `http://127.0.0.1:${String(EGRESS_FORWARD_PORT)}`;
    expect(STANDARD_SESSION_NETWORK_ENV).toEqual({ HTTPS_PROXY: relay, HTTP_PROXY: relay, https_proxy: relay, http_proxy: relay, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" });
    // the same values as the microVM table's (one table, not a copy of its literals)
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) expect(STANDARD_SESSION_NETWORK_ENV[name], name).toBe(MICROVM_NETWORK_ENV[name]);
    // the model base host is in NO_PROXY, so the CLI's model calls go to the relay on 5254 and never through the CONNECT proxy
    expect(STANDARD_SESSION_NETWORK_ENV["NO_PROXY"]?.split(",")).toContain(new URL(STANDARD_MODEL_URL).hostname);
    // GitHub is NOT in it (it would also match api.github.com, which gh reaches through the proxy), and neither is the microVM's reverse-relayed model host
    for (const host of REVERSE_HOSTS) expect(STANDARD_SESSION_NETWORK_ENV["NO_PROXY"]?.split(","), host).not.toContain(host);
    const held = heldProgram(["/x/node", "/x/fx"], { claudePath: "/c" }, true);
    expect(held.env).toEqual({ FX_ENGINE_CLAUDE: "/c", ...STANDARD_SESSION_NETWORK_ENV, ANTHROPIC_BASE_URL: STANDARD_MODEL_URL });
    // no git rewrite: it points github.com at a loopback port-80 relay only the microVM image serves; git follows the proxy variables here
    for (const name of Object.keys(MICROVM_GIT_ENV)) expect(Object.keys(held.env), name).not.toContain(name);
    // every name is one the supervisor passes on to the host by name
    for (const name of Object.keys(held.env).filter((n) => n !== "FX_ENGINE_CLAUDE")) expect(MICROVM_ENV_NAMES.has(name), name).toBe(true);
  });

  it("is the idle holder only when no supervisor is asked for, and says the same ready line the supervisor says", () => {
    const idle = heldProgram(["/opt/fictional-runner/fx-runner"], undefined);
    expect(idle).toEqual({ cmd: "sh", args: ["-c", `echo ${SESSION_READY_LINE}; exec sleep infinity`], env: {}, readPaths: [] });
    expect(idle.mode).toBeUndefined(); // the idle holder is held as before, in the filtered level
  });

  it("shows the CLI FILE back, as its real path: a link is followed once and the target is what runs (and what is bound); a path that cannot be resolved is kept as given", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "b21p2-held-"));
    try {
      mkdirSync(path.join(dir, "real"));
      mkdirSync(path.join(dir, "link"));
      writeFileSync(path.join(dir, "real", "claude"), "");
      symlinkSync(path.join(dir, "real", "claude"), path.join(dir, "link", "claude"));
      const real = realpathSync(path.join(dir, "real", "claude"));
      expect(cliFile(path.join(dir, "link", "claude"))).toBe(real);
      expect(heldProgram(["/x/node", "/x/fx"], { claudePath: path.join(dir, "link", "claude") })).toMatchObject({ env: { FX_ENGINE_CLAUDE: real }, readPaths: [real] });
      expect(cliFile(path.join(dir, "gone", "claude"))).toBe(path.join(dir, "gone", "claude"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a bind that would undo a denial: the home directory, or any path that is or holds the state, cache, jobs or agent-binary directory; a file inside the agent-binary directory is the one allowed shape", () => {
    const roots = { home: "/home/u", stateDir: "/home/u/.fx/state", cacheDir: "/home/u/.cache/fx", jobsRoot: "/home/u/.cache/fx/engine-sessions/roots", binaryDir: "/home/u/.local/bin" };
    for (const bound of ["/home/u", "/home", "/", "/home/u/.fx", "/home/u/.fx/state", "/home/u/.cache", "/home/u/.cache/fx", "/home/u/.cache/fx/engine-sessions", "/home/u/.local/bin", "/home/u/.local", "relative/claude", "/home/u/../u"]) expect(bindRefused(bound, roots), bound).toBe(true);
    for (const bound of ["/home/u/.local/bin/claude", "/nix/store/abc-claude/bin/claude", "/opt/claude/claude", "/home/u/.localbin/claude", "/home/user/claude"]) expect(bindRefused(bound, roots), bound).toBe(false);
  });

  it("refuses, and never throws, when a root to check against is missing or empty", () => {
    const roots = { home: "/home/u", stateDir: "/home/u/.fx/state", cacheDir: "/home/u/.cache/fx", jobsRoot: "/home/u/.cache/fx/roots", binaryDir: "/home/u/.local/bin" };
    for (const missing of Object.keys(roots)) {
      expect(bindRefused("/opt/claude/claude", { ...roots, [missing]: undefined } as never), missing).toBe(true);
      expect(bindRefused("/opt/claude/claude", { ...roots, [missing]: "" }), missing).toBe(true);
    }
    expect(bindRefused("/opt/claude/claude", {} as never)).toBe(true);
    expect(bindRefused(undefined as never, roots)).toBe(true);
  });

  it("the supervisor's launch setting: none set is the direct launch, anything short of all four (one set, an empty value, a hash that is not 64 hex digits) is refused", () => {
    const full = { FX_ENGINE_LAUNCH_BW: "/bw", FX_ENGINE_LAUNCH_FILTER: "/f", FX_ENGINE_LAUNCH_BW_SHA256: "a".repeat(64), FX_ENGINE_LAUNCH_FILTER_SHA256: "b".repeat(64) };
    expect(innerLaunchOf({})).toBeUndefined();
    expect(innerLaunchOf(full)).toEqual({ bw: "/bw", filter: "/f", bwSha: "a".repeat(64), filterSha: "b".repeat(64) });
    for (const name of Object.keys(full)) {
      const lacking: Record<string, string> = { ...full };
      delete lacking[name];
      expect(() => innerLaunchOf(lacking), `without ${name}`).toThrow("incomplete");
      expect(() => innerLaunchOf({ ...full, [name]: "" }), `empty ${name}`).toThrow("incomplete");
    }
    expect(() => innerLaunchOf({ ...full, FX_ENGINE_LAUNCH_FILTER_SHA256: "xyz" })).toThrow("incomplete");
    expect(loadInnerLaunch(undefined)).toBeUndefined();
  });

  it("the runner's own run command asks for the supervisor, with the CLI path it already resolved", () => {
    const run = readFileSync(path.join(PACKAGE_DIR, "src", "commands", "run.ts"), "utf8");
    expect(run).toMatch(/createStandardSessionParts\(\{[^\n]*supervise: host\.engineSupervise === true \? \{ claudePath: binaryPath \} : undefined \}\)/);
  });

  it("is ON by default now (D#587 bug 21 PR4): bin/fx-runner.mjs turns the supervisor on unless FX_ENGINE_SUPERVISE is 0, and run.ts holds it only when the host says so (a start whose sandbox fails refuses, never an unfiltered host)", () => {
    const bin = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");
    expect(bin).toContain('engineSupervise: process.env.FX_ENGINE_SUPERVISE !== "0"');
    expect(bin).not.toContain('FX_ENGINE_SUPERVISE === "1"');
    const run = readFileSync(path.join(PACKAGE_DIR, "src", "commands", "run.ts"), "utf8");
    expect(run).not.toMatch(/supervise: \{ claudePath: binaryPath \} \}\)/);
  });

  it("the hidden command is refused when the program did not hand in the supervisor (a run from source has none)", async () => {
    let err = "";
    const code = await runCli({ argv: ["__engine-supervise"], home: "/nonexistent-home", stdout: () => undefined, stderr: (t) => (err += t) });
    expect(code).not.toBe(0);
    expect(err).toContain("only available from the fx-runner program");
    // and it takes no argument
    expect(await runCli({ argv: ["__engine-supervise", "x"], home: "/nonexistent-home", stdout: () => undefined, stderr: () => undefined })).toBe(2);
  });

  it("bin/fx-runner.mjs hands the supervisor the CLI path from its environment and refuses to run without it", () => {
    const bin = readFileSync(path.join(PACKAGE_DIR, "bin", "fx-runner.mjs"), "utf8");
    expect(bin).toContain("engineSupervise:");
    expect(bin).toMatch(/process\.env\.FX_ENGINE_CLAUDE === undefined\s*\?\s*Promise\.resolve\(2\)/);
  });
});
