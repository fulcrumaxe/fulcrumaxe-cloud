/**
 * D#6 P4a: what a deploy-verifier sandbox is given to check a deployed app in its own browser: the browser server's script, a browser state that holds no
 * credential, a directory for the answer, and the MCP file that starts the server pinned to one origin. Nothing here is a secret; a signed-in session, when
 * there is one, is added to requests by the sandbox firewall, outside the VM.
 */
import { FX_AGENT_CONFIG_DIR, SANDBOX_VERIFY_METHOD, toolsForRole, type SandboxVerifyMethod } from "./agentConfig.js";
import { FX_VERIFY_SERVER_SCRIPT } from "./verifyServerScript.js";
import { OPERATOR_SUBSCRIPTION_MODEL, type NetworkPolicyRule } from "./networkPolicy.js";

export interface SandboxVerifySpec {
  method: SandboxVerifyMethod;
  /** The origin of the app under test, https. The browser reaches this origin and no other. */
  baseUrl: string;
  /** The ids of the journeys that need a reload to count. The browser server only uses it to hand an incomplete pass back to the tester; the cloud's rules alone judge the answer. */
  reload?: readonly string[];
  /** The ids of the check's own journeys. The browser server refuses an answer that names another one, so the tester can put it right while it still runs. */
  journeys?: readonly string[];
}

export const FX_VERIFY_SERVER_PATH = `${FX_AGENT_CONFIG_DIR}/verify-server.mjs`;
export const FX_VERIFY_STATE_PATH = `${FX_AGENT_CONFIG_DIR}/verify-state.json`;
export const FX_VERIFY_JOB_DIR = "/fx/verify";
/** The only answer a later step may read; written by the browser server, never by the model, which has no file tool. */
export const FX_VERIFY_ANSWER_PATH = `${FX_VERIFY_JOB_DIR}/answer.json`;
/**
 * The app's page script looks for this cookie to treat the browser as signed in (`SESSION_HINT_COOKIE_NAME` in apps/web; a test holds the two together).
 * It is a flag, not a session.
 */
export const VERIFY_SESSION_HINT_COOKIE = "fx_has_session";

/** The base address as an origin, or a refusal: https, and nothing that could carry a value (no user, password, path, query or fragment). */
export function sandboxVerifyOrigin(spec: SandboxVerifySpec): URL {
  let url: URL | undefined;
  try {
    url = new URL(spec.baseUrl);
  } catch {
    // fx-swallow-ok: refused below with the same fixed message as any other unusable address
  }
  if (spec.method !== SANDBOX_VERIFY_METHOD || url === undefined || url.protocol !== "https:" || (spec.baseUrl !== url.origin && spec.baseUrl !== `${url.origin}/`)) {
    throw new Error("sandbox verification needs its method and a bare https origin");
  }
  return url;
}

/**
 * Both sandbox ports call this before anything is written or started: the role stays refused unless the method is passed (`toolsForRole`), and a verifier's run
 * holds no repository, has no way to GitHub or a package registry, and is never resumed (its answer file and browser folders are written once).
 */
export function assertSandboxVerifyLaunch(
  opts: { role: string; verify?: SandboxVerifySpec; networkPolicy: readonly NetworkPolicyRule[]; clone?: unknown; installPolicy?: unknown; spill?: unknown },
  resuming: boolean,
  reattaching = false,
): void {
  toolsForRole(opts.role, opts.verify?.method);
  if (opts.verify === undefined) {
    if (opts.networkPolicy.some((r) => r.purpose === "verify_target")) throw new Error("only a sandbox verification may carry a verify target rule");
    return;
  }
  const { origin } = sandboxVerifyOrigin(opts.verify);
  // D#6 P2: judged on the policy itself, so a policy built for another role (with GitHub or a registry) cannot be handed to the tester.
  if (opts.networkPolicy.some((r) => r.purpose !== "model" && !(r.purpose === "verify_target" && `https://${r.host}` === origin))) {
    throw new Error("sandbox verification may reach the model and the app under test only: no GitHub or package registry, no environment host");
  }
  // The port attaches the model key to whatever host a `model` rule names, so the verifier's is pinned.
  const models = opts.networkPolicy.filter((r) => r.purpose === "model");
  if (models.some((r) => r.host !== OPERATOR_SUBSCRIPTION_MODEL.host || r.authHeader !== OPERATOR_SUBSCRIPTION_MODEL.authHeader)) {
    throw new Error("sandbox verification takes one model rule, for the operator subscription's own host and header");
  }
  // A re-attach reads the record of a command already running and applies no policy, so it may carry none. Anything that launches carries both.
  const carriesNone = reattaching && opts.networkPolicy.length === 0;
  if (!carriesNone && (models.length !== 1 || opts.networkPolicy.filter((r) => r.purpose === "verify_target").length !== 1)) {
    throw new Error("sandbox verification needs exactly one model rule and one app rule");
  }
  if (resuming || opts.clone !== undefined || opts.installPolicy !== undefined || opts.spill !== undefined) {
    throw new Error("sandbox verification takes no clone, install, spill or resume");
  }
}

export function sandboxVerifyMcpConfig(spec: SandboxVerifySpec): Record<string, unknown> {
  const args = [FX_VERIFY_SERVER_PATH, "--base-url", sandboxVerifyOrigin(spec).origin, "--job-dir", FX_VERIFY_JOB_DIR, "--storage-state", FX_VERIFY_STATE_PATH, ...(spec.reload === undefined ? [] : ["--reload", spec.reload.join(",")]), ...(spec.journeys === undefined ? [] : ["--journeys", spec.journeys.join(",")])];
  return { mcpServers: { fxverify: { type: "stdio", command: "/opt/fx/bin/node", args } } };
}

export function sandboxVerifyFiles(spec: SandboxVerifySpec): Array<{ path: string; content: string; mode: number }> {
  const host = sandboxVerifyOrigin(spec).hostname;
  const cookie = { name: VERIFY_SESSION_HINT_COOKIE, value: "1", domain: host, path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" };
  return [
    { path: FX_VERIFY_SERVER_PATH, content: FX_VERIFY_SERVER_SCRIPT, mode: 0o444 },
    // The server refuses a state file another user could read.
    { path: FX_VERIFY_STATE_PATH, content: JSON.stringify({ cookies: [cookie], origins: [] }), mode: 0o400 },
    { path: `${FX_VERIFY_JOB_DIR}/.keep`, content: "", mode: 0o444 },
  ];
}
