import { readFileSync } from "node:fs";
import path from "node:path";
import { filesUnder } from "./srcFiles.js";

/** The one daemon file allowed to import `net` and call listen, named by its exact path relative to src/daemon (top level only, never a basename). It accepts only a validated UNIX socket path (see test/daemon/appBackendSocket.test.ts). */
export const NET_ALLOWLIST = ["appBackendSocket.ts"];

const BANNED_ANYWHERE = /from\s+["'](?:node:)?(?:http|https|http2|tls|dgram)["']/;
const BANNED_NET = /from\s+["'](?:node:)?net["']/;
const LISTEN_CALL = /\.listen\s*\(/;

/** Every violation of the daemon guard under `daemonDir`. The exemption lifts only the `net` import and the listen call for the allowlisted path; http, https, http2, tls and dgram stay banned everywhere. */
export function listenViolations(daemonDir: string): string[] {
  const found: string[] = [];
  for (const file of filesUnder(daemonDir)) {
    const text = readFileSync(file, "utf8");
    const exempt = NET_ALLOWLIST.includes(path.relative(daemonDir, file).split(path.sep).join("/"));
    if (BANNED_ANYWHERE.test(text)) found.push(`${file}: imports a module that can listen`);
    if (!exempt && BANNED_NET.test(text)) found.push(`${file}: imports net`);
    if (!exempt && LISTEN_CALL.test(text)) found.push(`${file}: calls listen`);
  }
  return found;
}
