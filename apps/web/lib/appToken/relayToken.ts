import { loadAppTokenSigner, mintAppToken } from "./signer";

/** The token lives this long, and names exactly one install's backend as its audience (D#473 FA-14.2). */
export const RELAY_TOKEN_SECONDS = 120;
/** The bare origin of the cloud web app (no path, no trailing slash), or null when unset or not one. */
export function cloudOrigin(env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = env.FX_APP_ORIGIN?.trim();
  if (raw === undefined || raw === "") return null;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === raw.replace(/\/$/, "") ? u.origin : null;
  } catch {
    // fx-swallow-ok: not a URL means not an origin
    return null;
  }
}
export const relayAudience = (installId: string): string => `fx-app-backend:${installId}`;

/**
 * Forge workspace apps (FA-14): the minter the apps relay is handed (`relayDeps.mintToken`). It signs with the app token signer (never the git ticket or runner job key) and
 * carries only the one scope the relay call needs. The issuer is the cloud web origin (`FX_APP_ORIGIN`) for every install, the same origin that serves the key set; the runner hands that same origin to the backend as the issuer to expect, so no apps domain is involved. Isolation between installs rests on the audience and `inst`, never on the issuer. Throws when the signer or the origin is not set; the relay then answers
 * `backend_unavailable` and reports the error.
 */
export function createRelayTokenMinter(env: Readonly<Record<string, string | undefined>>, now: () => Date = () => new Date()) {
  return async (c: { userId: string; accountId: string; appId: string; installId: string }): Promise<string> => {
    const setup = loadAppTokenSigner(env);
    if (!setup.ok) throw new Error(`app relay token: signer is off (${setup.reason})`);
    const issuer = cloudOrigin(env);
    if (issuer === null) throw new Error("app relay token: the cloud web origin is not set");
    const { token } = await mintAppToken(
      setup.signer,
      { issuer, userId: c.userId, accountId: c.accountId, appId: c.appId, installId: c.installId, scopes: ["backend:call"], audience: relayAudience(c.installId), lifetimeSeconds: RELAY_TOKEN_SECONDS },
      now(),
    );
    return token;
  };
}
