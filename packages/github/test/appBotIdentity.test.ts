import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { AppBotLoginError, clearAppBotLoginCache } from "../src/appBotLogin.js";
import { BOT_IDENTITY_TTL_MS, clearAppBotIdentityCache, readAppBotIdentity } from "../src/appBotIdentity.js";

/**
 * The bot's login and node id the engine's intake gate pins. `GET /users/<slug>[bot]` is answered here with a response recorded from the real service
 * (fixtures/github-bot-user.recorded.json: the full body GitHub returned for an App's bot user, not a hand-written shape).
 */
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const recorded = JSON.parse(readFileSync(new URL("./fixtures/github-bot-user.recorded.json", import.meta.url), "utf8")) as { login: string; node_id: string };
const slug = recorded.login.replace(/\[bot\]$/, "");

function fakeFetch(users: { status: number; body: unknown } | Error, seen: string[] = [], appBody: unknown = { id: 123, slug }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push(url);
    const h = init.headers as Record<string, string>;
    // The real service refuses a request without a User-Agent or the JSON media type.
    if (!h["user-agent"] || h.accept !== "application/vnd.github+json") return new Response("{}", { status: 403 });
    if (url === "https://api.github.com/app") {
      if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(h.authorization ?? "")) return new Response("{}", { status: 401 });
      return new Response(JSON.stringify(appBody), { status: 200 });
    }
    if (users instanceof Error) throw users;
    // GitHub answers the encoded bot login; a literal `[` or `]` in the path is not what it is asked.
    if (url !== `https://api.github.com/users/${encodeURIComponent(`${slug}[bot]`)}`) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(users.body), { status: users.status });
  }) as typeof fetch;
}

describe("readAppBotIdentity", () => {
  beforeEach(() => {
    clearAppBotLoginCache();
    clearAppBotIdentityCache();
  });

  it("answers the slug and the immutable node id from the recorded real response", async () => {
    const seen: string[] = [];
    const identity = await readAppBotIdentity({ appId: "123", privateKeyPem: pem, fetchImpl: fakeFetch({ status: 200, body: recorded }, seen) });
    expect(identity).toEqual({ login: slug, node_id: recorded.node_id });
    expect(identity.node_id).toMatch(/^BOT_/);
    expect(seen).toEqual(["https://api.github.com/app", `https://api.github.com/users/${slug}%5Bbot%5D`]);
  });

  it("sends the installation token on the bot-user read only, and a token that cannot be had is the same fixed error", async () => {
    const auths: Array<string | undefined> = [];
    const inner = fakeFetch({ status: 200, body: recorded });
    const spy = (async (url: string, init: RequestInit) => (auths.push(url.includes("/users/") ? (init.headers as Record<string, string>).authorization : "app"), inner(url, init))) as unknown as typeof fetch;
    await readAppBotIdentity({ appId: "123", privateKeyPem: pem, fetchImpl: spy, userToken: async () => "ghs_installation_token" });
    expect(auths).toEqual(["app", "Bearer ghs_installation_token"]);
    clearAppBotIdentityCache();
    clearAppBotLoginCache();
    const error = await readAppBotIdentity({ appId: "123", privateKeyPem: pem, fetchImpl: inner, userToken: async () => { throw new Error("mint failed secret-key"); } }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AppBotLoginError);
    expect((error as Error).message).not.toContain("secret");
  });

  it("remembers the identity for an hour per App", async () => {
    let userCalls = 0;
    const inner = fakeFetch({ status: 200, body: recorded });
    const counting = (async (url: string, init: RequestInit) => (url.includes("/users/") && userCalls++, inner(url, init))) as unknown as typeof fetch;
    let now = 5_000_000;
    const read = () => readAppBotIdentity({ appId: "123", privateKeyPem: pem, fetchImpl: counting, now: () => now });
    await read();
    now += BOT_IDENTITY_TTL_MS - 1;
    await read();
    expect(userCalls).toBe(1);
    now += 2;
    await read();
    expect(userCalls).toBe(2);
  });

  it("refuses a user that is not the bot, a bad node id, a non-200 and a transport error, all with the same fixed error", async () => {
    const bad: Array<{ status: number; body: unknown } | Error> = [
      { status: 200, body: { ...recorded, type: "User" } },
      { status: 200, body: { ...recorded, login: "someone-else[bot]" } },
      { status: 200, body: { ...recorded, login: slug } },
      { status: 200, body: { ...recorded, node_id: "MDQ6VXNlcjE=" } },
      { status: 200, body: { ...recorded, node_id: undefined } },
      { status: 404, body: { message: "Not Found" } },
      new Error("ECONNRESET with-secret-material"),
    ];
    for (const reply of bad) {
      clearAppBotIdentityCache();
      const error = await readAppBotIdentity({ appId: "123", privateKeyPem: pem, fetchImpl: fakeFetch(reply) }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(AppBotLoginError);
      expect((error as Error).message).not.toContain("secret");
    }
  });

  it("a failed read of the App's own slug is the same fixed error and no user is asked", async () => {
    const seen: string[] = [];
    const error = await readAppBotIdentity({ appId: "999", privateKeyPem: pem, fetchImpl: fakeFetch({ status: 200, body: recorded }, seen, { id: 1, slug }) }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AppBotLoginError);
    expect(seen).toEqual(["https://api.github.com/app"]);
  });
});
