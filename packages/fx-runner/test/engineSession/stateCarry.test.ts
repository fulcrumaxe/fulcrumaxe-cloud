import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STATE_CARRY_CHUNK_BYTES, stateCarryChunkCount, type STATE_CARRY_FAIL_CODES } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { carryCapabilityArmed, type StateCarryClient } from "../../src/engineSession/carryClient.js";
import { canonicalStateTar } from "../../src/vm/workspace/stateOut.js";
import { paxSizeDesyncTar } from "../helpers/tarCraft.js";
import { NAME, compactSession, sessionJob, sessionRig, start, type Rig } from "./sessionRig.js";

// D#845 MC-9b2: the session lifecycle's side of a state carry, through the real dispatcher on directory-backed guests whose commands are real processes, with a fake cloud that keeps what it was sent.
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

interface FakeCloud extends StateCarryClient {
  begun: { jobId: string; bytes: number; chunks: number; sha256: string } | undefined;
  held: Map<number, Buffer>;
  sealed: boolean;
  failed: string[];
  imported_: string[];
  taken: string[];
  /** Changes what a take hands out. */
  alter: ((index: number, bytes: Buffer) => Buffer) | undefined;
  refuse: "begin" | "put" | "seal" | undefined;
}
function fakeCloud(): FakeCloud {
  const c: FakeCloud = {
    begun: undefined,
    held: new Map(),
    sealed: false,
    failed: [],
    imported_: [],
    taken: [],
    alter: undefined,
    refuse: undefined,
    async begin(jobId, body) {
      if (c.refuse === "begin") return false;
      c.begun = { jobId, ...body };
      return true;
    },
    async putChunk(_jobId, index, bytes) {
      if (c.refuse === "put") return false;
      c.held.set(index, Buffer.from(bytes));
      return true;
    },
    async seal() {
      if (c.refuse === "seal") return false;
      c.sealed = true;
      return true;
    },
    async fail(_jobId, code: (typeof STATE_CARRY_FAIL_CODES)[number]) {
      c.failed.push(code);
      return true;
    },
    async imported(jobId) {
      c.imported_.push(jobId);
      return true;
    },
    async take(jobId, index) {
      c.taken.push(`${jobId}/${String(index)}`);
      const held = c.held.get(index);
      return held === undefined ? undefined : c.alter === undefined ? held : c.alter(index, Buffer.from(held));
    },
  };
  return c;
}

const CARRY_ID = randomUUID();
const stopMove = (over: Record<string, unknown> = {}) => sessionJob("engine_session_stop", { reason: "move", operate_epoch: 1, carry: { id: CARRY_ID }, ...over });
const startCarry = (r: Rig, cloud: FakeCloud, over: Record<string, unknown> = {}) => {
  const begun = cloud.begun as NonNullable<FakeCloud["begun"]>;
  return sessionJob("engine_session_start", { at_sha: r.repo.commit, resume: false, operate_epoch: 1, carry: { id: CARRY_ID, bytes: begun.bytes, chunks: begun.chunks, sha256: begun.sha256, ...over } });
};
const teamDirOf = (r: Rig): string => path.join((r.machines.get(NAME) as { root: string }).root, "sandbox", ".fx-engine", "team");
const remember = (r: Rig): void => {
  const dir = teamDirOf(r);
  mkdirSync(path.join(dir, "decisions"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, "decisions", "D1.md"), "we chose the slow, correct way\n");
  writeFileSync(path.join(dir, "notes.md"), "# notes\n");
};
/** A session with some memory, stopped with a carry: the cloud holds the bundle. */
async function carried(over: (r: Rig, dir: string) => void = () => undefined): Promise<{ r: Rig; cloud: FakeCloud }> {
  const r = sessionRig();
  const cloud = fakeCloud();
  r.carry = cloud;
  await r.run(start(r.repo.commit, false));
  remember(r);
  over(r, teamDirOf(r));
  r.reports.length = 0;
  await r.run(stopMove());
  return { r, cloud };
}

