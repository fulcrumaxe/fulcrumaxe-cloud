import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OPS_SESSION_AUDIENCE, signOpsSession, verifyOpsSession } from "../lib/session";

/** D#6 P3b: the app's verification session is signed with a key derived from the app's secret. The ops console must not take one. */
describe("D#6 P3b: a verification token on the ops console", () => {
  it("is rejected even where the console is given the same secret and the token names its audience", async () => {
    const secret = randomBytes(32).toString("hex");
    const env = { FX_OPS_SESSION_SECRET: secret };
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
    const at = Math.floor(Date.now() / 1000);
    const body = `${part({ alg: "HS256", kid: "fx-verify-v1" })}.${part({ typ: "fx-verify", run: randomUUID(), uid: randomUUID(), sid: randomUUID(), aud: OPS_SESSION_AUDIENCE, sub: randomUUID(), iat: at, exp: at + 600 })}`;
    const key = createHmac("sha256", secret).update("fx-verify-session-key-v1").digest();
    expect(await verifyOpsSession(`${body}.${createHmac("sha256", key).update(body).digest("base64url")}`, env)).toBeNull();
    // The control: the console's own session, under the same secret, is taken.
    expect(await verifyOpsSession(await signOpsSession(randomUUID(), env), env)).not.toBeNull();
  });
});
