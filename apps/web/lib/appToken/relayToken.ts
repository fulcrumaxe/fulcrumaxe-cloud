import { loadAppTokenSigner, mintAppToken } from "./signer";
import { usercontentConfig } from "../usercontent/config";

/** The token lives this long, and names exactly one install's backend as its audience (D#473 FA-14.2). */
export const RELAY_TOKEN_SECONDS = 120;
export const relayAudience = (installId: string): string => `fx-app-backend:${installId}`;

/**
 * Forge workspace apps (FA-14): the minter the apps relay is handed (`relayDeps.mintToken`). It signs with the app token signer (never the git ticket or runner job key) and
 * carries only the one scope the relay call needs. The issuer is the install's own origin. Throws when the signer or the apps domain is not set; the relay then answers
 * `backend_unavailable` and reports the error.
 */
export function createRelayTokenMinter(env: Readonly<Record<string, string | undefined>>, now: () => Date = () => new Date()) {
  return async (c: { userId: string; accountId: string; appId: string; installId: string }): Promise<string> => {
    const setup = loadAppTokenSigner(env);
    if (!setup.ok) throw new Error(`app relay token: signer is off (${setup.reason})`);
    const cfg = usercontentConfig(env);
    if (cfg === null) throw new Error("app relay token: the apps domain is not set");
    const { token } = await mintAppToken(
      setup.signer,
      { issuer: `https://${c.installId}.${cfg.domain}`, userId: c.userId, accountId: c.accountId, appId: c.appId, installId: c.installId, scopes: ["backend:call"], audience: relayAudience(c.installId), lifetimeSeconds: RELAY_TOKEN_SECONDS },
      now(),
    );
    return token;
  };
}
