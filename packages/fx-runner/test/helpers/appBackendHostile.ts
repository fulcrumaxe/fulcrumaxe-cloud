/**
 * The hostile app of the FA-12b2 suites (S-12 to S-13). esbuild bundles this file and the bundle runs as an install's entry inside the real sandbox. It listens on the inherited descriptor 3 first, so the
 * supervisor sees a healthy service. `links` fills `/data` with what a hostile app would leave for the runner's own file handling to trip over, then writes `/data/done`.
 */
import fs from "node:fs";
import net from "node:net";

const env = process.env as Record<string, string>;

net.createServer((socket) => (socket.on("error", () => undefined), socket.end("pong\n"))).listen({ fd: 3 });
if (env["SCENARIO"] === "links") {
  // Links to the filesystem root, to the runner's state directory and to another install's directory (by the host paths the test gives); the same by a relative path; a loop; a dangling link; a very deep chain.
  fs.symlinkSync("/", "/data/to-root");
  fs.symlinkSync(env["LINK_STATE"] as string, "/data/to-state");
  fs.symlinkSync(env["LINK_OTHER"] as string, "/data/to-other");
  fs.symlinkSync(`${env["LINK_OTHER"]}/canary`, "/data/to-canary");
  fs.symlinkSync(".", "/data/loop");
  fs.symlinkSync("../../../../../..", "/data/up");
  fs.symlinkSync("nowhere", "/data/dangling");
  fs.mkdirSync(`/data/${"d/".repeat(Number(env["DEPTH"]))}`, { recursive: true });
  fs.writeFileSync("/data/small", Buffer.alloc(8192, 1));
  fs.writeFileSync("/data/done", "1");
}
setInterval(() => undefined, 1e6);
