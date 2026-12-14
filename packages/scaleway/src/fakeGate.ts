/**
 * The two switches that let the Scaleway client talk to the staging fake instead of api.scaleway.com. Both are judged from the process environment at call time.
 * Same gate as the Hetzner fake: an explicit staging opt-in. Staging runs as the Vercel project's production deployment, so VERCEL_ENV cannot tell staging from
 * production; FX_DEPLOY_KIND (the manifest's deploy kind, set to "staging" on the staging project) does.
 */
type Env = Readonly<Record<string, string | undefined>>;

/** True only when FX_MACHINE_PROVIDER_FAKE is exactly "1" and FX_DEPLOY_KIND is exactly "staging". An unset kind is not staging. */
export const fakeProviderAllowed = (env: Env): boolean => env.FX_MACHINE_PROVIDER_FAKE === "1" && env.FX_DEPLOY_KIND === "staging";

/** The misconfiguration a health check names: the fake variable is set (to anything) on a deployment that is not staging; an unset kind counts as production. */
export const fakeProviderInProduction = (env: Env): boolean => (env.FX_MACHINE_PROVIDER_FAKE ?? "") !== "" && env.FX_DEPLOY_KIND !== "staging";
