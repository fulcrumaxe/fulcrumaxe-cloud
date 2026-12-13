/**
 * D#587 bug 93: when does a hello list `engine_token_login_v1` (the capability that makes the cloud offer the separate "Allow engine sessions" sign-in)?
 *
 * All three must hold, read live on every hello:
 *   - the machine is a managed server (the only place the sign-in relay runs, the same rule as `machine_login_v1`);
 *   - it is NOT on the microVM engine: there the ordinary sign-in already stores the token, so a second one would only mint another one-year token;
 *   - the stored relay token is the ONLY part the standard-tier engine session lacks. When the scope or the supervisor part is missing too, a token alone would not make a session
 *     possible, so the offer would be a button that cannot finish the job. Once the token is stored the part is no longer missing and the capability goes away on the next hello (no repeat tokens).
 *
 * A runner without this function (an older build) never lists the capability, and the cloud then neither offers the sign-in nor accepts its start.
 */
export interface EngineTokenLoginFacts {
  managed: boolean;
  microvm: boolean;
  /** `standardSessionStatus().missing`: the parts the standard-tier session still lacks, in the fixed order. */
  missing: readonly string[];
}

export const engineTokenLoginOffered = (facts: EngineTokenLoginFacts): boolean =>
  facts.managed && !facts.microvm && facts.missing.length === 1 && facts.missing[0] === "token";
