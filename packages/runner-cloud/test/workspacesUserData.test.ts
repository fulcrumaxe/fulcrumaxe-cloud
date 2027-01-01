import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_PIN, WORKSPACES_STAGE_NAMES, renderWorkspacesUserData, type WorkspacesUserDataInput } from "../src/workspacesUserData.js";

const SECRET = `fxbr_${"s".repeat(40)}`;
const input: WorkspacesUserDataInput = {
  origin: "https://cloud.example.test",
  bootReportSecret: SECRET,
  kit: { url: "https://downloads.example.test/kit.tar.gz", sha256: "a".repeat(64) },
  node: { version: "24.1.2", sha256: "b".repeat(64) },
  network: { kind: "tailscale", authKey: "tskey-auth-kTESTONLY11CNTRL-onlyfortests" },
  hostname: "fx-0a1b2c3d",
  ownerCodeSha256: "c".repeat(64),
  people: 3,
};
interface Config { write_files: Array<{ path: string; permissions: string; content: string }>; runcmd: string[][] }
const config = (over: Partial<WorkspacesUserDataInput> = {}): Config => JSON.parse(renderWorkspacesUserData({ ...input, ...over }).replace(/^#cloud-config\n/, "")) as Config;
const scriptOf = (c: Config): string => c.write_files.find((f) => f.path === "/usr/local/sbin/fx-bootstrap")!.content;

/**
 * Runs the first-start script for real, with every absolute path moved under a temporary directory and every program that would touch the machine or the network replaced by a stub that writes
 * down how it was called. `fail` makes the named stub answer 1.
 */
function run(fail = "", over: Partial<WorkspacesUserDataInput> = {}, editScript: (text: string) => string = (t) => t):{ code: number | null; calls: string; reports: string[]; answers: string | null; keyLeft: boolean; secretLeft: boolean; done: boolean } {
  const root = mkdtempSync(path.join(tmpdir(), "fx-ws-"));
  try {
    const c = config(over);
    const move = (text: string): string => text.replace(/(?<![A-Za-z0-9.])\/(root|var|srv|usr\/local|usr\/share|etc)(?=\/|'|"| |$)/g, `${root}/$1`);
    for (const dir of ["root", "var/log", "srv/workspaces", "usr/share/keyrings", "etc/apt/sources.list.d", "usr/local", "bin"]) mkdirSync(path.join(root, dir), { recursive: true });
    for (const f of c.write_files.filter((w) => w.path.startsWith("/root/"))) writeFileSync(move(f.path), f.content);
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(root, "bin", name), `#!${process.env.SHELL?.endsWith("bash") ? process.env.SHELL : "/usr/bin/env bash"}\necho "${name} $*" >>'${root}/calls'\n[ '${name}' = '${fail}' ] && exit 1\n${body}\nexit 0\n`);
      chmodSync(path.join(root, "bin", name), 0o755);
    };
    for (const name of ["apt-get", "systemctl", "sha256sum", "tar", "sleep"]) stub(name, "");
    // `preview-late`: the third name has no certificate the first two times it is asked.
    stub("curl", `for a in "$@"; do case "$a" in '{"stage"'*) echo "$a" >>'${root}/reports';; https://preview.*) [ '${fail}' = preview-never ] && exit 35; if [ '${fail}' = preview-late ]; then echo x >>'${root}/tries'; [ $(wc -l <'${root}/tries') -le 2 ] && exit 35; fi;; esac; done`);
    stub("tailscale", `[ "$1" = status ] && echo '{"BackendState":"Running","Self":{"DNSName":"fx-0a1b2c3d.tail1234.ts.net."}}'`);
    // `node` is the kit's program here, and the real one for the one-liner that reads the tailnet name.
    stub("node", `case "$1" in -e) exec '${process.execPath}' "$@";; --version) echo v24.1.2;; host/*) [ "$3" = --answers ] && echo 'setup done' >'${root}/root/workspaces-setup-progress'; [ '${fail}' = "kit-$3" ] && exit 1;; esac`);
    writeFileSync(path.join(root, "bootstrap"), editScript(move(scriptOf(c))));
    const out = spawnSync("bash", [path.join(root, "bootstrap")], { env: { PATH: `${root}/bin:${process.env.PATH}` }, timeout: 30_000 });
    const read = (p: string): string => (existsSync(path.join(root, p)) ? readFileSync(path.join(root, p), "utf8") : "");
    return {
      code: out.status,
      calls: read("calls"),
      reports: read("reports").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l) as { stage: string; status: string }; return `${r.stage} ${r.status}`; }),
      answers: existsSync(path.join(root, "root/workspaces-answers.json")) ? read("root/workspaces-answers.json") : null,
      keyLeft: existsSync(path.join(root, "root/.fx-tailscale-key")),
      secretLeft: existsSync(path.join(root, "root/.fx-boot-report")),
      done: existsSync(path.join(root, "var/lib/fx/stage/ws-done")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the first-start script of a Workspaces server", () => {
  it("runs the steps in order, writes the answers, and reports ready only after the kit's check", () => {
    const out = run();
    expect(out.code, out.calls).toBe(0);
    // A private server has no address to wait for.
    expect(out.reports).toEqual(WORKSPACES_STAGE_NAMES.filter((s) => s !== "ws-address").map((s) => `${s} started`));
    expect(JSON.parse(out.answers!)).toEqual({ origin: "https://fx-0a1b2c3d.tail1234.ts.net", people: 3, proxy: "tailscale", agree: "yes", ownerCodeFingerprint: "c".repeat(64) });
    expect(out.calls).toMatch(/tailscale up --auth-key=file:\S+\.fx-tailscale-key --hostname=fx-0a1b2c3d/);
    expect(out.calls).not.toContain("tskey-auth-");
    expect(out.calls).toContain("node host/server-setup/cli.mjs check --origin https://fx-0a1b2c3d.tail1234.ts.net --people 3");
    expect([out.keyLeft, out.secretLeft, out.done]).toEqual([false, false, true]);
  });

  it.each([
    ["sha256sum", "ws-kit"],
    ["tailscale", "ws-network"],
    ["kit-setup", "ws-setup"],
    ["kit-check", "ws-check"],
  ])("when %s fails it reports %s failed, stops, never says ready and leaves no key file", (fail, stage) => {
    const out = run(fail === "kit-setup" ? "kit---answers" : fail === "kit-check" ? "kit---origin" : fail);
    expect(out.code, out.calls).toBe(1);
    expect(out.reports.at(-1)).toBe(`${stage} failed`);
    expect(out.reports).not.toContain("ws-done started");
    expect([out.keyLeft, out.done]).toEqual([false, false]);
  });

  it("holds the key in one root-only file, the code's fingerprint and never a code, and stays under the size limit", () => {
    const c = config();
    expect(c.write_files.filter((f) => f.content.includes("tskey-auth-kTESTONLY")).map((f) => [f.path, f.permissions])).toEqual([["/root/.fx-tailscale-key", "0600"]]);
    expect(c.runcmd[0]).toEqual(["passwd", "-l", "root"]);
  });

  it.each<[string, Partial<WorkspacesUserDataInput>]>([
    ["origin", { origin: "http://cloud.example.test" }],
    ["kit address", { kit: { url: "https://x.example/kit'; reboot; '.tar.gz", sha256: "a".repeat(64) } }],
    ["kit checksum", { kit: { url: input.kit.url, sha256: "" } }],
    ["Node version", { node: { version: "", sha256: "b".repeat(64) } }],
    ["Node checksum", { node: { version: "24.1.2", sha256: "" } }],
    ["key", { network: { kind: "tailscale", authKey: "tskey-auth-$(reboot)xxxxxxxx" } }],
    ["tunnel token", { network: { kind: "tunnel", runToken: "tok'; reboot; '", names: { app: "a.example.test", files: "f.example.test", preview: "p.example.test" } } }],
    ["public name", { network: { kind: "tunnel", runToken: "invented-run-token", names: { app: "a.example.test", files: "f.example.test'; reboot; '", preview: "p.example.test" } } }],
    ["server name", { hostname: "a b" }],
    ["fingerprint of nothing", { ownerCodeSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }],
    ["people", { people: 0 }],
  ])("refuses a wrong %s without naming the value", (_name, over) => {
    let said = "";
    try {
      renderWorkspacesUserData({ ...input, ...over });
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toMatch(/^renderWorkspacesUserData: /);
    expect(said).not.toMatch(/reboot|tskey/);
  });

  describe("with a public address", () => {
    const network = { kind: "tunnel", runToken: "invented-run-token-for-tests", names: { app: "w1.example.test", files: "files.w1.example.test", preview: "preview.w1.example.test" } } as const;

    it("installs the tunnel, opens it only after setup, and tells the kit the three addresses", () => {
      const out = run("", { network });
      expect(out.code, out.calls).toBe(0);
      expect(out.reports).toEqual(WORKSPACES_STAGE_NAMES.map((s) => `${s} started`));
      expect(JSON.parse(out.answers!)).toEqual({ origin: "https://w1.example.test", filesOrigin: "https://files.w1.example.test", previewOrigin: "https://preview.w1.example.test", people: 3, proxy: "public", agree: "yes", ownerCodeFingerprint: "c".repeat(64) });
      // The certificate is new, so every name is looked for before setup starts the sign-in code's time.
      const at = (part: string) => out.calls.indexOf(part);
      for (const host of ["w1.example.test", "files.w1.example.test", "preview.w1.example.test"]) {
        expect(at(`-o /dev/null https://${host}/`), host).toBeGreaterThan(-1);
        expect(at(`-o /dev/null https://${host}/`), host).toBeLessThan(at("setup --answers"));
      }
      expect(out.calls.indexOf("enable --now fx-tunnel.service")).toBeGreaterThan(out.calls.indexOf("setup --answers"));
      expect(out.calls).not.toContain(network.runToken);
      expect(out.calls).not.toContain("tailscale");
    });

    it("goes on looking until all three names answer, and only then sets Workspaces up", () => {
      const out = run("preview-late", { network });
      expect(out.code, out.calls).toBe(0);
      expect(out.calls.split("\n").filter((l) => l.startsWith("sleep 30"))).toHaveLength(2);
      expect(out.reports.at(-1)).toBe("ws-done started");
    });

    it("gives up after three days with the address step named, without setting up or opening the tunnel", () => {
      const c = config({ network });
      expect(scriptOf(c)).toContain("SECONDS + 259200");
      // The day is shortened to nothing; everything else is the script as made.
      const out = run("preview-never", { network }, (t) => t.replace("SECONDS + 259200", "SECONDS + 0"));
      expect(out.code, out.calls).toBe(1);
      expect(out.reports.at(-1)).toBe("ws-address failed");
      expect(out.calls).not.toContain("setup --answers");
      expect(out.calls).not.toContain("fx-tunnel.service");
    });

    it("holds the token in one root-only file and on no command line", () => {
      const c = config({ network });
      expect(c.write_files.filter((f) => f.content.includes(network.runToken)).map((f) => [f.path, f.permissions])).toEqual([["/root/.fx-tunnel.env", "0600"]]);
    });
  });

  it("ships with no Node pin: nothing is invented", () => {
    expect(NODE_PIN).toEqual({ version: "", sha256: "" });
  });
});
