import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildVerifyFirewallPolicy, sdkNetworkPolicy } from "@fx/runner";
import { ROUTES } from "@fx/api/src/routes/index.js";
import { VERIFY_ROUTE_FILE_CLASSES, verifyClassOfOperation, type VerifyClass } from "@fx/api/src/verifyClasses.js";
import { VERIFY_SHELL_ALIASES, VERIFY_SHELL_WITHHELD, verifyFirewallRoutes } from "@fx/api/src/verifyFirewallRoutes.js";

/** D#6 P2: the firewall built from the verify classes, asked about every route the app has. */
const HOST = "staging.example.test";
const ID = "9b1c2d3e-0000-4000-8000-000000000001";
const TOKEN = `${Buffer.from(JSON.stringify({ alg: "HS256", kid: "fx-verify-v1" })).toString("base64url")}.YQ.Yg`;

type Rule = { match?: { method?: string[]; path?: { regex: string } }; transform?: unknown[]; response?: { statusCode: number } };
function firewall(routes = verifyFirewallRoutes()) {
  const policy = buildVerifyFirewallPolicy(`sk-ant-oat01-${"a".repeat(40)}`, {
    product: "team",
    target: { baseUrl: `https://${HOST}`, deployKind: "staging", ownHosts: new Set([HOST]) },
    routes,
    sessionToken: TOKEN,
  });
  const rules = (sdkNetworkPolicy(policy) as { allow: Record<string, Rule[]> }).allow[HOST]!;
  // These requests carry no query and no unusual header, so the rules that match on those (runner's verifyFirewall.test.ts) never claim them.
  const signed = (method: string, path: string): boolean =>
    rules.find((r) => !r.match || (r.match.method?.includes(method) === true && new RegExp(r.match.path!.regex).test(path)))!.transform !== undefined;
  return { rules, signed };
}

const concrete = (path: string): string => path.replace(/\[\[?\.\.\.\w+\]\]?/g, "a/b").replace(/\[\w+\]|\{\w+\}/g, ID);
const open = (cls: VerifyClass): boolean => cls === "allow_read" || cls === "allow_unsaved";
const shape = (path: string): string => path.replace(/\{\w+\}|\[[^/]+\]/g, "[]");
const fileShapes = new Set([...VERIFY_ROUTE_FILE_CLASSES.keys()].map((k) => shape(k.split(" ")[1]!)));

describe("the firewall and the verify classes", () => {
  const { rules, signed } = firewall();

  it("signs exactly the open /api/v1 operations", () => {
    const registry = ROUTES.filter((r) => !fileShapes.has(shape(r.path)));
    expect(registry.length).toBeGreaterThan(250);
    const wrong = registry.filter((r) => signed(r.method, concrete(r.path)) !== open(verifyClassOfOperation(r)));
    expect(wrong.map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it("signs exactly the open route files, a catch-all never", () => {
    const wrong = [...VERIFY_ROUTE_FILE_CLASSES].filter(([key, cls]) => {
      const [method, path] = key.split(" ") as [string, string];
      return signed(method, concrete(path)) !== (open(cls) && !path.includes("..."));
    });
    expect(wrong.map(([key]) => key)).toEqual([]);
  });

  it("signs no method but GET and POST, and the only POSTs are the three reports and the preferences call", () => {
    expect([...new Set(rules.flatMap((r) => r.match?.method ?? []))].sort()).toEqual(["GET", "POST"]);
    const posts = verifyFirewallRoutes().filter((r) => r.open && r.method === "POST").map((r) => r.path);
    expect(posts.sort()).toEqual(["/api/csp-report", "/api/preferences", "/api/rum", "/api/shell/session"]);
  });

  // Both use the account's stored cloud key and share a shape with the open `machine-servers/[id]`; Next serves `x.rsc` from the `x` route.
  it("signs no suffixed form of a refused route under an open [id]", () => {
    const { signed } = firewall();
    expect(signed("GET", "/api/v1/machine-servers/8d6f0e1a")).toBe(true);
    for (const name of ["catalog", "quote"]) {
      for (const suffix of ["", ".rsc", ".prefetch.rsc", ".segments/_tree.segment.rsc", ".json"]) {
        expect(signed("GET", `/api/v1/machine-servers/${name}${suffix}`), `${name}${suffix}`).toBe(false);
      }
    }
  });

  it("refuses a new operation or route that has no class, also one an open [id] pattern matches", () => {
    const added = [
      { operationId: "newExport", method: "GET", path: "/api/v1/work-items/new-export" },
      { operationId: "newThing", method: "GET", path: "/api/v1/new-thing" },
    ];
    const with_ = firewall(verifyFirewallRoutes([...ROUTES, ...added]));
    expect(signed("GET", "/api/v1/work-items/new-export")).toBe(true); // before it exists, it is an item id
    for (const route of added) expect(with_.signed(route.method, route.path), route.path).toBe(false);
    expect(with_.signed("GET", `/api/v1/work-items/${ID}`)).toBe(true);
    expect(signed("GET", "/api/new-route")).toBe(false);
  });

  it("knows the shell paths the middleware rewrites", () => {
    const source = readFileSync(new URL("../../../apps/web/lib/shell/shell-paths.ts", import.meta.url), "utf8");
    const rewritten = [...source.matchAll(/^ {2}"(\/api\/[^"]+)":/gm)].map((m) => m[1]);
    expect([...VERIFY_SHELL_ALIASES, VERIFY_SHELL_WITHHELD]).toEqual(rewritten);
    for (const path of VERIFY_SHELL_ALIASES) expect(signed("GET", path), path).toBe(true);
    expect(signed("GET", VERIFY_SHELL_WITHHELD)).toBe(false);
  });

  it("stays small: one matcher per method and step", () => {
    // Three refusals by header and query name, five steps over method and path, the closing 403.
    expect(rules.length).toBeLessThanOrEqual(9);
    const sizes = rules.map((r) => r.match?.path?.regex.length ?? 0);
    expect(Math.max(...sizes)).toBeLessThan(16_000);
    console.log(`verify firewall: ${rules.length} rules, matcher lengths ${sizes.join(",")}`);
  });
});
