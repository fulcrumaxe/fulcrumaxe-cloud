/**
 * The fake repositories over git's smart HTTP on a loopback port, so the product's own publish script can fetch from the private one and push to the public one.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function serveRepos(repos: Map<string, { dir: string }>): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://loopback");
    const hit = /^\/([^/]+\/[^/]+)\.git(\/.*)$/.exec(url.pathname);
    const repo = hit ? repos.get(hit[1]!) : undefined;
    if (!repo) return void res.writeHead(404).end();
    const backend = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: repo.dir,
        PATH_INFO: hit![2]!,
        GIT_HTTP_EXPORT_ALL: "1",
        // A named user is what lets the backend accept a push.
        REMOTE_USER: "rehearsal",
        REQUEST_METHOD: req.method!,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      } as unknown as NodeJS.ProcessEnv,
    });
    req.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (c: Buffer) => chunks.push(c));
    backend.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      const headers = out.subarray(0, split).toString("utf8").split("\r\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()] as const);
      const status = headers.find(([k]) => k.toLowerCase() === "status");
      res.writeHead(status ? Number(status[1].split(" ")[0]) : 200, Object.fromEntries(headers.filter(([k]) => k.toLowerCase() !== "status")));
      res.end(out.subarray(split + 4));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
}
