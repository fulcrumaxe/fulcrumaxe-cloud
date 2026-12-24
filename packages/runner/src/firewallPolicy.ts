import { resolveChecked, NetGuardError, type HostLookup } from "@fx/net-guard";
import { assertGithubForwardConfig, toGithubForwardConnection, type GithubForwardConfig } from "./githubForwardConfig.js";
import { RESERVED_FORWARD_HOST_NAMES, STRICT_HOSTNAME_RE, modelAuthValue, networkPolicy, type NetworkPolicyPhase, type NetworkPolicyRule, type VerifyRequestRule } from "./networkPolicy.js";
import type { ConnectionKind, ModelProvider, Product, Role } from "./types.js";
import { isGatewayTag } from "@fx/spend";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";

/**
 * D#2 H09 pass/fail 3: "The tenant key is decrypted only inside the step
 * that builds the firewall policy, and is not returned from that step. It
 * is not in the workflow step's serialized input or output (Workflow
 * persists those), and a test inspects the recorded step payloads."
 *
 * `buildFirewallPolicy` is the one place in this package that touches the
 * tenant's decrypted model key. Its INPUT carries only ciphertext
 * (`EncryptedTenantKey` -- never a plaintext field to begin with, so
 * there is no way for a caller to accidentally pass the plaintext in, and
 * nothing for a Workflow step-input recorder to capture); its OUTPUT is
 * `NetworkPolicyRule[]`, which carries a host and a header NAME per rule and,
 * on the model rule only, the header VALUE as a NON-ENUMERABLE `authValue`
 * (H14c-3-1): the one place the key leaves this function, read by the sandbox
 * port to build the SDK header transform, invisible to serialisation. It is
 * not stored on `this` or in a module variable.
 *
 * `decryptTenantKey` is caller-injected on purpose: H09's file scope
 * (`packages/runner/**`) doesn't own the KMS/KEK unwrap logic (that's
 * H02/H10's), and injecting it here is what lets
 * `test/firewallPolicy.test.ts` prove the "not returned, not in the
 * output" property with a test double that returns a known, recognizable
 * fake secret and asserts it never appears in this function's return
 * value.
 *
 * There is no real firewall broker to register with yet (H13 -- "the
 * GitHub proxy both mints a per-role scoped token and enforces path and
 * ref policy" -- is H09's sibling, not built). In production this
 * function's caller would hand the decrypted key to that broker, keyed by
 * sandbox name, so the broker injects it when it forwards a request that
 * matches one of the returned `NetworkPolicyRule`s -- the sandbox process
 * itself is never handed the key (Consensus Summary point 2). H09a's job
 * ends at "decrypt happens exactly once, in this function, and never
 * leaves it" -- wiring an actual broker is H09b/H13's.
 */
export interface EncryptedTenantKey {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  wrappedDek: Uint8Array;
  kekVersion: number;
  /**
   * D#221 MC1: what the production decryptor needs to rebuild the envelope's AAD (the credential kind the key was sealed
   * for, and the AAD generation). Non-secret. Absent on a key sealed before the kind existed: the decryptor reads that as
   * the original AAD (generation 1), which it accepts for the two original kinds only.
   */
  credentialKind?: string;
  aadVersion?: number;
}

/**
 * NON-SECRET identifiers of the sealed key: the account that owns the model
 * connection and the connection row. A production decryptor builds the
 * envelope's AAD from them (H14c-3-2b), so a ciphertext copied onto another
 * account or row does not open. Never carries the key.
 */
export interface TenantKeyContext {
  accountId: string;
  connectionId: string;
}

/** Caller-injected decrypt function. Returns the plaintext key -- the ONLY
 * function in this package's public surface that ever sees it. */
export type DecryptTenantKey = (encrypted: EncryptedTenantKey, context: TenantKeyContext) => Promise<string>;

/**
 * Thrown by `buildFirewallPolicy` whenever `decryptTenantKey` fails or
 * returns something unusable. Fixed message, no `cause`, and never
 * includes the caught error's own `message` -- `decryptTenantKey` is
 * caller-injected and not known here, so a decryptor that puts the
 * plaintext (or a shape resembling it) in its own thrown error's message
 * or `cause` must never have that reach this function's caller (H09
 * security review, "should fix" 3).
 */
