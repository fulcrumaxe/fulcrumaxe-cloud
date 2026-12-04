import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";
import type { ResolvedSandboxRun, RunSurfaceReader, SandboxRunResolver } from "@fx/github";

/**
 * D#893 PR-5c: the surface gate of the sandbox path of the gh-proxy. The proxy is part of the pipeline surface, so a sandbox run whose account has that surface off is
 * resolved to nothing, which `decideProxyRequest` answers with its one generic `sandbox_not_resolved` 403 (it names no surface and says nothing about why).
 *
 * Fail closed in every way:
 *   - the run resolves and the layers cannot be read (a database error, no live run on the second read, a malformed answer): refused;
 *   - the layering is the one in packages/features (account over environment over the catalogue default for `FX_DEPLOY_ENV`, engine only in production), so the answer
 *     is the same as for every other gated path;
 *   - the account the layers name is the account of the run the proxy acts for, and nothing else is consulted.
 *
 * Not memoised: the proxy's calls are few and long, and a surface turned off must stop the next call, not the next 30 seconds. `deployEnv` is the seam the tests replace.
 */
export const PROXY_SURFACE: SurfaceKey = "pipeline";

export function gateRunResolverBySurface(
  inner: SandboxRunResolver,
  read: RunSurfaceReader,
  deployEnv: () => string | undefined = () => process.env.FX_DEPLOY_ENV,
): SandboxRunResolver {
  return async function resolveGated(sandboxName: string): Promise<ResolvedSandboxRun | null> {
    const run = await inner(sandboxName);
    if (run === null) return null;
    let layers: Awaited<ReturnType<RunSurfaceReader>>;
    try {
      layers = await read(sandboxName);
    } catch {
      // fx-swallow-ok: the reader reports its own errors; a throw anyway is "cannot be read", which refuses
      return null;
    }
    if (layers === null) return null;
    const on = resolveSurfaces({ deployEnv: deployEnv(), environmentRows: layers.environmentRows, accountRows: layers.accountRows }).find((s) => s.key === PROXY_SURFACE)?.on === true;
    if (!on) return null;
    return { ...run, accountId: layers.accountId };
  };
}
