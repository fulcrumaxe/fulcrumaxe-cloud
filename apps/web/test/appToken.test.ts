import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import { evaluateEnv } from "../lib/env/check";
import { ENV_MANIFEST } from "../env-manifest";
import { loadAppTokenSigner, mintAppToken, type AppTokenSigner } from "../lib/appToken/signer";
import { GET } from "../app/.well-known/jwks.json/route";

const pemOf = (k: KeyObject): string => k.export({ type: "pkcs8", format: "pem" }).toString();
const newKey = () => generateKeyPairSync("ed25519").privateKey;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const APP = { PEM: "FX_APP_TOKEN_SIGNING_KEY_PEM", KID: "FX_APP_TOKEN_KEY_ID", PREV: "FX_APP_TOKEN_PREVIOUS_PUBLIC_JWK" };
const gitKey = newKey();
const runnerKey = newKey();
const appKey = newKey();
const baseEnv = { [APP.PEM]: pemOf(appKey), [APP.KID]: "app-key-1", FX_GIT_TICKET_SIGNING_KEY_PEM: pemOf(gitKey), FX_GIT_TICKET_KEY_ID: "git-1", FX_RUNNER_JOB_SIGNING_KEY_PEM: pemOf(runnerKey), FX_RUNNER_JOB_SIGNER_ID: "job-1" };
const input = { issuer: "https://app.example.test", userId: ID(1), accountId: ID(2), appId: ID(3), installId: ID(4), scopes: ["runs:read"], audience: "https://api.example.test", lifetimeSeconds: 120 };

function signer(env: Record<string, string | undefined> = baseEnv): AppTokenSigner {
  const s = loadAppTokenSigner(env);
  if (!s.ok) throw new Error(`signer off: ${s.reason}`);
  return s.signer;
}
const decode = (t: string) => ({ header: JSON.parse(Buffer.from(t.split(".")[0]!, "base64url").toString()), payload: JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) });

describe("FA-09 item 28: the token", () => {
  it("is an EdDSA JWS naming the key id, with exactly the ten claims and a fresh jti each time", async () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const a = decode((await mintAppToken(signer(), input, now)).token);
    const b = decode((await mintAppToken(signer(), input, now)).token);
    expect(a.header).toEqual({ alg: "EdDSA", typ: "fx-app-token+jwt", kid: "app-key-1" });
    expect(Object.keys(a.payload).sort()).toEqual(["acct", "app", "aud", "exp", "iat", "inst", "iss", "jti", "scopes", "sub"]);
    expect(a.payload).toMatchObject({ iss: input.issuer, sub: ID(1), acct: ID(2), app: ID(3), inst: ID(4), scopes: ["runs:read"], aud: input.audience, iat: 1796644800, exp: 1796644920 });
    expect(a.payload.jti).not.toBe(b.payload.jti);
  });
  it("refuses a lifetime over 300 s or under 1 s, a non-uuid id and a repeated scope", async () => {
    for (const bad of [{ lifetimeSeconds: 301 }, { lifetimeSeconds: 0 }, { lifetimeSeconds: 1.5 }, { userId: "not-a-uuid" }, { scopes: ["a:b", "a:b"] }, { audience: "" }]) {
      await expect(mintAppToken(signer(), { ...input, ...bad }, new Date()), JSON.stringify(bad)).rejects.toThrow(/app token/);
    }
    await expect(mintAppToken(signer(), { ...input, lifetimeSeconds: 300 }, new Date())).resolves.toBeDefined();
  });
});

describe("FA-09 item 30: the settings", () => {
  const off = (env: Record<string, string | undefined>) => loadAppTokenSigner(env);
  it("is off, naming the variable and never a value, when unset, half set or malformed", () => {
    expect(off({})).toEqual({ ok: false, reason: "not_configured" });
    expect(off({ [APP.KID]: "k" })).toEqual({ ok: false, reason: "not_configured", variable: APP.PEM });
    expect(off({ [APP.PEM]: pemOf(appKey) })).toEqual({ ok: false, reason: "not_configured", variable: APP.KID });
    expect(off({ ...baseEnv, [APP.KID]: "bad id" })).toMatchObject({ reason: "invalid", variable: APP.KID });
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const pem of ["not a key zq9x7", pemOf(rsa)]) {
      const r = off({ ...baseEnv, [APP.PEM]: pem });
      expect(r).toMatchObject({ ok: false, reason: "invalid", variable: APP.PEM });
      expect(JSON.stringify(r)).not.toContain("zq9x7");
    }
  });
  it("is off when its key id equals the git ticket's or the runner job signer's", () => {
    expect(off({ ...baseEnv, [APP.KID]: "git-1" })).toMatchObject({ ok: false, reason: "same_key_id_as_other_signer" });
    expect(off({ ...baseEnv, [APP.KID]: "job-1" })).toMatchObject({ ok: false, reason: "same_key_id_as_other_signer" });
  });
  it("is off when its public key equals the git ticket's or the runner job signer's, under another id", () => {
    expect(off({ ...baseEnv, [APP.PEM]: pemOf(gitKey) })).toMatchObject({ ok: false, reason: "same_key_as_other_signer" });
    expect(off({ ...baseEnv, [APP.PEM]: pemOf(runnerKey) })).toMatchObject({ ok: false, reason: "same_key_as_other_signer" });
  });
  it("publishes the current key alone, or the current and the previous, and never a third or another signer's key", () => {
    const only = signer();
    expect(only.jwks.keys.map((k) => k.kid)).toEqual(["app-key-1"]);
    const old = createPublicKey(newKey()).export({ format: "jwk" });
    const prev = JSON.stringify({ ...old, kid: "app-key-0" });
    expect(signer({ ...baseEnv, [APP.PREV]: prev }).jwks.keys.map((k) => k.kid)).toEqual(["app-key-1", "app-key-0"]);
    const gitPublic = createPublicKey(gitKey).export({ format: "jwk" });
    for (const bad of [JSON.stringify({ ...gitPublic, kid: "app-key-0" }), JSON.stringify({ ...old, kid: "git-1" }), JSON.stringify({ ...old, kid: "app-key-1" }), JSON.stringify({ ...old, kid: "app-key-0", d: "x" }), "{}", "[1]"]) {
      expect(off({ ...baseEnv, [APP.PREV]: bad }), bad).toMatchObject({ ok: false, reason: expect.stringMatching(/invalid|same_key/) });
    }
  });
  it("is reported by the env report, by the variable's name, when it collides", () => {
    const env = { ...baseEnv, [APP.KID]: "git-1", FX_USERCONTENT_DOMAIN: "apps.usercontent-fake.test" };
    const report = evaluateEnv(ENV_MANIFEST, { ...env }, "staging");
    expect(report.invalidOptional).toContainEqual({ name: APP.KID, reason: "same_key_id_as_other_signer" });
    expect(JSON.stringify(report)).not.toContain("BEGIN");
  });
});

