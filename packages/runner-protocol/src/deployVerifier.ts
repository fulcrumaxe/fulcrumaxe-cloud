/**
 * The post-merge deploy verifier's names, shared by the cloud and a local runner (the verify stage after a merge: the cloud says "deploy this sha",
 * a runner on a machine with a signed-in Chrome deploys it with a command only that machine holds, and a browser job checks the result).
 *
 *  - `DEPLOY_VERIFIER_ROLE` is a platform role, like the claim verifier: it is not in the role manifest and the cloud's own sandbox never runs it.
 *  - `BROWSER_CHROME_CAPABILITY` gates that role: the cloud offers the job only to a runner whose latest hello listed it.
 *  - `DEPLOY_ORDER_CAPABILITY` gates no role: it tells the cloud the runner can read the `deploy_order` hint on its claim replies and claim and report a
 *    deploy order (deployOrder.ts). A cloud that predates it refuses the capability on the hello (400), the runner drops it and offers nothing.
 *
 * Neither capability widens a permission: each only narrows what the claim offers. The protocol version does not move.
 */

/** The role the platform runs to check a deployed change in a real browser. Not in the role manifest. */
export const DEPLOY_VERIFIER_ROLE = "deploy-verifier";

/** The capability that gates the deploy verifier's job: the machine has Chrome connected and signed in as the configured test account (checked by the daemon, never by the model). */
export const BROWSER_CHROME_CAPABILITY = "browser_chrome_v1";

/**
 * D#749 V2c-1: the capability of the second browser method, a runner-owned Playwright browser that the model drives through the `fxverify` MCP server (a runner advertises it only once that
 * server and a Chromium pass the daemon's own probe). Like `browser_chrome_v1` it gates one METHOD of the deploy verifier's job, not the role: see `BROWSER_CAPABILITY_FOR_METHOD`.
 */
export const BROWSER_PLAYWRIGHT_CAPABILITY = "browser_playwright_v1";

/**
 * The ways a deploy verifier job drives a browser. The cloud signs one of them into the job (`browser_method`) when it issues it; the method is never read from a runner's output or from model text,
 * and the verify row's method is copied from that signed value. Each method needs its own capability on the claiming runner's latest hello, and holds its own tool table (`deployVerifierToolsFor`).
 */
export const BROWSER_METHODS = ["chrome_runner", "playwright_runner"] as const;
export type BrowserMethod = (typeof BROWSER_METHODS)[number];
export const BROWSER_CAPABILITY_FOR_METHOD: Readonly<Record<BrowserMethod, string>> = Object.freeze({ chrome_runner: BROWSER_CHROME_CAPABILITY, playwright_runner: BROWSER_PLAYWRIGHT_CAPABILITY });
export const isBrowserMethod = (value: unknown): value is BrowserMethod => typeof value === "string" && (BROWSER_METHODS as readonly string[]).includes(value);

/** The capability to claim and report a deploy order. Gates no role. */
export const DEPLOY_ORDER_CAPABILITY = "deploy_order_v1";

/**
 * The roles whose job needs the machine's browser. A runner holds at most `BROWSER_JOB_SLOTS_PER_RUNNER` of them at a time, whatever its light and heavy
 * capacity says: the cloud's claim offers one only to a runner that holds none, and the runner's own admission may refuse a second as well.
 * In the light and heavy accounting such a job counts as heavy (`JOB_CLASS_BY_ROLE`): the scarcer slot, so a machine that is short of room is never over-committed.
 */
export const BROWSER_JOB_ROLES: readonly string[] = Object.freeze([DEPLOY_VERIFIER_ROLE]);
export const BROWSER_JOB_SLOTS_PER_RUNNER = 1;
export const isBrowserJobRole = (role: string): boolean => BROWSER_JOB_ROLES.includes(role);

/**
 * The Claude in Chrome tools the deploy verifier may use. The names are the extension's own (`<prefix><tool>`); the CLI reaches the extension through its `--chrome`
 * flag, not through an MCP file (the runner's MCP file stays empty for every role). Which tools are in and which are out:
 *  - in: tab management (own tab group), navigation, `computer` (click, type, scroll, screenshot), `find`, the page tree and page text, the console reader;
 *  - out: `javascript_tool` (it would run the model's code inside the signed-in session and defeat every card rule), `read_network_requests` (it shows the signed-in session's request headers), `file_upload` and `upload_image` (they send local files to a page), and `form_input` (journeys act through the page's own controls with `computer`; no journey needs a second way to type).
 * Page text is an outsider's text. These tools bring it into the prompt, which is why the role is a confined read role (verifierGuard.ts).
 */
