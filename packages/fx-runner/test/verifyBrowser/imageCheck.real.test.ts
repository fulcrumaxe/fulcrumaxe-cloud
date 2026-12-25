import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium } from "../../src/verifyBrowser/driver.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

/**
 * D#6 P1: the sandbox image's own browser check (infra/sandbox-image/verify-browser.mjs), run here against the
 * repository's playwright-core and this machine's browsers. The image build runs the same file against its own.
 */
const SCRIPT = path.join(PACKAGE_DIR, "..", "..", "infra", "sandbox-image", "verify-browser.mjs");
const require = createRequire(import.meta.url);
const LIBRARY = path.dirname(require.resolve("playwright-core/package.json"));
const VERSION = (require("playwright-core/package.json") as { version: string }).version;
const REVISION = (require(path.join(LIBRARY, "browsers.json")) as { browsers: { name: string; revision: string }[] }).browsers.find((b) => b.name === "chromium-headless-shell")!.revision;
const BROWSERS = process.env.PLAYWRIGHT_BROWSERS_PATH;
const HAS_SHELL = BROWSERS !== undefined && findChromium(process.env)?.includes(`chromium_headless_shell-${REVISION}`) === true;

let lib = "";
beforeAll(() => {
  lib = mkdtempSync(path.join(tmpRoot(), "img-"));
  mkdirSync(path.join(lib, "node_modules"));
  symlinkSync(LIBRARY, path.join(lib, "node_modules", "playwright-core"));
});
afterAll(() => {
  if (lib !== "") rmSync(lib, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// The script starts a real browser, which puts `.org.chromium.Chromium.*` entries in its TMPDIR for as long as it runs. That is this suite's own folder, not the run's
// temp root, which every other test file shares.
const check = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "--lib", lib, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, TMPDIR: lib } });

describe("the image's browser check", () => {
  it("refuses a library of another version, and a lib directory with no library", () => {
    const other = check("--version", "0.0.0", "--no-ownership");
    expect(other.status).toBe(1);
    expect(other.stderr).toContain(`playwright-core is ${VERSION}, expected 0.0.0`);
    const none = spawnSync(process.execPath, [SCRIPT, "--lib", path.join(lib, "absent"), "--version", VERSION], { encoding: "utf8" });
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("no playwright-core at");
  });

  it("refuses a browsers directory without the build that library names, or with a second one", () => {
    const browsers = path.join(lib, "browsers");
    mkdirSync(browsers);
    expect(check("--version", VERSION, "--browsers", browsers, "--no-ownership").stderr).toContain("found: none");
    mkdirSync(path.join(browsers, "chromium_headless_shell-1"));
    mkdirSync(path.join(browsers, `chromium_headless_shell-${REVISION}`));
    const two = check("--version", VERSION, "--browsers", browsers, "--no-ownership");
    expect(two.status).toBe(1);
    expect(two.stderr).toContain(`expected only chromium_headless_shell-${REVISION}`);
  });

  it.skipIf(process.getuid?.() === 0)("refuses files that someone other than root could change", () => {
    // A browsers directory the current user owns, holding a file where the binary should be.
    const browsers = path.join(lib, "owned");
    const bin = path.join(browsers, `chromium_headless_shell-${REVISION}`, "chrome-headless-shell-linux64");
    mkdirSync(bin, { recursive: true });
    symlinkSync("/bin/sh", path.join(bin, "chrome-headless-shell"));
    const run = check("--version", VERSION, "--browsers", browsers);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("not owned by root");
  });

  it.skipIf(!HAS_SHELL)("starts the headless shell and reports the library and Chromium versions", () => {
    const run = check("--version", VERSION, "--browsers", BROWSERS!, "--no-ownership", "--no-chromium-sandbox");
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`ok playwright-core ${VERSION}, Chromium `);
  }, 60_000);
});
