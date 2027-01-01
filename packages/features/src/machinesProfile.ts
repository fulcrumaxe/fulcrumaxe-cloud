/**
 * D#6: the closed list of everything a deployment with `FX_DEPLOY_PROFILE=machines` answers. Whatever is not named here is refused, so a route
 * added later is refused until someone adds it (`apps/web/test/machinesProfile.test.ts` walks every route and says so). Two places read it:
 *
 *   - `apps/web/middleware.ts`, by method and path, before anything else runs: route files, pages, webhooks, crons and workflow entry points;
 *   - the `/api/v1` dispatcher's surface gate (`packages/api/src/surfaceGate.ts`), by operation id.
 *
 * Pure data and string matching: it runs on the Edge runtime.
 */

export interface AllowedOperation {
  readonly operationId: string;
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** The registry's path template; `{x}` is one segment. */
  readonly path: string;
}

const op = (operationId: string, method: AllowedOperation["method"], path: string): AllowedOperation => ({ operationId, method, path: "/api/v1" + path });

/** The `/api/v1` operations of the machines profile. Stop and Start (park), Scaleway, projects on servers and engine billing are not in it. */
export const MACHINES_OPERATIONS: readonly AllowedOperation[] = [
  // the account: what the Account window and the shell's banners call
  op("getAccount", "GET", "/account"),
  op("requestAccountDeletion", "POST", "/account/delete"),
  op("cancelAccountDeletion", "POST", "/account/delete/cancel"),
  op("disconnectAllAccount", "POST", "/account/disconnect-all"),
  op("exportAccountData", "POST", "/account/export"),
  op("listAccountNotices", "GET", "/account/notices"),
  op("dismissAccountNotice", "POST", "/account/notices/{id}/dismiss"),
  // the account's event stream: the screen reads again when something changes
  op("listEvents", "GET", "/events"),
  // the licence a new server needs: what the account has, and buying one
  op("listMachineLicences", "GET", "/machine-licences"),
  op("createMachineLicenceCheckout", "POST", "/machine-licences/checkout"),
  op("createMachineLicenceInstallation", "POST", "/machine-licences/{id}/installations"),
  // the Hetzner connection, its SSH keys and its servers
  op("getHetznerCredential", "GET", "/machine-credentials/hetzner"),
  op("connectHetznerCredential", "POST", "/machine-credentials/hetzner"),
  op("removeHetznerCredential", "DELETE", "/machine-credentials/hetzner"),
  op("listHetznerSshKeys", "GET", "/machine-ssh-keys"),
  op("addHetznerSshKey", "POST", "/machine-ssh-keys"),
  op("deleteHetznerSshKey", "DELETE", "/machine-ssh-keys/{id}"),
  op("listHetznerServers", "GET", "/machine-servers"),
  op("getHetznerCatalog", "GET", "/machine-servers/catalog"),
  op("quoteHetznerServer", "GET", "/machine-servers/quote"),
  op("createHetznerServer", "POST", "/machine-servers"),
  op("getHetznerServer", "GET", "/machine-servers/{id}"),
  op("deleteHetznerServer", "DELETE", "/machine-servers/{id}"),
  op("rebootHetznerServer", "POST", "/machine-servers/{id}/reboot"),
  op("keepOrphanedServer", "POST", "/machine-servers/{id}/keep"),
  op("retryServerPublicAddress", "POST", "/machine-servers/{id}/address-retry"),
  op("deleteOrphanedServer", "POST", "/machine-servers/{id}/delete-orphan"),
];

export interface AllowedPath {
  /** `[x]` is one segment; a trailing `**` is any rest. */
  readonly path: string;
  readonly methods: readonly string[];
  readonly why: string;
}

const get = (path: string, why: string): AllowedPath => ({ path, methods: ["GET"], why });
const post = (path: string, why: string): AllowedPath => ({ path, methods: ["POST"], why });
const both = (path: string, why: string): AllowedPath => ({ path, methods: ["GET", "POST"], why });

