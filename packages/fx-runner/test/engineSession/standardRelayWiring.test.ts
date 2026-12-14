import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { STANDARD_MODEL_URL } from "../../src/engineSession/standardRelay.js";
import { heldProgram, STANDARD_SESSION_NETWORK_ENV } from "../../src/engineSession/standardTier.js";
import { MICROVM_ENV_NAMES } from "../../src/vm/sandboxd/guestEnv.js";
import { egressServeCommand, egressWaitCommand } from "../../src/setup/egressServe.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";

/** D#587 bug 21, PR 3: where the relay is wired in. The behaviour is proved by `standardRelay.test.ts` and `standardRelay.real.test.ts`; these hold the wiring to its rules. */
const read = (...parts: string[]): string => readFileSync(path.join(PACKAGE_DIR, ...parts), "utf8");

describe("the supervisor's environment", () => {
  it("carries the model URL only when the runner has a relay, and never a token", () => {
    const withRelay = heldProgram(["fx"], { claudePath: "/x/claude" }, true);
    // D#587 bug 112: the network names ride along either way (the model base host is in their NO_PROXY)
    expect(withRelay.env).toEqual({ FX_ENGINE_CLAUDE: "/x/claude", ...STANDARD_SESSION_NETWORK_ENV, ANTHROPIC_BASE_URL: STANDARD_MODEL_URL });
    expect(heldProgram(["fx"], { claudePath: "/x/claude" }).env).toEqual({ FX_ENGINE_CLAUDE: "/x/claude", ...STANDARD_SESSION_NETWORK_ENV });
    expect(heldProgram(["fx"], undefined, true).env).toEqual({}); // the idle holder never gets it
  });

  it("reaches the host only by name through the entry point's own list, and the channel code never names it (a `token_put` cannot set it)", () => {
    expect(MICROVM_ENV_NAMES.has("ANTHROPIC_BASE_URL")).toBe(true);
    expect(read("bin", "fx-runner.mjs")).not.toContain("ANTHROPIC_BASE_URL");
    expect(read("src", "engineHost", "guestSession.ts")).not.toContain("ANTHROPIC_BASE_URL");
  });
});

describe("the forwarder's ports", () => {
  it("serves only its own two ports, and refuses any other without opening a socket", () => {
    const ctx = { err: () => undefined };
    expect(() => egressServeCommand("/tmp/x.sock", "8080", ctx)).toThrow(/only its own two ports/);
    expect(() => egressWaitCommand("22")).toThrow(/only its own two ports/);
    expect(() => egressServeCommand("relative.sock", "5254", ctx)).toThrow(/absolute socket/);
  });

  it("the hidden commands take the optional port, and the visible help is unchanged", async () => {
    expect(await runCli({ argv: ["__egress-serve", "/a", "5254", "x"], home: "/nonexistent-home", stdout: () => undefined, stderr: () => undefined })).toBe(2);
    expect(await runCli({ argv: ["__egress-wait", "22"], home: "/nonexistent-home", stdout: () => undefined, stderr: () => undefined })).toBe(2);
  });
});

describe("the real token's only path", () => {
  it("is read in the relay, from the stored file (`readVmToken`), and never handed to a channel call or the lifecycle", () => {
    const run = read("src", "commands", "run.ts");
    expect(run).toMatch(/createStandardRelay\(\{ readToken: \(\) => readVmToken\(stateDir, ctx\.uid,/);
    const lifecycle = read("src", "engineSession", "lifecycle.ts");
    expect(lifecycle).not.toMatch(/readToken|readVmToken/);
    expect(read("src", "engineSession", "standardRelay.ts")).not.toMatch(/credentials\.json|\.claude|homedir|readFileSync/);
  });
});
