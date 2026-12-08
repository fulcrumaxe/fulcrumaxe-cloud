/**
 * What the test apps listen with on the inherited descriptor 3: a server that answers the runner's health path (FU-638) with a 2xx, as FE-04's template does. esbuild bundles it into each hostile app.
 * `mute` accepts connections and never answers, so a service that listens but never serves cannot read as running.
 */
import http from "node:http";
import net from "node:net";
import { APP_HEALTH_PATH } from "@fulcrumaxe/runner-protocol";

export function serveHealth(fd: number, mute = false): void {
  if (mute) {
    net.createServer((socket) => socket.on("error", () => undefined)).listen({ fd });
    return;
  }
  http.createServer((req, res) => res.writeHead(req.url === APP_HEALTH_PATH ? 200 : 404).end("ok\n")).listen({ fd });
}
