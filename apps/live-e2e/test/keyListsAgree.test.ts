import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HIGH_CONFIDENCE_NAMES, hasHighConfidenceSecret, redactShapes } from "@fulcrumaxe/runner-protocol";
import { afterAll, describe, expect, it } from "vitest";
import { redactEventText } from "../../../packages/core/src/events/redact.js";
import { checkRedaction, GENERIC_LEAK_PATTERNS } from "../../../packages/sitekit-checks/src/index.js";
import { SECRET_PATTERNS } from "../../../packages/sitekit-publish-gates/src/leak/patterns.js";
import { scanText } from "../../../packages/sitekit-publish-gates/src/leak/scan.js";
import { detect, redact } from "../src/scrub.js";

/** Every list of key shapes in the product, held to the shared one: each finds a sample of every shape the shared list refuses, or says here why not. */

// Made-up values, put together here so that no secret scan takes this file for one.
const RUN = ["Q7m2Xk9p", "L4vN8rT1", "wZ6cY3hB", "d5Fj0GsA", "e2Ku9MnP"].join("");
const made = (...parts: string[]): string => parts.join("");

const SAMPLES: Record<string, string> = {
  github_pat: made("github", "_pat_", RUN, RUN),
  github_prefixed_token: made("gh", "p_", RUN),
  slack_token: made("xox", "b-", RUN.slice(0, 24)),
  sk_ant_key: made("sk-", "ant-api03-", RUN),
  sk_ant_family: made("sk-", "ant-oat01-", RUN),
  pem_private_key: made("-----BEGIN ", "RSA PRIVATE KEY-----\n", RUN, "\n-----END RSA PRIVATE KEY-----"),
  github_short_token: made("gh", "s_", RUN.slice(0, 20)),
  fxrr: made("fx", "rr_", RUN),
  fxrp: made("fx", "rp_", RUN),
  openai_proj_key: made("sk-", "proj-", RUN),
  openai_legacy_key: made("sk", "-", RUN),
  aws_access_key: made("AS", "IA", "QWERTYUIOP234567"),
  postgres_uri: made("postgres://app:", RUN.slice(0, 16), "@db.example.net/app"),
  fxat: made("fx", "at_", RUN),
  vercel_token: made("vc", "p_", RUN),
  whsec: made("whs", "ec_", RUN),
  stripe_key: made("sk", "_live_", RUN.slice(0, 24)),
  jwt_token: made("ey", "J", RUN.slice(0, 20), ".ey", "J", RUN.slice(0, 20), ".", RUN.slice(0, 30)),
  url_userinfo: made("https://app:", RUN.slice(0, 16), "@host.example.net/x"),
  google_api_key: made("AI", "za", RUN.slice(0, 35)),
  gitlab_pat: made("gl", "pat-", RUN.slice(0, 24)),
  npm_token: made("np", "m_", RUN.slice(0, 36)),
};