/** A verifier that shares no code with the signer: it reads the JWKS over HTTP, imports the JWK and checks the signature with Node's crypto only. */
async function verifyIndependently(token: string, base: string, expectedAud: string, now: number): Promise<"ok" | "kid" | "signature" | "aud" | "expired"> {
  const jwks = (await (await fetch(`${base}/.well-known/jwks.json`)).json()) as { keys: { kid: string; kty: string; crv: string; x: string }[] };
  const [h, p, s] = token.split(".");
  const header = JSON.parse(Buffer.from(h!, "base64url").toString()) as { kid: string; alg: string };
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== "EdDSA") return "kid";
  const key = createPublicKey({ key: jwk, format: "jwk" });
  if (!verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s!, "base64url"))) return "signature";
  const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { aud: string; exp: number };
  if (claims.aud !== expectedAud) return "aud";
  if (claims.exp <= now) return "expired";
  return "ok";
}

describe("FA-09 item 29: an independent verifier over real HTTP", () => {
  let server: Server;
  let base = "";
  beforeEach(async () => {
    for (const [k, v] of Object.entries(baseEnv)) vi.stubEnv(k, v);
    server = createServer((req, res) => {
      void (async () => {
        const out = req.url === "/.well-known/jwks.json" ? GET() : new Response(null, { status: 404 });
        res.writeHead(out.status, Object.fromEntries(out.headers));
        res.end(Buffer.from(await out.arrayBuffer()));
      })();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((r) => server.close(r));
  });
  const nowSec = () => Math.floor(Date.now() / 1000);

  it("accepts a minted token", async () => {
    const { token } = await mintAppToken(signer(), input, new Date());
    expect(await verifyIndependently(token, base, input.audience, nowSec())).toBe("ok");
  });
  it("rejects a token for another audience", async () => {
    const { token } = await mintAppToken(signer(), input, new Date());
    expect(await verifyIndependently(token, base, "https://other.example.test", nowSec())).toBe("aud");
  });
  it("rejects an expired token", async () => {
    const { token } = await mintAppToken(signer(), input, new Date(Date.now() - 600_000));
    expect(await verifyIndependently(token, base, input.audience, nowSec())).toBe("expired");
  });
  it("rejects a tampered payload", async () => {
    const { token } = await mintAppToken(signer(), input, new Date());
    const [h, p, s] = token.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, acct: ID(99) })).toString("base64url");
    expect(await verifyIndependently(`${h}.${forged}.${s}`, base, input.audience, nowSec())).toBe("signature");
  });
  it("rejects an unknown kid", async () => {
    const other = loadAppTokenSigner({ ...baseEnv, [APP.KID]: "app-key-unknown" });
    if (!other.ok) throw new Error("setup");
    const { token } = await mintAppToken(other.signer, input, new Date());
    expect(await verifyIndependently(token, base, input.audience, nowSec())).toBe("kid");
  });
  it("rejects a token signed with the git ticket key, even one that names the app's kid", async () => {
    const forged = await new SignJWT({ ...input, aud: input.audience }).setProtectedHeader({ alg: "EdDSA", kid: "app-key-1" }).setExpirationTime("2m").sign(gitKey);
    expect(await verifyIndependently(forged, base, input.audience, nowSec())).toBe("signature");
  });
  it("serves only the public half and never the git ticket key; answers 404 with no body when off", async () => {
    const body = await (await fetch(`${base}/.well-known/jwks.json`)).text();
    expect(body).not.toContain('"d"');
    expect(JSON.parse(body).keys).toHaveLength(1);
    expect(body).not.toContain((createPublicKey(gitKey).export({ format: "jwk" }) as { x: string }).x);
    vi.stubEnv(APP.KID, "git-1");
    const res = await fetch(`${base}/.well-known/jwks.json`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });
});
