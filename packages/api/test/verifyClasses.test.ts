import { VERIFY_TARGET_CHECKS } from "../src/verifyTargets.js";
import { verifyFirewallRoutes } from "../src/verifyFirewallRoutes.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../src/routes/index.js";
import { PERSON_STEP_SENTENCES } from "../../core/src/verify/saves.js";
import { listSourcePaths } from "../../test-guard/src/sourceFiles.js";
import { VERIFY_OPERATION_CLASSES, VERIFY_PLAN_LIST_PATH, VERIFY_ROUTE_FILE_CLASSES, isWithheldBillingRead, verifyAllowsRequest, verifyClassOfOperation, verifyClassOfRouteFile, verifySavesOn, type VerifyClass } from "../src/verifyClasses.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const webDir = join(repoRoot, "apps/web");
const appDir = join(webDir, "app");
const CATCH_ALL = "/api/v1/[...path]";

/** Git's file list, not the disk: a local web build writes route files under `app/.well-known/workflow`, which git ignores. */
const sources = (top: string): string[] => listSourcePaths(repoRoot, [top]).filter((f) => /\.(tsx?|jsx?|mjs)$/.test(f));

/** The path Next serves a file under `app/` at: its folders, without route groups. */
const servedAt = (file: string): string => file.slice(appDir.length).replace(/\/[^/]+$/, "").replace(/\/\([^/]+\)/g, "") || "/";

/** The HTTP methods a route module exports. A star re-export is reported as "*", which no list entry can satisfy. */
function exportedMethods(source: string): string[] {
  const names: string[] = [];
  const binding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.push(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) binding(element.name);
  };
  for (const node of ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true).statements) {
    const exported = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isFunctionDeclaration(node) && node.name) names.push(node.name.text);
    if (exported && ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) binding(declaration.name);
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) names.push(...node.exportClause.elements.map((e) => e.name.text));
      else names.push("*");
    }
  }
  return names.filter((n) => /^(\*|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(n));
}

const appFiles = sources("apps/web/app");
const routeFiles = appFiles
  .filter((f) => /\/route\.(tsx?|jsx?|mjs)$/.test(f))
  .map((f) => ({ path: servedAt(f), methods: exportedMethods(readFileSync(f, "utf8")) }));
