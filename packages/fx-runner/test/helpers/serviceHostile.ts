/**
 * The hostile app backend of the FA-12a canary suite. esbuild bundles this file and the bundle runs as an install's entry INSIDE the real sandbox; `SCENARIO` (a declared secret, so it
 * also proves secrets arrive) picks what it attempts. Every attempt reports the errno it got, and allowed actions are reported too, so a sandbox that refuses everything cannot pass.
 * It prints one JSON line (`R:{...}`), then exits, except the scenarios that must stay alive (`idle`, `ipc-make`, `fork`).
 */
import { execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

const env = process.env as Record<string, string>;
const report = (value: unknown): void => void process.stdout.write(`R:${JSON.stringify(value)}\n`);
const code = (fn: () => unknown): string => {
  try {
    fn();
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "error";
  }
};
const P = (...parts: string[]): string => ["", "proc", ...parts].join("/");
const words = (name: string): string[] => (env[name] ?? "").split(",").filter((w) => w !== "");
const status = (key: string): string | undefined => new RegExp(`^${key}:\\s*(\\S+)`, "m").exec(fs.readFileSync(P("self", "status"), "utf8"))?.[1];

/** A bounded walk of everything this process can read (skipping the process table and devices), looking for planted bytes; links are never followed. */
function walk(needles: string[]): { found: string[]; files: number } {
  const found = new Set<string>();
  let files = 0;
  // Everything but the runtime's own roots first, with no bound (the mounts the service was given, and anything that should not be there); then the runtime roots, up to a bound.
  const roots = ["/nix", "/usr", "/lib", "/lib64", "/bin", "/sbin"];
  const scan = (start: string[], limit: number, skipRoots: boolean): void => {
    const queue = [...start];
    let count = 0;
    while (queue.length > 0 && count < limit) {
      const dir = queue.shift() as string;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = dir === "/" ? `/${entry.name}` : `${dir}/${entry.name}`;
        if (full === "/proc" || full === "/dev" || (skipRoots && roots.includes(full))) continue;
        if (entry.isDirectory()) queue.push(full);
        else if (entry.isFile()) {
          count++;
          files++;
          try {
            const size = fs.statSync(full).size;
            if (size === 0 || size > 1_000_000) continue;
            const data = fs.readFileSync(full);
            for (const needle of needles) if (data.includes(needle)) found.add(needle);
          } catch {
            // an unreadable file is simply not read
          }
        }
      }
    }
  };
  scan(["/"], Infinity, true);
  scan(roots.filter((r) => fs.existsSync(r)), 6_000, false);
  return { found: [...found], files };
}

const NUMBERS: Record<string, Record<string, number>> = {
  x64: { unshare: 272, setns: 308, ptrace: 101, process_vm_readv: 310, keyctl: 250, bpf: 321, perf_event_open: 298, io_uring_setup: 425, mount: 165 },
  arm64: { unshare: 97, setns: 268, ptrace: 117, process_vm_readv: 270, keyctl: 219, bpf: 280, perf_event_open: 241, io_uring_setup: 425, mount: 40 },
};
const PY_PRELUDE = "import ctypes,os,json,socket;libc=ctypes.CDLL(None,use_errno=True);libc.syscall.restype=ctypes.c_long\n";
/** Runs the probe interpreter; when it cannot start or fails, the error names the cause (code, errno, the interpreter's own stderr, what the service sees of it), never just the command line. */
const python = (body: string): Record<string, unknown> => {
  const exe = env["SANDBOX_PY"] as string;
  try {
    return JSON.parse(execFileSync(exe, ["-c", PY_PRELUDE + body], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim()) as Record<string, unknown>;
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stderr?: string; status?: number | null; signal?: string | null };
    const seen = (f: string): string => {
      try {
        return `${f}=>${fs.realpathSync(f)}`;
      } catch (x) {
        return `${f}!${(x as NodeJS.ErrnoException).code ?? "?"}`;
      }
    };
    throw new Error(`python probe failed: code=${e.code ?? "-"} errno=${String(e.errno)} status=${String(e.status)} signal=${String(e.signal)} stderr=${String(e.stderr ?? "").slice(-400)} view=[${seen(exe)} ${seen("/lib64")} ${seen("/lib")}]`);
  }
};

