import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { clearAppBotLoginCache } from "../src/appBotLogin.js";
import { AppBotIdError, BOT_ID_TTL_MS, clearAppBotIdCache, readAppBotUserId } from "../src/appBotId.js";

/** D#845 TR-10: the bot's numeric user id, read the way the login is (`GET /app`) and then `GET /users/<login>`. */
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

type Reply = { status: number; body: unknown } | Error;
function fakeFetch(users: Reply, seen: string[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push(url);
    const h = init.headers as Record<string, string>;
    // The real service refuses a request without a User-Agent or the JSON media type.
    if (!h["user-agent"] || h.accept !== "application/vnd.github+json") return new Response("{}", { status: 403 });
    if (url === "https://api.github.com/app") return new Response(JSON.stringify({ id: 123, slug: "fulcrumaxe-team" }), { status: 200 });
    if (users instanceof Error) throw users;
    return new Response(JSON.stringify(users.body), { status: users.status });
  }) as typeof fetch;
}
const ok = { status: 200, body: { id: 987654, login: "fulcrumaxe-team[bot]", type: "Bot" } } as const;
const read = (f: typeof fetch, extra: { now?: () => number } = {}) => readAppBotUserId({ appId: "123", privateKeyPem: pem, fetchImpl: f, ...extra });

describe("readAppBotUserId", () => {
  beforeEach(() => {
    clearAppBotLoginCache();
    clearAppBotIdCache();
  });

  it("answers the numeric id of <slug>[bot], asking /app and then /users with the brackets encoded", async () => {
    const seen: string[] = [];
    expect(await read(fakeFetch(ok, seen))).toBe(987654);
    expect(seen).toEqual(["https://api.github.com/app", "https://api.github.com/users/fulcrumaxe-team%5Bbot%5D"]);
  });

  it("remembers the id for ten minutes, then asks again", async () => {
    const seen: string[] = [];
    const f = fakeFetch(ok, seen);
    let now = 5_000_000;
    await read(f, { now: () => now });
    now += BOT_ID_TTL_MS - 1;
    await read(f, { now: () => now });
    expect(seen.filter((u) => u.includes("/users/"))).toHaveLength(1);
    now += 2;
    clearAppBotLoginCache();
    await read(f, { now: () => now });
    expect(seen.filter((u) => u.includes("/users/"))).toHaveLength(2);
  });

  it("refuses a user that is not a bot, another login, an id that is not a positive integer, a non-200 and a transport error, all with the same fixed error", async () => {
    const bad: Reply[] = [
      { status: 200, body: { id: 5, login: "fulcrumaxe-team[bot]", type: "User" } },
      { status: 200, body: { id: 5, login: "someone-else[bot]", type: "Bot" } },
      { status: 200, body: { id: "987654", login: "fulcrumaxe-team[bot]", type: "Bot" } },
      { status: 200, body: { id: 0, login: "fulcrumaxe-team[bot]", type: "Bot" } },
      { status: 200, body: { id: 1.5, login: "fulcrumaxe-team[bot]", type: "Bot" } },
      { status: 200, body: null },
      { status: 404, body: { message: "Not Found" } },
      new Error("ECONNRESET 140.82.112.5"),
    ];
    for (const reply of bad) {
      clearAppBotLoginCache();
      clearAppBotIdCache();
      const error = await read(fakeFetch(reply)).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(AppBotIdError);
      expect((error as Error).message).not.toContain("ECONNRESET");
    }
  });
});
