import { describe, expect, it } from "vitest";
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
  r.standardCredentials = async () => void (calls.push("credentials"), r.log.push("credentials"));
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
    expect(channel.requests.map((q) => q.header["op"])).toEqual(["tick"]);
    expect(channel.requests[0]?.header["kind"]).toBe("loop");
    expect(r.sessions.list().map((e) => e.repo_gh_id)).toEqual([77]);
  });

  it("never drops the guest's sudo, never stamps a disk, and sends no model credential over the channel", async () => {
    const { r, channel } = unit();
    await r.run(start(r.repo.commit, false));
    expect(r.sudoCalls).toEqual([]);
    expect(r.sudoMarks.has(NAME)).toBe(false);
    expect(channel.requests.some((q) => q.header["op"] === "token_put")).toBe(false);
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
    expect(channel.requests.some((q) => q.header["op"] === "token_put")).toBe(false);
  });

  it("without a credentials step (until the standard relay lands) the start refuses vm_token_delivery_failed there, starts no host and registers nothing", async () => {
    const { r, channel } = unit();
    r.standardCredentials = undefined;
    await r.run(start(r.repo.commit, false));
    expect(compactSession(r.reports).at(-1)).toBe("credentials:failed:vm_token_delivery_failed");
    expect(channel.requests.some((q) => q.header["op"] === "tick")).toBe(false);
    expect(r.sessions.list()).toEqual([]);
  });

  it("a credentials step that throws is the same one closed word, with nothing of its error in a report", async () => {
    const { r } = unit();
    r.standardCredentials = async () => {
      throw new Error("secret-detail-/home/person/.token");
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
    r.standardCredentials = async () => void credentials++;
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
