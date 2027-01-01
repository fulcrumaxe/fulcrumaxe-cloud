// A stand-in for the licence service's one path this app calls, as strict as the agreed protocol, over TLS so that the app goes through Node's real connection path. It signs with a key of its own,
// made for the run.
import { generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { generateSelfSignedCert } from "../../../webhooks/test/helpers/selfSignedCert.js";

const FIELDS = ["installation", "kind", "licence", "people", "updatesUntil"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What the next request meets: a status of the service's, no answer at all, or a dropped connection. */
export type Fault = 400 | 409 | 429 | 500 | 503 | "silent" | "drop" | "not_the_licence" | "installations_full";

/** The latest day of updates the service signs: three years after today (UTC). */
const threeYearsOn = (): string => {
  const day = new Date();
  day.setUTCFullYear(day.getUTCFullYear() + 3);
  return day.toISOString().slice(0, 10);
};

export interface StrictSigner {
  url: string;
  ca: string;
  secret: string;
  publicKey: KeyObject;
  requests: { licence: string; installation: string; kind: string; people: number; updatesUntil: string }[];
  faults: Fault[];
  /** Runs while the service is "signing", after the request arrived. */
  onRequest?: () => Promise<void>;
  close(): Promise<void>;
}

export async function startStrictSigner(): Promise<StrictSigner> {
  const { certPem, keyPem } = generateSelfSignedCert("127.0.0.1", 1, { ipAddresses: ["127.0.0.1"] });
  const keys = generateKeyPairSync("ed25519");
  const signed = new Map<string, { facts: string; text: string }>();
  const server = https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const say = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void (async () => {
      if (req.method !== "POST" || req.url !== "/v1/site/sign") return say(404, { error: "not_found" });
      if (req.headers.authorization !== `Bearer ${stand.secret}`) return say(401, { error: "unauthorized" });
      if (req.headers["content-type"] !== "application/json") return say(415, { error: "bad_request" });
      if (!req.headers["user-agent"]) return say(400, { error: "bad_request" });
      let asked: Record<string, unknown>;
      try {
        asked = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        return say(400, { error: "bad_request" });
      }
      const { licence, installation, kind, people, updatesUntil } = asked;
      if (Object.keys(asked).sort().join() !== FIELDS.join()
        || typeof licence !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(licence)
        || typeof installation !== "string" || !UUID.test(installation)
        || (kind !== "personal" && kind !== "business")
        || !Number.isInteger(people) || (people as number) < 1 || (people as number) > 1000 || (kind === "personal" && people !== 1) || licence.startsWith("lic_")
        || typeof updatesUntil !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(updatesUntil) || updatesUntil > threeYearsOn()) return say(400, { error: "bad_request" });
      stand.requests.push(asked as StrictSigner["requests"][number]);
      await stand.onRequest?.();
      const fault = stand.faults.shift();
      if (fault === "silent") return;
      if (fault === "drop") return void req.socket.destroy();
      if (fault === "not_the_licence") return say(200, { licence: "eyJ9.AAAA" });
      if (fault === "installations_full") return say(409, { error: "installations_full", message: "not shown: full" });
      if (fault !== undefined) return say(fault,{ error: "no", message: `not shown: ${randomBytes(4).toString("hex")}` });
      const pair = `${licence}|${installation}`;
      const facts = JSON.stringify([kind, people, updatesUntil]);
      const before = signed.get(pair);
      if (before && before.facts !== facts) return say(409, { error: "changed" });
      if (before) return say(200, { licence: before.text });
      const fields = { addons: [], format: 1, installation, issued: new Date().toISOString().slice(0, 10), kid: "site-test", kind, licence, people, updatesUntil };
      const data = Buffer.from(JSON.stringify(fields, Object.keys(fields).sort())).toString("base64url");
      const text = `${data}.${sign(null, Buffer.from(data, "ascii"), keys.privateKey).toString("base64url")}`;
      signed.set(pair, { facts, text });
      return say(200, { licence: text });
    })());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stand: StrictSigner = {
    url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ca: certPem,
    secret: randomBytes(32).toString("hex"),
    publicKey: keys.publicKey,
    requests: [],
    faults: [],
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
  return stand;
}

/** Whether the stand-in signed exactly this text. */
export function signedBy(signer: StrictSigner, text: string): boolean {
  const [data, signature] = text.split(".");
  return verify(null, Buffer.from(data!, "ascii"), signer.publicKey, Buffer.from(signature!, "base64url"));
}
