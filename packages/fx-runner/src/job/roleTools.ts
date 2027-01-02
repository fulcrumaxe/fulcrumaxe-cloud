import { DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS, DEPLOY_VERIFIER_ROLE, DEPLOY_VERIFIER_RUNNER_TOOLS, DISCOVERY_ANALYST_ROLE, PROPOSAL_VERIFIER_ROLE, PROPOSAL_VERIFIER_RUNNER_TOOLS, RESEARCHER_ROLE, RESEARCHER_RUNNER_TOOLS, RUNNER_ELIGIBLE_ROLES, SURVEY_ROLE, canonicalJson, deployVerifierToolsFor, sha256Text, type BrowserMethod } from "@fulcrumaxe/runner-protocol";

/**
 * The tools each runner-eligible role may use on a customer's machine.
 *
 * The entries are the cloud's own role tool lists (`toolsForRole` in the cloud's runner package) with the three kinds
 * of entry a runner never grants removed: the web fetch tool, the web search tool and every platform MCP tool. This
 * file is a literal copy, because the cloud package does not ship to a customer machine; `test/roleTools.test.ts`
 * deep-equals each entry with that derivation, so a change to the cloud's list cannot silently differ here.
 *
 * OWNER RULING R-C44-1 (2026-10-10; amends D#483 P3 for these roles): the executor and the four review roles hold plain
 * `Bash`, so a job can run a test harness (`bash -c`, `$VAR`, redirects, `mktemp`). The boundary is the OS sandbox, which
 * `assertEnabledSandbox` still requires (enabled, no unsandboxed fallback, home denied, allowlisted network), plus the
 * protected-path deny rules. A reviewer's changes are never published (`PUBLISHING_ROLES` in prompt.ts, `PUSHING_ROLES` in
 * gitPath.ts). The code reviewer and the acceptance tester also get Edit and Write on this machine (`CHECKOUT_EDITORS`).
 *
 * D#483 S4-b2c: the claim verifier holds Read, Glob and Grep only (`PROPOSAL_VERIFIER_RUNNER_TOOLS`, the list the cloud signs for its runner
 * jobs). The settings file confines them to the checkout and adds the shared read guard (settingsFile.ts).
 */
const READ_TOOLS = ["Read", "Glob", "Grep", "LS"] as const;
const LOOK_HELPERS = ["Bash(ls:*)", "Bash(cat:*)", "Bash(grep:*)", "Bash(find:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)", "Bash(pwd)"] as const;

const EXECUTOR: readonly string[] = [...READ_TOOLS, "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash"];
const REVIEWER: readonly string[] = [...READ_TOOLS, "Bash"];
const LOOK_ONLY: readonly string[] = [...READ_TOOLS, "Bash(curl:*)", "Bash(git:*)", ...LOOK_HELPERS];

const ENTRY_FOR_ROLE: Readonly<Record<(typeof RUNNER_ELIGIBLE_ROLES)[number], readonly string[]>> = {
  executor: EXECUTOR,
  "project-manager": LOOK_ONLY,
  "technical-architect": LOOK_ONLY,
  "product-owner": LOOK_ONLY,
  "cost-analyst": LOOK_ONLY,
  "performance-expert": LOOK_ONLY,
  "security-expert": LOOK_ONLY,
  "docs-writer": LOOK_ONLY,
  "accessibility-reviewer": LOOK_ONLY,
  "ux-designer": LOOK_ONLY,
  // Bug 135 part 2: web and a Read of its own empty scratch directory (the settings confine it); the one role that holds the web pair.
  [RESEARCHER_ROLE]: RESEARCHER_RUNNER_TOOLS,
  "code-reviewer": REVIEWER,
  "security-reviewer": REVIEWER,
  "acceptance-tester": REVIEWER,
  debater: REVIEWER,
  [PROPOSAL_VERIFIER_ROLE]: PROPOSAL_VERIFIER_RUNNER_TOOLS,
  [DISCOVERY_ANALYST_ROLE]: PROPOSAL_VERIFIER_RUNNER_TOOLS,
  // D#749 V2a: the three read tools for now (deployVerifier.ts says why); the browser tools arrive with the runner side that serves them.
  [DEPLOY_VERIFIER_ROLE]: DEPLOY_VERIFIER_RUNNER_TOOLS,
  // D#845 ON-10a: the survey holds the read tools only (no write tool, no Bash); ON-10c confines them to the checkout and /tmp/fx-survey/<run_id>/.
  [SURVEY_ROLE]: READ_TOOLS,
};

/** The role table. Its keys are exactly the runner-eligible roles; each entry is frozen. */
export const ROLE_TOOLS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(Object.entries(ENTRY_FOR_ROLE).map(([role, tools]) => [role, Object.freeze([...tools])])),
);

/** Only the researcher's job may use the web tools; every other role keeps `--disallowedTools WebFetch WebSearch` (argv.ts, takeover.ts). */
export const webToolsFor = (role: string): boolean => role === RESEARCHER_ROLE;

/** Thrown for a role this runner has no entry for. A job with such a role is refused before anything is spawned. */
export class UnknownRoleError extends Error {
  readonly code = "unknown_role";
  constructor(role: string) {
    super(`no tool entry for role ${JSON.stringify(role).slice(0, 80)}`);
    this.name = "UnknownRoleError";
  }
}

/**
 * The tools of a role. Fails closed: an unknown role throws, as the cloud's own `toolsForRole` does. Own-property
 * lookup only, so names like `constructor` and `__proto__` are unknown too.
 */
export function roleToolsFor(role: string, browserMethod?: BrowserMethod): readonly string[] {
  const signed = signedRoleToolsFor(role, browserMethod);
  // The Playwright verifier checks what a person sees, so it runs with the browser tools only: with the repository's read tools it spent its turns
  // searching the code (11-14). The signed list (the digest below) is unchanged, so the cloud's role_tools_sha256 still matches.
  // Bug 175: plus the runner's own read-only download check, which is outside the signed list on purpose (see DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS).
  if (role === DEPLOY_VERIFIER_ROLE && browserMethod === "playwright_runner") return [...signed.filter((tool) => !CODE_READ_TOOLS.has(tool)), ...DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS];
  // The two reviewers that try a change by editing it. Outside the signed list, like the download check above, so an older runner and the
  // cloud still agree; the settings file confines both tools to the checkout (never the bare tool) and refuses its protected paths.
  return CHECKOUT_EDITORS.has(role) ? Object.freeze([...signed, "Edit", "Write"]) : signed;
}

export const CHECKOUT_EDITORS: ReadonlySet<string> = new Set(["code-reviewer", "acceptance-tester"]);
const CODE_READ_TOOLS = new Set(["Read", "Glob", "Grep"]);

function signedRoleToolsFor(role: string, browserMethod?: BrowserMethod): readonly string[] {
  // D#749 V2c-1: the deploy verifier's list depends on the method the job signed (no method: the Chrome list in the table).
  if (role === DEPLOY_VERIFIER_ROLE && browserMethod !== undefined) return deployVerifierToolsFor(browserMethod);
  if (typeof role !== "string" || !Object.hasOwn(ROLE_TOOLS, role)) throw new UnknownRoleError(String(role));
  return ROLE_TOOLS[role]!;
}

/** The SHA-256 of the role's tool list as the job carries it: the sorted list as canonical JSON. */
export function roleToolsDigest(role: string, browserMethod?: BrowserMethod): string {
  return sha256Text(canonicalJson([...signedRoleToolsFor(role, browserMethod)].sort()));
}