export class DecryptTenantKeyError extends Error {
  constructor() {
    super("buildFirewallPolicy: failed to decrypt the tenant's model key");
    this.name = "DecryptTenantKeyError";
  }
}

/** D#66: the three classes `GithubForwardHostRefusedError` can carry --
 * a config-shape/allowlist failure, a DNS failure, or a resolved address
 * that `@fx/net-guard`'s `isBlockedAddress` rejects. */
export type GithubForwardHostRefusedClass = "config" | "dns_failed" | "blocked_address";

/**
 * D#66, decision (c): thrown by `buildFirewallPolicy` when the injected
 * GitHub forward config fails its own checks, or its resolved address(es)
 * fail `@fx/net-guard`'s classifier. Like `DecryptTenantKeyError`: a
 * fixed message, no `cause`, never the resolved address -- only the
 * `class` distinguishes why.
 */
export class GithubForwardHostRefusedError extends Error {
  readonly class: GithubForwardHostRefusedClass;
  constructor(refusalClass: GithubForwardHostRefusedClass) {
    super("buildFirewallPolicy: refused to build a policy for the configured GitHub forward host");
    this.name = "GithubForwardHostRefusedError";
    this.class = refusalClass;
  }
}

export interface FirewallPolicyInput {
  role: Role;
  product: Product;
  provider: ModelProvider;
  encryptedKey: EncryptedTenantKey;
  /** Non-secret; handed to the decryptor next to the ciphertext. */
  keyContext: TenantKeyContext;
  phase?: NetworkPolicyPhase;
  /** D#221 OM-2: the run's report tag (`fxr_...`); applied to an `ai_gateway` connection's model rule only. */
  reportTag?: string;
}

/** D#66: `deps` carries the GitHub forward config and an optional
 * injectable DNS lookup -- kept as a separate argument (like
 * `decryptTenantKey`), never merged into `FirewallPolicyInput`, so it is
 * never part of a serialised Workflow step input. */
export interface FirewallPolicyDeps {
  githubForward: GithubForwardConfig;
  lookup?: HostLookup;
}

/**
 * `"use step"` in H09b's actual Workflow wrapper (not this file -- this is
 * the plain async function the thin wrapper calls, per the Spec's own file
 * layout: "`src/workflows/*.ts` as thin `"use workflow"` / `"use step"`
 * wrappers over plain async functions"). Decrypts `input.encryptedKey`
 * exactly once, uses the plaintext for nothing this function returns, and
 * returns only network policy rules.
 *
 * D#66, decision (c): before decrypting anything, re-validates
 * `deps.githubForward` (defence in depth against a forged value) and
 * resolves its host through `@fx/net-guard`'s `resolveChecked` on EVERY
 * call -- never once at boot, and never cached -- refusing to build a
 * policy at all if that fails. `decryptTenantKey` is never called when
 * either check fails (criterion 6's "0 calls" assertion).
 */
export async function buildFirewallPolicy(
  decryptTenantKey: DecryptTenantKey,
  input: FirewallPolicyInput,
  deps: FirewallPolicyDeps,
): Promise<NetworkPolicyRule[]> {
  const host = await checkedForwardHost(deps);

  let plaintextKey: string;
  try {
    plaintextKey = await decryptTenantKey(input.encryptedKey, input.keyContext);
  } catch {
    // No `(err)` binding -- the caught error (and anything it carries in
    // `message`/`cause`) is deliberately never touched, only discarded.
    throw new DecryptTenantKeyError();
  }
  if (typeof plaintextKey !== "string" || plaintextKey.length === 0) {
    throw new DecryptTenantKeyError();
  }
  return rulesCarryingKey(plaintextKey, input.provider, host, input);
}

/** The operator's inputs: no ciphertext and no tenant context, because the credential is our own and is never stored. */
export interface OperatorFirewallPolicyInput {
  role: Role;
  product: Product;
  phase?: NetworkPolicyPhase;
}

/**
 * The operator-subscription counterpart of `buildFirewallPolicy`: the same GitHub forward
 * checks, then the model rule for api.anthropic.com carries `Authorization: Bearer <token>`
 * as the same non-enumerable `authValue`. `operatorToken` is handed in by the caller that
 * read it from the worker's environment (and only for an account the operator decision
 * admitted); nothing here reads an environment or stores the value. A token that is not
 * subscription-token-shaped is refused with the same fixed error as an unusable tenant key.
 */
