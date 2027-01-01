/**
 * The product surface catalogue: which parts of the product an
 * environment (and, per account, a beta customer) can see.
 *
 * Why this exists. The first production is a separate product, "fulcrumaxe
 * Forge": the engine plus the cloud parts it needs. Every other
 * cloud feature is turned on later, one at a time, as it becomes ready.
 * Hiding an icon is not enough (the API is public), so every entry point
 * has to ask the same question, and this file is the one place that
 * answers it. This is a platform launch gate, NOT the customer opt-in of
 * `featureExposure.ts` (D#8): different owner, different store.
 *
 * Owner product answers (12-02), recorded here so they are not lost:
 *   - the model key is SHARED and optional (the interview's follow-up
 *     turns use it when present; an engine account works without one);
 *   - the Developer app (`developer_api`) is off at first;
 *   - the Machines Fleet tab and the runner plan are off at first (they
 *     sit under `pipeline`; the Machines and Servers tabs stay engine);
 *   - the product name is "fulcrumaxe cloud", whichever surfaces
 *     are on.
 *
 * No database and no clock here; the stored state arrives at
 * `resolveSurfaces()` as plain rows, and with no rows the catalogue
 * defaults apply. The one environment read is the deployment profile
 * (`FX_DEPLOY_PROFILE`, below): it is read here so that no caller can
 * forget it.
 */

export const SURFACE_KEYS = [
  "engine",
  "pipeline",
  "assistant",
  "memory",
  "sitekit",
  "partners",
  "vercel",
  "developer_api",
  "hosted_plans",
  "compute",
  "labs",
  "engine_assistant",
  "apps",
  "app_market",
  "machines",
] as const;

export type SurfaceKey = (typeof SURFACE_KEYS)[number];

/** The deploy environments a default is declared for. */
export const DEPLOY_STAGES = ["production", "staging", "dev"] as const;
export type DeployStage = (typeof DEPLOY_STAGES)[number];

/**
 * D#6: what a whole deployment is. `full` (the setting unset or blank) is the product as it always was. `machines` is a deployment that shows and
 * answers only the Machines app, sign-in and the account: the surface catalogue answers `machines` on and everything else off, whatever is stored,
 * and `machinesProfile.ts` holds the closed list of entry points. Any other value is refused loudly: a typo must never open the whole product.
 */
export const DEPLOY_PROFILE_ENV = "FX_DEPLOY_PROFILE";
export type DeployProfile = "full" | "machines";

export function parseDeployProfile(raw: string | null | undefined): DeployProfile {
  const v = (raw ?? "").trim();
  if (v === "") return "full";
  if (v === "machines") return "machines";
  throw new Error(`${DEPLOY_PROFILE_ENV} is set to a value this app does not know. Unset it for the whole product, or set it to "machines". The app does not start with any other value.`);
}

/** The profile this process was started with. */
export function deployProfile(): DeployProfile {
  return parseDeployProfile(typeof process === "undefined" ? undefined : process.env.FX_DEPLOY_PROFILE);
}

export interface SurfaceEntry {
  readonly key: SurfaceKey;
  /** Shown to staff in the console; never an internal key. */
  readonly label: string;
  /** True only for `engine`: it cannot be turned off, by anyone, at any level. */
  readonly alwaysOn?: true;
  /** What an environment shows when it has no stored setting. */
  readonly defaults: Readonly<Record<DeployStage, boolean>>;
  readonly description: string;
}

/** Production starts engine-only; staging and dev show everything. */
const CLOUD_DEFAULTS: SurfaceEntry["defaults"] = { production: false, staging: true, dev: true };

export const SURFACES: readonly SurfaceEntry[] = [
  {
    key: "engine",
    label: "Engine workspace",
    alwaysOn: true,
    defaults: { production: true, staging: true, dev: true },
    description: "The engine product: servers, team, new project, the engine plan, guided setup, twins, survey runs.",
  },
  { key: "pipeline", label: "Hosted pipeline", defaults: CLOUD_DEFAULTS, description: "Work items, runs, roles, needs-you, decisions and dials, hosted and runner pipeline stages, the Machines Fleet tab, the runner plan." },
  { key: "assistant", label: "Assistant", defaults: CLOUD_DEFAULTS, description: "The assistant panel and its messages." },
  { key: "memory", label: "Memory", defaults: CLOUD_DEFAULTS, description: "Memory proposals and the Memory app." },
  { key: "sitekit", label: "Site kit", defaults: CLOUD_DEFAULTS, description: "Site review, site previews, site kit billing and the site kit landing page." },
  { key: "partners", label: "Partners", defaults: CLOUD_DEFAULTS, description: "Partner host branding and partner billing." },
  { key: "vercel", label: "Vercel", defaults: CLOUD_DEFAULTS, description: "The Vercel connection and its app." },
  { key: "developer_api", label: "Developer API", defaults: CLOUD_DEFAULTS, description: "API tokens, webhook endpoints and the API reference app. Off at first." },
  { key: "hosted_plans", label: "Hosted plans", defaults: CLOUD_DEFAULTS, description: "Starter, team and scale plans, model and compute budgets, usage." },
  { key: "compute", label: "Compute", defaults: CLOUD_DEFAULTS, description: "The Compute app (not built yet; its key is reserved)." },
  { key: "labs", label: "Labs", defaults: CLOUD_DEFAULTS, description: "Experiments that are not part of a launched product: Visual QA. Off in production, on in staging and dev." },
  { key: "engine_assistant", label: "Engine assistant", defaults: CLOUD_DEFAULTS, description: "The model chat in the Engine Console. The Console itself is part of the engine surface; only the chat sits behind this key. Off in production, on in staging and dev." },
  { key: "apps", label: "Workspace apps", defaults: { production: true, staging: true, dev: true }, description: "Custom workspace apps: windows, the bridge, the private app list, tier A backends and tier D backends. On everywhere because Forge needs it; staff can switch it off for one account." },
  { key: "app_market", label: "App marketplace", defaults: CLOUD_DEFAULTS, description: "Publishing and installing apps from the public marketplace. Off in production until review staffing exists, on in staging and dev." },
  { key: "machines", label: "Machines", defaults: { production: true, staging: true, dev: true }, description: "Rented servers: the provider connection, its SSH keys, and making, listing, stopping and deleting servers. On everywhere; staff can switch it off for one account." },
];

