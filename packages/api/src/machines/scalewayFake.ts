import { fakeProviderAllowed, type ScalewayOptions } from "@fx/scaleway";
import { MachineOpsError } from "@fx/model-connection";

/**
 * The one place that decides whether a Scaleway client talks to the staging fake (as `hetznerFake.ts` does for Hetzner). With the gate off (production, or the switch unset) it returns no
 * options, so the client talks to Scaleway. With it on it points the client at this app's own fake route; an unset or empty app origin refuses with `not_configured` (503) rather than
 * letting the client fall back to the real API.
 */
export const scalewayFakeOptions = (env: Readonly<Record<string, string | undefined>> = process.env): Omit<ScalewayOptions, "secretKey"> => {
  if (!fakeProviderAllowed(env)) return {};
  const origin = (env.FX_APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (origin === "") throw new MachineOpsError("not_configured");
  return { fakeBaseUrl: `${origin}/api/_fake/scaleway` };
};