/** Pages, and the files Next serves as one (a sitemap, an icon). Each is a GET. */
const pagePaths = appFiles.filter((f) => /\/(page|default|sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\.(tsx?|jsx?|mjs)$/.test(f)).map(servedAt);
const fileKeys = [...routeFiles.filter((r) => r.path !== CATCH_ALL).flatMap((r) => r.methods.map((m) => `${m} ${r.path}`)), ...pagePaths.map((p) => `GET ${p}`)];
const registryIds = ROUTES.map((r) => r.operationId);
const registryPaths = ROUTES.map((r) => `${r.method} ${r.path.replace(/\{(\w+)\}/g, "[$1]")}`);
const classOf = (operationId: string): VerifyClass => verifyClassOfOperation(ROUTES.find((r) => r.operationId === operationId)!);

describe("verify classes: every route has one", () => {
  it("every /api/v1 operation in the registry is listed", () => {
    expect(registryIds.length).toBeGreaterThan(300);
    expect(registryIds.filter((id, i) => !VERIFY_OPERATION_CLASSES.has(id) && !VERIFY_OPERATION_CLASSES.has(registryPaths[i]!))).toEqual([]);
  });

  it("every method of every route file under apps/web/app, and every page, is listed", () => {
    expect(fileKeys.length).toBeGreaterThan(200);
    expect(pagePaths).toContain("/link");
    expect(routeFiles.filter((r) => r.methods.length === 0)).toEqual([]);
    expect(fileKeys.filter((key) => !VERIFY_ROUTE_FILE_CLASSES.has(key))).toEqual([]);
  });

  it("no entry names an operation or a route method that does not exist", () => {
    expect([...VERIFY_OPERATION_CLASSES.keys()].filter((key) => !registryIds.includes(key) && !registryPaths.includes(key))).toEqual([]);
    expect([...VERIFY_ROUTE_FILE_CLASSES.keys()].filter((key) => !fileKeys.includes(key))).toEqual([]);
  });

  it("there is no way into the app that the two lists do not see: no server actions and no pages/api", () => {
    expect(existsSync(join(webDir, "pages"))).toBe(false);
    // Anywhere in a file, so an action written inside a function is seen too.
    const actions = [...sources("apps/web"), ...sources("packages")].filter((f) => !/\.test\.|\/test\//.test(f) && /["']use server["']/.test(readFileSync(f, "utf8")));
    expect(actions).toEqual([]);
  });

  it("sees every way a route module can export a method", () => {
    const source = 'export async function GET() {} export const POST = h; export const { PUT, PATCH } = h; export { x as DELETE } from "./h"; export * from "./more"; export const maxDuration = 1;';
    expect(exportedMethods(source)).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE", "*"]);
  });

  it("an unlisted operation or route is refused, including names on the object prototype", () => {
    for (const operationId of ["noSuchOperation", "toString", "__proto__", ""]) expect(verifyClassOfOperation({ operationId, method: "GET", path: "/api/v1/no-such" }), operationId).toBe("refuse");
    expect(verifyClassOfRouteFile("GET", "/api/no-such-route")).toBe("refuse");
    expect(verifyClassOfRouteFile("POST", "/api/health")).toBe("refuse");
    expect(verifyClassOfRouteFile("GET", CATCH_ALL)).toBe("refuse");
  });

  it("the generated workflow endpoints are refused and none is ever listed", () => {
    for (const path of ["/.well-known/workflow/v1/flow", "/.well-known/workflow/v1/step", "/.well-known/workflow/v1/webhook/[token]"]) {
      for (const method of ["GET", "POST"]) expect(verifyClassOfRouteFile(method, path), path).toBe("refuse");
    }
    expect([...VERIFY_ROUTE_FILE_CLASSES.keys()].filter((key) => key.includes("/.well-known/workflow"))).toEqual([]);
  });

  it("a route is listed once: by id or by path, never both, whatever the two classes say", () => {
    for (const route of ROUTES) expect(() => verifyClassOfOperation(route), route.operationId).not.toThrow();
    const account = ROUTES.find((r) => r.operationId === "getAccount")!;
    for (const second of ["refuse", "allow_read"] as const) {
      const both = new Map<string, VerifyClass>([["getAccount", "allow_read"], ["GET /api/v1/account", second]]);
      expect(() => verifyClassOfOperation(account, both), second).toThrow(/by id and by path/);
    }
    expect(verifyClassOfOperation(account, new Map([["GET /api/v1/account", "allow_read"]]))).toBe("allow_read");
  });

  it("every response the middleware writes itself is one of these; a new one is looked at before it is added", () => {
    const middleware = readFileSync(join(webDir, "middleware.ts"), "utf8");
    expect(/const STEPS: MiddlewareStep\[\] = \[([^\]]*)\]/.exec(middleware)?.[1]).toBe("profileStep, verifyStep, csrfStep, usercontentHostStep, renderPathCaseStep, hostBrandStep, sessionStep, shellSessionRewriteStep");
    const writes = [...sources("apps/web/middleware.ts"), ...sources("apps/web/lib/shell"), ...sources("apps/web/lib/usercontent/step.ts"), ...sources("packages/partners/src/host")]
      .filter((f) => !/\.test\.|\/test\//.test(f) && /middleware\.ts$|csrf\.ts$|shell-paths\.ts$|step\.ts$|partners\/src\/host/.test(f))
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/^(?!\s*(?:\*|\/\/)).*?\b(new (?:Next)?Response|(?:Next)?Response\.(?:json|redirect|rewrite|next))\b/gm)].map((m) => `${f.slice(repoRoot.length + 1)}: ${m[1]}`));
    expect(writes.sort()).toEqual(MIDDLEWARE_WRITES);
  });
});

const MIDDLEWARE_WRITES = [
  "apps/web/lib/shell/csrf.ts: NextResponse.json",
  // D#6, machines-only deployment: a refusal (404) or a skipped cron (200). Neither reads or writes anything, and a path it lets through still meets verifyStep.
  "apps/web/lib/shell/profile-step.ts: NextResponse.json",
  "apps/web/lib/shell/profile-step.ts: NextResponse.json",
  "apps/web/lib/shell/shell-paths.ts: NextResponse.rewrite",
  "apps/web/lib/shell/verify-step.ts: NextResponse.rewrite",
  "apps/web/lib/usercontent/step.ts: NextResponse.rewrite",
  "apps/web/middleware.ts: NextResponse.next",
  "apps/web/middleware.ts: new NextResponse",
];

