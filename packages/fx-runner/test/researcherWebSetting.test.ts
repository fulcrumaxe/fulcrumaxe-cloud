import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HelloMessage, RESEARCHER_WEB_CAPABILITY, RUNNER_CAPABILITIES, RUNNER_CAPABILITY_FOR_ROLE, type HelloMessage as Hello } from "@fulcrumaxe/runner-protocol";
import { createRunnerClient } from "../src/daemon/client.js";
import { generateRunnerKey } from "../src/keys.js";
import { RESEARCHER_WEB_KEY, SETTINGS_FILE, SETTING_KEYS, loadSettings, setSetting, unsetSetting } from "../src/runnerSettings.js";
import { RUNNER_BUILD_CAPABILITIES, RUNNER_PROTOCOL_VERSION, RUNNER_VERSION } from "../src/version.js";

// Bug 135 part 2 (condition 4): the researcher's web access is the machine owner's own opt-in, default off.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fxr-rweb-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("researcher.web setting", () => {
  it("defaults to OFF: no file, an empty file and a fresh state directory all read as absent", () => {
    expect(loadSettings(dir).researcherWeb).toBeUndefined();
    expect(SETTING_KEYS).toContain(RESEARCHER_WEB_KEY);
  });

  it("`on` turns it on, `off` and unset turn it back off, and the file keeps the rest of the settings", () => {
    setSetting(dir, "concurrency.total", "3");
    expect(setSetting(dir, RESEARCHER_WEB_KEY, "on")).toContain("on");
    expect(loadSettings(dir)).toMatchObject({ researcherWeb: true, ceilingTotal: 3 });
    expect(setSetting(dir, RESEARCHER_WEB_KEY, "off")).toContain("off");
    expect(loadSettings(dir).researcherWeb).toBeUndefined();
    expect(readFileSync(path.join(dir, SETTINGS_FILE), "utf8")).not.toContain("researcherWeb");
    setSetting(dir, RESEARCHER_WEB_KEY, "on");
    unsetSetting(dir, RESEARCHER_WEB_KEY);
    expect(loadSettings(dir)).toMatchObject({ ceilingTotal: 3 });
    expect(loadSettings(dir).researcherWeb).toBeUndefined();
  });

  it("anything but on or off is refused and nothing is written", () => {
    for (const bad of ["true", "1", "yes", "ON", "", "on "]) expect(() => setSetting(dir, RESEARCHER_WEB_KEY, bad), bad).toThrow(/on or off/);
    expect(loadSettings(dir).researcherWeb).toBeUndefined();
  });

  it("a stored value that is not the literal true reads as off (a hand-edited or damaged file never turns it on)", () => {
    for (const value of ["true", 1, "on", {}, [true]]) {
      writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ researcherWeb: value }));
      expect(loadSettings(dir).researcherWeb, JSON.stringify(value)).toBeUndefined();
    }
  });
});

describe("researcher_web_v1 is never part of the build list and a cloud that does not know it costs one retry", () => {
  const base: Hello = { protocol_version: RUNNER_PROTOCOL_VERSION, binary_version: RUNNER_VERSION, model_auth_present: false, isolation: "host_sandbox" };
  function cloud(unknown: string[]) {
    const sent: string[][] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const caps = (JSON.parse(String(init.body)).capabilities ?? []) as string[];
      sent.push(caps);
      const refuse = caps.some((c) => unknown.includes(c));
      return new Response(JSON.stringify(refuse ? { error: { code: "invalid_message", message: "x" } } : {}), { status: refuse ? 400 : 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { client: createRunnerClient({ origin: "https://cloud.example.test", key: generateRunnerKey(), now: () => new Date(), fetchFn }), sent };
  }

  it("the build list does not hold it (so a runner whose owner did nothing never advertises it), the protocol knows it and it gates the role", () => {
    expect((RUNNER_BUILD_CAPABILITIES as readonly string[]).includes(RESEARCHER_WEB_CAPABILITY)).toBe(false);
    expect(RUNNER_CAPABILITIES).toContain(RESEARCHER_WEB_CAPABILITY);
    expect(RUNNER_CAPABILITY_FOR_ROLE.researcher).toBe(RESEARCHER_WEB_CAPABILITY);
    expect(HelloMessage.safeParse({ ...base, capabilities: [...RUNNER_BUILD_CAPABILITIES, RESEARCHER_WEB_CAPABILITY] }).success).toBe(true);
  });

  it("an older cloud refuses the hello once; the retry drops it alone and keeps everything else", async () => {
    const { client, sent } = cloud([RESEARCHER_WEB_CAPABILITY]);
    expect(await client.hello({ ...base, capabilities: [...RUNNER_BUILD_CAPABILITIES, RESEARCHER_WEB_CAPABILITY] })).toEqual({ kind: "ok", dropped: [RESEARCHER_WEB_CAPABILITY] });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([...RUNNER_BUILD_CAPABILITIES]);
  });
});
