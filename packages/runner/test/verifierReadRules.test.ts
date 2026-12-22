import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DISCOVERY_ANALYST_ROLE, PROPOSAL_VERIFIER_ROLE, SANDBOX_HOME, VERIFIER_WORKDIR, agentSettingsFor } from "../src/agentConfig.js";

/**
 * Which paths the confined roles' permission rules let Read open in the sandbox. The CLI documents Read rules as gitignore patterns, with
 * `//path` from the filesystem root, `~/path` from home, and deny winning over allow. The matching is done here by git itself, not by a
 * matcher written for the test: each rule becomes a root-anchored pattern, and a throwaway repository stands for the filesystem root.
 * What this cannot show: that the CLI matches as it documents. verifierConfinement.live.test.ts runs the real CLI (opt-in).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMAGE_HOME = /^ENV HOME=(\S+)$/m.exec(readFileSync(path.join(HERE, "../../../infra/sandbox-image/Dockerfile"), "utf8"))?.[1] ?? "";

let base = "";
let root = "";
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "fx-rules-"));
  root = path.join(base, "root");
  expect(spawnSync("git", ["init", "--quiet", root]).status).toBe(0);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function toPattern(rule: string): string {
  const body = /^Read\((.*)\)$/.exec(rule)?.[1];
  if (body?.startsWith("//")) return body.slice(1);
  if (body?.startsWith("~/")) return `${IMAGE_HOME}${body.slice(1)}`;
  throw new Error(`a rule form this test cannot judge: ${rule}`);
}

/** The paths (absolute) that any of the rules matches. */
function matched(rules: readonly string[], paths: readonly string[]): string[] {
  const file = path.join(base, "rules");
  writeFileSync(file, `${rules.map(toPattern).join("\n")}\n`);
  const r = spawnSync("git", ["-C", root, "-c", `core.excludesFile=${file}`, "check-ignore", "--no-index", "--stdin"], {
    input: paths.map((p) => p.slice(1)).join("\n"),
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  expect([0, 1], r.stderr).toContain(r.status);
  return r.stdout.split("\n").filter((l) => l !== "").map((l) => `/${l}`);
}

const W = VERIFIER_WORKDIR;
const INSIDE = ["README.md", "package.json", "src/a.ts", "src/deep/er/b.ts", ".gitignore", ".github/workflows/ci.yml", ".claude/settings.json", "home/x", "tmp/y", "etc/z"].map((p) => `${W}/${p}`);
const FORBIDDEN_IN_CHECKOUT = [".git/config", ".git/HEAD", "sub/.git/config", ".env", ".env.local", "app/.env", "app/.env.production"].map((p) => `${W}/${p}`);
/** Outside the checkout, each also named by a deny rule. */
const DENIED_ELSEWHERE = [
  "/proc/self/environ",
  "/sys/kernel/x",
  "/dev/mem",
  "/etc/passwd",
  "/fx/agent-config/settings.json",
  "/root/.bashrc",
  "/home/ubuntu/.netrc",
  "/tmp/x",
  "/run/x",
  "/var/log/x",
  "/vercel/.claude.json",
  "/vercel/.claude/projects/p/s.jsonl",
  "/vercel/.claude/.credentials.json",
  "/vercel/.npmrc",
  "/vercel/.config/gh/hosts.yml",
  "/vercel/sandbox/.netrc",
  "/vercel/sandbox/.cache/x",
];
/** Outside the checkout with no deny of their own: no allow rule covers them. */
const NOT_ALLOWED_ELSEWHERE = ["/vercel/notes.txt", "/vercel/sandbox/other/a.ts", "/vercel/sandbox/repo-other/a.ts"];

describe.each([PROPOSAL_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE])("%s: which files the Read rules open", (role) => {
  const { allow, deny } = (agentSettingsFor(role) as { permissions: { allow: string[]; deny: string[] } }).permissions;
  const reads = allow.filter((r) => r.startsWith("Read("));

  it("the sandbox image's home is the one the rules assume, and it holds the checkout", () => {
    expect(IMAGE_HOME).toBe(SANDBOX_HOME);
    expect(W.startsWith(`${IMAGE_HOME}/`)).toBe(true);
  });

  it("a file in the checkout is allowed and no deny rule covers it", () => {
    expect(matched(reads, INSIDE)).toEqual(INSIDE);
    expect(matched(deny, INSIDE)).toEqual([]);
  });

  it(".git and env files in the checkout are denied, though the allow covers them", () => {
    expect(matched(deny, FORBIDDEN_IN_CHECKOUT)).toEqual(FORBIDDEN_IN_CHECKOUT);
  });

  it("nothing outside the checkout is allowed, and the places a secret could sit are denied too", () => {
    expect(matched(reads, [...DENIED_ELSEWHERE, ...NOT_ALLOWED_ELSEWHERE])).toEqual([]);
    expect(matched(deny, [...DENIED_ELSEWHERE, ...NOT_ALLOWED_ELSEWHERE])).toEqual(DENIED_ELSEWHERE);
  });

  it("control: a home-wide deny covers every file of the checkout", () => {
    expect(matched(["Read(~/**)"], INSIDE)).toEqual(INSIDE);
  });
});