/** Everything outside `/api/v1`: route files, pages, static files and workflow entry points. */
export const MACHINES_PATHS: readonly AllowedPath[] = [
  // the screen and its static files
  get("/", "the workspace page"),
  get("/s/**", "the built workspace's static files"),
  get("/privacy", "legal page"),
  get("/terms", "legal page"),
  get("/publisher-terms", "legal page"),
  get("/api/mode", "read by the shell at start"),
  get("/api/system/mode", "read by the shell at start"),
  get("/api/branding", "read by the shell at start"),
  // sign-in, sign-out and the session
  get("/api/auth/github", "sign-in"),
  get("/api/auth/github/callback", "sign-in"),
  post("/api/auth/signout", "sign-out"),
  post("/api/auth/invitations/accept", "joining an account"),
  get("/api/shell/session", "the signed-in shell's reads"),
  get("/api/cloud/auth/me", "rewritten to the session route"),
  get("/api/profile", "rewritten to the session route"),
  get("/api/entitlements/me", "rewritten to the session route"),
  both("/api/preferences", "rewritten to the session route"),
  get("/api/shell/verify-refused", "the refusal a verification session is sent to"),
  // health and browser reports
  get("/api/health", "health"),
  post("/api/csp-report", "browser reports of a blocked script"),
  post("/api/rum", "page timing"),
  // a rented server's first start
  get("/install.sh", "the installer a new server downloads"),
  // a licence is given and taken back by Stripe's signed events; every other event is answered and left alone here
  post("/api/stripe/webhook", "licence payments, refunds and disputes"),
  post("/api/machine-boot/report", "a new server says how its first start went"),
  post("/api/runner/register", "a new server registers"),
  post("/api/runner/hello", "a server says what it is"),
  post("/api/runner/heartbeat", "a server says it is there"),
  post("/api/runner/claim", "a server asks for work (there is none in this profile)"),
  get("/api/runner/wake", "a server asks when to ask again"),
  post("/api/runner/revoke", "a server leaves"),
  // background jobs: the reconcile tick (account purge, server sweep and retention) and the server workflows
  get("/api/cron/reconcile", "account purge and server upkeep"),
  post("/.well-known/workflow/v1/flow", "the workflow runtime"),
  post("/.well-known/workflow/v1/step", "the workflow runtime"),
  // the test stand-in for Hetzner: open only where it is switched on (`fakeSwitchedOn`), and its route answers 404 otherwise as well
  { path: "/api/_fake/hetzner/**", methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], why: "test fake" },
];

const FAKE_PREFIX = "/api/_fake/";
/** The two switches of `fakeProviderAllowed` (packages/hetzner/src/fakeGate.ts), restated because this runs on the Edge runtime; a test holds them together. */
export const fakeSwitchedOn = (env: Readonly<Record<string, string | undefined>>): boolean => env.FX_MACHINE_PROVIDER_FAKE === "1" && env.FX_DEPLOY_KIND === "staging";

/** The reconcile jobs that run in the machines profile; the rest of the tick's jobs serve parts that are not there. */
export const MACHINES_RECONCILE_JOBS: readonly string[] = ["error_events_prune", "machine_prune", "machine_server_sweep", "machine_checkout_check","account_purge"];

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matcher(path: string): RegExp {
  const rest = path.endsWith("/**");
  const body = (rest ? path.slice(0, -3) : path)
    .split("/")
    .map((segment) => (/^(\[.+\]|\{.+\})$/.test(segment) ? "[^/]+" : escape(segment)))
    .join("/");
  return new RegExp(rest ? `^${body}/.+$` : `^${body}$`);
}

const COMPILED: readonly { re: RegExp; methods: readonly string[] }[] = [
  ...MACHINES_PATHS.map((p) => ({ re: matcher(p.path), methods: p.methods })),
  ...MACHINES_OPERATIONS.map((o) => ({ re: matcher(o.path), methods: [o.method] })),
];

/** True when the machines profile answers this method and path. HEAD goes where GET goes. */
export function machinesAllowsRequest(method: string, pathname: string): boolean {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  if (pathname.startsWith(FAKE_PREFIX) && !fakeSwitchedOn({ FX_MACHINE_PROVIDER_FAKE: process.env.FX_MACHINE_PROVIDER_FAKE, FX_DEPLOY_KIND: process.env.FX_DEPLOY_KIND })) return false;
  return COMPILED.some((c) => c.methods.includes(m) && c.re.test(pathname));
}

const OPERATION_IDS: ReadonlySet<string> = new Set(MACHINES_OPERATIONS.map((o) => o.operationId));

export function machinesAllowsOperation(operationId: string): boolean {
  return OPERATION_IDS.has(operationId);
}

/** The one allowed operation family with a choice inside it: the price reads take a provider, and only Hetzner is offered. */
export function machinesRefusesQuery(operationId: string, query: unknown): boolean {
  if (operationId !== "getHetznerCatalog" && operationId !== "quoteHetznerServer") return false;
  const provider = typeof query === "object" && query !== null ? (query as { provider?: unknown }).provider : undefined;
  return provider !== undefined && provider !== "hetzner_cloud";
}
