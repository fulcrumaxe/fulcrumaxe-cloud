import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODEL_PLACEHOLDER } from "../../src/engineSession/modelRelay.js";
import { fakeChannel, type FakeChannel } from "../helpers/fakeChannel.js";
import { NAME, compactSession, sessionRig, start, stop, type Rig } from "./sessionRig.js";

/**
 * D#587 bug 21, PR 1: a unit-tier (standard) session that has a channel runs the supervisor's steps in order, without the microVM's sudo drop, disk stamp or model relay, and keeps the repo token on its file path. A unit
 * with no channel (the supervise flag off) is the unchanged path.
 */
const UNIT_STEPS = ["admission:started", "admission:ok", "session_create:started", "session_create:ok", "seed:started", "seed:ok", "session_boot:started", "session_boot:ok"];
const WITH_HOST = [...UNIT_STEPS, "credentials:started", "credentials:ok", "supervisor:started", "supervisor:ok", "done:ok@created"];
const stopAnswer = { ok: true, survivors: 0, token_wiped: true, pid: 2_000_000_000 };

function unit(answer: (h: Record<string, unknown>) => unknown = () => ({ ok: true })): { r: Rig; channel: FakeChannel; calls: string[] } {
  const r = sessionRig();
  r.tier = "unit";
  const channel = fakeChannel((h) => {
    r.log.push(`channel ${String(h["op"])}`);
    return h["op"] === "stop" ? stopAnswer : answer(h);
  });
  r.channel = channel;
  const calls: string[] = [];
  r.standardRelay = {
    check: () => void (calls.push("check"), r.log.push("credentials")),
    placeholder: () => Buffer.from(MODEL_PLACEHOLDER, "latin1"),
  };
  return { r, channel, calls };
}

describe("a unit-tier start with a channel", () => {
  it("runs credentials, then session.json, then the first loop tick, then registers the session, in that order", async () => {
    const { r, channel } = unit();
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports)).toEqual(WITH_HOST);
    const order = r.log.filter((l) => l === "credentials" || l.startsWith("guest.writeFiles") || l === "channel tick");
    const firstWrite = order.findIndex((l) => l.startsWith("guest.writeFiles"));
    // the repo's own files are written during the seed, so look at what follows the credentials step
    const after = order.slice(order.indexOf("credentials"));
    expect(after[0]).toBe("credentials");
    expect(after.some((l) => l.startsWith("guest.writeFiles"))).toBe(true);
    expect(after.at(-1)).toBe("channel tick");
    expect(firstWrite).toBeGreaterThanOrEqual(0);
    expect(channel.requests.map((q) => q.header["op"])).toEqual(["token_put", "tick"]); // the placeholder, then the first tick
    expect(channel.requests[1]?.header["kind"]).toBe("loop");
    expect(r.sessions.list().map((e) => e.repo_gh_id)).toEqual([77]);
  });

  it("never drops the guest's sudo and never stamps a disk", async () => {
    const { r } = unit();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoCalls).toEqual([]);
    expect(r.sudoMarks.has(NAME)).toBe(false);
  });

  it("checks the relay, then puts the placeholder over the channel and nothing else (the real token is not in this process's path)", async () => {
    const { r, channel, calls } = unit();
    const real = "sk-ant-oat-REAL-TOKEN-NEVER-IN-A-FRAME";
    const seen: Buffer[] = [];
    r.standardRelay = { check: () => void calls.push("check"), placeholder: () => (seen.push(Buffer.from(MODEL_PLACEHOLDER, "latin1")), seen[seen.length - 1] as Buffer) };
    await r.run(start(r.repo.commit, false));
    expect(calls).toEqual(["check"]);
    const puts = channel.requests.filter((q) => q.header["op"] === "token_put");
    expect(puts.map((q) => [q.header["name"] ?? "claude", q.body?.toString("latin1")])).toEqual([["claude", MODEL_PLACEHOLDER]]);
    expect(JSON.stringify(channel.requests.map((q) => [q.header, q.body?.toString("latin1")]))).not.toContain(real);
    expect(MODEL_PLACEHOLDER).not.toBe(real);
    expect(seen[0]?.every((b) => b === 0)).toBe(true); // the buffer is zeroed once it has been sent
  });

  it("a runner with no usable token (check throws) refuses at the credentials step, puts nothing and starts no host", async () => {
    const { r, channel } = unit();
    r.standardRelay = { check: () => { throw new Error("no_credential"); }, placeholder: () => Buffer.from(MODEL_PLACEHOLDER, "latin1") };
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("credentials:failed:vm_token_delivery_failed");
    expect(channel.requests).toEqual([]);
    expect(r.sessions.list()).toEqual([]);
  });

  it("keeps the repo token on its file path: the refresh loop puts through putRepoToken, not through the channel", async () => {
    const { r, channel } = unit();
    const begun: Array<(token: Buffer) => Promise<void>> = [];
    r.repoToken = { begin: (_repo: number, _job: string, put: (token: Buffer) => Promise<void>) => void begun.push(put), end: () => undefined, redactValues: () => [] };
    const files: Array<[string, string]> = [];
    r.putRepoToken = async (name, token) => void files.push([name, token.toString("latin1")]);
    await r.run(start(r.repo.commit, false));
    expect(begun).toHaveLength(1);
    await begun[0]!(Buffer.from("synthetic-repo-token"));
    expect(files).toEqual([[NAME, "synthetic-repo-token"]]);
    expect(channel.requests.some((q) => q.header["op"] === "token_put" && q.header["name"] === "github")).toBe(false);
  });

  it("without a relay the start refuses vm_token_delivery_failed at the credentials step, starts no host and registers nothing", async () => {
    const { r, channel } = unit();
    r.standardRelay = undefined;
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("credentials:failed:vm_token_delivery_failed");
    expect(channel.requests.some((q) => q.header["op"] === "tick")).toBe(false);
    expect(r.sessions.list()).toEqual([]);
  });

  it("a relay that throws is the same one closed word, with nothing of its error in a report", async () => {
    const { r } = unit();
    r.standardRelay = {
      check: () => {
        throw new Error("secret-detail-/home/person/.token");
      },
      placeholder: () => Buffer.alloc(0),
    };
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("credentials:failed:vm_token_delivery_failed");
    expect(JSON.stringify(r.reports)).not.toContain("secret-detail");
  });

  it("a stop sends the channel stop first, then quiesces, and reports the unit method without syncing", async () => {
    const { r } = unit();
    await r.run(start(r.repo.commit, false));
    r.log.length = 0;
    await r.run(stop(1, "halt"));
    expect(r.log.filter((l) => l === "channel stop" || l === `quiesce ${NAME}`)).toEqual(["channel stop", `quiesce ${NAME}`]);
    expect(r.stopReports).toMatchObject([{ method: "unit", survivors: 0, paused: { synced: false } }]);
  });
});

