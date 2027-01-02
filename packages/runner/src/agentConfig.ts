/**
 * D#2 H14c-SS (C59): the only configuration the sandbox's print-mode agent loads.
 *
 * The agent reads settings and MCP servers ONLY from these files, which the
 * runner writes before every agent command at an absolute path outside the
 * workspace; the argv (`SANDBOX_AGENT_COMMAND`) names them and excludes every
 * filesystem settings source, so a customer's `.claude/settings.json`,
 * `.claude/settings.local.json` and `.mcp.json` are never read. Tool approvals
 * from a role's toolset were NOT here (D#47 M02 was to add them).
 * C66: the settings held the runner's own limit-warning hook, and nothing else.
 *
 * OWNER RULING R-C44-1 (2026-10-10) amends D#483 P3 for the executor and the review roles: plain `Bash` (see EXECUTOR_TOOLS).
 * OWNER RULING (D#483 P3, 2026-10-03; amends C59 SS-CONTENT and C66): the settings now ALSO carry, per role, an explicit
 * tool allow list and `defaultMode: "dontAsk"`, the same for a fresh run and a resumed one (`agentSettingsFor`). Found
 * live: a fresh print-mode run had relied on the CLI's implicit default (auto mode), and a RESUMED run (an executor fix
 * round) was refused every edit and git command, because that default does not carry over to `--resume`. With
 * `dontAsk`, anything not on the role's list is refused rather than asked about, so a run can neither stall on a prompt
 * nor use a tool its role was not given. The boundary that matters is still the sandbox VM, the egress firewall and the
 * gh-proxy's push and PR rules; these lists are least privilege on top of them, not a replacement.
 */
import { OWN_CHECK_HOOK_TIMEOUT_S, OWN_CHECK_RESULT_PATH } from "./ownCheckScript.js";
import { CONFINED_READ_ROLES, CONTEXT_WARNING_CODE, CONTEXT_WARNING_TEXT, CONTEXT_WARN_PCT, DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS, DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS, DEPLOY_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE, PROPOSAL_VERIFIER_ROLE, PROPOSAL_VERIFIER_RUNNER_TOOLS, RESEARCHER_ROLE, RESEARCHER_RUNNER_TOOLS, SURVEY_ROLE, deployVerifierToolsFor, excludeDenyRules, verifierReadGuardHook, type BrowserMethod } from "@fulcrumaxe/runner-protocol";
// D#600 CX-5c: the exclude helpers live in the protocol package, so the local runner writes the very same rules. Re-exported here under the names this package always had.
export { EXCLUDE_PROMPT_LINE, MAX_EXCLUDE_RULES, disabledToolsFor, escapeRulePath, excludeDenyRules } from "@fulcrumaxe/runner-protocol";

export const FX_AGENT_CONFIG_DIR = "/fx/agent-config";
export const FX_AGENT_SETTINGS_PATH = `${FX_AGENT_CONFIG_DIR}/settings.json`;
export const FX_AGENT_MCP_PATH = `${FX_AGENT_CONFIG_DIR}/mcp.json`;
/** C66: the runner's ONE hook script, and the file it reads (both rewritten before every command). */
export const FX_LIMIT_HOOK_PATH = `${FX_AGENT_CONFIG_DIR}/limit-hook.sh`;
export const FX_RUN_LIMITS_PATH = "/fx/run-limits.json";
/** The builder's own lint and typecheck before it finishes (`ownCheckScript.ts`); written with the other files before every command. */
export const FX_OWN_CHECK_PATH = `${FX_AGENT_CONFIG_DIR}/own-check.mjs`;
/** Mode 0444 is not executable, so the interpreter is named by absolute path. */
export const FX_LIMIT_HOOK_COMMAND = `/bin/sh ${FX_LIMIT_HOOK_PATH}`;

/**
 * The instruction files a checkout can carry, asked never to be loaded as memory, wherever the checkout is (the patterns are matched
 * against absolute paths). `--setting-sources ""` is meant to leave them out already; this is the second lock. Whether the pinned build
 * honours it is what `scripts/check-instruction-files.mjs` measures; its list is held equal to this one by a test.
 */
