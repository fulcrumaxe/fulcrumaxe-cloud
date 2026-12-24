import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { launchDriver, type DriverConfig } from "../../src/verifyBrowser/driver.js";
import { firewallCaSpki, SANDBOX_FIREWALL_CA_FILE } from "../../src/verifyBrowser/firewallCa.js";
import { setPlaywrightLoader } from "../../src/verifyBrowser/loadPlaywright.js";
import { parseBase } from "../../src/verifyBrowser/pin.js";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6 P2: the browser accepts the sandbox firewall's authority by its key, and by nothing wider. */
const authority = generateSelfSignedCert("firewall authority", 1, { ca: true });
const leaf = generateSelfSignedCert("not an authority");
const spki = createHash("sha256").update(createPublicKey(authority.keyPem).export({ type: "spki", format: "der" })).digest("base64");

const written = (content: string): string => {
  const file = path.join(tempDir("vb-ca-", tmpRoot()), "ca.pem");
  writeFileSync(file, content);
  return file;
};

/** The arguments Chromium would be started with: a library that records them and starts nothing. */
async function launchArgs(trustedCaSpki?: string): Promise<{ args: string[]; launched: boolean }> {
  let args: string[] = [];
  let launched = false;
  setPlaywrightLoader({
    load: async () => ({
      chromium: {
        launch: async (options: { args: string[] }) => {
          launched = true;
          args = options.args;
          throw new Error("no browser in this test");
        },
      },
    }),
    available: () => true,
  });
  const jobDir = tempDir("vb-ca-job-", tmpRoot());
  const base = parseBase("https://app.example.test");
  await launchDriver({ base, executablePath: "/nonexistent", jobDir, hostEnv: {}, onConsole: () => {}, trustedCaSpki } as DriverConfig).catch(() => undefined);
  return { args, launched };
}

const certificateFlags = (args: string[]): string[] => args.filter((a) => /certificate|ssl|insecure/i.test(a));

describe("the firewall authority's key", () => {
  it("is the SHA-256 of the one certificate's public key", () => {
    expect(firewallCaSpki(written(authority.certPem))).toBe(spki);
  });

  it("says how many blocks a bundle holds, and nothing of them", () => {
    const bundle = authority.certPem + leaf.certPem + authority.certPem;
    expect(() => firewallCaSpki(written(bundle))).toThrow(/^firewall certificate: expected exactly one certificate, found 3 PEM blocks$/);
  });

  it("is refused for a bundle, a certificate that is no authority, a key file, junk and a missing file", () => {
    for (const content of [authority.certPem + authority.certPem, leaf.certPem, authority.keyPem, "junk", ""]) {
      expect(() => firewallCaSpki(written(content)), content.slice(0, 40)).toThrow();
    }
    expect(() => firewallCaSpki(path.join(tmpRoot(), "no-such-ca.pem"))).toThrow();
  });
});

describe("the browser's certificate checks", () => {
  it("get the one key exception and no other certificate flag", async () => {
    const { args } = await launchArgs(spki);
    expect(certificateFlags(args)).toEqual([`--ignore-certificate-errors-spki-list=${spki}`]);
  });

  it("are untouched without a key", async () => {
    const { args, launched } = await launchArgs();
    expect(launched).toBe(true);
    expect(certificateFlags(args)).toEqual([]);
  });

  it("start nothing for a value that is not one key hash", async () => {
    for (const bad of [`${spki},${spki}`, "*", "", `${spki} --ignore-certificate-errors`]) expect((await launchArgs(bad)).launched, bad).toBe(false);
  });
});

describe("the sandbox entry", () => {
  const host = (firewallCaFile: string | undefined, seen: DriverConfig[], extraArgs: string[] = []) => {
    const jobDir = tempDir("vb-ca-srv-", tmpRoot());
    mkdirSync(path.join(jobDir, "job"));
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const server = startSandboxVerifyServer({
      argv: ["--base-url", "https://app.example.test", "--job-dir", path.join(jobDir, "job"), "--storage-state", path.join(jobDir, "state.json"), ...extraArgs],
      input,
      output,
      redactShapes: (t) => t,
      splitShapes: SPLIT_SHAPES,
      playwright: { load: async () => ({}), available: () => true },
      executablePath: "/nonexistent",
      ...(firewallCaFile === undefined ? {} : { firewallCaFile }),
      openDriver: async (cfg) => {
        seen.push(cfg);
        throw new Error("stop here");
      },
    });
    return { server, input };
  };

  it("hands the driver the key of the authority's file, and never turns certificate checks off", async () => {
    const seen: DriverConfig[] = [];
    const { server, input } = host(written(authority.certPem), seen);
    // The driver is opened by the first call that needs the browser.
    const call = (id: number, name: string, args: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`;
    input.end(call(1, "begin_journey", { id: "c1" }) + call(2, "open", { path: "/" }));
    await server.done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.trustedCaSpki).toBe(spki);
    expect(seen[0]!.ignoreHttpsErrors).toBeUndefined();
  });

  it("reads the sandbox's fixed file and no other: not one named by an argument", () => {
    expect(SANDBOX_FIREWALL_CA_FILE).toBe("/usr/local/share/ca-certificates/vercel-proxy-ca.crt");
    // This machine has no such file, so with nothing passed it does not start, and a flag naming a good one changes nothing.
    const none = `firewall certificate: cannot read ${SANDBOX_FIREWALL_CA_FILE}`;
    expect(() => host(undefined, [])).toThrow(none);
    expect(() => host(undefined, [], ["--firewall-ca", written(authority.certPem)])).toThrow(none);
  });

  it("does not start with a file that is missing or unusable", () => {
    expect(() => host(path.join(tmpRoot(), "no-such-ca.pem"), [])).toThrow(/cannot read/);
    expect(() => host("", [])).toThrow(/cannot read/);
    expect(() => host(written(leaf.certPem), [])).toThrow(/authority/);
    expect(() => host(written(authority.certPem + leaf.certPem), [])).toThrow(/exactly one/);
  });
});
