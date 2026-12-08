/**
 * Forge FA-15: one HTTP request to a backend over its Unix socket, and nothing else. It cannot name a host or a port: the only address is a socket path the caller has already checked. No redirect is followed,
 * the reply is read to a hard byte cap (an answer over it is abandoned unread), and a request that does not finish in time is torn down. The reply's headers are returned as the backend sent them; deciding
 * which of them may travel on is the forwarder's job, in `appRelayForwarder.ts`.
 */
import http from "node:http";

export interface UnixRequest {
  socketPath: string;
  method: string;
  /** Sent exactly as given: never decoded, joined or normalised here. */
  path: string;
  headers: Record<string, string>;
  body: Buffer | null;
  maxBytes: number;
  timeoutMs: number;
}
export type UnixReply =
  | { kind: "reply"; status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }
  | { kind: "too_large" }
  | { kind: "error"; reason: "unreachable" | "timeout" | "protocol" };

export type UnixRequester = (request: UnixRequest) => Promise<UnixReply>;

export const unixRequest: UnixRequester = (r) =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (reply: UnixReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(reply);
    };
    let req: http.ClientRequest | undefined;
    const timer = setTimeout(() => (req?.destroy(), finish({ kind: "error", reason: "timeout" })), r.timeoutMs);
    try {
      req = http.request({ socketPath: r.socketPath, method: r.method, path: r.path, headers: r.headers, agent: false, setHost: false }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > r.maxBytes) {
            finish({ kind: "too_large" });
            req?.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => finish({ kind: "reply", status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", () => finish({ kind: "error", reason: "protocol" }));
      });
    } catch {
      // fx-swallow-ok: a request the http module refuses to build (a character it will not send) is answered as a closed word; nothing of the error is kept
      return finish({ kind: "error", reason: "protocol" });
    }
    req.on("error", (error: NodeJS.ErrnoException) => finish({ kind: "error", reason: error.code === "ECONNREFUSED" || error.code === "ENOENT" || error.code === "ECONNRESET" || error.code === "EPIPE" ? "unreachable" : "protocol" }));
    req.end(r.body ?? undefined);
  });
