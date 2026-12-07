import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRunnerClient } from "../src/daemon/client.js";
import { BundleRefusal, createSweeper, deleteInstall, installBundle, installDir, readRunnerRecord, readRunnerRecordState, verifyBundleOnDisk, writeRunnerRecord, removeOldBundles, removeTree } from "../src/daemon/appBackendFiles.js";
import { generateRunnerKey } from "../src/keys.js";
import { jobFor } from "./helpers/serviceLauncher.js";

/** Forge FA-12b2: the files the runner keeps for app backends: the bounded file read, the bundle write, runner.json, delete and the 30-day sweep, with hostile content in `data/`. */
const LIMITS = { memory_mb: 64, tasks: 16, cpu_percent: 50, disk_mb: 8 };
const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const DAY = 24 * 60 * 60 * 1000;
const THIRTY_DAYS = 30 * DAY;
let root: string;
let counter = 0;
const fresh = (): string => {
  const dir = path.join(root, `s${++counter}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
const entryJob = (installId: string, files: Record<string, Buffer>, generation = 1) => {
  const job = jobFor({ installId, generation, limits: LIMITS, secrets: [] }, "server-dist/index.cjs");
  return { ...job, files: Object.entries(files).map(([p, b]) => ({ path: p, sha256: sha(b), size: b.length })) };
};
beforeAll(() => void (root = mkdtempSync(path.join(os.tmpdir(), "fxfiles-"))));
afterAll(() => removeTree(root));

describe("the client's bundle file read, over a real connection", () => {
  let server: http.Server;
  let origin: string;
  const requested: string[] = [];
  let endlessWritten = 0;
  const JOB = randomUUID();
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const wanted = (JSON.parse(body) as { path: string }).path;
        requested.push(wanted);
        if (wanted.endsWith("ok")) return void res.end(Buffer.alloc(10, 7));
        if (wanted.endsWith("declared")) return void (res.writeHead(200, { "content-length": "5000000" }), res.write(Buffer.alloc(100)));
        if (wanted.endsWith("missing")) return void (res.writeHead(404, { "content-type": "application/json" }), res.end(JSON.stringify({ error: { code: "not_found", message: "x" } })));
        if (wanted.endsWith("broken")) return void (res.writeHead(500, { "content-type": "application/json" }), res.end(JSON.stringify({ error: { code: "boom", message: "x" } })));
        // endless: no length, writes until the client goes away
        res.writeHead(200);
        const pump = (): void => {
          while (!res.destroyed && res.write(Buffer.alloc(64 * 1024))) endlessWritten += 64 * 1024;
          if (!res.destroyed) res.once("drain", pump);
        };
        pump();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  const client = () => createRunnerClient({ origin, key: generateRunnerKey(), now: () => new Date(), fetchFn: fetch });

  it("returns the exact bytes, and sends the one path asked for", async () => {
    const reply = await client().appBackendFile(JOB, "server-dist/ok", 10);
    expect(reply).toEqual({ kind: "file", bytes: Buffer.alloc(10, 7) });
    expect(requested.at(-1)).toBe("server-dist/ok");
  });
  it("stops reading a stream with no length at the signed size, holding at most one byte more", async () => {
    const reply = await client().appBackendFile(JOB, "server-dist/endless", 1000);
    expect(reply).toEqual({ kind: "too_large" });
    await new Promise((r) => setTimeout(r, 200));
    expect(endlessWritten).toBeLessThan(8 * 1024 * 1024);
  });
  it("refuses a declared length over the signed size without reading the body", async () => {
    expect(await client().appBackendFile(JOB, "server-dist/declared", 1000)).toEqual({ kind: "too_large" });
  });
  it("takes a 404 as missing and other refusals as a call error with the code; never sends a path outside server-dist", async () => {
    expect(await client().appBackendFile(JOB, "server-dist/missing", 10)).toEqual({ kind: "missing" });
    expect(await client().appBackendFile(JOB, "server-dist/broken", 10)).toMatchObject({ kind: "error", status: 500, code: "boom" });
    const before = requested.length;
    expect(await client().appBackendFile(JOB, "../etc/passwd", 10)).toMatchObject({ kind: "error", code: "invalid_message" });
    expect(requested.length).toBe(before);
  });
});

describe("the bundle fetch and write", () => {
  const files = { "server-dist/index.cjs": Buffer.from("console.log(1)"), "server-dist/lib/a.js": Buffer.from("a"), "server-dist/lib/b.js": Buffer.from("b") };
  const serve = (over: Record<string, Buffer> = {}, asked: string[] = []) => async (p: string, max: number) => {
    asked.push(p);
    const bytes = over[p] ?? files[p as keyof typeof files];
    return bytes === undefined ? ({ kind: "missing" } as const) : bytes.length > max ? ({ kind: "too_large" } as const) : ({ kind: "file", bytes } as const);
  };

  it("asks only for the listed paths, and writes the tree read-only under bundle-<generation>", async () => {
    const state = fresh();
    const id = randomUUID();
    const asked: string[] = [];
    const dir = await installBundle(state, entryJob(id, files), serve({}, asked));
    expect(asked.sort()).toEqual(Object.keys(files).sort());
    expect(dir).toBe(path.join(installDir(state, id), "bundle-1"));
    expect(readFileSync(path.join(dir, "server-dist/lib/b.js"), "utf8")).toBe("b");
    expect(lstatSync(path.join(dir, "server-dist/index.cjs")).mode & 0o222).toBe(0);
  });
  it("a hash mismatch, a short or long file, or a missing one writes nothing at all", async () => {
    for (const bad of [{ "server-dist/lib/b.js": Buffer.from("X") }, { "server-dist/lib/b.js": Buffer.from("bb") }, { "server-dist/lib/b.js": Buffer.alloc(0) }]) {
      const state = fresh();
      const id = randomUUID();
      await expect(installBundle(state, entryJob(id, files), serve(bad))).rejects.toMatchObject({ code: "bundle_mismatch" });
      expect(existsSync(installDir(state, id))).toBe(false);
    }
    const state = fresh();
    await expect(installBundle(state, entryJob(randomUUID(), files), async () => ({ kind: "missing" }))).rejects.toBeInstanceOf(BundleRefusal);
    await expect(installBundle(state, entryJob(randomUUID(), files), async () => ({ kind: "error", status: 0 }))).rejects.toMatchObject({ code: "start_failed" });
  });
  it("a bundle path that is a link planted by something else is replaced, never written through", async () => {
    const state = fresh();
    const id = randomUUID();
    const outside = fresh();
    writeFileSync(path.join(outside, "canary"), "keep");
    mkdirSync(installDir(state, id), { recursive: true, mode: 0o700 });
    symlinkSync(outside, path.join(installDir(state, id), "bundle-1"));
    await installBundle(state, entryJob(id, files), serve());
    expect(readdirSync(outside)).toEqual(["canary"]);
    expect(lstatSync(path.join(installDir(state, id), "bundle-1")).isDirectory()).toBe(true);
  });
  it("removes the bundles of older generations only", async () => {
    const state = fresh();
    const id = randomUUID();
    await installBundle(state, entryJob(id, files, 1), serve());
    await installBundle(state, entryJob(id, files, 2), serve());
    await removeOldBundles(state, id, 2);
    expect(readdirSync(installDir(state, id))).toEqual(["bundle-2"]);
  });
});

describe("runner.json", () => {
  it("round-trips, and a link, extra keys or a huge file read as no record", () => {
    const state = fresh();
    const id = randomUUID();
    writeRunnerRecord(state, id, { generation: 4 });
    expect(readRunnerRecord(state, id)).toEqual({ generation: 4 });
    const file = path.join(installDir(state, id), "runner.json");
    writeFileSync(file, JSON.stringify({ generation: 1, extra: true }));
    expect(readRunnerRecord(state, id)).toBeUndefined();
    writeFileSync(file, " ".repeat(5000));
    expect(readRunnerRecord(state, id)).toBeUndefined();
  });
  it("is replaced atomically over a link, which is never followed in either direction", () => {
    const state = fresh();
    const id = randomUUID();
    const outside = path.join(fresh(), "victim");
    writeFileSync(outside, JSON.stringify({ generation: 99 }));
    mkdirSync(installDir(state, id), { recursive: true, mode: 0o700 });
    symlinkSync(outside, path.join(installDir(state, id), "runner.json"));
    expect(readRunnerRecord(state, id)).toBeUndefined();
    writeRunnerRecord(state, id, { generation: 2 });
    expect(readFileSync(outside, "utf8")).toBe(JSON.stringify({ generation: 99 }));
    expect(readRunnerRecord(state, id)).toEqual({ generation: 2 });
    expect(readdirSync(installDir(state, id))).toEqual(["runner.json"]);
  });
});

/** An install directory holding what a hostile app can leave in `data/`. */
function hostileInstall(state: string, id: string, victim: string): void {
  const data = path.join(installDir(state, id), "data");
  mkdirSync(path.join(data, "deep", "x"), { recursive: true, mode: 0o700 });
  symlinkSync("/", path.join(data, "to-root"));
  symlinkSync(victim, path.join(data, "to-victim"));
  symlinkSync(path.join(victim, "canary"), path.join(data, "to-file"));
  symlinkSync(".", path.join(data, "loop"));
  symlinkSync("nowhere", path.join(data, "dangling"));
  writeFileSync(path.join(data, "deep", "x", "f"), "data");
  chmodSync(path.join(data, "deep", "x"), 0o000);
  chmodSync(path.join(data, "deep"), 0o000);
}

/** A chain of `levels` directories of `nameLen` characters each, built from the top so no path used here is ever long: each step puts the chain's head under a new directory. */
function deepChain(under: string, levels: number, nameLen: number): void {
  const head = path.join(under, "head");
  mkdirSync(head);
  writeFileSync(path.join(head, "leaf"), "x");
  for (let i = 0; i < levels; i++) {
    const wrap = path.join(under, "wrap");
    mkdirSync(wrap);
    renameSync(head, path.join(wrap, String(i).padStart(nameLen, "d")));
    renameSync(wrap, head);
  }
}

describe("delete and the 30-day sweep", () => {
  it("removes a tree deeper than PATH_MAX, in a delete and in the sweep, and still never follows a link", async () => {
    const state = fresh();
    const victim = fresh();
    writeFileSync(path.join(victim, "canary"), "keep");
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) {
      const data = path.join(installDir(state, id), "data");
      mkdirSync(data, { recursive: true });
      deepChain(data, 70, 100);
      symlinkSync(victim, path.join(data, "to-victim"));
      // the chain really is past what a path-based call accepts
      expect(() => lstatSync(path.join(data, "head", ...Array.from({ length: 70 }, (_, i) => String(69 - i).padStart(100, "d")), "leaf"))).toThrow(/ENAMETOOLONG/);
    }
    await deleteInstall(state, ids[0] as string);
    expect(existsSync(installDir(state, ids[0] as string))).toBe(false);
    const sweep = createSweeper(() => undefined);
    const t0 = 1_800_000_000_000;
    await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 });
    expect(await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 + 31 * DAY })).toEqual([ids[1]]);
    expect(existsSync(installDir(state, ids[1] as string))).toBe(false);
    expect(readFileSync(path.join(victim, "canary"), "utf8")).toBe("keep");
  });
  it("leftovers of an interrupted removal (an empty or full .fxrm-1, an old holding directory) do not stop a delete or a sweep", async () => {
    const state = fresh();
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) {
      const data = path.join(installDir(state, id), "data");
      mkdirSync(data, { recursive: true });
      deepChain(data, 70, 100);
      mkdirSync(path.join(installDir(state, id), ".fxrm-1"));
      mkdirSync(path.join(installDir(state, id), ".fxrm-2", "inner"), { recursive: true });
      writeFileSync(path.join(installDir(state, id), ".fxrm-2", "inner", "f"), "x");
      mkdirSync(path.join(installDir(state, id), ".fxhold-0123456789ab", "m1"), { recursive: true });
      writeFileSync(path.join(installDir(state, id), ".fxhold-0123456789ab", "m1", "f"), "x");
    }
    await deleteInstall(state, ids[0] as string);
    expect(existsSync(installDir(state, ids[0] as string))).toBe(false);
    const sweep = createSweeper(() => undefined);
    const t0 = 1_800_000_000_000;
    await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 });
    expect(await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 + 31 * DAY })).toEqual([ids[1]]);
    expect(existsSync(installDir(state, ids[1] as string))).toBe(false);
  });
  it("one install that cannot be removed does not keep the expired ones after it, and is logged by code only", async () => {
    const state = fresh();
    const said: string[] = [];
    const [bad, good] = [randomUUID(), randomUUID()];
    for (const id of [bad, good]) mkdirSync(installDir(state, id), { recursive: true });
    const sweep = createSweeper((l) => void said.push(l), async (target) => (target.includes(bad) ? Promise.reject(Object.assign(new Error(`secret ${target}`), { code: "EBUSY" })) : removeTree(target)));
    const t0 = 1_800_000_000_000;
    const input = { stateDir: state, desired: new Set<string>(), busy: new Set<string>() };
    await sweep({ ...input, nowMs: t0 });
    expect(await sweep({ ...input, nowMs: t0 + 31 * DAY })).toEqual([good]);
    expect(existsSync(installDir(state, bad))).toBe(true);
    expect(said).toEqual(["fx-runner: app backend sweep: could not remove an install directory (EBUSY)"]);
  });
  it("compares the desired list's ids in lower case", async () => {
    const state = fresh();
    const id = randomUUID();
    mkdirSync(installDir(state, id), { recursive: true });
    const sweep = createSweeper(() => undefined);
    const t0 = 1_800_000_000_000;
    for (const at of [t0, t0 + 31 * DAY]) expect(await sweep({ stateDir: state, desired: new Set([id.toUpperCase()]), busy: new Set(), nowMs: at })).toEqual([]);
    expect(existsSync(installDir(state, id))).toBe(true);
  });
  it("a delete removes the whole directory, links unlinked and not followed, even where the app took away its own permissions", async () => {
    const state = fresh();
    const victim = fresh();
    writeFileSync(path.join(victim, "canary"), "keep");
    const id = randomUUID();
    hostileInstall(state, id, victim);
    const neighbour = randomUUID();
    mkdirSync(installDir(state, neighbour), { recursive: true });
    await deleteInstall(state, id);
    expect(existsSync(installDir(state, id))).toBe(false);
    expect(readFileSync(path.join(victim, "canary"), "utf8")).toBe("keep");
    expect(existsSync(installDir(state, neighbour))).toBe(true);
  });
  it("uninstall keeps the data: removed after day 30 and not on day 29, and a listed or busy install never", async () => {
    const state = fresh();
    const victim = fresh();
    writeFileSync(path.join(victim, "canary"), "keep");
    const said: string[] = [];
    const sweep = createSweeper((l) => void said.push(l));
    const gone = randomUUID();
    const listed = randomUUID();
    const busy = randomUUID();
    for (const id of [gone, listed, busy]) hostileInstall(state, id, victim);
    const t0 = 1_800_000_000_000;
    const run = (now: number, desired: ReadonlySet<string> | undefined) => sweep({ stateDir: state, desired, busy: new Set([busy]), nowMs: now });
    expect(await run(t0, undefined)).toEqual([]);
    expect(readRunnerRecord(state, gone)).toBeUndefined();
    expect(await run(t0, new Set([listed]))).toEqual([]);
    expect(readRunnerRecord(state, gone)?.uninstalled_at).toBe(new Date(t0).toISOString());
    expect(readRunnerRecord(state, listed)).toBeUndefined();
    expect(await run(t0 + 29 * DAY + 23 * 3600_000, new Set([listed]))).toEqual([]);
    expect(existsSync(installDir(state, gone))).toBe(true);
    expect(await run(t0 + THIRTY_DAYS + 1000, new Set([listed]))).toEqual([gone]);
    expect(existsSync(installDir(state, gone))).toBe(false);
    for (const id of [listed, busy]) expect(existsSync(installDir(state, id))).toBe(true);
    expect(readFileSync(path.join(victim, "canary"), "utf8")).toBe("keep");
  });
  it("leaves a name that is not an install UUID alone, says so once, and never follows a link named like one", async () => {
    const state = fresh();
    const outside = fresh();
    writeFileSync(path.join(outside, "canary"), "keep");
    const root2 = path.join(state, "app-backends");
    mkdirSync(path.join(root2, "not-an-install"), { recursive: true });
    symlinkSync(outside, path.join(root2, randomUUID()));
    const said: string[] = [];
    const sweep = createSweeper((l) => void said.push(l));
    for (let i = 0; i < 2; i++) await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: 9e12 + i });
    expect(existsSync(path.join(root2, "not-an-install"))).toBe(true);
    expect(existsSync(path.join(outside, "canary"))).toBe(true);
    expect(said).toHaveLength(2);
    expect(said.join("")).not.toContain("not-an-install");
  });
});

describe("FA-12b3b: the sweep and the record", () => {
  it("an install directory that vanishes between the listing and the look is skipped, and the pass goes on", async () => {
    const state = fresh();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) writeRunnerRecord(state, id, { generation: 1, uninstalled_at: new Date(1_800_000_000_000 - 40 * DAY).toISOString() });
    // The first removal takes the others away behind the sweep's back.
    const sweep = createSweeper(
      () => undefined,
      async (target) => {
        for (const id of ids) if (!target.endsWith(id)) await removeTree(installDir(state, id));
        await removeTree(target);
      },
    );
    const removed = await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: 1_800_000_000_000 });
    expect(removed).toHaveLength(1);
    expect(readdirSync(path.join(state, "app-backends"))).toEqual([]);
  });

  it("an install that is in the desired list again loses its stamp, so the 30 days start over when it leaves", async () => {
    const state = fresh();
    const id = randomUUID();
    const t0 = 1_800_000_000_000;
    writeRunnerRecord(state, id, { generation: 3, uninstalled_at: new Date(t0 - 29 * DAY).toISOString() });
    const sweep = createSweeper(() => undefined);
    await sweep({ stateDir: state, desired: new Set([id]), busy: new Set(), nowMs: t0 });
    expect(readRunnerRecord(state, id)).toEqual({ generation: 3 });
    // It leaves again two days later: the stamp is new, so what the OLD stamp would have removed at day 31 stays.
    await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 + 2 * DAY });
    expect(await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: t0 + 3 * DAY })).toEqual([]);
    expect(existsSync(installDir(state, id))).toBe(true);
  });

  it("a damaged record is reported unreadable (not absent), and the sweep neither stamps nor removes it", async () => {
    const state = fresh();
    const id = randomUUID();
    mkdirSync(installDir(state, id), { recursive: true });
    expect(readRunnerRecordState(state, id)).toEqual({ kind: "absent" });
    writeFileSync(path.join(installDir(state, id), "runner.json"), '{"generation":-1}');
    expect(readRunnerRecordState(state, id)).toEqual({ kind: "unreadable" });
    const sweep = createSweeper(() => undefined);
    expect(await sweep({ stateDir: state, desired: new Set(), busy: new Set(), nowMs: 1_800_000_000_000 + 99 * DAY })).toEqual([]);
    expect(readFileSync(path.join(installDir(state, id), "runner.json"), "utf8")).toBe('{"generation":-1}');
  });
});

describe("FA-12b3b: the bundle is hashed again before a restart", () => {
  const files = { "server-dist/index.cjs": Buffer.from("console.log(1)"), "server-dist/lib/a.cjs": Buffer.alloc(3 * 1024 * 1024 + 5, 7) };
  async function installed() {
    const state = fresh();
    const id = randomUUID();
    const job = entryJob(id, files);
    await installBundle(state, job, async (p) => ({ kind: "file", bytes: files[p as keyof typeof files] as Buffer }));
    return { state, job, dir: path.join(installDir(state, id), "bundle-1") };
  }
  const never = { aborted: false };

  it("an unchanged bundle is ok; a changed, missing, resized or linked file is changed", async () => {
    const { state, job, dir } = await installed();
    expect(await verifyBundleOnDisk(state, job, never)).toBe("ok");
    const big = path.join(dir, "server-dist", "lib", "a.cjs");
    chmodSync(big, 0o600);
    const same = Buffer.alloc(files["server-dist/lib/a.cjs"].length, 7);
    same[same.length - 1] = 8;
    writeFileSync(big, same);
    expect(await verifyBundleOnDisk(state, job, never)).toBe("changed");
    writeFileSync(big, "short");
    expect(await verifyBundleOnDisk(state, job, never)).toBe("changed");
    renameSync(big, `${big}.moved`);
    symlinkSync(`${big}.moved`, big);
    expect(await verifyBundleOnDisk(state, job, never)).toBe("changed");
    rmSync(big);
    expect(await verifyBundleOnDisk(state, job, never)).toBe("changed");
  });

  it("the stop signal is looked at before each file and between 1 MiB chunks, so a stop does not wait for the whole bundle", async () => {
    const { state, job } = await installed();
    expect(await verifyBundleOnDisk(state, job, { aborted: true })).toBe("aborted");
    // Clear at the first file's look and the first chunk's, aborted at the second chunk's: the large file (4 chunks) is not read to its end.
    let looks = 0;
    const counting = {
      get aborted() {
        return ++looks > 3;
      },
    };
    expect(await verifyBundleOnDisk(state, job, counting)).toBe("aborted");
    expect(looks).toBe(4);
  });
});
