import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { SANDBOX_VERIFY_METHOD } from "../src/agentConfig.js";
import { VERIFY_HEADER_NAMES, buildVerifyFirewallPolicy, verifyTargetHeaders, type VerifyFirewallPolicyInput } from "../src/firewallPolicy.js";
import { networkPolicy, type NetworkPolicyRule } from "../src/networkPolicy.js";
import { assertSandboxVerifyLaunch, VERIFY_SESSION_HINT_COOKIE, type SandboxVerifySpec } from "../src/sandboxVerify.js";
import { createVercelSandboxPort, sdkNetworkPolicy, type VercelSandboxSdk } from "../src/vercelSandboxPort.js";

/** D#6 P2: what a deploy verifier's sandbox may reach, and what the firewall adds, outside the VM. */
const HOST = "staging.example.test";
const planted = (kid: string): string => `${Buffer.from(JSON.stringify({ alg: "HS256", kid })).toString("base64url")}.cGxhbnRlZC1zZXNzaW9u.cGxhbnRlZC1zaWc`;
const SESSION = planted(VERIFY_HEADER_NAMES.tokenKid);
const BYPASS = "planted-bypass-value-0123456789";
const OPERATOR = `sk-ant-oat01-${"a".repeat(40)}`;
const SECRETS = [SESSION, BYPASS, OPERATOR, "cGxhbnRlZC1zZXNzaW9u"];
const route = (spec: string, open = true) => {
  const [method, path] = spec.split(" ") as [string, string];
  return { method, path, open };
};
const ROUTES = [
  route("GET /"), route("GET /api/v1/runs"), route("GET /api/v1/runs/[id]"), route("GET /api/v1/runs/[id]/events"), route("GET /api/v1/runs/export"),
  route("GET /api/openapi.json"), route("POST /api/preferences"),
  route("GET /api/v1/runs/secret", false), route("GET /api/v1/tokens", false), route("POST /api/v1/tokens", false), route("POST /api/v1/runs/[id]", false),
];

const input = (over: Partial<VerifyFirewallPolicyInput["target"]> = {}): VerifyFirewallPolicyInput => ({
  product: "team",
  target: { baseUrl: `https://${HOST}`, deployKind: "staging", ownHosts: new Set([HOST]), ...over },
  routes: ROUTES,
  sessionToken: SESSION,
  bypassSecret: BYPASS,
});
const policy = (): NetworkPolicyRule[] => buildVerifyFirewallPolicy(OPERATOR, input());

