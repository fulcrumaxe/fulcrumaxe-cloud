/**
 * The hostile app of the FA-12b1 suite (S-8 to S-11). esbuild bundles this file and the bundle runs as an install's entry inside the real sandbox. `SCENARIO` picks what it does; every one of
 * them first listens on the inherited descriptor 3, so the supervisor sees a healthy service.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { Worker, isMainThread } from "node:worker_threads";

const env = process.env as Record<string, string>;
const MIB = 1024 * 1024;

function main(): void {
  net.createServer((socket) => (socket.on("error", () => undefined), socket.end("pong\n"))).listen({ fd: 3 });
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

if (isMainThread) main();