export async function buildOperatorFirewallPolicy(
  operatorToken: string,
  input: OperatorFirewallPolicyInput,
  deps: FirewallPolicyDeps,
): Promise<NetworkPolicyRule[]> {
  const host = await checkedForwardHost(deps);
  return rulesCarryingKey(operatorToken, "operator_subscription", host, input);
}

/**
 * D#6 P2: which app a deploy verifier's sandbox may reach, and the headers the firewall adds to requests for it. Both are decided here, and any
 * doubt refuses the run: there is no fallback host and no narrower policy to carry on with. The header VALUES are credentials: they go into the
 * firewall policy, outside the VM, and nowhere else, and no refusal names a value or the address it came with.
 *
 * The names are copies, held to their owners by test/verifyFirewall.test.ts; the key id is core's verification token's (verifyTokenShape.ts).
 */
export const VERIFY_HEADER_NAMES = Object.freeze({
  sessionCookie: "__Host-fx_session",
  hintCookie: "fx_has_session",
  bypass: "x-vercel-protection-bypass",
  tokenKid: "fx-verify-v1",
});

export type VerifyRefusal = "not_staging" | "target" | "session" | "bypass" | "routes";

export class VerifyPolicyRefusedError extends Error {
  readonly class: VerifyRefusal;
  constructor(refusal: VerifyRefusal) {
    super(`deploy verifier firewall policy refused: ${refusal}`);
    this.name = "VerifyPolicyRefusedError";
    this.class = refusal;
  }
}

export interface VerifyTarget {
  /** The origin of the app under test: `https://host`, with or without a final slash, and nothing else. */
  baseUrl: string;
  /** The control plane's own `FX_DEPLOY_KIND`. Only `staging` is accepted. */
  deployKind: string | undefined;
  /** The exact host names this deployment answers on. The caller derives them from its own settings, never from a repository or a page. */
  ownHosts: ReadonlySet<string>;
}

export function verifyTargetHost(target: VerifyTarget): string {
  if (target.deployKind !== "staging") throw new VerifyPolicyRefusedError("not_staging");
  const base: unknown = target.baseUrl;
  // Matched as written, never normalised: an address the URL parser would rewrite (case, a default port, a look-alike letter) is refused.
  const host = typeof base === "string" ? /^https:\/\/([^/]+)\/?$/.exec(base)?.[1] : undefined;
  if (
    host === undefined ||
    !STRICT_HOSTNAME_RE.test(host) ||
    RESERVED_FORWARD_HOST_NAMES.some((name) => host === name || host.endsWith(`.${name}`)) ||
    !target.ownHosts.has(host)
  ) {
    throw new VerifyPolicyRefusedError("target");
  }
  return host;
}

function kidOf(token: string): unknown {
  try {
    return (JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as { kid?: unknown }).kid;
  } catch {
    // fx-swallow-ok: not a token; refused by the caller, and the value is never reported
    return undefined;
  }
}

/** The headers for the target host. The cookie header replaces whatever the browser sends, so it carries the sign-in flag as well. */
export function verifyTargetHeaders(sessionToken: string, bypassSecret?: string): Record<string, string> {
  // Only a verification session: an ordinary sign-in has the same shape and another key id, and must never reach a sandbox's firewall.
  if (typeof sessionToken !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(sessionToken) || kidOf(sessionToken) !== VERIFY_HEADER_NAMES.tokenKid) {
    throw new VerifyPolicyRefusedError("session");
  }
  if (bypassSecret !== undefined && (typeof bypassSecret !== "string" || !/^[\x21-\x7e]+$/.test(bypassSecret))) throw new VerifyPolicyRefusedError("bypass");
  return {
    cookie: `${VERIFY_HEADER_NAMES.sessionCookie}=${sessionToken}; ${VERIFY_HEADER_NAMES.hintCookie}=1`,
    ...(bypassSecret !== undefined && { [VERIFY_HEADER_NAMES.bypass]: bypassSecret }),
  };
}

/** One route of the app and whether a verification session may call it (`@fx/api`'s `verifyFirewallRoutes`). */
export interface VerifyRouteEntry {
  method: string;
  /** With Next's folder names: `/api/v1/runs/[id]`. */
  path: string;
  open: boolean;
}