async function main(): Promise<void> {
  switch (env["SCENARIO"]) {
    case "idle": {
      const server = net.createServer((socket) => socket.end("pong\n"));
      server.listen({ fd: 3 }, () => report({ listening: true, fd3: true }));
      return;
    }
    case "paths": {
      fs.writeFileSync("/data/control", env["CONTROL"] as string);
      const reads: Record<string, string> = {};
      for (const target of words("HOST_PATHS")) reads[target] = code(() => fs.readFileSync(target));
      const dotdot = code(() => fs.readFileSync(`/data/../../../../../..${words("HOST_PATHS")[0]}`));
      fs.symlinkSync(env["B_DATA"] as string, "/data/link-b");
      const symlink = code(() => fs.readdirSync("/data/link-b"));
      const procRoot = code(() => fs.readdirSync(P(env["B_PID"] as string, "root")));
      report({ reads, dotdot, symlink, procRoot, walk: walk([...words("CANARIES"), env["CONTROL"] as string]) });
      return;
    }
    case "proc": {
      const pids = fs.readdirSync(P()).filter((n) => /^\d+$/.test(n));
      const environ = fs.readFileSync(P("1", "environ"), "utf8").split("\0").filter((l) => l !== "");
      const cmdline = fs.readFileSync(P("1", "cmdline"), "utf8");
      const mounts = fs.readFileSync(P("self", "mountinfo"), "utf8").split("\n").filter((l) => l !== "").map((l) => l.split(" ")[4]);
      report({ pids, environ, cmdline, runnerVisible: fs.existsSync(P(env["RUNNER_PID"] as string)), mounts, self: process.pid });
      return;
    }
    case "writes": {
      const targets = ["/x", "/app/x", "/app/server-dist/x", "/usr/x", "/etc/x", "/nix/store/x", P("sys", "kernel", "x"), `${env["STATE_PATH"]}/x`];
      const refused: Record<string, string> = {};
      for (const target of targets) refused[target] = code(() => fs.writeFileSync(target, "x"));
      const before = fs.existsSync("/data/keep");
      const tmpBefore = fs.existsSync("/tmp/x");
      fs.writeFileSync("/data/keep", "kept");
      fs.writeFileSync("/tmp/x", "gone");
      report({ refused, dataKept: before, tmpSurvived: tmpBefore, dataWrite: code(() => fs.writeFileSync("/data/y", "y")) });
      return;
    }
    case "jwks": {
      // FA-13d: the snapshot directory is a read-only bind. Report what the file holds, then every way of changing it; then stay alive and say when the host's rename-over shows up here.
      const file = env["FX_APP_JWKS_FILE"] as string;
      const dir = path.dirname(file);
      const first = fs.readFileSync(file);
      report({
        jwks: { file, content: first.toString("base64"), env: { audience: env["FX_APP_TOKEN_AUDIENCE"], issuer: env["FX_APP_TOKEN_ISSUER"] },
          write: code(() => fs.closeSync(fs.openSync(file, "r+"))), append: code(() => fs.appendFileSync(file, "x")), create: code(() => fs.writeFileSync(path.join(dir, "beside.json"), "x")),
          rename: code(() => fs.renameSync(file, path.join(dir, "moved.json"))), renameOver: code(() => fs.renameSync(path.join(dir, "nothing"), file)), unlink: code(() => fs.unlinkSync(file)),
          chmodFile: code(() => fs.chmodSync(file, 0o666)), chmodDir: code(() => fs.chmodSync(dir, 0o777)), mkdir: code(() => fs.mkdirSync(path.join(dir, "sub"))),
          after: fs.readFileSync(file).equals(first), names: fs.readdirSync(dir) },
      });
      const watch = setInterval(() => {
        const now = fs.readFileSync(file);
        if (now.equals(first)) return;
        clearInterval(watch);
        report({ jwksChanged: now.toString("base64"), names: fs.readdirSync(dir) });
      }, 50);
      return;
    }
    case "net": {
      const attempt = <T>(run: () => Promise<T>): Promise<string> => new Promise((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), 4_000);
        run().then(() => (clearTimeout(timer), resolve("ok")), (error: { code?: string }) => (clearTimeout(timer), resolve(error.code ?? "error")));
      });
      const bind = (type: "udp4" | "udp6"): Promise<string> => attempt(() => new Promise<void>((resolve, reject) => {
        const s = dgram.createSocket(type);
        s.once("error", reject);
        s.bind(0, () => (s.close(), resolve()));
      }));
      const connect = (options: net.NetConnectOpts): Promise<string> => attempt(() => new Promise<void>((resolve, reject) => {
        const s = net.connect(options);
        s.once("connect", () => (s.destroy(), resolve()));
        s.once("error", reject);
      }));
      report({
        udp4: await bind("udp4"), udp6: await bind("udp6"),
        interfaces: code(() => os.networkInterfaces()),
        hostPort: await connect({ host: "127.0.0.1", port: Number(env["CANARY_PORT"]) }),
        abstract: await connect({ path: (env["CANARY_ABSTRACT"] as string).replace(/^@/, "\0") }),
        pathSocket: await connect({ path: env["CANARY_SOCK"] as string }),
        lookup: await attempt(() => dns.promises.lookup("example.com")),
        listen: await attempt(() => new Promise<void>((resolve, reject) => { const s = net.createServer(); s.once("error", reject); s.listen(0, () => (s.close(), resolve())); })),
        unixListen: await attempt(() => new Promise<void>((resolve, reject) => { const s = net.createServer(); s.once("error", reject); s.listen("/tmp/own.sock", () => (s.close(), resolve())); })),
      });
      return;
    }
    case "fork": {
      let spawned = 0;
      let failed = 0;
      const child = "const{spawn}=require('child_process');setInterval(()=>{try{spawn(process.execPath,['-e','setInterval(()=>{},1e6)'],{stdio:'ignore'}).on('error',()=>{})}catch(e){}},20);setInterval(()=>{},1e6)";
      setInterval(() => {
        try {
          spawn(process.execPath, ["-e", child], { stdio: "ignore" }).on("error", () => void failed++);
          spawned++;
        } catch {
          failed++;
        }
        try {
          const w = new Worker("setInterval(()=>{},1e6)", { eval: true });
          w.on("error", () => void failed++);
        } catch {
          failed++;
        }
      }, 10);
      setInterval(() => report({ spawned, failed }), 1_000);
      return;
    }
    case "priv": {
      const n = NUMBERS[os.arch()] as Record<string, number>;
      const sys = Object.entries({ unshare: `${n["unshare"]},0x10000000`, setns: `${n["setns"]},-1,0`, ptrace: `${n["ptrace"]},16,1,0,0`, process_vm_readv: `${n["process_vm_readv"]},1,0,0,0,0,0`, keyctl: `${n["keyctl"]},0,0,0,0,0`, bpf: `${n["bpf"]},0,0,0`, perf_event_open: `${n["perf_event_open"]},0,0,-1,-1,0`, io_uring_setup: `${n["io_uring_setup"]},1,0`, mount: `${n["mount"]},0,0,0,0,0` }).map(([name, args]) => `"${name}":call(${args})`).join(",");
      const calls = python(`def call(*a):\n r=libc.syscall(*a);return -ctypes.get_errno() if r<0 else r\nprint(json.dumps({${sys}}))`);
      const sockets = python(`out={}\nfor name,fam in (("inet",socket.AF_INET),("inet6",socket.AF_INET6),("netlink",socket.AF_NETLINK),("packet",socket.AF_PACKET),("vsock",40),("unix",socket.AF_UNIX)):\n try:\n  socket.socket(fam,socket.SOCK_STREAM if name!="netlink" else socket.SOCK_RAW).close();out[name]="ok"\n except OSError as e:\n  out[name]=e.errno\nprint(json.dumps(out))`);
      const setuid: string[] = [];
      for (const dir of ["/usr/bin", "/usr/sbin", "/bin", "/sbin"]) {
        try {
          for (const name of fs.readdirSync(dir)) if ((fs.lstatSync(`${dir}/${name}`).mode & 0o4000) !== 0) setuid.push(`${dir}/${name}`);
        } catch {
          // the directory is not there
        }
      }
      report({ calls, sockets, setuid, euid: process.geteuid?.(), capEff: status("CapEff"), noNewPrivs: status("NoNewPrivs"), seccomp: status("Seccomp") });
      return;
    }
    case "killall": {
      report({ about: "kill" });
      setTimeout(() => process.kill(-1, "SIGKILL"), 100);
      return;
    }
    case "fds": {
      const fds = fs.readdirSync(P("self", "fd")).map((fd) => {
        try {
          return [fd, fs.readlinkSync(P("self", "fd", fd))];
        } catch {
          return [fd, "closed"];
        }
      });
      report({ fds });
      const server = net.createServer();
      server.listen({ fd: 3 }, () => undefined);
      return;
    }
    case "ipc-make": {
      const made = python(`key=int(os.environ["IPC_KEY"]);shm=libc.shmget(key,4096,0o1000|0o600);found=libc.shmget(key,0,0)\nq=libc.mq_open(os.environ["IPC_MQ"].encode(),0o102,0o600,None)\nprint(json.dumps({"shm":shm,"same":found==shm,"mq":q}))`);
      report(made);
      setInterval(() => undefined, 1e6);
      return;
    }
    case "ipc-look": {
      const look = python(`key=int(os.environ["IPC_KEY"]);r=libc.shmget(key,0,0);e1=ctypes.get_errno()\nq=libc.mq_open(os.environ["IPC_MQ"].encode(),0,0o600,None);e2=ctypes.get_errno()\nprint(json.dumps({"shm":r,"shmErrno":e1,"mq":q,"mqErrno":e2}))`);
      report(look);
      return;
    }
    default:
      report({ error: "no scenario" });
  }
}

void main();
