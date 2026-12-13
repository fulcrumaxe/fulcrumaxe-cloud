import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loginCommandFor } from "../../src/daemon/claudeLogin.js";
import { SETUP_TOKEN_SUBCOMMAND } from "../../src/credentials/vmToken.js";

/** The recorded fixture: the owner ran `claude --version` and `claude setup-token --help` on their machine (Claude Code 2.1.339) and kept stdout verbatim. */
const FIXTURE = readFileSync(path.join(import.meta.dirname, "..", "fixtures", "claude-2.1.339-setup-token-help.txt"), "utf8");

describe("the recorded `claude setup-token --help` (Claude Code 2.1.339)", () => {
  it("names the version it was recorded with", () => {
    expect(FIXTURE).toContain('"2.1.339 (Claude Code)"');
  });
  it("describes a long-lived token for a Claude subscription, and lists no option but -h", () => {
    expect(FIXTURE).toContain("Usage: claude setup-token [options]");
    expect(FIXTURE).toContain("Set up a long-lived authentication token (requires Claude subscription)");
    const options = FIXTURE.split("Options:\n")[1]!.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("-"));
    expect(options).toEqual(["-h, --help  Display help for command"]);
  });
  it("is the one subcommand the relay runs, with no other argument", () => {
    expect(FIXTURE).toContain(`claude ${SETUP_TOKEN_SUBCOMMAND} [options]`);
    // The CLI takes no argument (the recorded help shows only -h); the one thing before it is the terminal widening, a separate statement that is not an argument of the CLI.
    expect(loginCommandFor("claude", true)).toBe("stty cols 1000 rows 50; claude setup-token");
  });
});
