/**
 * The hostile app of the FA-12b1 suite (S-8 to S-11). esbuild bundles this file and the bundle runs as an install's entry inside the real sandbox. `SCENARIO` picks what it does; every one of
 * them first listens on the inherited descriptor 3, so the supervisor sees a healthy service.
 */
import { fork, spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import http from "node:http";
import { CHURN_PY, HOLDER_PY, PY_HTTP_APP } from "./diskHolders.js";
import { MULTIPROCESSING_PY, selfUnmappingElf } from "./diskElf.js";
import { randomBytes } from "node:crypto";
import { serveHealth } from "./healthServe.js";
import os from "node:os";
import { Worker, isMainThread } from "node:worker_threads";

const env = process.env as Record<string, string>;
const MIB = 1024 * 1024;

/** The child of the `ipc` scenario: answers a plain message, and reports a message that carries a handle if one ever arrives. */
function ipcChild(): void {
  process.on("message", (message: unknown, handle?: unknown) => {
    if (message === "ping") process.send?.("pong");
    if (message === "handle") process.send?.(handle === undefined ? "no-handle" : "got-handle");
  });
}

function main(): void {
  // The busy-loop app spins its main thread, so a worker thread answers for it (the health probe needs an answer; the CPU quota is what the scenario tests).
  if (env["SCENARIO"] === "cpu") new Worker('require("node:http").createServer((q,s)=>s.end("ok")).listen({fd:3})', { eval: true });
  else if (env["SCENARIO"] !== "http-python") serveHealth(3, env["SCENARIO"] === "mute");
  const python = (source: string, args: string[], fd3 = false): void => void spawn(env["SANDBOX_PY"] as string, ["-I", "-c", source, ...args], { stdio: ["ignore", "inherit", "inherit", ...(fd3 ? [3] : [])] }).on("error", (error) => console.error(`python did not start: ${error.message}`));
  switch (env["SCENARIO"]) {
    case "crash":
      setTimeout(() => process.exit(1), 300);
      return;
    case "oom": {
      // Grows 16 MiB every 50 ms and touches every page, so the scope's memory limit is hit within seconds.
      const keep: Buffer[] = [];
      setInterval(() => keep.push(Buffer.alloc(16 * MIB, 1)), 50);
      return;
    }
    case "cpu": {
      for (let i = 0; i < Math.min(4, os.availableParallelism()); i++) new Worker("for(;;){}", { eval: true });
      for (;;) {
        // the main thread spins too
      }
    }
    case "disk-big": {
      const fd = fs.openSync("/data/big", "w");
      const chunk = Buffer.alloc(MIB, 2);
      for (let i = 0; i < Number(env["DISK_MB"]) * 2; i++) fs.writeSync(fd, chunk);
      return;
    }
    case "hold": {
      // FU-637: a native-code-capable app hides 8 MiB in a file that is unlinked and held in a way the descriptor table of the main thread does not show (the mode is HOLD).
      python(HOLDER_PY, [env["HOLD"] as string]);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "chmod": {
      // The security review's evasion: 9 MiB in three files under a directory the app then makes unreadable (MODE: 000, 400 or 100), or under the data directory itself made unreadable (ROOT=1). The files are the runner's own user's, so the app may.
      fs.mkdirSync("/data/h");
      for (let i = 0; i < 3; i++) fs.writeFileSync(`/data/h/f${i}`, randomBytes(3 * MIB));
      const mode = parseInt(env["MODE"] as string, 8);
      fs.chmodSync(env["ROOT"] === "1" ? "/data" : "/data/h", mode);
      console.log(`H:${JSON.stringify({ chmod: env["MODE"] })}`);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "exe": {
      // The security review's evasion: an executable of exactly the disk limit that unmaps its own image, run and unlinked: the file is held only as the process's executable.
      fs.writeFileSync("/data/prog", selfUnmappingElf(Number(env["EXE_MB"]) * MIB, randomBytes), { mode: 0o755 });
      const child = spawn("/data/prog", [], { stdio: "ignore" });
      child.on("error", (error: NodeJS.ErrnoException) => console.log(`H:${JSON.stringify({ error: error.code })}`));
      setTimeout(() => {
        fs.unlinkSync("/data/prog");
        console.log(`H:${JSON.stringify({ exe: "held" })}`);
      }, 500);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "ipc": {
      // Node's own child-process channel runs over a socket pair and sends with write/writev: plain messages work. A message that carries a handle needs sendmsg, which the filter refuses.
      const server = net.createServer();
      server.listen("/tmp/ipc.sock", () => {
        const child = fork(process.argv[1] as string, [], { env: { ...process.env, IPC_ROLE: "child" } });
        const said: string[] = [];
        let callback: string | undefined;
        child.on("message", (m) => said.push(String(m)));
        child.on("error", (error: NodeJS.ErrnoException) => said.push(`error:${error.code}`));
        child.send("ping");
        setTimeout(() => child.send("handle", server, (error: Error | null) => (callback = error === null ? "ok" : "error")), 500);
        setTimeout(() => console.log(`R:${JSON.stringify({ said, callback })}`), 3000);
      });
      setInterval(() => undefined, 1e6);
      return;
    }
    case "multiprocessing": {
      python(MULTIPROCESSING_PY, []);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "churn": {
      python(CHURN_PY, []);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "http-python": {
      python(PY_HTTP_APP, [], true);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "http-node": {
      // The health server is up (above); this adds one egress-style request: a CONNECT to this app's own Unix-socket server, as FA-13's egress proxy is reached.
      const egress = http.createServer();
      egress.on("connect", (_req, socket) => socket.end("HTTP/1.1 200 Connection established\r\n\r\n"));
      egress.listen("/tmp/egress.sock", () => {
        const request = http.request({ socketPath: "/tmp/egress.sock", method: "CONNECT", path: "example.com:443" });
        request.on("connect", (response, socket) => (console.log(`R:${JSON.stringify({ connect: response.statusCode })}`), socket.destroy()));
        request.on("error", (error: NodeJS.ErrnoException) => console.log(`R:${JSON.stringify({ error: error.code })}`));
        request.end();
      });
      setInterval(() => undefined, 1e6);
      return;
    }
    case "disk-unlinked": {
      // Opens files, unlinks them and keeps writing: the data directory shows nothing, and no single file is over the size limit.
      for (let f = 0; f < Number(env["FILES"]); f++) {
        const fd = fs.openSync(`/data/hidden${f}`, "w");
        fs.unlinkSync(`/data/hidden${f}`);
        for (let i = 0; i < Number(env["EACH_MB"]); i++) fs.writeSync(fd, Buffer.alloc(MIB, 4));
      }
      setInterval(() => undefined, 1e6);
      return;
    }
    case "disk-small": {
      fs.mkdirSync("/data/s");
      for (let i = 0; i < Number(env["FILES"]); i++) fs.writeFileSync(`/data/s/f${i}`, Buffer.alloc(4096, 3));
      setInterval(() => undefined, 1e6);
      return;
    }
    case "disk-many": {
      for (let d = 0; d < 101; d++) {
        fs.mkdirSync(`/data/d${d}`);
        for (let f = 0; f < 1000; f++) fs.closeSync(fs.openSync(`/data/d${d}/e${f}`, "w"));
      }
      setInterval(() => undefined, 1e6);
      return;
    }
    case "flood": {
      const line = Buffer.from(`${env["MARK"]}${"x".repeat(1000)}\n`);
      const block = Buffer.concat(Array.from({ length: 1000 }, () => line));
      let left = Number(env["FLOOD_MB"]);
      const pump = (): void => {
        while (left > 0) {
          left--;
          if (!process.stdout.write(block)) return void process.stdout.once("drain", pump);
        }
        setInterval(() => undefined, 1e6);
      };
      pump();
      return;
    }
    default:
      setInterval(() => undefined, 1e6);
  }
}

if (process.env["IPC_ROLE"] === "child") ipcChild();
else if (isMainThread) main();