export function isSurfaceKey(value: unknown): value is SurfaceKey {
  return typeof value === "string" && (SURFACE_KEYS as readonly string[]).includes(value);
}

/**
 * Normalises a deploy-env string. Anything unrecognised, missing or
 * misspelled is `production`, the narrowest default: a typo must never
 * open the cloud surfaces.
 */
export function normalizeDeployEnv(raw: string | null | undefined): DeployStage {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "staging" || v === "dev" ? v : "production";
}

export type SurfaceState = "on" | "off";
export type SurfaceSource = "profile" | "always_on" | "account" | "environment" | "default";

export interface SurfaceRow {
  readonly surfaceKey: string;
  readonly state: string;
}

export interface SurfaceInputs {
  /** `FX_DEPLOY_ENV` as the caller read it; normalised here. */
  readonly deployEnv?: string | null;
  /** Environment-level rows. Absent or empty means "use the catalogue defaults". */
  readonly environmentRows?: readonly SurfaceRow[];
  /** Per-account overrides for the session's own account. */
  readonly accountRows?: readonly SurfaceRow[];
}

export interface ResolvedSurface {
  readonly key: SurfaceKey;
  readonly on: boolean;
  readonly source: SurfaceSource;
}

function rowFor(rows: readonly SurfaceRow[] | undefined, key: SurfaceKey): SurfaceRow | undefined {
  // The stored-state step must keep ONE row per (scope, key) with a unique key: with duplicates the
  // result would depend on row order. The last row for a key wins here only as a deterministic fallback.
  // A state other than on/off is ignored, so a
  // bad row falls through to the next level instead of opening a surface.
  let found: SurfaceRow | undefined;
  for (const row of rows ?? []) if (row.surfaceKey === key && (row.state === "on" || row.state === "off")) found = row;
  return found;
}

/**
 * Resolution, highest first: `engine` is always on; an account override;
 * the environment row; the catalogue default for the deploy env. With no
 * input at all this is the catalogue default for production, so a caller
 * that has no settings yet can never see more than the engine product.
 */
export function resolveSurfaces(input: SurfaceInputs = {}): ResolvedSurface[] {
  const deployEnv = normalizeDeployEnv(input.deployEnv);
  // D#6: the machines profile is decided by the deployment alone. No environment row, account row or `alwaysOn` can switch anything else on.
  if (deployProfile() === "machines") return SURFACES.map((entry): ResolvedSurface => ({ key: entry.key, on: entry.key === "machines", source: "profile" }));
  return SURFACES.map((entry): ResolvedSurface => {
    if (entry.alwaysOn === true) return { key: entry.key, on: true, source: "always_on" };
    const account = rowFor(input.accountRows, entry.key);
    if (account !== undefined) return { key: entry.key, on: account.state === "on", source: "account" };
    const environment = rowFor(input.environmentRows, entry.key);
    if (environment !== undefined) return { key: entry.key, on: environment.state === "on", source: "environment" };
    return { key: entry.key, on: entry.defaults[deployEnv], source: "default" };
  });
}

/** An unknown key is off, whatever the inputs say. */
export function isSurfaceOn(key: string, input: SurfaceInputs = {}): boolean {
  if (!isSurfaceKey(key)) return false;
  return resolveSurfaces(input).find((s) => s.key === key)?.on === true;
}

/** The product's name in the machines profile. */
export const MACHINES_PRODUCT_NAME = "Fulcrumaxe Workspaces";

export const PRODUCT_NAMES = {
  engine_workspace: "fulcrumaxe cloud",
  cloud: "fulcrumaxe cloud",
  machines: MACHINES_PRODUCT_NAME,
} as const;

export type ProductProfile = keyof typeof PRODUCT_NAMES;

/**
 * The product profile follows the ENVIRONMENT-level state (never one
 * account's override): `engine_workspace` while any non-engine surface is
 * off, `cloud` once every surface is on.
 */
export function productProfile(input: Omit<SurfaceInputs, "accountRows"> = {}): ProductProfile {
  if (deployProfile() === "machines") return "machines";
  return resolveSurfaces({ deployEnv: input.deployEnv, environmentRows: input.environmentRows }).every((s) => s.on) ? "cloud" : "engine_workspace";
}

export function productName(input: Omit<SurfaceInputs, "accountRows"> = {}): string {
  return PRODUCT_NAMES[productProfile(input)];
}