/**
 * The always-refused group, named a second time on purpose: moving one of these to an allowed class takes an edit here as well
 * as in the list, and that edit is a change to what the owner approved.
 */
const ALWAYS_REFUSED_OPERATIONS = [
  // approve, reject, answer, start, stop, retry, reopen, close, queue, verify again
  "approveWorkItem reapproveWorkItem approveSubItem approveProposal approveProposalBatch rejectProposal restoreProposal withdrawProposalApproval",
  "requestChangesWorkItem respecWorkItem cancelWorkItem cancelRun retryRun retryPushWorkItem queueAgainWorkItem removeFromQueueWorkItem",
  "verifyAgainWorkItem answerDecisionAsk answerEngineDecision issueEngineCommand haltEngineRepo clearEngineRepoHalt requestPreview requestRunHandoff",
  // budgets, limits, envelopes, concurrency, billing
  "updateBudgets putRunLimits putEnvelope putAutostartEnvelope putEnvelopeMargin putAccountBuildConcurrency putRepoBuildConcurrency putRunnerConcurrency",
  "createPortalSession createCheckoutSession setEngineQuantity createSiteSetupCheckout createSiteSyncCheckout cancelSiteSync",
  // model, Vercel, GitHub and machine credentials; tokens, webhooks, assistant links
  "putModelConnection deleteModelConnection connectVercel rotateVercelConnection disconnectVercel startVercelSignIn connectHetznerCredential",
  "connectScalewayCredential addHetznerSshKey setRepoGithubIdentity createToken deleteToken revokeMyTokens createWebhookEndpoint",
  "rotateWebhookEndpointSecret mintAssistantToken startAssistantLink approveAssistantLink approveRunnerDeviceCode connectEngineBridge",
  // merging, publishing, deploying, servers, dials and settings, apps, deleting, account
  "mergeRepoTwinPr openPrWorkItem approveSiteVersion createHetznerServer deleteHetznerServer setDecisionDial applyDecisionPreset patchRepoSettings",
  "patchRole putRepoVerifySettings setEngineSettings installApp uninstallApp callAppBridge approveAppVersion deleteEngineData disconnectAllAccount",
  "requestAccountDeletion updateAccountSettings generateWallpaper sendAssistantMessage",
  // reads of secrets, connections and audit trails
  "listTokens getModelConnection getVercelConnection getVercelConnectionDetails getHetznerCredential getScalewayCredential listHetznerSshKeys",
  "listWebhookEndpoints getWebhookEndpoint listWebhookDeliveries getInstallUrl listPairingCandidates listAuditLog listAppAudit listAppBridgeCalls",
  "exportMemory exportRunEvents exportAccountData",
  // billing and spend figures, money limits and subscription state, as reads
  "getAccount getMachineSpend getEngineBilling getUsage getBudgets getSiteBilling getAutostartEnvelope getEnvelopeMargin getRunLimits estimateProposals getEngineUsage getStats",
  // reads that do something: they open a stored key, or change saved rows
  "getHetznerCatalog quoteHetznerServer getRepoTwinCreate",
].flatMap((line) => line.split(" "));

const ALWAYS_REFUSED_ROUTES = [
  "POST /api/runners/runs/[id]/approve", "POST /api/v1/engine/repos/[id]/update/merge", "POST /api/v1/setups/[id]/install/merge",
  "POST /api/v1/engine/repos/[id]/start", "POST /api/v1/apps/[id]/backend/start", "GET /api/v1/apps/[id]/backend/secrets", "POST /api/v1/apps/[id]/backend/secrets",
  "GET /api/runners/[id]/claude-login", "GET /api/runners/[id]/gh-login", "GET /api/runners/provisioning-tokens", "POST /api/runners/registration-codes",
  "GET /api/v1/engine/repos/[id]/update/merge", "GET /link",
  "POST /api/auth/signout", "GET /api/auth/github/callback", "GET /api/github/install/[kind]/callback", "GET /api/vercel-connection/callback", "POST /api/shell/app-ticket",
];

/** Open whatever the deployment. The `reversible` writes are open only where saves are on, and are named in their own test. */
const open = (cls: string): boolean => cls === "allow_read" || cls === "allow_unsaved";

/**
 * The exact set of reads the session may make, named a second time: allowing anything more takes an edit here too, after its
 * handler has been followed to every statement and outside call it makes (a read may do nothing).
 */
