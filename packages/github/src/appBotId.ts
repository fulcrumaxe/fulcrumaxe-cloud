import { readAppBotLogin, type AppBotLoginInput } from "./appBotLogin.js";

/**
 * D#845 TR-10: the numeric GitHub user id of our App's bot (`<slug>[bot]`). The leak detector decides "is this the bot" by this id and never by a
 * login: a login is a name anyone may later hold or spoof in text, an id is what GitHub's `sender.id` and `user.id` carry. The login is read the
 * way `readAppBotLogin` reads it (`GET /app` with the App's own JWT), and `GET /users/<login>` answers the id. The answer is refused unless it is
 * a `Bot` whose login is the one asked for and whose id is a positive safe integer.
 *
 * Remembered per App for `BOT_ID_TTL_MS` (a bot's id never changes; the memory only saves calls). Every error is a fixed message with no cause.
 */
export const BOT_ID_TTL_MS = 10 * 60_000;

export class AppBotIdError extends Error {
  constructor() {
    super("appBotId: the bot's user id could not be read");
    this.name = "AppBotIdError";
  }
}

export interface AppBotIdInput extends AppBotLoginInput {
  /** Used for `GET /users/<login>` (it falls back to `fetchImpl`, then the global fetch). */
  userFetchImpl?: typeof fetch;
}

const remembered = new Map<string, { id: number; until: number }>();

/** Forgets every remembered id (tests). */
export function clearAppBotIdCache(): void {
  remembered.clear();
}

export async function readAppBotUserId(input: AppBotIdInput): Promise<number> {
  const now = (input.now ?? Date.now)();
  const hit = remembered.get(input.appId);
  if (hit && hit.until > now) return hit.id;
  try {
    const login = await readAppBotLogin(input);
    const res = await (input.userFetchImpl ?? input.fetchImpl ?? fetch)(`https://api.github.com/users/${encodeURIComponent(login)}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "fulcrumaxe-cloud" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) throw new AppBotIdError();
    const body = (await res.json()) as { id?: unknown; login?: unknown; type?: unknown } | null;
    if (!body || body.type !== "Bot" || typeof body.login !== "string" || body.login.toLowerCase() !== login.toLowerCase()) throw new AppBotIdError();
    if (typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1) throw new AppBotIdError();
    remembered.set(input.appId, { id: body.id, until: now + BOT_ID_TTL_MS });
    return body.id;
  } catch {
    // fx-swallow-ok: the cause can carry a key, a token or a response; only the fixed error survives
    throw new AppBotIdError();
  }
}
