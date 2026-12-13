import pathMod from "node:path";
import { describe, expect, it } from "vitest";
import { GH_PACKAGE, SERVER_PACKAGES } from "../src/userData.js";

/** The package that provides each command on the server image. `curl` is installed by the first stage (iptables curl ca-certificates gnupg) and `flock` is util-linux and `stty` is coreutils (Essential), which every Debian and Ubuntu server image has. `rsync` is NOT in Debian's cloud image (Ubuntu's has it), so it is in SERVER_PACKAGES. */
const PROVIDER: Record<string, string> = { git: "git", gh: GH_PACKAGE, python3: "python3", node: "nodejs", jq: "jq", flock: "util-linux", curl: "curl", rsync: "rsync", stty: "coreutils" };
const BASE_IMAGE = new Set(["util-linux", "curl", "coreutils"]);

describe("server bootstrap: the engine's host commands (live bug 74)", () => {
  it("installs a package for every command in fx-runner's ENGINE_HOST_COMMANDS", async () => {
    // Loaded by a computed path so this package's typecheck does not pull fx-runner in (it does not depend on it); the vitest run resolves it.
    const listPath = pathMod.join(__dirname, "..", "..", "fx-runner", "src", "engineHostTools.ts");
    const { ENGINE_HOST_COMMANDS } = (await import(/* @vite-ignore */ listPath)) as { ENGINE_HOST_COMMANDS: readonly string[] };
    const installed = new Set<string>([...SERVER_PACKAGES, GH_PACKAGE, "nodejs", ...BASE_IMAGE]);
    for (const command of ENGINE_HOST_COMMANDS) {
      expect(PROVIDER[command], `no package is declared for the engine command ${command}: add it to SERVER_PACKAGES and to PROVIDER here`).toBeDefined();
      expect(installed.has(PROVIDER[command]!), `${command} (package ${PROVIDER[command]}) is not installed on the managed server`).toBe(true);
    }
  });

  it("installs jq, which the engine's merge path needs for its CI-status check", () => {
    expect(SERVER_PACKAGES).toContain("jq");
  });
});
