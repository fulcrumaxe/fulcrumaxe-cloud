#!/usr/bin/env node
// The browser check of the fx-agent sandbox image (/opt/fx/share/verify-browser.mjs). The image build runs it last, and
// docs/ops/sandbox-image.md runs it again in a real sandbox after a publish. It needs no network.
//
//   node verify-browser.mjs --version <playwright version> [--no-chromium-sandbox]
//
// It checks that playwright-core loads from /opt/fx/lib/node_modules at that version, that the browsers directory holds
// the headless shell build that library names, that neither tree can be changed by anyone but root and holds no setuid
// file, and that the headless shell starts, renders a page and reports the expected Chromium version.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    version: { type: "string" },
    "no-chromium-sandbox": { type: "boolean", default: false },
    // The three below are for the repository's tests, which run this outside the image.
    lib: { type: "string", default: "/opt/fx/lib/" },
    browsers: { type: "string", default: "/opt/ms-playwright" },
    "no-ownership": { type: "boolean", default: false },
  },
});

function fail(reason) {
  process.stderr.write(`verify-browser: ${reason}\n`);
  process.exit(1);
}

/** Every entry under `root`, links not followed: owned by root, not writable by group or others, no setuid or setgid. */
function assertRootOnly(root) {
  const entry = lstatSync(root);
  if (entry.uid !== 0) fail(`not owned by root: ${root}`);
  // A link's own mode bits are always open; its owner and its directory decide who can change it.
  if (entry.isSymbolicLink()) return;
  if ((entry.mode & 0o022) !== 0) fail(`writable by group or others: ${root}`);
  if ((entry.mode & 0o6000) !== 0) fail(`setuid or setgid: ${root}`);
  if (entry.isDirectory()) for (const name of readdirSync(root)) assertRootOnly(path.join(root, name));
}

if (values.version === undefined) fail("--version is required");

const library = path.join(values.lib, "node_modules", "playwright-core");
if (!existsSync(path.join(library, "package.json"))) fail(`no playwright-core at ${library}`);
const { version } = JSON.parse(readFileSync(path.join(library, "package.json"), "utf8"));
if (version !== values.version) fail(`playwright-core is ${version}, expected ${values.version}`);
// Loaded by name from the lib directory, as the verify server loads it.
const { chromium } = createRequire(path.join(values.lib, path.sep))("playwright-core");

const { browsers } = JSON.parse(readFileSync(path.join(library, "browsers.json"), "utf8"));
const shell = browsers.find((b) => b.name === "chromium-headless-shell");
const wanted = `chromium_headless_shell-${shell.revision}`;
const found = existsSync(values.browsers) ? readdirSync(values.browsers).filter((n) => n.startsWith("chromium_headless_shell-")) : [];
// The verify server takes the highest-named build it finds, so there must be exactly the one.
if (found.length !== 1 || found[0] !== wanted) fail(`expected only ${wanted} under ${values.browsers}, found: ${found.join(", ") || "none"}`);
const executablePath = path.join(values.browsers, wanted, "chrome-headless-shell-linux64", "chrome-headless-shell");
if (!existsSync(executablePath)) fail(`no browser binary at ${executablePath}`);

if (!values["no-ownership"]) for (const root of [library, values.browsers, fileURLToPath(import.meta.url)]) assertRootOnly(root);

let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: !values["no-chromium-sandbox"], timeout: 30_000 });
  const page = await browser.newPage();
  await page.setContent("<p>fx</p>");
  if ((await page.textContent("p")) !== "fx") fail("the browser did not render the test page");
  if (browser.version() !== shell.browserVersion) fail(`Chromium is ${browser.version()}, expected ${shell.browserVersion}`);
  process.stdout.write(`verify-browser: ok playwright-core ${version}, Chromium ${browser.version()} (${wanted}), chromium sandbox ${values["no-chromium-sandbox"] ? "off" : "on"}\n`);
} catch (error) {
  fail(`the browser did not start: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
} finally {
  await browser?.close();
}