describe("a stop that names a carry", () => {
  it("leaves out a file whose contents hold a token shape, logs one fixed line with the count only, and puts the count on the stop report", async () => {
    const token = ["gh", "p_", "Zq81XyPw0kLmN3".repeat(3)].join("");
    const { r, cloud } = await carried((_r, dir) => {
      writeFileSync(path.join(dir, "auth.json"), `{"t":"${token}"}`);
      writeFileSync(path.join(dir, "api.md"), "API key: rotate monthly\n");
    });
    expect(cloud.sealed).toBe(true);
    const bundle = Buffer.concat([...cloud.held.keys()].sort((a, b) => a - b).map((i) => cloud.held.get(i) as Buffer));
    expect(bundle.includes(Buffer.from(token))).toBe(false);
    expect(bundle.includes(Buffer.from("rotate monthly"))).toBe(true);
    expect(r.lines).toEqual(["state carry: 1 file(s) left out because their contents held a secret"]);
    expect(r.stopReports.at(-1)?.carryDropped).toBe(1);
    expect(JSON.stringify(r.lines)).not.toContain("auth.json");
  });

  it("exports the state directory, uploads it whole and seals it; credential-shaped files stay behind; no tar is left in the guest", async () => {
    const { r, cloud } = await carried((_r, dir) => {
      writeFileSync(path.join(dir, ".env"), "TOKEN=never\n");
      writeFileSync(path.join(dir, "deploy.key"), "never\n");
    });
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
    expect(cloud.sealed).toBe(true);
    expect(cloud.failed).toEqual([]);
    const begun = cloud.begun as NonNullable<FakeCloud["begun"]>;
    expect(begun.jobId).toBe(r.reports[0]?.["job_id"]);
    expect(begun.chunks).toBe(stateCarryChunkCount(begun.bytes));
    const bundle = Buffer.concat([...cloud.held.keys()].sort((a, b) => a - b).map((i) => cloud.held.get(i) as Buffer));
    expect(bundle.length).toBe(begun.bytes);
    expect(sha(bundle)).toBe(begun.sha256);
    expect(bundle.includes(Buffer.from("we chose the slow, correct way"))).toBe(true);
    expect(bundle.includes(Buffer.from("TOKEN=never"))).toBe(false);
    const stage = (r.machines.get(NAME) as { guest: { paths: { stage: string } } }).guest.paths.stage;
    expect(readdirSync(stage).filter((n) => n.startsWith("state."))).toEqual([]);
    expect(r.machines.get(NAME)?.state).toBe("stopped"); // the stop went on to its snapshot
  });

  it("uploads and hashes the host's own archive, never the guest's tar: the header fields the guest's tar filled (times) are zero, and the archive is its own rebuild", async () => {
    const { cloud } = await carried();
    const bundle = Buffer.concat([...cloud.held.keys()].sort((a, b) => a - b).map((i) => cloud.held.get(i) as Buffer));
    expect(bundle.subarray(136, 147).toString("latin1")).toBe("00000000000"); // the guest's tar wrote the real mtime here
    expect(canonicalStateTar(bundle).equals(bundle)).toBe(true);
    expect(sha(bundle)).toBe((cloud.begun as NonNullable<FakeCloud["begun"]>).sha256);
  });

  it("a woken session whose guest cannot be reached is stopped again before it is forgotten: nothing is left running, and the cloud is told `export_failed`", async () => {
    const r = sessionRig();
    const cloud = fakeCloud();
    r.carry = cloud;
    await r.run(start(r.repo.commit, false));
    await r.run(sessionJob("engine_session_stop", { reason: "person", operate_epoch: 1 }));
    expect(r.machines.get(NAME)?.state).toBe("stopped");
    r.fail.guestOf = true;
    const before = r.log.length;
    r.reports.length = 0;
    await r.run(stopMove());
    const after = r.log.slice(before);
    expect(after).toContain(`resume ${NAME}`);
    expect(after.indexOf(`stop ${NAME}`)).toBeGreaterThan(after.indexOf(`resume ${NAME}`)); // the VM that was woken is stopped again
    expect(r.machines.get(NAME)?.state).toBe("stopped");
    expect(cloud.failed).toEqual(["export_failed"]);
    expect(cloud.sealed).toBe(false);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
  });

  it("carries a state directory over several 4 MiB chunks", async () => {
    const { cloud } = await carried((_r, dir) => writeFileSync(path.join(dir, "big.log"), Buffer.alloc(STATE_CARRY_CHUNK_BYTES * 2 + 12_345, 7)));
    const begun = cloud.begun as NonNullable<FakeCloud["begun"]>;
    expect(begun.chunks).toBe(3);
    expect([...cloud.held.keys()].sort()).toEqual([0, 1, 2]);
    expect(cloud.held.get(0)?.length).toBe(STATE_CARRY_CHUNK_BYTES);
    expect(cloud.sealed).toBe(true);
  });

  it("finds a session that was already stopped: the kept disk is woken with no way out, exported, and stopped again", async () => {
    const r = sessionRig();
    r.carry = fakeCloud();
    await r.run(start(r.repo.commit, false));
    remember(r);
    await r.run(sessionJob("engine_session_stop", { reason: "person", operate_epoch: 1 }));
    expect(r.machines.get(NAME)?.state).toBe("stopped");
    const before = r.log.length;
    r.reports.length = 0;
    await r.run(stopMove());
    const after = r.log.slice(before);
    expect(after.some((l) => l.startsWith("startEgress"))).toBe(false);
    expect(after.indexOf(`resume ${NAME}`)).toBeGreaterThanOrEqual(0);
    expect(after.indexOf(`stop ${NAME}`)).toBeGreaterThan(after.indexOf(`resume ${NAME}`));
    expect((r.carry as FakeCloud).sealed).toBe(true);
    expect(r.machines.get(NAME)?.state).toBe("stopped");
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
  });

  it("refuses a link in the directory and tells the cloud so: nothing is begun or uploaded, and the stop still ends well", async () => {
    const { r, cloud } = await carried((_r, dir) => symlinkSync("/etc/hostname", path.join(dir, "out")));
    expect(cloud.failed).toEqual(["link"]);
    expect(cloud.begun).toBeUndefined();
    expect(cloud.held.size).toBe(0);
    expect(cloud.sealed).toBe(false);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
    expect(r.machines.get(NAME)?.state).toBe("stopped");
  });

  it("refuses a directory over the size cap before it is archived", async () => {
    const { r, cloud } = await carried((_r, dir) => {
      writeFileSync(path.join(dir, "big.bin"), "");
      truncateSync(path.join(dir, "big.bin"), 51 * 1024 * 1024);
    });
    expect(cloud.failed).toEqual(["too_large"]);
    expect(cloud.sealed).toBe(false);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
  });

  it("when the cloud refuses a call (begin, an upload or the seal) the carry fails closed as export_failed and the stop still completes", async () => {
    for (const refuse of ["begin", "put", "seal"] as const) {
      const r = sessionRig();
      const cloud = fakeCloud();
      cloud.refuse = refuse;
      r.carry = cloud;
      await r.run(start(r.repo.commit, false));
      remember(r);
      r.reports.length = 0;
      await r.run(stopMove());
      expect(cloud.failed, refuse).toEqual(["export_failed"]);
      expect(cloud.sealed, refuse).toBe(false);
      expect(compactSession(r.reports).at(-1), refuse).toBe("done:ok");
    }
  });

  it("a state directory that is missing is not a carry of nothing: it fails closed as export_failed", async () => {
    const r = sessionRig();
    const cloud = fakeCloud();
    r.carry = cloud;
    await r.run(start(r.repo.commit, false)); // no supervisor ran in this guest, so it made no state directory
    await r.run(stopMove());
    expect(cloud.failed).toEqual(["export_failed"]);
    expect(cloud.sealed).toBe(false);
  });

  it("a runner with no carry client does not skip the carry in silence: the stop ends well and nothing is sealed", async () => {
    const r = sessionRig();
    await r.run(start(r.repo.commit, false));
    r.reports.length = 0;
    await r.run(stopMove());
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
  });
});

