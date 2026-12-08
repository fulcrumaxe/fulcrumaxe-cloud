import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadAppTokenSigner } from "../lib/appToken/signer";
import { createRelayTokenMinter, relayAudience } from "../lib/appToken/relayToken";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const env = { FX_APP_TOKEN_SIGNING_KEY_PEM: pem, FX_APP_TOKEN_KEY_ID: "app-key-1", FX_USERCONTENT_DOMAIN: "apps.usercontent-fake.test", FX_APP_ORIGIN: "https://app.example.test" };
const call = { userId: ID(1), accountId: ID(2), appId: ID(3), installId: ID(4) };
const parts = (t: string) => ({ header: JSON.parse(Buffer.from(t.split(".")[0]!, "base64url").toString()), payload: JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) });

/** D#473 FA-14.2: the relay's per-call token, checked the way the install's backend will: against the published key, with Node's crypto alone. */
describe("the relay's per-call token", () => {
  const now = new Date("2026-12-07T12:00:00Z");

  it("names this install's backend as its one audience, lives 120 s, and carries the backend:call scope and the cloud web origin as issuer, for every install", async () => {
    const t = parts(await createRelayTokenMinter(env, () => now)(call));
    expect(t.payload.aud).toBe(`fx-app-backend:${ID(4)}`);
    expect(t.payload.aud).toBe(relayAudience(ID(4)));
    expect(t.payload.exp - t.payload.iat).toBe(120);
    expect(t.payload).toMatchObject({ iss: "https://app.example.test", sub: ID(1), acct: ID(2), app: ID(3), inst: ID(4), scopes: ["backend:call"] });
    expect(t.header).toEqual({ alg: "EdDSA", typ: "fx-app-token+jwt", kid: "app-key-1" });
  });

  it("verifies with the published public key, for this audience only, and not once 120 s have passed", async () => {
    const token = await createRelayTokenMinter(env, () => now)(call);
    const setup = loadAppTokenSigner(env);
    if (!setup.ok) throw new Error("setup");
    const key = createPublicKey({ key: { ...setup.signer.jwks.keys[0]! }, format: "jwk" });
    const [h, p, s] = token.split(".");
    expect(verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s!, "base64url"))).toBe(true);
    const claims = parts(token).payload;
    const accepts = (aud: string, at: number) => claims.aud === aud && claims.exp > at;
    const t0 = Math.floor(now.getTime() / 1000);
    expect(accepts(relayAudience(ID(4)), t0 + 119)).toBe(true);
    expect(accepts(relayAudience(ID(4)), t0 + 120)).toBe(false);
    expect(accepts(relayAudience(ID(5)), t0)).toBe(false);
  });

  it("is checked by a verifier that shares no code with the signer: Node's crypto alone, against the published key, pinning iss, aud and the lifetime", async () => {
    const token = await createRelayTokenMinter({ ...env, FX_APP_ORIGIN: "https://app.example.test/" }, () => now)(call);
    const setup = loadAppTokenSigner(env);
    if (!setup.ok) throw new Error("setup");
    const jwk = setup.signer.jwks.keys[0]!;
    // What a backend does with the three values the runner gives it: the issuer is the cloud origin, the audience names the install.
    const verifyAs = (issuer: string, audience: string, at: number): boolean => {
      const [h, p, s] = token.split(".");
      const header = JSON.parse(Buffer.from(h!, "base64url").toString());
      const c = JSON.parse(Buffer.from(p!, "base64url").toString());
      const key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" });
      return header.alg === "EdDSA" && header.kid === jwk.kid && verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s!, "base64url")) && c.iss === issuer && c.aud === audience && c.exp > at && c.iat <= at && c.exp - c.iat === 120;
    };
    const t0 = Math.floor(now.getTime() / 1000);
    expect(verifyAs("https://app.example.test", `fx-app-backend:${ID(4)}`, t0 + 60)).toBe(true);
    expect(verifyAs(`https://${ID(4)}.apps.usercontent-fake.test`, `fx-app-backend:${ID(4)}`, t0 + 60)).toBe(false);
    expect(verifyAs("https://app.example.test", `fx-app-backend:${ID(5)}`, t0 + 60)).toBe(false);
    expect(verifyAs("https://app.example.test", `fx-app-backend:${ID(4)}`, t0 + 120)).toBe(false);
  });

  it("is a new token each time, and a minter with the signer or the origin off throws instead of signing", async () => {
    const mint = createRelayTokenMinter(env, () => now);
    expect(parts(await mint(call)).payload.jti).not.toBe(parts(await mint(call)).payload.jti);
    await expect(createRelayTokenMinter({ ...env, FX_APP_TOKEN_KEY_ID: undefined })(call)).rejects.toThrow(/signer is off/);
    await expect(createRelayTokenMinter({ ...env, FX_APP_ORIGIN: undefined })(call)).rejects.toThrow(/cloud web origin/);
    await expect(createRelayTokenMinter({ ...env, FX_APP_ORIGIN: "https://app.example.test/path" })(call)).rejects.toThrow(/cloud web origin/);
    await expect(createRelayTokenMinter({ ...env, FX_GIT_TICKET_KEY_ID: "app-key-1" })(call)).rejects.toThrow(/same_key_id/);
  });
});