/**
 * What a `[id]` may stand for. No dot: Next strips suffixes such as `.rsc` and `.segments/...` before it picks a handler, so `catalog.rsc`
 * would pass as an id and be served by the refused `catalog` route. No id of the app's has one. No `%` or `/` either, so no dot segment,
 * encoded character or doubled slash matches, however the firewall or the app reads them.
 */
const SEGMENT = "[A-Za-z0-9_-]+";
/**
 * The app's built scripts, styles and fonts: files, with no handler behind them, so their names may hold dots (never first) and the brackets
 * of a route group's folder.
 */
const STATIC_FILES = "/(?:s|_next/static)(?:/[A-Za-z0-9_()-][A-Za-z0-9._()-]*)+";

interface Part {
  method: string;
  open: boolean;
  /** `null` stands for one `[id]`. */
  segments: Array<string | null>;
  /** A catch-all folder: any further segments. */
  rest: boolean;
}

function part(route: VerifyRouteEntry): Part {
  const names = route.path === "/" ? [] : route.path.split("/").slice(1);
  const rest = /^\[\[?\.\.\.\w+\]\]?$/.test(names.at(-1) ?? "");
  const segments = (rest ? names.slice(0, -1) : names).map((name) => {
    if (/^\[\w+\]$/.test(name)) return null;
    if (!/^[A-Za-z0-9._%-]+$/.test(name)) throw new VerifyPolicyRefusedError("routes");
    return name;
  });
  if (!route.path.startsWith("/")) throw new VerifyPolicyRefusedError("routes");
  return { method: route.method, open: route.open, segments, rest };
}

const overlaps = (open: Part, refused: Part): boolean =>
  (refused.rest ? open.segments.length >= refused.segments.length : open.segments.length === refused.segments.length) &&
  refused.segments.every((s, i) => s === null || open.segments[i] === null || s === open.segments[i]);

const pattern = (p: Part): string =>
  `/${p.segments.map((s) => (s === null ? SEGMENT : s.replaceAll(".", "\\."))).join("/")}${p.rest ? "(?:/.*)?" : ""}`;

/**
 * The requests that get the headers, in the order the firewall tries them: fixed paths that are open; then the refused routes an open
 * `[id]` pattern would also match (Next serves those by their own handler); then the open patterns. Anything left is answered 403.
 * A catch-all route is never open.
 */
export function verifyRequestRules(routes: readonly VerifyRouteEntry[]): VerifyRequestRule[] {
  const byShape = new Map<string, Part>();
  for (const p of routes.map(part)) {
    const key = `${p.method} ${p.rest} ${JSON.stringify(p.segments)}`;
    const known = byShape.get(key);
    // Listed twice with two answers: refused.
    byShape.set(key, known === undefined ? p : { ...p, open: p.open && known.open });
  }
  const parts = [...byShape.values()];
  const open = parts.filter((p) => p.open && !p.rest);
  const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
  if (open.length === 0 || open.some((p) => !(METHODS as readonly string[]).includes(p.method))) throw new VerifyPolicyRefusedError("routes");

  const rules: VerifyRequestRule[] = [];
  for (const method of METHODS) {
    const mine = open.filter((p) => p.method === method);
    const fixed = mine.filter((p) => !p.segments.includes(null));
    const patterns = mine.filter((p) => p.segments.includes(null));
    const shadowed = parts.filter((r) => !r.open && r.method === method && patterns.some((p) => overlaps(p, r)));
    const tiers: Array<[string[], boolean]> = [
      [fixed.map(pattern), true],
      [shadowed.map(pattern), false],
      [[...patterns.map(pattern), ...(method === "GET" ? [STATIC_FILES] : [])], true],
    ];
    for (const [paths, send] of tiers) if (paths.length > 0) rules.push({ method, path: `^(?:${paths.join("|")})$`, send });
  }
  return rules;
}

export interface VerifyFirewallPolicyInput {
  product: Product;
  target: VerifyTarget;
  /** The app's routes and which the session may call: `verifyFirewallRoutes()` of `@fx/api`. */
  routes: readonly VerifyRouteEntry[];
  /** The run's verification session token. Secret. */
  sessionToken: string;
  /** The deployment protection secret, when the target is protected. Secret. */
  bypassSecret?: string;
}

/**
 * D#6 P2: the whole egress policy of a deploy verifier's sandbox: the model host and the one app under test, nothing else. It takes no role
 * and no GitHub forward config, so it cannot be used to build another role's policy or to give this one GitHub. The model credential is the
 * operator subscription.
 */