export const CHROME_TOOL_PREFIX = "mcp__claude-in-chrome__";
const CHROME_TOOL_NAMES = ["tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "navigate", "computer", "find", "read_page", "get_page_text", "read_console_messages"] as const;
const CHROME_TOOLS_NEVER = ["javascript_tool", "form_input", "file_upload", "upload_image", "read_network_requests"] as const;
export const DEPLOY_VERIFIER_BROWSER_TOOLS: readonly string[] = Object.freeze(CHROME_TOOL_NAMES.map((name) => `${CHROME_TOOL_PREFIX}${name}`));
/** The two extension tools the role never holds. They are denied in its settings as well as left out of the list, so a wrong allow rule could not grant them. */
export const DEPLOY_VERIFIER_DENIED_BROWSER_TOOLS: readonly string[] = Object.freeze(CHROME_TOOLS_NEVER.map((name) => `${CHROME_TOOL_PREFIX}${name}`));

/** Whether a tool entry names an MCP tool (not one of the CLI's built-in tools). A runner passes the built-in names to `--tools` and grants an MCP tool by its allow rule only. */
export const isMcpToolName = (entry: string): boolean => entry.startsWith("mcp__");

/**
 * The deploy verifier's tools as a runner holds them and as the cloud signs them (`role_tools_sha256`): the bare names. The three read tools, so the job can read the
 * checkout at the merge commit, then the browser tools above. No Bash, no Edit, no Write, no web tool. The runner pins the same table, so a change here is a change there
 * and moves the digest.
 */
export const DEPLOY_VERIFIER_RUNNER_TOOLS: readonly string[] = Object.freeze(["Read", "Glob", "Grep", ...DEPLOY_VERIFIER_BROWSER_TOOLS]);

/**
 * D#749 V2c-1: the Playwright method's tools. The model gets the three read tools and the twelve tools of the runner-owned `fxverify` MCP server (fx-runner's verifyBrowser/server.ts defines them).
 * None of them runs a script, reads the network, uploads, downloads or takes an address or a selector. The Chrome tools above stay out of this list and stay denied in the job's settings.
 */
export const FXVERIFY_TOOL_PREFIX = "mcp__fxverify__";
const FXVERIFY_TOOL_NAMES = ["begin_journey", "open", "snapshot", "click", "type", "select", "press", "reload", "wait_text", "read_number", "console", "submit_answer"] as const;
export const DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS: readonly string[] = Object.freeze(FXVERIFY_TOOL_NAMES.map((name) => `${FXVERIFY_TOOL_PREFIX}${name}`));
export const DEPLOY_VERIFIER_PLAYWRIGHT_RUNNER_TOOLS: readonly string[] = Object.freeze(["Read", "Glob", "Grep", ...DEPLOY_VERIFIER_PLAYWRIGHT_BROWSER_TOOLS]);

/**
 * Bug 175 (D#587): tools the runner's own `fxverify` server offers beyond the SIGNED list above. `download_check` clicks a download control and reports the headers of the file response (status, media type, file name,
 * length); it saves no file and reads no body (fx-runner's verifyBrowser/download.ts). It is deliberately NOT in `FXVERIFY_TOOL_NAMES`: that list is signed into every job (`role_tools_sha256`), so adding a name to it would make
 * every runner built before this change refuse every verify job it is handed (and, the other way round, a new runner refuse an older cloud's job). Kept outside the digest, a runner that has the tool grants it and a runner
 * that does not simply has no such tool: a journey that needs it ends `blocked`, as it did before. Only a runner grants it, only for a `playwright_runner` job, and never to another role.
 */
export const FXVERIFY_EXTRA_TOOL_NAMES = ["download_check"] as const;
export const DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS: readonly string[] = Object.freeze(FXVERIFY_EXTRA_TOOL_NAMES.map((name) => `${FXVERIFY_TOOL_PREFIX}${name}`));

/** The tool list a deploy verifier job of this method holds, and the one the cloud signs (`role_tools_sha256`). No method means the Chrome list, as before the second method existed. */
export function deployVerifierToolsFor(method: BrowserMethod = "chrome_runner"): readonly string[] {
  return method === "playwright_runner" ? DEPLOY_VERIFIER_PLAYWRIGHT_RUNNER_TOOLS : DEPLOY_VERIFIER_RUNNER_TOOLS;
}