export const INSTRUCTION_FILE_EXCLUDES: readonly string[] = Object.freeze(["**/CLAUDE.md", "**/.claude/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**", "**/AGENTS.md", "**/.claude/AGENTS.md"]);

/**
 * C66 (amends C59 SS-CONTENT): the BASE every role's settings start from. The single hook is the runner's own script;
 * no env, apiKeyHelper, plugins, model or statusLine. No `matcher`: it fires on every tool. The permissions are empty
 * here; `agentSettingsFor` adds the role's allow list and `defaultMode` (owner ruling, see the header).
 */
export const FX_AGENT_SETTINGS = {
  claudeMdExcludes: INSTRUCTION_FILE_EXCLUDES,
  disableAllHooks: false,
  hooks: { PostToolUse: [{ hooks: [{ type: "command", command: FX_LIMIT_HOOK_COMMAND, timeout: 5 }] }] },
  permissions: { allow: [] as string[], deny: [] as string[] },
} as const;

/** Reading the checkout: no write, no network. */
const READ_TOOLS = ["Read", "Glob", "Grep", "LS"] as const;
/** The read-only helpers of a role that only looks. */
const LOOK_HELPERS = ["Bash(ls:*)", "Bash(cat:*)", "Bash(grep:*)", "Bash(find:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)", "Bash(pwd)"] as const;

/**
 * Per role, the exact tools the agent may use (anything else is refused; see `agentSettingsFor`):
 *  - executor: read, edit and write files, and plain `Bash` (R-C44-1: the VM, the egress firewall and the gh-proxy's push
 *    and PR rules are the boundary; the proxy decides what each GitHub request may do).
 *  - the reviewers (code, security), acceptance-tester and debater: read and plain `Bash`, so they can run the tests.
 *    NO edit or write tool. They can still write files from the shell, so the guarantee that matters is that a
 *    reviewer's changes are never published: the gh-proxy refuses a reviewer push and the workspace is discarded.
 *  - the other roles of the role manifest (the panel seats, the project manager and the like), each named below: read,
 *    curl (reads of GitHub, which the proxy allows them), git and read-only helpers.
 *  - the platform roles (`PLATFORM_ROLES`, not in the manifest): the claim verifier's confined list (`PROPOSAL_VERIFIER_ROLE`).
 *  - a role that is not named here gets NOTHING: `toolsForRole` throws `UnknownRoleError` (code `unknown_role`), so no
 *    settings file is written and the run does not start. There is no fallback list; a new role must be added here.
 */
export const EXECUTOR_TOOLS: readonly string[] = Object.freeze([...READ_TOOLS, "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash"]);
export const REVIEWER_TOOLS: readonly string[] = Object.freeze([...READ_TOOLS, "Bash"]);
export const OTHER_ROLE_TOOLS: readonly string[] = Object.freeze([...READ_TOOLS, "Bash(curl:*)", "Bash(git:*)", ...LOOK_HELPERS]);
const SURVEY_TOOLS: readonly string[] = Object.freeze([...READ_TOOLS]);

const TOOLS_BY_ROLE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  executor: EXECUTOR_TOOLS,
  "code-reviewer": REVIEWER_TOOLS,
  "security-reviewer": REVIEWER_TOOLS,
  "acceptance-tester": REVIEWER_TOOLS,
  debater: REVIEWER_TOOLS,
  "project-manager": OTHER_ROLE_TOOLS,
  "technical-architect": OTHER_ROLE_TOOLS,
  "product-owner": OTHER_ROLE_TOOLS,
  "cost-analyst": OTHER_ROLE_TOOLS,
  "performance-expert": OTHER_ROLE_TOOLS,
  "security-expert": OTHER_ROLE_TOOLS,
  researcher: OTHER_ROLE_TOOLS,
  "feedback-scanner": OTHER_ROLE_TOOLS,
  "incident-commander": OTHER_ROLE_TOOLS,
  "browser-tester": OTHER_ROLE_TOOLS,
  "tui-tester": OTHER_ROLE_TOOLS,
  "docs-writer": OTHER_ROLE_TOOLS,
  "release-manager": OTHER_ROLE_TOOLS,
  "runbook-writer": OTHER_ROLE_TOOLS,
  "accessibility-reviewer": OTHER_ROLE_TOOLS,
  "ux-designer": OTHER_ROLE_TOOLS,
  "mission-analyst": OTHER_ROLE_TOOLS,
  "run-analyst": OTHER_ROLE_TOOLS,
  "analytics-engineer": OTHER_ROLE_TOOLS,
  "visual-verifier": OTHER_ROLE_TOOLS,
  "quality-sweep": OTHER_ROLE_TOOLS,
});