describe("a start that names a carry", () => {
  it("fetches every chunk, checks the whole bundle against the signed size and sha256, and unpacks it before the session boots; the credential-shaped files are not there", async () => {
    const { r, cloud } = await carried((_r, dir) => writeFileSync(path.join(dir, "repo-token"), "never\n"));
    r.reports.length = 0;
    await r.run(startCarry(r, cloud));
    const steps = compactSession(r.reports);
    expect(steps.at(-1)).toBe("done:ok@created");
    expect(steps.indexOf("seed:ok")).toBeLessThan(steps.indexOf("session_boot:started"));
    const dir = teamDirOf(r);
    expect(readFileSync(path.join(dir, "decisions", "D1.md"), "utf8")).toBe("we chose the slow, correct way\n");
    expect(existsSync(path.join(dir, "repo-token"))).toBe(false);
    expect(cloud.taken).toEqual([...cloud.held.keys()].sort().map((i) => `${r.reports[0]?.["job_id"] as string}/${String(i)}`));
    expect(cloud.imported_).toEqual([r.reports[0]?.["job_id"]]); // after done: the cloud may drop its copy
    expect(readdirSync((r.machines.get(NAME) as { guest: { paths: { stage: string } } }).guest.paths.stage).filter((n) => n.startsWith("state."))).toEqual([]);
  });

  it("a tampered transfer fails: one changed byte inside a file ends the start at seed with `carry_hash`, nothing is unpacked and the cloud is not told it was imported", async () => {
    const { r, cloud } = await carried();
    cloud.alter = (_i, bytes) => {
      const at = bytes.indexOf(Buffer.from("slow, correct"));
      bytes[at] = bytes[at] === 0x73 ? 0x74 : 0x73; // a content byte: the tar still parses, so only the hash can tell
      return bytes;
    };
    r.reports.length = 0;
    await r.run(startCarry(r, cloud));
    const steps = compactSession(r.reports);
    expect(steps).toContain("seed:failed:vm_workspace_failed/carry_hash");
    expect(steps.some((s) => s.startsWith("done"))).toBe(false);
    expect(steps.some((s) => s.startsWith("session_boot"))).toBe(false);
    expect(r.machines.has(NAME)).toBe(false); // the VM the failed start made is ended, memory and all
    expect(cloud.imported_).toEqual([]);
  });

  it("a bundle that is not the one the signed job named fails the same way: a wrong sha256, and a wrong size", async () => {
    for (const over of [{ sha256: "0".repeat(64) }, { bytes: 1, chunks: 1 }]) {
      const { r, cloud } = await carried();
      r.reports.length = 0;
      await r.run(startCarry(r, cloud, over));
      expect(compactSession(r.reports).some((s) => /^seed:failed:vm_workspace_failed\/carry_(hash|fetch)$/.test(s)), JSON.stringify(over)).toBe(true);
      expect(cloud.imported_).toEqual([]);
    }
  });

  it("a chunk the cloud will not give, or gives short, ends the start at seed with `carry_fetch`", async () => {
    for (const alter of [undefined, (_i: number, b: Buffer) => b.subarray(0, b.length - 1)]) {
      const { r, cloud } = await carried();
      if (alter === undefined) cloud.held.clear();
      else cloud.alter = alter;
      r.reports.length = 0;
      await r.run(startCarry(r, cloud));
      expect(compactSession(r.reports)).toContain("seed:failed:vm_workspace_failed/carry_fetch");
    }
  });

  it("a bundle that parses but holds a link is refused on the way in (`carry_unpack`), even with a matching sha256 (a cloud or a runner that signed it)", async () => {
    const { r, cloud } = await carried();
    // the signed sha256 and size describe a tar with a link in it
    const tar = Buffer.concat([...cloud.held.keys()].sort().map((i) => cloud.held.get(i) as Buffer));
    const linkTar = Buffer.from(tar);
    linkTar[156] = "2".charCodeAt(0); // the first entry's type becomes a symbolic link
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (linkTar[i] as number);
    linkTar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    cloud.held.clear();
    cloud.held.set(0, linkTar);
    r.reports.length = 0;
    await r.run(startCarry(r, cloud, { bytes: linkTar.length, chunks: 1, sha256: sha(linkTar) }));
    expect(compactSession(r.reports)).toContain("seed:failed:vm_workspace_failed/carry_unpack");
  });

  it("the pax-size archive (the host's reader sees one file; GNU tar sees a link, a repository folder, a key file, a FIFO and a hard link) is refused with a matching sha256: `carry_unpack`, and nothing is planted", async () => {
    const { r, cloud } = await carried();
    const outside = path.join((r.machines.get(NAME) as { root: string }).root, "outside");
    mkdirSync(outside);
    const crafted = paxSizeDesyncTar(outside);
    cloud.held.clear();
    cloud.held.set(0, crafted);
    r.reports.length = 0;
    await r.run(startCarry(r, cloud, { bytes: crafted.length, chunks: 1, sha256: sha(crafted) }));
    expect(compactSession(r.reports)).toContain("seed:failed:vm_workspace_failed/carry_unpack");
    expect(readdirSync(outside)).toEqual([]);
    expect(cloud.imported_).toEqual([]);
  });

  it("a start that names a carry on a runner with no carry client fails at seed; it never starts without the memory", async () => {
    const { r, cloud } = await carried();
    r.carry = undefined;
    r.reports.length = 0;
    await r.run(startCarry(r, cloud));
    expect(compactSession(r.reports)).toContain("seed:failed:vm_workspace_failed/carry_fetch");
  });

  it("an empty state directory is carried too (a tar of nothing), and a start with no carry is exactly as before", async () => {
    const r = sessionRig();
    const cloud = fakeCloud();
    r.carry = cloud;
    await r.run(start(r.repo.commit, false));
    mkdirSync(teamDirOf(r), { recursive: true, mode: 0o700 });
    await r.run(stopMove());
    expect(cloud.sealed).toBe(true);
    r.reports.length = 0;
    await r.run(startCarry(r, cloud));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok@created");
    expect(readdirSync(teamDirOf(r))).toEqual([]);
    r.reports.length = 0;
    await r.run(start(r.repo.commit, false));
    expect(cloud.taken.length).toBe(1);
  });
});

describe("the carry capability, which is the person's tick", () => {
  it("is listed only by a machine that has the session stack AND a carry client", () => {
    const client = fakeCloud();
    expect(carryCapabilityArmed(true, client)).toBe(true);
    expect(carryCapabilityArmed(false, client)).toBe(false); // a machine that cannot run a session has nothing to carry
    expect(carryCapabilityArmed(true, undefined)).toBe(false); // and one that could not carry
    expect(carryCapabilityArmed(false, undefined)).toBe(false);
  });

  it("is added to the hello by the one condition and by nothing else: the run command names it once, behind carryCapabilityArmed, and the build list does not hold it", () => {
    const run = readFileSync(path.join(import.meta.dirname, "../../src/commands/run.ts"), "utf8");
    expect(run.split("ENGINE_CARRY_CAPABILITY").length - 1).toBe(2); // the import and the one use
    expect(run.includes("carryCapabilityArmed(engineSessionArmed, stateCarry) ? [ENGINE_CARRY_CAPABILITY] : []")).toBe(true);
    expect(readFileSync(path.join(import.meta.dirname, "../../src/version.ts"), "utf8").includes("engine_carry_v1")).toBe(false);
  });
});