/** The error of a call that must refuse, as everything that could be logged of it. */
function refused(call: () => unknown): string {
  try {
    call();
  } catch (err) {
    return `${String(err)}\n${(err as Error).stack}\n${inspect(err)}\n${JSON.stringify(err)}`;
  }
  throw new Error("it did not refuse");
}
const clean = (text: string): void => {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

afterEach(() => vi.restoreAllMocks());

describe("the tester's policy", () => {
  it("is the model host and the one app host", () => {
    expect(policy().map((r) => [r.host, r.purpose])).toEqual([
      ["api.anthropic.com", "model"],
      [HOST, "verify_target"],
    ]);
    expect(buildVerifyFirewallPolicy(OPERATOR, input({ baseUrl: `https://${HOST}/` }))).toEqual(policy());
  });

  it("carries the headers under the app host, the session under the name the app reads", () => {
    const [model, app] = policy();
    expect(model!.authValue).toBe(`Bearer ${OPERATOR}`);
    expect(model!.secretHeaders).toBeUndefined();
    expect(app!.secretHeaders).toEqual({ cookie: `__Host-fx_session=${SESSION}; fx_has_session=1`, "x-vercel-protection-bypass": BYPASS });
    expect(buildVerifyFirewallPolicy(OPERATOR, { ...input(), bypassSecret: undefined })[1]!.secretHeaders).toEqual({ cookie: app!.secretHeaders!.cookie });
  });

  it("sends an open write of any method on its own rows, and refuses the refused one beside it", () => {
    const writes = [route("DELETE /api/v1/context-rules/[id]", true), route("PUT /api/v1/context-rules", true), route("PATCH /api/v1/comments/[id]", true), route("PATCH /api/v1/roles/[id]", false)];
    const rules = buildVerifyFirewallPolicy(OPERATOR, { ...input(), routes: [...ROUTES, ...writes] })[1]!.requests!;
    const sent = (method: string, path: string) => rules.find((r) => r.method === method && new RegExp(r.path).test(path))?.send ?? false;
    expect([sent("DELETE", "/api/v1/context-rules/abc"), sent("PUT", "/api/v1/context-rules"), sent("PATCH", "/api/v1/comments/abc")]).toEqual([true, true, true]);
    expect([sent("PATCH", "/api/v1/roles/abc"), sent("DELETE", "/api/v1/tokens/abc"), sent("PUT", "/api/v1/comments/abc")]).toEqual([false, false, false]);
  });

  it("uses the names their owners use", () => {
    const source = (p: string): string => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    expect(source("packages/core/src/auth/session.ts")).toContain(`SESSION_COOKIE_NAME = '${VERIFY_HEADER_NAMES.sessionCookie}'`);
    expect(source("packages/webhooks/src/ownHostBypass.ts")).toContain(`BYPASS_HEADER = '${VERIFY_HEADER_NAMES.bypass}'`);
    expect(VERIFY_HEADER_NAMES.hintCookie).toBe(VERIFY_SESSION_HINT_COOKIE);
  });
});

describe("a target that is not exactly our staging app refuses", () => {
  const bad: Array<[string, Partial<VerifyFirewallPolicyInput["target"]>]> = [
    ["production", { deployKind: "production" }],
    ["no deploy kind", { deployKind: undefined }],
    ["another spelling of staging", { deployKind: "Staging" }],
    ["no address", { baseUrl: undefined as never }],
    ["empty", { baseUrl: "" }],
    ["http", { baseUrl: `http://${HOST}` }],
    ["a path", { baseUrl: `https://${HOST}/redirect` }],
    ["a query", { baseUrl: `https://${HOST}/?next=https://other.example.test` }],
    ["a user", { baseUrl: `https://u@${HOST}` }],
    ["a port", { baseUrl: `https://${HOST}:8443` }],
    ["two hosts", { baseUrl: `https://${HOST},other.example.test`, ownHosts: new Set([HOST, `${HOST},other.example.test`]) }],
    ["a list", { baseUrl: [`https://${HOST}`] as never }],
    ["a wildcard", { baseUrl: "https://*.example.test", ownHosts: new Set(["*.example.test"]) }],
    ["upper case", { baseUrl: `https://${HOST.toUpperCase()}` }],
    ["a trailing dot", { baseUrl: `https://${HOST}.`, ownHosts: new Set([`${HOST}.`]) }],
    ["an IP address", { baseUrl: "https://10.0.0.1", ownHosts: new Set(["10.0.0.1"]) }],
    ["a host we do not answer on", { baseUrl: "https://other.example.test" }],
    ["a subdomain", { baseUrl: `https://www.${HOST}` }],
    ["GitHub", { baseUrl: "https://api.github.com", ownHosts: new Set(["api.github.com"]) }],
    ["the model host", { baseUrl: "https://api.anthropic.com", ownHosts: new Set(["api.anthropic.com"]) }],
  ];
  it.each(bad)("%s", (_name, over) => {
    clean(refused(() => buildVerifyFirewallPolicy(OPERATOR, input(over))));
  });
});

describe("a credential that is not what it should be refuses, without naming it", () => {
  it("an ordinary sign-in token, a value with a second cookie in it, and a header split", () => {
    for (const sessionToken of [planted("session-v1"), `${SESSION}; other=1`, `${SESSION}\r\nx: y`, "", "abc"]) {
      clean(refused(() => buildVerifyFirewallPolicy(OPERATOR, { ...input(), sessionToken })));
    }
    for (const bypassSecret of [`${BYPASS}\r\nx: y`, `${BYPASS} b`, ""]) clean(refused(() => buildVerifyFirewallPolicy(OPERATOR, { ...input(), bypassSecret })));
    clean(refused(() => buildVerifyFirewallPolicy("not-a-token", input())));
    expect(() => verifyTargetHeaders(planted("session-v1"))).toThrow(/session/);
  });
});

describe("a planted value never shows", () => {
  it("in the policy printed, serialised, spread or copied, or on the console", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const rules = policy();
    clean([JSON.stringify(rules), inspect(rules, { depth: 5 }), JSON.stringify(rules.map((r) => ({ ...r }))), JSON.stringify(structuredClone(rules))].join("\n"));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("the tester gets no GitHub and no registry", () => {
  it("is refused a forward host and an install phase by the policy function", () => {
    const connection = { provider: "operator_subscription", githubForwardHost: "gh-proxy.fulcrumaxe.app" } as const;
    expect(() => networkPolicy(DEPLOY_VERIFIER_ROLE, "team", connection)).toThrow(/no GitHub forward host/);
    expect(() => networkPolicy(DEPLOY_VERIFIER_ROLE, "team", { provider: "anthropic" }, "install")).toThrow(/no GitHub forward host/);
    expect(networkPolicy(DEPLOY_VERIFIER_ROLE, "team", { provider: "anthropic" }).map((r) => r.purpose)).toEqual(["model"]);
    expect(networkPolicy("code-reviewer", "team", connection).map((r) => r.purpose)).toEqual(["model", "github_proxy"]);
  });

  it("takes one model rule, for the operator subscription's own host and header", () => {
    const verify: SandboxVerifySpec = { method: SANDBOX_VERIFY_METHOD, baseUrl: `https://${HOST}` };
    const launch = (rules: NetworkPolicyRule[]) => () => assertSandboxVerifyLaunch({ role: DEPLOY_VERIFIER_ROLE, verify, networkPolicy: rules }, false);
    const [model, app] = policy() as [NetworkPolicyRule, NetworkPolicyRule];
    expect(launch([model, app]), "the builder's own policy").not.toThrow();
    for (const host of ["github.com", "evil.example.test", "ai-gateway.vercel.sh"]) expect(launch([{ ...model, host }, app]), host).toThrow(/one model rule/);
    expect(launch([model, model, app]), "a second model rule").toThrow(/exactly one model rule and one app rule/);
    expect(launch([model, { ...model, host: "evil.example.test" }, app])).toThrow(/one model rule/);
    for (const authHeader of ["x-api-key", "Cookie", undefined]) expect(launch([{ ...model, authHeader }, app]), String(authHeader)).toThrow(/one model rule/);
  });

  it("launches only with exactly one model rule and one app rule, and re-attaches with none", () => {
    const verify: SandboxVerifySpec = { method: SANDBOX_VERIFY_METHOD, baseUrl: `https://${HOST}` };
    const check = (rules: NetworkPolicyRule[], reattaching?: boolean) => () => assertSandboxVerifyLaunch({ role: DEPLOY_VERIFIER_ROLE, verify, networkPolicy: rules }, false, reattaching);
    const [model, app] = policy() as [NetworkPolicyRule, NetworkPolicyRule];
    for (const rules of [[], [model], [app], [model, app, app]]) expect(check(rules), `${rules.length} rules`).toThrow(/exactly one model rule and one app rule/);
    expect(check([], true)).not.toThrow();
    // A re-attach that carries rules is held to the same ones.
    expect(check([model], true)).toThrow(/exactly one/);
    expect(check([{ ...model, host: "github.com" }, app], true)).toThrow(/one model rule/);
  });

  it("is refused at launch a policy that holds anything but the model and the app under test", () => {
    const verify: SandboxVerifySpec = { method: SANDBOX_VERIFY_METHOD, baseUrl: `https://${HOST}` };
    const launch = (rules: NetworkPolicyRule[]) => () => assertSandboxVerifyLaunch({ role: DEPLOY_VERIFIER_ROLE, verify, networkPolicy: rules }, false);
    expect(launch(policy())).not.toThrow();
    expect(launch(networkPolicy("executor", "team", { provider: "anthropic", githubForwardHost: "gh-proxy.fulcrumaxe.app" }))).toThrow(/model and the app/);
    expect(launch(networkPolicy("executor", "team", { provider: "anthropic" }, "install"))).toThrow(/model and the app/);
    expect(launch([...policy(), { host: "other.example.test", purpose: "customer_domain" }])).toThrow(/model and the app/);
    expect(launch(buildVerifyFirewallPolicy(OPERATOR, input({ baseUrl: "https://other.example.test", ownHosts: new Set(["other.example.test"]) })))).toThrow(/model and the app/);
    expect(() => assertSandboxVerifyLaunch({ role: "executor", networkPolicy: policy() }, false)).toThrow(/only a sandbox verification/);
    for (const purpose of ["github_download", "customer_domain"] as const) {
      expect(launch([...policy(), { host: "files.example.test", purpose }]), purpose).toThrow(/model and the app/);
      // Under the app's own host name too.
      expect(launch([policy()[0]!, { host: HOST, purpose }]), purpose).toThrow(/model and the app/);
    }
    for (const baseUrl of [`https://${HOST}:8443`, `https://other.example.test`]) {
      expect(() => assertSandboxVerifyLaunch({ role: DEPLOY_VERIFIER_ROLE, verify: { ...verify, baseUrl }, networkPolicy: policy() }, false), baseUrl).toThrow(/model and the app/);
    }
    expect(() => assertSandboxVerifyLaunch({ role: DEPLOY_VERIFIER_ROLE, verify: { ...verify, baseUrl: `https://${HOST}:443/` }, networkPolicy: policy() }, false)).toThrow(/bare https origin/);
  });
});

/** The provider's documented reading of a domain's rules: the first whose `match` holds; a rule without one claims everything. */
type Matcher = { key: { regex: string } };
type Rule = {
  match?: { method?: string[]; path?: { regex: string }; headers?: Matcher[]; queryString?: Matcher[] };
  transform?: Array<{ headers: Record<string, string> }>;
  response?: { statusCode: number };
};
const re = (source: string): RegExp => (source.startsWith("(?i)") ? new RegExp(source.slice(4), "i") : new RegExp(source));
const has = (matchers: Matcher[] | undefined, keys: string[]): boolean => (matchers ?? []).every((m) => keys.some((k) => re(m.key.regex).test(k)));

/** `target` is a path with its query. `decode` is whether the firewall decodes query names before it matches: the types do not say. */
function firewall(method: string, target: string, headers: string[] = [], decode = false): "signed" | number {
  const rules = (sdkNetworkPolicy(policy()) as { allow: Record<string, Rule[]> }).allow[HOST]!;
  const cut = target.indexOf("?");
  const path = cut === -1 ? target : target.slice(0, cut);
  const names = cut === -1 ? [] : target.slice(cut + 1).split("&").map((pair) => pair.split("=")[0]!);
  const query = decode ? names.map((n) => decodeURIComponent(n)) : names;
  const hit = rules.find(
    ({ match }) =>
      !match ||
      ((match.method === undefined || match.method.includes(method)) &&
        (match.path === undefined || re(match.path.regex).test(path)) &&
        has(match.headers, headers) &&
        has(match.queryString, query)),
  )!;
  return hit.transform ? "signed" : hit.response!.statusCode;
}

describe("the provider policy", () => {
  it("adds the headers and Host to the listed requests, and ends in a 403 for everything else", () => {
    const { allow } = sdkNetworkPolicy(policy()) as { allow: Record<string, Rule[]> };
    expect(Object.keys(allow)).toEqual(["api.anthropic.com", HOST]);
    const rules = allow[HOST]!;
    expect(rules.at(-1)).toEqual({ response: { statusCode: 403 } });
    expect(rules.slice(0, -1).every((r) => r.match !== undefined)).toBe(true);
    // The three refusals come before anything that signs.
    expect(rules.slice(0, 3).map((r) => [Object.keys(r.match!), r.response])).toEqual([[["headers"], { statusCode: 403 }], [["queryString"], { statusCode: 403 }], [["queryString"], { statusCode: 403 }]]);
    for (const r of rules) if (r.transform) expect(r.transform).toEqual([{ headers: { ...policy()[1]!.secretHeaders, host: HOST } }]);
  });

  it.each([
    ["GET", "/"], ["GET", "/api/v1/runs"], ["GET", "/api/v1/runs/9b1c2d3e-0000-4000-8000-000000000001"], ["GET", "/api/v1/runs/abc/events"],
    ["GET", "/api/v1/runs/export"], ["GET", "/api/openapi.json"], ["POST", "/api/preferences"], ["GET", "/s/0a1b/core/boot.js"], ["GET", "/_next/static/chunks/main-1.js"],
    ["GET", "/?tab=runs&_rsc=1a2b"], ["GET", "/api/v1/runs?cursor=a%3Db&limit=20"], ["GET", "/_next/static/chunks/app/(sitekit)/site-kit/page-1a.js"],
  ])("signs %s %s", (method, path) => expect(firewall(method, path)).toBe("signed"));

  it("signs a request with the headers a browser and the app router send", () => {
    expect(firewall("GET", "/api/v1/runs", ["accept", "cookie", "user-agent", "rsc", "next-router-prefetch", "x-nextjs-data"])).toBe("signed");
  });

  it.each([
    "x-vercel-set-bypass-cookie", "X-Vercel-Set-Bypass-Cookie", "x-vercel-protection-bypass", "X-VERCEL-PROTECTION-BYPASS", "x-vercel-trusted-oidc-idp-token",
    "x-matched-path", "X-Matched-Path", "x-now-route-matches", "x-invoke-path", "x-middleware-subrequest", "x-next-resume-state-length", "next-resume",
  ])("answers 403 to the header %s, on every path", (name) => {
    for (const path of ["/", "/api/v1/runs", "/s/0a1b/core/boot.js"]) expect(firewall("GET", path, ["accept", name]), path).toBe(403);
    expect(firewall("POST", "/api/preferences", [name])).toBe(403);
  });

  it.each([
    "x-vercel-set-bypass-cookie=true", "x-vercel-set-bypass-cookie=samesitenone", "x-vercel-set-bypass-cookie", "a=1&X-Vercel-Set-Bypass-Cookie=true",
    "x-vercel-protection-bypass=abc", "X-VERCEL-PROTECTION-BYPASS=abc", "_vercel_share=abc", "_vercel_jwt=abc", "nxtPid=secret", "nxtIid=1", "__nextDataReq=1",
    "x%2Dvercel%2Dset%2Dbypass%2Dcookie=true", "%78-vercel-set-bypass-cookie=true", "x-vercel-set-bypass-cooki%65=true", "%5Fvercel_share=abc",
  ])("answers 403 to the query %s, whether or not the firewall decodes names", (query) => {
    for (const decode of [false, true]) for (const path of ["/", "/api/v1/runs"]) expect(firewall("GET", `${path}?${query}`, [], decode), path).toBe(403);
  });

  it.each([
    ["a route not listed", "GET", "/api/v1/members"],
    ["a refused route", "GET", "/api/v1/tokens"],
    ["a refused fixed route under an open [id]", "GET", "/api/v1/runs/secret"],
    ["another method", "POST", "/api/v1/runs/abc"],
    ["a write beside an open read", "POST", "/api/v1/runs"],
    ["DELETE", "DELETE", "/api/v1/runs/abc"],
    ["HEAD", "HEAD", "/api/v1/runs"],
    ["a trailing slash", "GET", "/api/v1/runs/"],
    ["a trailing slash on a refused route", "GET", "/api/v1/tokens/"],
    ["a doubled slash", "GET", "/api/v1//tokens"],
    ["a leading doubled slash", "GET", "//api/v1/runs"],
    ["a dot segment", "GET", "/api/v1/runs/../tokens"],
    ["a single dot segment", "GET", "/api/v1/runs/./events"],
    ["an encoded dot segment", "GET", "/api/v1/runs/%2e%2e/events"],
    ["an encoded slash", "GET", "/api/v1/runs/abc%2F..%2Ftokens"],
    ["an encoded letter of a refused route", "GET", "/api/v1/%74okens"],
    ["an encoded refused sibling", "GET", "/api/v1/runs/%73ecret"],
    ["upper case", "GET", "/API/v1/runs"],
    ["an upper case refused route", "GET", "/api/v1/TOKENS"],
    ["a dot taken as any character", "GET", "/api/openapiXjson"],
    ["a path parameter", "GET", "/api/v1/runs;x=1"],
    ["an .rsc form of a refused fixed route", "GET", "/api/v1/runs/secret.rsc"],
    ["a prefetch form of it", "GET", "/api/v1/runs/secret.prefetch.rsc"],
    ["a segment form of it", "GET", "/api/v1/runs/secret.segments/_tree.segment.rsc"],
    ["a .json form of it", "GET", "/api/v1/runs/secret.json"],
    ["an .rsc form of an open fixed route", "GET", "/api/v1/runs/export.rsc"],
    ["a data path", "GET", "/_next/data/build1/api/v1/runs/secret.json"],
    ["a dotted id", "GET", "/api/v1/runs/a.b"],
    ["a static prefix used to climb out", "GET", "/s/../api/v1/tokens"],
    ["a write to a static file", "POST", "/s/0a1b/core/boot.js"],
  ])("answers 403 to %s: %s %s", (_name, method, path) => expect(firewall(method, path)).toBe(403));

  it("refuses a route list that is empty, names another open method, or holds a path it cannot write as a matcher", () => {
    for (const routes of [[], [route("GET /x", false)], [route("TRACE /api/x")], [route("GET /api/(x|y)")], [route("GET api/x")]]) {
      expect(() => buildVerifyFirewallPolicy(OPERATOR, { ...input(), routes })).toThrow(/refused: routes/);
    }
    expect(() => sdkNetworkPolicy([{ host: HOST, purpose: "verify_target" }])).toThrow(/incomplete/);
  });

  it("reaches the provider at create with the rules above, and a create that fails does not repeat a value", async () => {
    let sent: unknown;
    const create = vi.fn(async (params: { networkPolicy: unknown }) => {
      sent = params.networkPolicy;
      throw new Error(JSON.stringify(params));
    });
    const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk: { create, get: create } as unknown as VercelSandboxSdk });
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const failed = await port
      .createSandbox({ sandboxName: "rn-1-deploy-verifier-run-1", retention: { persistent: false } as never, timeoutMs: 7_200_000, networkPolicy: policy() })
      .then(() => "created", (err: unknown) => `${String(err)} ${(err as Error).stack} ${inspect(err, { depth: 5 })}`);
    expect(sent).toEqual(sdkNetworkPolicy(policy()));
    expect(failed).not.toBe("created");
    clean(failed);
    for (const spy of spies) for (const call of spy.mock.calls) clean(inspect(call));
  });

  // Written out in full: these bytes are what the provider got before this change.
  it("is byte for byte what it was for every other role", () => {
    const keyed = (rules: NetworkPolicyRule[]): NetworkPolicyRule[] => {
      Object.defineProperty(rules[0]!, "authValue", { value: "KEY", enumerable: false });
      return rules;
    };
    for (const role of ["executor", "code-reviewer", "project-manager", "security-reviewer"]) {
      const run = keyed(networkPolicy(role, "team", { provider: "anthropic", githubForwardHost: "gh-proxy.fulcrumaxe.app" }));
      expect(JSON.stringify(run)).toBe('[{"host":"api.anthropic.com","purpose":"model","authHeader":"x-api-key"},{"host":"gh-proxy.fulcrumaxe.app","purpose":"github_proxy"}]');
      expect(JSON.stringify(sdkNetworkPolicy(run))).toBe(
        '{"allow":{"api.anthropic.com":[{"transform":[{"headers":{"x-api-key":"KEY"}}]}],"github.com":[{"forwardURL":"https://gh-proxy.fulcrumaxe.app/api/gh-proxy"}],"api.github.com":[{"forwardURL":"https://gh-proxy.fulcrumaxe.app/api/gh-proxy"}]}}',
      );
      const install = keyed(networkPolicy(role, "team", { provider: "ai_gateway" }, "install"));
      expect(JSON.stringify(sdkNetworkPolicy(install))).toBe(
        '{"allow":{"ai-gateway.vercel.sh":[{"transform":[{"headers":{"Authorization":"KEY"}}]}],"registry.npmjs.org":[{"match":{"method":["GET","HEAD"]},"transform":[{"headers":{"host":"registry.npmjs.org"}}]},{"response":{"statusCode":403}}]}}',
      );
    }
  });
});