/** D#483 S4-f1: the role the platform runs to propose changes from a repository's docs and code. Not in the role manifest. Hosted half only; the runner half is S4-f4. */
export { DISCOVERY_ANALYST_ROLE };

/**
 * D#483 S4-f1 (R-C25-4): the platform roles that are a CONFINED READ-ONLY run: Read under the checkout, Glob and Grep, behind the one read guard.
 * Every test that means "a confined read-only platform role" is a test of membership here, never a comparison with one role's name. A comparison
 * with `PROPOSAL_VERIFIER_ROLE` alone is for something only the verifier does (it cites lines and is the one role a runner job can be for today)
 * and says why in a comment (confinedRoles.test.ts holds the line).
 */
export { CONFINED_READ_ROLES };

/**
 * The roles the platform itself runs that are not in the role manifest, each with its own settings below (today only the
 * claim verifier, `PROPOSAL_VERIFIER_ROLE`, and the discovery analyst, `DISCOVERY_ANALYST_ROLE`). Named here so the manifest parity check can allow exactly these and nothing else.
 */
export const PLATFORM_ROLES: readonly string[] = Object.freeze([PROPOSAL_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE, SURVEY_ROLE]);

/** The roles that have a tool list: the table's, in table order, then the platform roles. Every other name is refused by `toolsForRole`. */
export const TOOL_LISTED_ROLES: readonly string[] = Object.freeze([...Object.keys(TOOLS_BY_ROLE), ...PLATFORM_ROLES]);

/** Thrown for a role with no entry in the tool table. Nothing is written or started for it. */
export class UnknownRoleError extends Error {
  readonly code = "unknown_role";
  constructor(role: unknown) {
    super(`no tool list for role ${JSON.stringify(String(role)).slice(0, 80)}`);
    this.name = "UnknownRoleError";
  }
}

/**
 * D#6 P4a: the one way the sandbox runs the deploy verifier. The caller names this method on every launch; without it the role stays refused (`RUNNER_ONLY_ROLES`
 * below), and no other role takes a method. The tools are the runner-owned browser server's and nothing else: no shell, no file tool, no web tool.
 */