const ALLOWED_READ_OPERATIONS = [
  "exportRuns getAccountBuildConcurrency getAccountBuildConcurrencyHistory getActionAccountRules getActionRepoRules getAppModelLimits getAskSettings",
  "getDecisionSettings getDiscoverySetting getDiscussion getEngineBridgeConnect getEngineNotificationPreferences getEngineRepo getEngineRepoPlan",
  "getEngineSettings getEngineStats getFollowUpSetting getHetznerServer getInterviewPrd getInterviewQuestion getInterviewSession getInterviewSettings",
  "getLatestPlanImport getMemoryHistory getMemoryPendingCounts getMemoryQueue getMemorySyncStatus getOnboarding getOnboardingPreview getPlanWritebackSetting getProposal getRepo",
  "getRepoBuildConcurrency getRepoBuildConcurrencyHistory getRepoContextSettings getRepoGithubIdentity getRepoPairing getRepoPlan getRepoSettings getRepoTwin getRepoTwinPaths",
  "getRepoVerifySettings getRun getRunAction getRunContext getRunInsight getRunnerConcurrency getSetupRequest getSitePreview getSitePreviewRender",
  "getSiteVersionReview getWallpaperImage getWorkItem getWorkItemActivity getWorkItemContextBudget getWorkItemTimeline getWorkItemVerifyAttempt listAccountNotices listApps",
  "listComments listContextRules listCorrections listDecisionAsks listDiscussions listEngineAgents listEngineAsks listEngineCommands listEngineGates listEngineLanes listEngineLog",
  "listEngineRepos listEngineTimeline listEvents listHetznerServers listInterviewManifests listInterviewSessions listMachineLicences listMemory listMemoryRuns listMergeReady listProposals listRepoTwinIssues",
  "listRepos listRoles listRunEvents listRuns listSetupRequests listSiteVersions listSites listStalledItems listVerifySignInNeeds listWallpapers listWorkItemFollowUps listWorkItemReceipts",
  "listWorkItems",
].flatMap((line) => line.split(" "));

const ALLOWED_READ_ROUTES = [
  "GET /", "GET /.well-known/jwks.json", "GET /api/branding", "GET /api/branding/partner", "GET /api/health", "GET /api/machines", "GET /api/mode", "GET /api/runners",
  "GET /api/runners/approvals", "GET /api/runners/repos/[id]/execution-mode", "GET /api/runners/repos/[id]/plan-approval-dial", "GET /api/runners/repos/[id]/sandbox-allowances",
  "GET /api/runners/repos/picker", "GET /api/shell/session", "GET /api/system/mode", "GET /api/v1/apps/[id]/backend", "GET /api/v1/apps/[id]/backend/machines",
  "GET /api/v1/engine/repos/[id]/layout", "GET /api/v1/engine/repos/[id]/update/auto", "GET /api/v1/events", "GET /api/v1/openapi.json", "GET /api/v1/runs/[id]/events",
  "GET /api/v1/runs/export", "GET /api/v1/setups/[id]/draft", "GET /api/v1/setups/[id]/install/summary", "GET /api/v1/setups/[id]/layout", "GET /install.sh", "GET /privacy",
  "GET /publisher-terms", "GET /site-kit", "GET /terms", "GET /usercontent/[[...path]]",
];

