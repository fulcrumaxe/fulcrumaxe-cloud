import { fakeProviderAllowed, type HetznerOptions } from "@fx/hetzner";
import { MachineOpsError } from "@fx/model-connection";

/**
 * The one place that decides whether a Hetzner client talks to the staging fake. With the gate off (production, or the switch unset) it returns no options at
 * all, so the client behaves exactly as before. With the gate on it points the client at this app's own fake route; an unset or empty app origin refuses with
 * `not_configured` (503) rather than letting the client fall back to the real API.
 */
export const hetznerFakeOptions = (env: Readonly<Record<string, string | undefined>> = process.env): Omit<HetznerOptions, "token"> => {
  if (!fakeProviderAllowed(env)) return {};
  const origin = (env.FX_APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (origin === "") throw new MachineOpsError("not_configured");
  return { fakeBaseUrl: `${origin}/api/_fake/hetzner` };
};
