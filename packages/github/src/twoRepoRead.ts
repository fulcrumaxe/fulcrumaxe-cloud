import { GH_OWNER_LOGIN_RE, GH_REPO_NAME_RE } from "./eventMapper.js";
import { createSetupPushPort, type SetupPushDeps } from "./setupPush.js";

/**
 * D#845 FU-559 item 1: the GitHub reads of the two-repo check (`TwoRepoGithub.get`) made with real installation tokens. One `two_repo_check_read` token (`administration: read` and `metadata: read`, ONE repository, minted fresh) per repository the
 * check touches, minted on first use and all revoked by `close()`, which the caller runs when the check is done. The host is fixed; a path is checked against a closed shape before it is joined to a validated owner and name; a redirect, a
 * timeout, a body over 1 MB or a repository that was not named when the port was opened is a throw, which the check turns into `github_unavailable`. A token is never in an error and never returned.
 */
export interface TwoRepoReadTarget {
  /** Our own row id of the repository (what the installation resolver is asked for). */
  id: string;
  owner: string;
  name: string;
}

export interface TwoRepoReadPort {
  get(repo: { owner: string; name: string }, path: string): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

export interface TwoRepoReadDeps extends SetupPushDeps {
  apiOrigin?: string;
}

const READ_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1_048_576;
/** `""`, or `/` and URL-safe segments, with at most the query pairs the check itself builds (`per_page`, `includes_parents`). Nothing else gets through. */
const PATH_RE = /^(\/[A-Za-z0-9._~%-]+)*(\?[A-Za-z0-9_]+=[A-Za-z0-9_]+(&[A-Za-z0-9_]+=[A-Za-z0-9_]+)*)?$/;
/** A segment that is only dots (`.`, `..`) or an encoded dot (`%2e`) would walk out of the repository's own path. */
const climbs = (path: string): boolean => path.split(/[/?]/).some((segment) => /^\.+$/.test(segment) || /%2e/i.test(segment));

/** The body as text, read as a stream with a running size: it stops (and cancels the rest) the moment more than the cap has arrived, so an answer with no `content-length` is never buffered whole before it is judged. */
async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("twoRepoRead: too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(all);
}

export function createTwoRepoReadPort(deps: TwoRepoReadDeps, targets: readonly TwoRepoReadTarget[]): TwoRepoReadPort {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = deps.apiOrigin ?? "https://api.github.com";
  const port = createSetupPushPort(deps, "two_repo_check_read");
  const keyOf = (r: { owner: string; name: string }): string => `${r.owner}/${r.name}`.toLowerCase();
  const known = new Map(targets.map((t) => [keyOf(t), t]));
  const tokens = new Map<string, string>();
  return {
    async get(repo, path) {
      const target = known.get(keyOf(repo));
      if (target === undefined || !GH_OWNER_LOGIN_RE.test(target.owner) || !GH_REPO_NAME_RE.test(target.name) || !PATH_RE.test(path) || climbs(path)) throw new Error("twoRepoRead: refused");
      let token = tokens.get(target.id);
      if (token === undefined) {
        token = (await port.mint(target)).token;
        tokens.set(target.id, token);
      }
      const res = await fetchImpl(`${origin}/repos/${target.owner}/${target.name}${path}`, {
        method: "GET",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "fulcrumaxe-cloud", "x-github-api-version": "2022-11-28" },
        redirect: "error",
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Error("twoRepoRead: too large");
      const text = await readCapped(res);
      let body: unknown = null;
      if (text !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          // fx-swallow-ok: a body that is not JSON is `null`, which no check step accepts as an answer
          body = null;
        }
      }
      return { status: res.status, body };
    },
    async close() {
      const all = [...tokens.values()];
      tokens.clear();
      await Promise.all(all.map((t) => port.revoke(t)));
    },
  };
}