describe("a unit-tier stop always ends the unit", () => {
  it("does not look up the pid the supervisor reports (it is from another pid namespace): a pid that is alive on the host changes nothing, and no `kill -0` is run", async () => {
    const { r } = unit();
    r.channel = fakeChannel((h) => (h["op"] === "stop" ? { ...stopAnswer, pid: process.pid } : { ok: true }));
    await r.run(start(r.repo.commit, false));
    const guest = r.machines.get(NAME)!.guest.guest as unknown as { runCommand: (p: { cmd: string; args?: string[] }) => Promise<unknown> };
    const real = guest.runCommand.bind(guest);
    const looks: string[] = [];
    guest.runCommand = (p) => (p.cmd === "sh" && (p.args?.[1] ?? "").startsWith("kill -0") ? (looks.push(p.args?.[1] ?? ""), real({ cmd: "true" })) : real(p));
    await r.run(stop(1, "person"));
    expect(looks).toEqual([]);
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
    expect(r.machines.get(NAME)?.state).toBe("stopped");
  });

  it("a channel that cannot be reached (the engine removed channel.sock) still ends the unit: the scope is stopped and the stop is `done`", async () => {
    const { r } = unit();
    let gone = false;
    r.channel = fakeChannel(() => {
      if (gone) throw new Error("the peer went away");
      return { ok: true };
    });
    await r.run(start(r.repo.commit, false));
    gone = true;
    r.reports.length = 0;
    r.log.length = 0;
    await r.run(stop(1, "person"));
    expect(compactSession(r.reports).at(-1)).toBe("done:ok");
    expect(r.log).toContain(`stop ${NAME}`);
    expect(r.machines.get(NAME)?.state).toBe("stopped");
    expect(r.stopReports).toMatchObject([{ method: "unit", survivors: 0 }]);
  });

  it("a scope that will not end is the one failure: vm_teardown_incomplete, nothing reported as stopped", async () => {
    const { r } = unit();
    await r.run(start(r.repo.commit, false));
    r.reports.length = 0;
    r.fail.stop = true;
    await r.run(stop(1, "person"));
    expect(compactSession(r.reports).at(-1)).toBe("session_stop:failed:vm_teardown_incomplete/exit");
    expect(r.stopReports).toEqual([]);
  });
});

describe("with the supervise flag off (a unit port with no channel)", () => {
  it("the start is the unchanged one: no credentials step, no tick, no registration, and the repo token loop uses the file put", async () => {
    const r = sessionRig();
    r.tier = "unit";
    let credentials = 0;
    r.standardRelay = { check: () => void credentials++, placeholder: () => Buffer.from(MODEL_PLACEHOLDER, "latin1") };
    const files: string[] = [];
    r.putRepoToken = async (name) => void files.push(name);
    const begun: Array<(token: Buffer) => Promise<void>> = [];
    r.repoToken = { begin: (_repo: number, _job: string, put: (token: Buffer) => Promise<void>) => void begun.push(put), end: () => undefined, redactValues: () => [] };
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports)).toEqual([...UNIT_STEPS, "done:ok@created"]);
    expect(credentials).toBe(0);
    expect(r.sessions.list()).toEqual([]);
    await begun[0]!(Buffer.from("t"));
    expect(files).toEqual([NAME]);
  });
});

/** D#587 bug 113: the runner writes the repository's own `owner/name` (its lookup, never model input) into the session config the supervisor builds `origin` from, at a fresh start and again at a resume of a kept checkout. */
describe("the session config names the repository (bug 113)", () => {
  const configOf = (r: Rig): Record<string, unknown> => JSON.parse(readFileSync(path.join((r.machines.get(NAME) as { root: string }).root, "sandbox", ".fx-engine", "session.json"), "utf8")) as Record<string, unknown>;
  it("a fresh start writes repo_slug from the lookup, and a resume writes it again", async () => {
    const { r } = unit();
    await r.run(start(r.repo.commit, false));
    expect(configOf(r)["repo_slug"]).toBe("acme/widgets");
    await r.run(stop());
    rmSync(path.join((r.machines.get(NAME) as { root: string }).root, "sandbox", ".fx-engine", "session.json"));
    await r.run(start(r.repo.commit, true));
    expect(configOf(r)["repo_slug"]).toBe("acme/widgets");
  });
  it("a resume whose lookup fails writes no slug (the supervisor then sets no origin and says so)", async () => {
    const { r } = unit();
    await r.run(start(r.repo.commit, false));
    await r.run(stop());
    r.fail.repoOf = true;
    await r.run(start(r.repo.commit, true));
    expect("repo_slug" in configOf(r)).toBe(false);
  });
});