describe("verify classes: what stays refused", () => {
  it("the allowed reads are exactly these", () => {
    const check = "Before allowing a read, follow its handler to every SQL statement and outside call. It must not write, start work, or open a stored credential. If it does, class it refuse_read.";
    const allowed = ROUTES.filter((r) => open(verifyClassOfOperation(r))).map((r) => r.operationId);
    expect(allowed.sort(), check).toEqual([...ALLOWED_READ_OPERATIONS].sort());
    const reads = fileKeys.filter((k) => k.startsWith("GET ") && open(VERIFY_ROUTE_FILE_CLASSES.get(k)!));
    expect(reads.sort(), check).toEqual([...ALLOWED_READ_ROUTES].sort());
  });

  it("the always-refused group", () => {
    for (const id of ALWAYS_REFUSED_OPERATIONS) {
      expect(registryIds, id).toContain(id);
      expect(open(classOf(id)), id).toBe(false);
    }
    for (const key of ALWAYS_REFUSED_ROUTES) {
      expect(fileKeys, key).toContain(key);
      const [method, path] = key.split(" ") as [string, string];
      expect(open(verifyClassOfRouteFile(method, path)), key).toBe(false);
    }
  });

  // A new write route is refused. It is added here only on purpose, with its target check and the reason beside it in the list.
  it("the writes a check may make are exactly these, and each has a target check", () => {
    const reversible = ROUTES.filter((r) => r.method !== "GET" && verifyClassOfOperation(r) !== "refuse");
    expect(reversible.map((r) => `${verifyClassOfOperation(r)} ${r.operationId}`).sort()).toEqual(
      ["answerInterviewQuestion", "closeWorkItem", "createDiscussion", "deleteComment", "deleteContextRule", "deleteWallpaper", "dismissAccountNotice", "editComment", "postComment", "putContextRule", "putOnboardingTrack", "reopenWorkItem", "reviseDiscussion", "setInterviewSettings", "setWorkItemPriority", "startInterviewSession"].map((o) => `reversible ${o}`),
    );
    expect([...VERIFY_TARGET_CHECKS.keys()].sort()).toEqual(reversible.map((r) => r.operationId).sort());
    expect([...VERIFY_ROUTE_FILE_CLASSES.values()]).not.toContain("reversible");
  });

  it("they are open only on staging with the setting on, and never on production", () => {
    const on = { FX_DEPLOY_KIND: "staging", FX_DEPLOY_ENV: "staging", FX_VERIFY_SAVES: "1" };
    expect(verifySavesOn(on)).toBe(true);
    for (const off of [{}, { ...on, FX_VERIFY_SAVES: undefined }, { ...on, FX_VERIFY_SAVES: "true" }, { ...on, FX_DEPLOY_KIND: "production" }, { ...on, FX_DEPLOY_ENV: "production" }, { FX_VERIFY_SAVES: "1" }]) expect(verifySavesOn(off), JSON.stringify(off)).toBe(false);
    const route = ROUTES.find((r) => r.operationId === "closeWorkItem")!;
    const firewall = () => verifyFirewallRoutes().filter((r) => r.open && r.method !== "GET").map((r) => `${r.method} ${r.path}`);
    const before = { ...process.env };
    try {
      for (const k of Object.keys(on)) delete process.env[k];
      expect(verifyAllowsRequest("POST", route)).toBe(false);
      expect(firewall()).not.toContain("POST /api/v1/work-items/[id]/close");
      Object.assign(process.env, on);
      expect(verifyAllowsRequest("POST", route)).toBe(true);
      expect(verifyAllowsRequest("HEAD", route)).toBe(false);
      expect(firewall()).toContain("POST /api/v1/work-items/[id]/close");
      expect(firewall()).not.toContain("POST /api/v1/work-items/[id]/approve");
      process.env.FX_DEPLOY_KIND = "production";
      expect(verifyAllowsRequest("POST", route)).toBe(false);
    } finally {
      process.env = before;
    }
  });

  it("outside /api/v1 the only writes allowed are the three that save no product change", () => {
    const writes = fileKeys.filter((k) => !k.startsWith("GET ")).filter((k) => open(VERIFY_ROUTE_FILE_CLASSES.get(k)!));
    expect(writes.sort()).toEqual(["POST /api/csp-report", "POST /api/rum", "POST /api/shell/session"]);
  });

  it("a refused billing read is told apart from a refused click or any other refused read", () => {
    for (const route of ["getAccount", "getUsage", "getBudgets", "getEngineBilling", "getMachineSpend", "getSiteBilling", VERIFY_PLAN_LIST_PATH]) expect(isWithheldBillingRead({ method: "GET", route }), route).toBe(true);
    expect(isWithheldBillingRead({ method: "HEAD", route: "getUsage" })).toBe(true);
    for (const [method, route] of [["POST", "approveWorkItem"], ["PATCH", "updateBudgets"], ["POST", "getUsage"], ["GET", "listTokens"], ["GET", "/api/auth/github"], ["GET", "(unlisted)"]]) {
      expect(isWithheldBillingRead({ method: method!, route: route! }), `${method} ${route}`).toBe(false);
    }
  });

  it("a route whose operation starts a run is refused", () => {
    for (const route of ROUTES.filter((r) => r.startsRun)) expect(verifyClassOfOperation(route), route.operationId).toBe("refuse");
  });
});

describe("D#6: the words for a person's step", () => {
  it("every sentence is keyed by a route of the registry", () => {
    const routes = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
    expect([...PERSON_STEP_SENTENCES.keys()].filter((key) => !routes.has(key))).toEqual([]);
  });
});