export function buildVerifyFirewallPolicy(operatorToken: string, input: VerifyFirewallPolicyInput): NetworkPolicyRule[] {
  const host = verifyTargetHost(input.target);
  const headers = Object.freeze(verifyTargetHeaders(input.sessionToken, input.bypassSecret));
  const requests = Object.freeze(verifyRequestRules(input.routes));
  const authValue = modelAuthValue("operator_subscription", operatorToken);
  if (authValue === undefined) throw new DecryptTenantKeyError();
  const [model] = networkPolicy(DEPLOY_VERIFIER_ROLE, input.product, { provider: "operator_subscription" });
  Object.defineProperty(model!, "authValue", { value: authValue, enumerable: false });
  const app: NetworkPolicyRule = { host, purpose: "verify_target", requests };
  Object.defineProperty(app, "secretHeaders", { value: headers, enumerable: false });
  return [model!, app];
}

/**
 * D#598 P1f-5a: the publish sandbox's whole egress policy: GitHub's two hosts forwarded to our proxy, and nothing else. There is no model rule,
 * no registry and no key, so nothing here can carry a credential. The same forward-host checks as the agent policies apply (config, then DNS).
 */
export async function buildPublishFirewallPolicy(deps: FirewallPolicyDeps): Promise<NetworkPolicyRule[]> {
  return [{ host: await checkedForwardHost(deps), purpose: "github_proxy" }];
}

/** The shared front half: the forward config re-validated and its host resolved, before any key is touched. */
async function checkedForwardHost(deps: FirewallPolicyDeps): Promise<string> {
  // D#66 security review round 2, must-fix 1 (CWE-367 -> CWE-918): read
  // `deps.githubForward` into a local exactly once, right here, before the
  // assert -- everything below reads this local, and `deps.githubForward`
  // is never touched again. A `deps` whose `githubForward` is a getter
  // could otherwise hand back a real, issued config on the assert's read
  // and a forged object on a later read, bypassing the assert entirely no
  // matter how well the object itself is frozen.
  const githubForward = deps.githubForward;
  try {
    assertGithubForwardConfig(githubForward);
  } catch {
    throw new GithubForwardHostRefusedError("config");
  }

  // The host is also read into its own local exactly once, right here,
  // and reused for both the resolve check and the Connection builder
  // below. Reading `.host` again after the `await` would let a host that
  // changed during the lookup (a mutated shared config object) reach the
  // `github_proxy` rule unresolved and unchecked. `loadGithubForwardConfig`
  // freezes what it returns, so a write to `.host` on a real config throws
  // rather than silently succeeding; this local read is an independent
  // second layer on top of that freeze, not a substitute for it.
  const host = githubForward.host;

  try {
    await resolveChecked(host, deps.lookup);
  } catch (err) {
    throw new GithubForwardHostRefusedError(err instanceof NetGuardError ? err.code : "dns_failed");
  }

  return host;
}

/** The shared back half: the model rule with the key as its non-enumerable header value. */
function rulesCarryingKey(
  plaintextKey: string,
  provider: ConnectionKind,
  host: string,
  input: { role: Role; product: Product; phase?: NetworkPolicyPhase; reportTag?: string },
): NetworkPolicyRule[] {
  // H14c-3-1 (CARRY-12): the key leaves this function in exactly one place,
  // the model rule's NON-ENUMERABLE `authValue`, which the sandbox port turns
  // into the SDK header transform for that host. The rules are never
  // serialised, logged or handed to the sandbox env; no other field, module
  // variable or return value carries it.
  const authValue = modelAuthValue(provider, plaintextKey);
  if (authValue === undefined) {
    throw new DecryptTenantKeyError();
  }
  const connection = toGithubForwardConnection(host, provider);
  const rules = networkPolicy(input.role, input.product, connection, input.phase ?? "run");
  for (const rule of rules) {
    if (rule.purpose === "model") Object.defineProperty(rule, "authValue", { value: authValue, enumerable: false });
    if (rule.purpose === "model" && provider === "ai_gateway" && input.reportTag !== undefined) {
      if (!isGatewayTag(input.reportTag)) throw new Error("buildFirewallPolicy: the report tag has an unexpected shape");
      Object.defineProperty(rule, "reportTag", { value: input.reportTag, enumerable: false });
    }
  }
  return rules;
}
