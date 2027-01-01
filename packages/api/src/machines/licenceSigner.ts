// D#6 (M4): the licence service, which signs the licence text of a server the person set up themselves. It holds the signing key; this app holds none. One narrow call, server to server, with a
// secret that is good for nothing else. The secret and the answer's body never reach a log, an error or a response.
import https from "node:https";
import { LICENCE_UPDATE_DAYS_ENV, updateDaysOf } from "./licenceDays.js";

export const LICENCE_SERVICE_URL_ENV = "MACHINE_LICENCE_SERVICE_URL";
export const LICENCE_SERVICE_SECRET_ENV = "MACHINE_LICENCE_SERVICE_SECRET";
/** A term of sale: there is no default. */
export { LICENCE_UPDATE_DAYS_ENV };

const PATH = "/v1/site/sign";
const WAIT_MS = 15_000;
const MOST_ANSWER = 32 * 1024;
/** The longest licence the kit takes. */
const MOST_LICENCE = 8 * 1024;

export interface SignerSettings {
  url: URL;
  secret: string;
  updateDays: number;
}

/** The service signs no more people than this. */
export const MOST_PEOPLE_SIGNED = 1000;

/** All three or nothing. The address is https; while any part is unset or not in its form, the feature does not exist. */
export function signerSettings(env: Record<string, string | undefined> = process.env): SignerSettings | null {
  const secret = env[LICENCE_SERVICE_SECRET_ENV] ?? "";
  const days = updateDaysOf(env[LICENCE_UPDATE_DAYS_ENV] ?? "");
  let url: URL;
  try {
    url = new URL(env[LICENCE_SERVICE_URL_ENV]?.trim() ?? "");
  } catch {
    // fx-swallow-ok: not an address is the same as unset
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  if (!/^[\x21-\x7e]{32,512}$/.test(secret) || days === null) return null;
  return { url: new URL(url.pathname.replace(/\/+$/, "") + PATH, url), secret, updateDays: days };
}

export interface SignRequest {
  licence: string;
  installation: string;
  kind: "personal" | "business";
  people: number;
  updatesUntil: string;
}

/**
 * `unanswered`: nothing says the service decided anything (no answer, too slow, a fault of its own), so the same request may be sent again. The others are answers: `changed` (it signed other
 * facts for this pair before), `too_many`, and `refused` (it will not sign this, or what it sent is not the licence asked for).
 */
export type SignAnswer = { ok: true; text: string } | { ok: false; why: "unanswered" | "changed" | "too_many" | "refused" | "misconfigured" | "full" };

/** Test seam: the certificate authority a local stand-in is trusted by. */
export const signerDeps: { ca?: string; waitMs: number } = { waitMs: WAIT_MS };

/** The signed text is the fields asked for, or it is not kept. Its signature is the kit's to check. */
function isTheLicence(text: unknown, asked: SignRequest): text is string {
  if (typeof text !== "string" || text.length > MOST_LICENCE || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return false;
  try {
    const fields = JSON.parse(Buffer.from(text.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    return (Object.keys(asked) as (keyof SignRequest)[]).every((name) => fields[name] === asked[name]);
  } catch {
    // fx-swallow-ok: what cannot be read is not the licence
    return false;
  }
}

export function askForLicence(settings: SignerSettings, asked: SignRequest): Promise<SignAnswer> {
  const body = JSON.stringify(asked);
  return new Promise((resolve) => {
    const unanswered = (): void => resolve({ ok: false, why: "unanswered" });
    // node's https follows no redirect, so the secret goes to this address and no other.
    const req = https.request(
      settings.url,
      {
        method: "POST",
        headers: { authorization: `Bearer ${settings.secret}`, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "fulcrumaxe-cloud" },
        ...(signerDeps.ca === undefined ? {} : { ca: signerDeps.ca }),
        signal: AbortSignal.timeout(signerDeps.waitMs),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MOST_ANSWER) req.destroy();
          else chunks.push(chunk);
        });
        res.on("error", unanswered);
        res.on("aborted", unanswered);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          // Two final answers share 409; the name in the body tells them apart. Only that name is read.
          if (status === 409) {
            let name: unknown;
            try {
              name = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: unknown } | null)?.error;
            } catch {
              // fx-swallow-ok: unnamed is the other of the two
            }
            return resolve({ ok: false, why: name === "installations_full" ? "full" : "changed" });
          }
          if (status === 429) return resolve({ ok: false, why: "too_many" });
          if (status >= 500) return unanswered();
          // Our secret or our address is wrong: nothing the person asked for is at fault.
          if (status === 401 || status === 403 || status === 404 || status === 405) return resolve({ ok: false, why: "misconfigured" });
          if (status !== 200) return resolve({ ok: false, why: "refused" });
          let text: unknown;
          try {
            text = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { licence?: unknown }).licence;
          } catch {
            // fx-swallow-ok: an answer that cannot be read was not received whole
            return unanswered();
          }
          resolve(isTheLicence(text, asked) ? { ok: true, text } : { ok: false, why: "refused" });
        });
      },
    );
    req.on("error", unanswered);
    req.end(body);
  });
}
