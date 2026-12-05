/**
 * What the gateway says about where one call went, read from the provider-metadata object of its reply. Every field is either exactly what the gateway sent
 * or `null`: nothing is guessed, defaulted or filled in, and the panel renders only what is here.
 *
 * INFORMATION ONLY, NEVER PERMISSION. The guarantee that a call is not used for training is enforced by the gateway: every request carries
 * `providerOptions.gateway.disallowPromptTraining: true` (built in one place, `@fx/model-call` `visionRequestBody`), and the gateway answers 400 when no such provider
 * exists. Whether a reply names a provider decides nothing; the raw chat-completions path may send no routing metadata at all. When it does, this keeps the names for
 * the run's audit details. Assumed spelling: `gateway.routing.finalProvider` (or `resolvedProvider`) and `gateway.routing.attempts[]` of `{ provider, success }`.
 */
export interface PrivacyReading {
  /** The provider that served the call, or null when the metadata does not name one. */
  provider: string | null;
  /** Every provider the gateway tried, in order, or null when it lists none. */
  attempts: { provider: string | null; success: boolean | null }[] | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, 80) : null);

export function readPrivacy(routing: Record<string, unknown> | null): PrivacyReading {
  const routingObj = isObj(routing?.gateway) && isObj(routing.gateway.routing) ? routing.gateway.routing : null;
  if (routingObj === null) return { provider: null, attempts: null };
  const list = Array.isArray(routingObj.attempts) ? routingObj.attempts : null;
  return {
    provider: str(routingObj.finalProvider) ?? str(routingObj.resolvedProvider),
    attempts: list === null ? null : list.filter(isObj).map((a) => ({ provider: str(a.provider), success: typeof a.success === 'boolean' ? a.success : null })).slice(0, 10),
  };
}