const dir = mkdtempSync(path.join(tmpdir(), "fx-keylists-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
async function siteCheckFinds(text: string): Promise<boolean> {
  const at = mkdtempSync(path.join(dir, `p${n++}-`));
  writeFileSync(path.join(at, "page.html"), text);
  return !(await checkRedaction(at, {})).ok;
}

const LISTS: Record<string, (value: string, text: string) => boolean | Promise<boolean>> = {
  "shared, masking": (value, text) => !redactShapes(text).includes(value),
  "shared, refusing": (_value, text) => hasHighConfidenceSecret(text),
  "run events": (value, text) => !redactEventText(text).includes(value),
  "publish gates": (_value, text) => scanText(text, "/page.html").length > 0,
  "site kit check": (_value, text) => siteCheckFinds(text),
  "live-test scrubber": (_value, text) => detect(text).length > 0,
};

const GOOGLE = "a Google key can be public by design in web configurations, and this check did not refuse one before it took up the shared list";

/** A shape a list does not find, and why. The test fails when an exception is no longer needed, too. */
const EXCEPTIONS: Record<string, Record<string, string>> = {
  "shared, refusing": { google_api_key: "masked only: never a reason to refuse" },
  "publish gates": {},
  "site kit check": { google_api_key: GOOGLE },
  "run events": {},
  "live-test scrubber": {},
};

/** Lists that are not held to the shared one at all. */
const NOT_HELD: Record<string, string> = {
  "apps/workspace/import/rules.mjs": "reads this repository's own source while the desktop is built, never text from outside",
  "packages/db/src/envSecrets.ts and migration 0675": "guard a pointer's name, never free text; a run of 40 characters or more is refused whatever it is",
};

/**
 * What the two publishing gates refused before they took up the shared list, as `name / pattern / flags`. A row may be added beside these; none may
 * leave or be changed, so whatever was refused then is refused now. (The scrub's own rows are held by scrub.test.ts.)
 */
const REFUSED_BEFORE: ReadonlyArray<readonly [gate: string, list: ReadonlyArray<readonly [string, RegExp]>, rows: ReadonlyArray<string>]> = [
  [
    "publish gates",
    SECRET_PATTERNS,
    [
      String.raw`aws_access_key / \b(?:AKIA|ASIA)[0-9A-Z]{16}\b / g`,
      String.raw`aws_secret_key / aws_secret_access_key["'\s:=]+[A-Za-z0-9/+=]{40} / gi`,
      String.raw`gcp_api_key / \bAIza[0-9A-Za-z_-]{35}\b / g`,
      String.raw`azure_storage_key / AccountKey=[A-Za-z0-9+/]{40,}={0,2} / g`,
      String.raw`github_token / \bgh[pousr]_[A-Za-z0-9]{16,}\b / g`,
      String.raw`stripe_live_key / \b[sr]k_live_[A-Za-z0-9]{8,}\b / g`,
      String.raw`slack_token / \bxox[abprs]-[A-Za-z0-9-]{10,}\b / g`,
      String.raw`api_key_sk / \bsk-[A-Za-z0-9_-]{16,}\b / g`,
      String.raw`private_key / -----BEGIN [A-Z ]*PRIVATE KEY----- / g`,
      // jwt and private_hostname were rewritten to run in linear time; linearRows.test.ts (publish gates) holds them to the earlier patterns.
      String.raw`private_ip / \b(?:0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b / g`,
      String.raw`private_ip / (?<![0-9A-Fa-f:])(?:f[cd][0-9A-Fa-f]{2}|fe80)(?::[0-9A-Fa-f]{0,4}){2,7}(?![0-9A-Fa-f:]) / gi`,
      String.raw`private_ip / (?<![0-9A-Fa-f:])::1(?![0-9A-Fa-f:]) / g`,
    ],
  ],
  [
    "site kit check",
    GENERIC_LEAK_PATTERNS,
    [
      String.raw`absolute home path / \/(?:home|Users)\/[A-Za-z0-9._-]+ / g`,
      String.raw`email address / \b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b / g`,
      String.raw`GitHub token / \bgh[pousr]_[A-Za-z0-9]{16,}\b / g`,
      String.raw`OpenAI-style key / \bsk-[A-Za-z0-9_-]{16,}\b / g`,
      String.raw`AWS access key / \bAKIA[0-9A-Z]{16}\b / g`,
      String.raw`private key block / -----BEGIN [A-Z ]*PRIVATE KEY----- / g`,
      // JWT was rewritten too, and is held by the same test.
      String.raw`40+ char hex blob / \b[A-Fa-f0-9]{40,}\b / g`,
    ],
  ],
];

describe("nothing refused before passes now", () => {
  it.each(REFUSED_BEFORE)("%s still holds every row it had", (_gate, list, rows) => {
    const now = list.map(([name, re]) => `${name} / ${re.source} / ${re.flags}`);
    expect(rows.filter((row) => !now.includes(row))).toEqual([]);
  });
});

describe("an added shape never leaves part of a longer secret readable", () => {
  it("the site kit check does not copy a key found by an added row into its report", async () => {
    const value = SAMPLES.gitlab_pat!;
    const at = mkdtempSync(path.join(dir, "m-"));
    writeFileSync(path.join(at, "page.html"), `a line with ${value} in it`);
    const { findings } = await checkRedaction(at, {});
    expect(findings.map((f) => f.message)).toEqual([`gitlab_pat: ${value.slice(0, 4)}… (${value.length} chars, line 1)`]);
  });

  it("the scrub takes a whole web token out, whatever stands inside it", () => {
    const token = made("ey", "J", RUN, ".ey", "J", RUN, ".", RUN, "-fx", "at_", RUN);
    expect(redact(`see ${token} here`)).toBe("see [REDACTED:jwt] here");
  });
});

describe("every key list finds every shape of the shared one", () => {
  it("there is a sample for every shape the shared list refuses, and a Google key is masked but not refused", () => {
    expect(Object.keys(SAMPLES).filter((k) => k !== "google_api_key").sort()).toEqual(HIGH_CONFIDENCE_NAMES.filter((k) => k !== "google_api_key").sort());
    expect(Object.keys(NOT_HELD)).toHaveLength(2);
  });

  it.each(Object.keys(LISTS))("%s", async (list) => {
    const missed: string[] = [];
    for (const [name, value] of Object.entries(SAMPLES)) {
      if (!(await LISTS[list]!(value, `a line with ${value} in it`))) missed.push(name);
    }
    expect(missed.sort()).toEqual(Object.keys(EXCEPTIONS[list] ?? {}).sort());
  });
});
