import { resolveChecked } from "@fx/net-guard";
import { nodeHttpsPinnedRequester, type PinnedRequester } from "../app/api/gh-proxy/[...path]/handler";

/**
 * D#598 P8d-1: the `fetch` the Vercel env-name adapter goes out through (CWE-918). It does what `createPinnedAppFetch`
 * (lib/github/installationHttp.ts) does for GitHub: the host is resolved and checked by the net guard (`resolveChecked`: no private,
 * loopback or link-local address), and the socket is connected to that one validated address by the pinned connector, with SNI and Host
 * kept as `api.vercel.com`, over verified TLS. It is not the global `fetch`.
 *
 * It sends three kinds of request: `GET https://api.vercel.com/v10/projects/<name>/env[?query]`, the token check and project-name read `GET https://api.vercel.com/v10/projects?limit=&teamId=`, and (P8d-3a) the team's display name `GET https://api.vercel.com/v2/teams/<team id>` with no query. Any other scheme, host, port, credentials,
 * fragment, path or method is refused before anything is resolved or sent, and so is a query that asks for `decrypt=true`. A redirect is never
 * followed (the token would travel with it). The caller's abort signal ends both the wait for headers and the body read.
 */
const HOST = "api.vercel.com";
const PATH_RE = /^\/v10\/projects\/[a-z0-9._-]{1,100}\/env$/;
const CHECK_PATH = "/v10/projects";
const OAUTH_TOKEN_PATH = "/login/oauth/token";
const TEAM_PATH_RE = /^\/v2\/teams\/team_[A-Za-z0-9]{1,64}$/;

function abortable(stream: ReadableStream<Uint8Array>, signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal === undefined) return;
      onAbort = () => {
        controller.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => undefined);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      await reader.cancel(reason);
    },
  });
}

export function createPinnedVercelFetch(deps: { resolveUpstream?: (host: string) => Promise<string[]>; forwardPinned?: PinnedRequester } = {}): typeof fetch {
  const resolveUpstream = deps.resolveUpstream ?? ((host: string) => resolveChecked(host));
  const forwardPinned = deps.forwardPinned ?? nodeHttpsPinnedRequester;
  return (async (input: unknown, init?: RequestInit) => {
    const refuse = (why: string): never => {
      throw new Error(`pinned vercel fetch: ${why}`);
    };
    const method = init?.method ?? "GET";
    // AR-06: the one write is the sign-in token endpoint (code and refresh exchanges), a form body of at most 8 KB. Every other request is a bodiless GET.
    const tokenPost = method === "POST";
    if (method !== "GET" && !tokenPost) refuse("only GET");
    if (!tokenPost && init?.body !== undefined && init.body !== null) refuse("no request body");
    if (tokenPost && (typeof init?.body !== "string" || init.body.length === 0 || init.body.length > 8192)) refuse("the token request needs a short form body");
    let url: URL;
    try {
      url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : "");
    } catch {
      // fx-swallow-ok: an address that does not parse is refused with the fixed message below
      return refuse("not a URL");
    }
    if (url.protocol !== "https:" || url.hostname !== HOST || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") refuse("only https://api.vercel.com");
    if (tokenPost) {
      if (url.pathname !== OAUTH_TOKEN_PATH || url.search !== "") refuse("POST only to /login/oauth/token");
    } else if (url.pathname === CHECK_PATH) {
      // P8d-2: the connect-time token check, `GET /v10/projects?limit=&teamId=` (can this token list projects), with no other query key.
      if ([...url.searchParams.keys()].some((k) => k !== "limit" && k !== "teamId")) refuse("only limit and teamId on /v10/projects");
    } else if (TEAM_PATH_RE.test(url.pathname)) {
      if (url.search !== "") refuse("no query on /v2/teams/<team id>");
    } else if (!PATH_RE.test(url.pathname)) refuse("only /v10/projects/<name>/env");
    if (url.searchParams.getAll("decrypt").some((v) => v !== "false")) refuse("decrypt is never requested");
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const addresses = await resolveUpstream(HOST);
    const address = addresses[0];
    if (address === undefined) return refuse("no address");
    const aborted = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const res = await Promise.race([forwardPinned({ host: HOST, address, method, path: `${url.pathname}${url.search}`, headers, body: tokenPost ? new TextEncoder().encode(init!.body as string) : null }), aborted]);
    if (res.status >= 300 && res.status < 400) {
      await res.bodyStream?.cancel().catch(() => undefined);
      return refuse("redirect refused");
    }
    return new Response(res.bodyStream === null ? null : abortable(res.bodyStream, signal), { status: res.status });
  }) as typeof fetch;
}
