/**
 * D#587 PR 2: a fake host for the runner-owned bubblewrap copy. A small file system and kernel driven ONLY by the argv the plans list (any program or flag that is not modelled throws, so a shell
 * string or a new command cannot slip through), and a `BwrapCopyHost` over it. No sudo, no real `/usr/local` and no real `/etc/apparmor.d` is ever touched: `sudo` here is a name in an argv.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { COPY_DIR, COPY_MODE, COPY_PARENT_DIR, COPY_PATH, type CopyIo, type FileFacts } from "../../src/setup/bwrapCopy.js";
import type { BwrapCopyHost } from "../../src/setup/bwrapCopyApply.js";
import { trustIo } from "../../src/sandbox/jobLimits.js";

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
export const REFUSED_NAMESPACE = "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.";

/** A directory of executable files with the names the plan and the apply code look for (the contents are never run). */
export function makeToolDir(dir: string, names: readonly string[] = ["install", "rm", "rmdir", "tee", "apparmor_parser", "bwrap", "sudo"]): string {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    writeFileSync(path.join(dir, name), "#!/bin/sh\n");
    chmodSync(path.join(dir, name), 0o755);
  }
  return dir;
}

export class World {
  nodes = new Map<string, FileFacts & { text?: string }>();
  loaded = new Set<string>();
  /** Every program the host was asked to run, as given (sudo first). */
  calls: Array<{ argv: readonly string[]; stdin?: string | undefined }> = [];
  /** Makes the n-th root call (0-based) fail with this exit code. */
  failCall: { at: number; code: number } | undefined;
  constructor(readonly source: string, readonly sourceText = "ELF-bwrap-1") {
    for (const dir of ["/", "/usr", "/usr/local"]) this.nodes.set(dir, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(source, { kind: "file", uid: 0, gid: 0, mode: 0o755, text: sourceText });
  }
  io: CopyIo = {
    lstat: (target) => {
      const n = this.nodes.get(target);
      return n === undefined ? undefined : { kind: n.kind, uid: n.uid, gid: n.gid, mode: n.mode };
    },
    sha256: (target) => {
      const n = this.nodes.get(target);
      return n?.text === undefined ? undefined : sha(n.text);
    },
  };
  readText = (target: string): string | undefined => this.nodes.get(target)?.text;
  snapshot(): string {
    return JSON.stringify({ nodes: [...this.nodes.entries()].sort(), loaded: [...this.loaded].sort() });
  }
  /** Replaces the system bubblewrap, as a package upgrade does. */
  upgradeSource(text: string): void {
    this.nodes.set(this.source, { kind: "file", uid: 0, gid: 0, mode: 0o755, text });
  }
  /** Puts a good copy in place by hand. */
  placeCopy(over: Partial<FileFacts & { text: string }> = {}): void {
    this.nodes.set(COPY_PARENT_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(COPY_DIR, { kind: "dir", uid: 0, gid: 0, mode: 0o755 });
    this.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: COPY_MODE, text: this.sourceText, ...over });
  }
  /** One root step, as the kernel and the tools would do it. */
  private exec(argv: readonly string[], stdin: string | undefined): void {
    const [program, ...args] = argv;
    const name = path.basename(program!);
    const dashdash = args.indexOf("--");
    const operands = dashdash === -1 ? [] : args.slice(dashdash + 1);
    const flag = (f: string): string | undefined => args[args.indexOf(f) + 1];
    // Like install(1) run by root: `-o`/`-g` say who owns the result (names here: root is 0, any other name is a made-up non-root id); with neither it is the caller, root under sudo.
    const owner = (f: string): number => (flag(f) === undefined || flag(f) === "root" ? 0 : 4242);
    if (name === "install" && args.includes("-d")) {
      for (const dir of operands) this.nodes.set(dir, { kind: "dir", uid: owner("-o"), gid: owner("-g"), mode: parseInt(flag("-m")!, 8) });
    } else if (name === "install") {
      const [from, to] = operands as [string, string];
      this.nodes.set(to, { kind: "file", uid: owner("-o"), gid: owner("-g"), mode: parseInt(flag("-m")!, 8), text: from === "/dev/null" ? "" : this.nodes.get(from)!.text! });
    } else if (name === "tee") {
      this.nodes.get(operands[0]!)!.text = stdin!;
    } else if (name === "rm") {
      for (const p of operands) this.nodes.delete(p);
    } else if (name === "rmdir") {
      for (const p of operands) {
        if ([...this.nodes.keys()].some((k) => k.startsWith(`${p}/`))) throw new Error("rmdir: directory not empty");
        this.nodes.delete(p);
      }
    } else if (name === "apparmor_parser") {
      if (args[0] === "-r") this.loaded.add("fx-runner-bwrap");
      else if (args[0] === "-R") this.loaded.delete("fx-runner-bwrap");
      else throw new Error(`unmodelled apparmor_parser ${args[0]}`);
    } else throw new Error(`unmodelled program ${name}`);
  }
  /** What `sudo -- <step>` does here. Anything not starting `<sudo> --` throws: no root step may run without it. */
  runRoot(argv: readonly string[], stdin: string | undefined): number {
    if (path.basename(argv[0]!) !== "sudo" || argv[1] !== "--") throw new Error("a root step that is not run through sudo");
    const at = this.calls.length;
    this.calls.push({ argv, stdin });
    if (this.failCall?.at === at) return this.failCall.code;
    try {
      this.exec(argv.slice(2), stdin);
    } catch (error) {
      if (/^unmodelled|^a root step/.test((error as Error).message)) throw error;
      return 1;
    }
    return 0;
  }
}