export const SANDBOX_VERIFY_METHOD = "playwright_sandbox";
export type SandboxVerifyMethod = typeof SANDBOX_VERIFY_METHOD;
export const SANDBOX_VERIFY_TOOLS: readonly string[] = Object.freeze([...DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS, ...DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS]);
/** Built-in tools denied by name as well as left out, so a wrong allow rule could not grant one. */
const SANDBOX_VERIFY_DENIED = ["Bash", "Read", "Glob", "Grep", "LS", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent"] as const;

function assertSandboxVerify(role: string, method: unknown): void {
  if (role !== DEPLOY_VERIFIER_ROLE || method !== SANDBOX_VERIFY_METHOD) throw new UnknownRoleError(role);
}

/**
 * The tool allow list for a role. Fails closed: a role not named above throws `UnknownRoleError`; there is no fallback
 * list. Own-property lookup only, so names like `constructor` and `__proto__` are unknown too.
 */
export function toolsForRole(role: string, verify?: SandboxVerifyMethod): readonly string[] {
  if (verify !== undefined) {
    assertSandboxVerify(role, verify);
    return SANDBOX_VERIFY_TOOLS;
  }
  // D#749 V2b: the deploy verifier is a confined read role (runner-protocol) but a runner job only: the sandbox has no list for it, as before.
  if (RUNNER_ONLY_ROLES.includes(role)) throw new UnknownRoleError(role);
  // D#845 ON-10a/ON-10c: the survey reads the checkout and nothing else (no write tool, no Bash). It is a confined role (the machine adds the read guard and a read-only workspace), and its list is its own, so this test comes first.
  if (role === SURVEY_ROLE) return SURVEY_TOOLS;
  if (CONFINED_READ_ROLES.has(role)) return VERIFIER_ALLOW;
  if (typeof role !== "string" || !Object.hasOwn(TOOLS_BY_ROLE, role)) throw new UnknownRoleError(role);
  return TOOLS_BY_ROLE[role]!;
}

/**
 * D#483 S4-b2c: the tool list a runner job of this role is signed with (`role_tools_sha256`). The same as `toolsForRole`, except for the claim
 * verifier: its sandbox list names the sandbox's checkout path, so a runner job carries the bare three (`PROPOSAL_VERIFIER_RUNNER_TOOLS`), which
 * the runner confines to its own checkout. Fails closed like `toolsForRole`.
 */
export function runnerToolsForRole(role: string, browserMethod?: BrowserMethod): readonly string[] {
  // D#749 V2c-1: the deploy verifier's list depends on how it drives its browser (no method: the Chrome list).
  if (role === DEPLOY_VERIFIER_ROLE) return deployVerifierToolsFor(browserMethod);
  // Bug 135 part 2: the researcher's runner job is signed with web and a Read of its own scratch only (the sandbox's `toolsForRole` list is unchanged).
  if (role === RESEARCHER_ROLE) return RESEARCHER_RUNNER_TOOLS;
  return CONFINED_READ_ROLES.has(role) && role !== SURVEY_ROLE ? PROPOSAL_VERIFIER_RUNNER_TOOLS : toolsForRole(role);
}

/**
 * D#749 V2a: the roles that are a runner job and nothing else. The deploy verifier drives the machine's own Chrome, so the cloud's sandbox never runs it: it has no entry in
 * the sandbox's tool table, and `toolsForRole` refuses it (`unknown_role`) like any other name that table lacks. Only `runnerToolsForRole` knows its list, the one a runner job is signed with.
 */
export const RUNNER_ONLY_ROLES: readonly string[] = Object.freeze([DEPLOY_VERIFIER_ROLE]);

/**
 * D#483 S4-b2a: the claim verifier. Its prompt holds an outsider's text and its claims are stored and shown, so whatever it can read
 * it can leak. It gets Read, Glob and Grep and nothing else (no Bash, no LS, no network). The allow list alone does not do that: with `dontAsk`
 * the CLI still runs the Bash commands it counts as read-only, and no rule or hook below is about them. So the command line names the whole tool
 * set (`cliToolSetFor`, the CLI's `--tools`), on a start and on a resume. What those three can open is then confined by:
 *  - Read is allowed only under the checkout (`VERIFIER_WORKDIR`, where the run clones the repository), never bare;
 *  - deny rules (which win over any allow) cover the checkout's `.git` and `.env*` files and the places outside it a secret could sit. No deny
 *    rule may cover the checkout itself. The checkout is under the agent's home (`SANDBOX_HOME`), so `Read(~/**)` is not one of them: it refused
 *    every file of the repository. The home's dot entries are denied instead;
 *  - `blockReadsOutsideWorkingDirectories` refuses reads outside the working directory, which is the checkout. It is not a spare layer: an
 *    `@/path` mention in the prompt's text (an outsider's) attaches a file without any tool call, so the hook never sees it, and this setting is
 *    the only thing here that stops one naming a file outside the checkout;
 *  - a PreToolUse hook (`VERIFIER_READ_GUARD`) refuses any Read, Glob or Grep whose path, file path, glob or Glob pattern is absolute outside
 *    the checkout, climbs with `..`, starts at `~`, holds a backslash, or names `.git` or `.env`, and any Glob pattern with a `{` or `,/`
 *    (brace alternation could name an absolute root). The CLI does not limit Glob and Grep to a path by rule (CX-5b), so the hook is what
 *    keeps those two in the tree. It fails closed: input over `VERIFIER_GUARD_MAX_INPUT` bytes, input it cannot read, another tool,
 *    or a path it cannot resolve is refused (exit 2).
 * The rules and the hook's lexical checks see names, not files. A symlink committed in the repository could name a place outside the tree
 * by a relative, in-tree name. Two things stop that: the clone writes every link as a plain file (`core.symlinks=false`, repoClone.ts), and,
 * as a second layer, the hook resolves the real location of the Read target and of each Glob/Grep root (`cd -P` / `pwd -P`, the checkout's
 * own real path included) and refuses a link as the last part of a path, anything whose real directory is outside the checkout, and any
 * path whose directory does not resolve.
 * Underneath all of it, the sandbox holds no secret by construction (sandboxEnv.ts: credentials are brokered at the firewall).
 */
export { PROPOSAL_VERIFIER_ROLE };
export const VERIFIER_WORKDIR = "/vercel/sandbox/repo";
/** The agent's home in the sandbox: `ENV HOME` in infra/sandbox-image/Dockerfile (verifierReadRules.test.ts holds the two together). */
export const SANDBOX_HOME = "/vercel";
/** The directories above the checkout. What a tool keeps there (the CLI's config and transcripts, caches, credential files) is a dot entry. */
const ABOVE_CHECKOUT = [SANDBOX_HOME, VERIFIER_WORKDIR.slice(0, VERIFIER_WORKDIR.lastIndexOf("/"))];
const VERIFIER_ALLOW: readonly string[] = Object.freeze([`Read(/${VERIFIER_WORKDIR}/**)`, "Glob", "Grep"]);
export const VERIFIER_DENY: readonly string[] = Object.freeze([
  ...[".git", ".git/**", "**/.git", "**/.git/**", ".env*", "**/.env*"].map((p) => `Read(/${VERIFIER_WORKDIR}/${p})`),
  ...["proc", "sys", "dev", "etc", "fx", "root", "home", "tmp", "run", "var"].map((d) => `Read(//${d}/**)`),
  ...ABOVE_CHECKOUT.flatMap((d) => [`Read(/${d}/.*)`, `Read(/${d}/.*/**)`]),
]);
/**
 * The guard's text, its input bound and its hook entry live in @fulcrumaxe/runner-protocol (verifierGuard.ts), so a local runner runs the very
 * same script (S4-b2c). Re-exported here under the names this package always had.
 * The hook entry carries `onFailure: "block"` (set in the shared helper), so a timeout or crash refuses the call; see verifierGuard.ts.
 */
export { VERIFIER_GUARD_MAX_INPUT, VERIFIER_READ_GUARD_SCRIPT } from "@fulcrumaxe/runner-protocol";
export const VERIFIER_READ_GUARD = verifierReadGuardHook(VERIFIER_WORKDIR);

/**
 * The built-in tools the command line offers a confined role (`--tools`): the names of its allow list, so the two cannot disagree. Every other
 * role gets `undefined`, and its command line carries no `--tools`.
 */
export function cliToolSetFor(role: string, verify?: SandboxVerifyMethod): readonly string[] | undefined {
  // The verifier in a sandbox has no built-in tool at all: its browser tools are granted by the allow rule, not named here.
  if (verify !== undefined) {
    assertSandboxVerify(role, verify);
    return [];
  }
  return CONFINED_READ_ROLES.has(role) ? VERIFIER_ALLOW.map((entry) => entry.replace(/\(.*$/, "")) : undefined;
}

/**
 * The two reviewers that try a change by editing it (a case, or a behaviour undone to see a test fail). They get one rule for the file tools, confined to the
 * checkout and never the bare tool; an `Edit` rule is what the CLI consults for Write too. Their role lists are unchanged, so nothing else reads them as writers,
 * and what they change is never published: the proxy refuses their push and the sandbox is discarded.
 */
export const CHECKOUT_EDITORS: readonly string[] = Object.freeze(["code-reviewer", "acceptance-tester"]);
export const CHECKOUT_EDIT_ALLOW = `Edit(/${VERIFIER_WORKDIR}/**)`;
/** Refused whatever the allow rule says (deny outranks it): git's own folder (hooks and config are in it), `.claude` at any depth, and the platform's files. */
export const CHECKOUT_EDIT_DENY: readonly string[] = Object.freeze([
  ...[".git", ".git/**", "**/.git", "**/.git/**", ".claude", ".claude/**", "**/.claude", "**/.claude/**"].map((p) => `Edit(/${VERIFIER_WORKDIR}/${p})`),
  "Edit(//fx/**)",
]);

/**
 * The settings file for one role: the runner's hook, the role's allow list and `defaultMode: "dontAsk"`. The same bytes
 * are written before a fresh run and before a resumed one, so a resume has exactly the permissions of a start.
 */
export function agentSettingsFor(role: string, excludes: readonly string[] = [], verify?: SandboxVerifyMethod): Record<string, unknown> {
  if (verify !== undefined) {
    const allow = [...toolsForRole(role, verify)];
    // The read rules stay: an `@/path` in the prompt attaches a file with no tool call.
    return { ...FX_AGENT_SETTINGS, permissions: { defaultMode: "dontAsk", allow, deny: [...SANDBOX_VERIFY_DENIED, ...VERIFIER_DENY, ...excludeDenyRules(excludes)], blockReadsOutsideWorkingDirectories: true } };
  }
  if (RUNNER_ONLY_ROLES.includes(role)) throw new UnknownRoleError(role);
  if (CONFINED_READ_ROLES.has(role)) {
    return {
      ...FX_AGENT_SETTINGS,
      hooks: { ...FX_AGENT_SETTINGS.hooks, PreToolUse: [VERIFIER_READ_GUARD] },
      permissions: { defaultMode: "dontAsk", allow: [...VERIFIER_ALLOW], deny: [...VERIFIER_DENY, ...excludeDenyRules(excludes)], blockReadsOutsideWorkingDirectories: true },
    };
  }
  // The builder (and its fix rounds) is held back once, when it wants to finish, if lint or typecheck fail on what it changed. The repository's own settings are not loaded (`--setting-sources ""`), so none of its hooks is touched.
  const hooks = role === "executor" ? { ...FX_AGENT_SETTINGS.hooks, Stop: [{ hooks: [{ type: "command", command: `node ${FX_OWN_CHECK_PATH} ${FX_RUN_LIMITS_PATH} ${OWN_CHECK_RESULT_PATH}`, timeout: OWN_CHECK_HOOK_TIMEOUT_S }] }] } : FX_AGENT_SETTINGS.hooks;
  const edits = CHECKOUT_EDITORS.includes(role);
  return {
    ...FX_AGENT_SETTINGS,
    hooks,
    permissions: { defaultMode: "dontAsk", allow: [...toolsForRole(role), ...(edits ? [CHECKOUT_EDIT_ALLOW] : [])], deny: [...excludeDenyRules(excludes), ...(edits ? CHECKOUT_EDIT_DENY : [])] },
  };
}

/**
 * D#600 CX-6a: the three advisory warnings the hook can print. Each has its own code (the name a test or a label keys on) and its own text, so a time
 * or call warning can never be mistaken for the context one. `{N}` is the number. A text holds no quote, backslash, dollar sign or backtick: it goes
 * into the shell script and the hook's JSON as it is.
 */
export const LIMIT_WARNING_CODES = { time: "time_warning", calls: "calls_warning", context: CONTEXT_WARNING_CODE } as const;
export type LimitWarningCode = (typeof LIMIT_WARNING_CODES)[keyof typeof LIMIT_WARNING_CODES];
export const LIMIT_WARNING_TEXT: Readonly<Record<LimitWarningCode, string>> = Object.freeze({
  time_warning: "About {N} minutes remain in this run. If the work will not finish, end with a checkpoint envelope: verdict checkpoint and a short summary of what is done and what is left.",
  // "At most", since the file the hook reads may be a message behind.
  calls_warning:
    "At most {N} model calls remain in this run. Go on working if the work will be finished within them; only if it will not, end with a checkpoint envelope: verdict checkpoint and a short summary of what is done and what is left.",
  context_warning: CONTEXT_WARNING_TEXT,
});
/** The text a warning prints for `n`. */
export function limitWarningText(code: LimitWarningCode, n: number): string {
  return LIMIT_WARNING_TEXT[code].replace("{N}", String(n));
}
/** A text as shell double-quoted text, its `{N}` read from the variable `name`. */
const shellText = (code: LimitWarningCode, name: string): string => LIMIT_WARNING_TEXT[code].replace("{N}", `$${name}`);

/**
 * W-1/W-2/CX-6a: prints the advisory `additionalContext` from precomputed values in
 * `/fx/run-limits.json` (one line the runner writes). It reads only that file
 * and uses shell builtins only: no network, no workdir, no child process, and
 * no clock (the runner rewrites the file when its own timer passes 80%). Each
 * value is used only if it is 1 to 9 plain digits with no leading zero, the
 * first occurrence of a key wins, and any other input exits 0 with no output
 * (stderr is closed). The runner never reads the file or this output back (MP-SRC).
 */
export const FX_LIMIT_HOOK_SCRIPT = `exec 2>/dev/null
f=${FX_RUN_LIMITS_PATH}
j=
[ -r "$f" ] && read -r j < "$f"
v() {
  r=; k="\\"$1\\":"
  case $j in *"$k"*) r=\${j#*"$k"}; r=\${r%%[!0-9]*} ;; esac
  case $r in ""|0?*|??????????*) r= ;; esac
}
v time_warning_minutes; t=$r
v model_calls_remaining; c=$r
v context_pct; p=$r
case $p in ????*) p= ;; esac
[ -n "$p" ] && [ "$p" -lt ${CONTEXT_WARN_PCT} ] && p=
msg=
[ -n "$t" ] && msg="${shellText("time_warning", "t")}"
[ -n "$c" ] && msg="$msg ${shellText("calls_warning", "c")}"
[ -n "$p" ] && msg="$msg ${shellText("context_warning", "p")}."
[ -n "$msg" ] && printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"%s"}}\\n' "$msg"
exit 0
`;

/** Where the recorder script is written (mode 0444, rewritten before every agent command, like the hook). */
export const FX_RECORDER_PATH = `${FX_AGENT_CONFIG_DIR}/recorder.mjs`;

export { FX_OWN_CHECK_SCRIPT, OWN_CHECK_RESULT_PATH } from "./ownCheckScript.js";
export { FX_RECORDER_SCRIPT, RECORDER_KILL_GRACE_MS, RECORDER_MAX_LINE_BYTES, RECORDER_PIPE_WAIT_MS } from "./recorderScript.js";

/** The `/fx/run-limits.json` body (one line): numbers only, no secret or token. `timeWarningMinutes` appears once the runner's clock passes 80% of the window, `modelCallsRemaining` from 80% of the call limit. */
export function runLimitsFileContent(p: {
  startedMs: number;
  deadlineMs: number;
  maxModelCalls: number;
  timeWarningMinutes?: number;
  modelCallsRemaining?: number;
  /** CX-6a: whole percent of the model's window the latest turn fills; the runner passes it only from CONTEXT_WARN_PCT up. */
  contextPct?: number;
}): string {
  return JSON.stringify({
    started_epoch_s: Math.floor(p.startedMs / 1000),
    deadline_epoch_s: Math.floor(p.deadlineMs / 1000),
    max_model_calls: p.maxModelCalls,
    ...(p.timeWarningMinutes === undefined ? {} : { time_warning_minutes: p.timeWarningMinutes }),
    ...(p.modelCallsRemaining === undefined ? {} : { model_calls_remaining: p.modelCallsRemaining }),
    ...(p.contextPct === undefined ? {} : { context_pct: p.contextPct }),
  });
}

/** No MCP servers at all. */
export const FX_AGENT_MCP_CONFIG = { mcpServers: {} } as const;

/** True when `workdir` is the config directory, under it, or contains it. */
export function overlapsAgentConfigDir(workdir: string): boolean {
  const norm = (p: string): string => {
    const parts: string[] = [];
    for (const seg of `/${p}`.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg !== "" && seg !== ".") parts.push(seg);
    }
    return `/${parts.join("/")}`;
  };
  const dir = norm(FX_AGENT_CONFIG_DIR);
  const wd = norm(workdir);
  const within = (a: string, b: string): boolean => a === b || a.startsWith(b === "/" ? "/" : `${b}/`);
  return within(wd, dir) || within(dir, wd);
}
