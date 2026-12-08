import { AppBotLoginError, readAppBotLogin, type AppBotLoginInput } from "./appBotLogin.js";

/**
 * The identity GitHub gives our App as an author of Discussions, issues and pull requests, in the two forms the engine's intake gate needs: the bot's login as GraphQL names it (the App's slug, with
 * no `[bot]`) and the bot's immutable node id (`BOT_...`, what GraphQL reports as the author's `id`). The engine trusts an App author by that node id only, never by login, so the cloud hands the
 * engine this pair when it installs the engine into a project.
 *
 * Two reads, both fixed text on failure: the App's slug (`readAppBotLogin`, GET /app with the App's JWT) and then the bot user `GET /users/<slug>[bot]`, whose `node_id` is the id wanted. The answer is refused
 * unless the user is typed `Bot`, its login is exactly `<slug>[bot]`, and the node id has the shape GitHub gives bots, so a bad answer cannot name another account. The id of a bot never changes, so
 * it is remembered for an hour per App and slug; a rename of the App answers a different slug, which is a different key.
 */
export const BOT_IDENTITY_TTL_MS = 60 * 60_000;
export const BOT_NODE_ID = /^BOT_[A-Za-z0-9_-]{4,64}$/;

export interface AppBotIdentityInput extends AppBotLoginInput {
  /**
   * An installation access token for the bot-user read. GitHub's anonymous limit (60 an hour for an address) is shared by every tenant on the same egress, so the read goes out with the repository's own
   * installation token, which draws on the authenticated limit. Absent: the read is anonymous. The token is only ever put in this one request's `authorization` header and never in an error.
   */
  userToken?: () => Promise<string>;
}

export interface AppBotIdentity {
  /** The bot's login as GraphQL shows it: the App's slug. */
  login: string;
  /** The bot's immutable GraphQL node id. */
  node_id: string;
}

const remembered = new Map<string, { identity: AppBotIdentity; until: number }>();

/** Forgets every remembered identity (tests). */
export function clearAppBotIdentityCache(): void {
  remembered.clear();
}

export async function readAppBotIdentity(input: AppBotIdentityInput): Promise<AppBotIdentity> {
  const now = (input.now ?? Date.now)();
  const slugBot = await readAppBotLogin(input); // `<slug>[bot]`, or a fixed AppBotLoginError
  const login = slugBot.slice(0, -"[bot]".length);
  const key = `${input.appId}:${login}`;
  const hit = remembered.get(key);
  if (hit && hit.until > now) return hit.identity;
  try {
    const token = input.userToken === undefined ? undefined : await input.userToken();
    if (token !== undefined && (typeof token !== "string" || token === "")) throw new AppBotLoginError();
    const res = await (input.fetchImpl ?? fetch)(`https://api.github.com/users/${encodeURIComponent(slugBot)}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "fulcrumaxe-cloud", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) throw new AppBotLoginError();
    const body = (await res.json()) as { login?: unknown; type?: unknown; node_id?: unknown } | null;
    if (!body || body.type !== "Bot" || body.login !== slugBot || typeof body.node_id !== "string" || !BOT_NODE_ID.test(body.node_id)) throw new AppBotLoginError();
    const identity = { login, node_id: body.node_id };
    remembered.set(key, { identity, until: now + BOT_IDENTITY_TTL_MS });
    return identity;
  } catch {
    // fx-swallow-ok: the cause can carry a response; only the fixed error survives
    throw new AppBotLoginError();
  }
}