export interface FakeHostOptions {
  tools: string;
  answers?: boolean;
  restricted?: boolean;
  /** False: no terminal is attached (`canAsk` says so). */
  canAsk?: boolean;
}

/** The apply code's host over a `World`. `asked` collects the questions; `answers` is what the person says. */
export function fakeHost(world: World, o: FakeHostOptions): { host: BwrapCopyHost; asked: string[] } {
  const asked: string[] = [];
  const host: BwrapCopyHost = {
    searchPath: o.tools,
    trust: trustIo({ testOnlyRealPath: (f) => f, testOnlySkipLinkWalk: true, stat: () => ({ uid: 0, mode: 0o100755 }) }),
    io: world.io,
    readText: world.readText,
    loadedProfiles: () => [...world.loaded],
    restricted: async () => ({ restricted: o.restricted ?? true }),
    canAsk: () => o.canAsk ?? true,
    confirm: async (q) => (asked.push(q), o.answers ?? true),
    run: async (argv, stdin) => world.runRoot(argv, stdin),
    probe: async () => (world.loaded.has("fx-runner-bwrap") ? { code: 0, output: "", timedOut: false } : { code: 1, output: REFUSED_NAMESPACE, timedOut: false }),
  };
  return { host, asked };
}

export type Run = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
export const RUN_OK: Run = { code: 0, stdout: "", stderr: "", timedOut: false };
export const UID_MAP_DENIED: Run = { code: 1, stdout: "", stderr: "bwrap: setting up uid map: Permission denied\n", timedOut: false };
export const NESTED_DENIED: Run = { code: 1, stdout: "", stderr: `${REFUSED_NAMESPACE}\n`, timedOut: false };

/** The system sandbox host `bwrapCopyRestricted` runs on: the sysctl, and the answer for the one-level start and for the nested start (told apart by the `--` that ends the outer level's arguments). */
export function levelsHost(o: { sysctl?: string; single: Run | "throw"; nested: Run | "throw" }) {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  return {
    calls,
    host: {
      sysctl: async () => o.sysctl ?? "1\n",
      run: async (command: string, args: readonly string[]): Promise<Run> => {
        calls.push({ command, args });
        const answer = args.includes("--") ? o.nested : o.single;
        if (answer === "throw") throw new Error("no start");
        return answer;
      },
    },
  };
}
/** The trust check for made-up temp paths: everything is root's. */
export const rootTrust = () => trustIo({ testOnlyRealPath: (f) => f, testOnlySkipLinkWalk: true, stat: () => ({ uid: 0, mode: 0o100755 }) });
