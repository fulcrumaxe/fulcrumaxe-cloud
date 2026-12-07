import { isAppBackendHost } from "@fulcrumaxe/runner-protocol";
import { plainHost } from "./connectCore.js";

/**
 * `egress_from_secret`: the job names a secret whose value is a URL, and the HOST of that URL joins the install's policy. One host, nothing else
 * derived (no parent domain, no sibling), the port in the value ignored (every host is reached on 443 only). The value and the derived host are
 * never put in an error: a refusal carries a closed reason only.
 */
export type SecretHostRefusal = "not_a_url" | "scheme_refused" | "host_refused";
const SCHEMES = new Set(["postgres:", "postgresql:", "https:", "wss:"]);

export function deriveSecretEgressHost(value: string): { host: string } | { refused: SecretHostRefusal } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // fx-swallow-ok: replaced by a closed reason that does not echo the value
    return { refused: "not_a_url" };
  }
  if (!SCHEMES.has(url.protocol)) return { refused: "scheme_refused" };
  // For `postgres:` the parser keeps an opaque host, neither lowercased nor punycoded; the exact-host test below refuses anything it would have changed.
  const host = url.hostname.toLowerCase();
  if (!isAppBackendHost(host) || !plainHost(host)) return { refused: "host_refused" };
  return { host };
}
