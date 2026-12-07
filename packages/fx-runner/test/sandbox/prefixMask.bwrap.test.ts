import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serviceBwrapArgs } from "../../src/sandbox/serviceSandbox.js";
import { serviceFilter } from "../../src/sandbox/serviceSeccomp.js";
import { limitsProbe, tools, usable } from "../helpers/serviceRig.js";

/**
 * Forge FA-12b1, on real bubblewrap: a version manager's prefix is bound read-only into the service, and its `etc` directory (where `npmrc` may hold a registry token) is covered by an empty read-only
 * tmpfs. A fake prefix with a canary in `etc/npmrc` and a marker in `lib/` proves both halves: the marker is readable (the prefix is bound), the canary is not (and nothing can be written there).
 * The prefix sits outside `/tmp`, which the sandbox covers with its own tmpfs.
 */
let root = "";

describe.skipIf(!usable)("a bound version-manager prefix", () => {
  beforeAll(() => {
    // Not under /tmp: the sandbox covers /tmp with its own tmpfs, which would hide the prefix and break the test and its control. Not the checkout either, which may be under /tmp.
    const base = path.join(os.homedir(), ".cache");
    mkdirSync(base, { recursive: true });
    root = mkdtempSync(path.join(base, "fx-prefix-mask-"));
    expect(root.startsWith("/tmp"), `the prefix root ${root} is under /tmp, which the sandbox hides`).toBe(false);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("exposes its runtime files but not its etc directory", () => {
    const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
    const canary = `FXNPMRC-${randomBytes(8).toString("hex")}`;
    const prefix = path.join(root, "node-v22");
    for (const dir of ["etc", "lib", "bin"]) mkdirSync(path.join(prefix, dir), { recursive: true });
    writeFileSync(path.join(prefix, "etc", "npmrc"), `//registry.example/:_authToken=${canary}\n`);
    writeFileSync(path.join(prefix, "lib", "marker.txt"), "runtime");
    const dirs = { bundle: path.join(root, "bundle"), data: path.join(root, "data") };
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    const script = `const fs=require("fs");const P=${JSON.stringify(prefix)};const t=(f)=>{try{return fs.readFileSync(P+f,"utf8")}catch(e){return "E:"+e.code}};let w;try{fs.writeFileSync(P+"/etc/x","1");w="ok"}catch(e){w=e.code}process.stdout.write(JSON.stringify({marker:t("/lib/marker.txt"),npmrc:t("/etc/npmrc"),list:(()=>{try{return fs.readdirSync(P+"/etc")}catch(e){return "E:"+e.code}})(),write:w}))`;
    const args = serviceBwrapArgs({
      runtime: { binds: ["/nix/store", prefix], links: [], masks: [path.join(prefix, "etc")] },
      bundleDir: dirs.bundle, dataDir: dirs.data, seccompFd: 4, disableUserns: probe.disableUserns, node: probe.tools.node, argv: ["node", "-e", script],
    });
    const filter = serviceFilter(os.arch());
    expect(filter).toBeDefined();
    const file = path.join(root, "filter.bpf");
    writeFileSync(file, filter as Buffer, { mode: 0o600 });
    const fd = openSync(file, "r");
    unlinkSync(file);
    const ran = spawnSync((tools as NonNullable<typeof tools>).bwrap, args, { stdio: ["ignore", "pipe", "pipe", "ignore", fd], encoding: "utf8", timeout: 30_000 });
    closeSync(fd);
    expect(ran.status, ran.stderr).toBe(0);
    const seen = JSON.parse(ran.stdout) as { marker: string; npmrc: string; list: unknown; write: string };
    expect(seen.marker).toBe("runtime");
    expect(seen.npmrc).toBe("E:ENOENT");
    expect(seen.list).toEqual([]);
    expect(seen.write).toBe("EROFS");
    expect(ran.stdout + ran.stderr).not.toContain(canary);
  });

  it("would expose the canary without the mask (the test's own control)", () => {
    const probe = limitsProbe as Extract<NonNullable<typeof limitsProbe>, { ok: true }>;
    const prefix = path.join(root, "node-v22");
    const dirs = { bundle: path.join(root, "bundle"), data: path.join(root, "data") };
    const script = `process.stdout.write(require("fs").readFileSync(${JSON.stringify(path.join(prefix, "etc", "npmrc"))},"utf8"))`;
    const args = serviceBwrapArgs({ runtime: { binds: ["/nix/store", prefix], links: [], masks: [] }, bundleDir: dirs.bundle, dataDir: dirs.data, seccompFd: 4, disableUserns: probe.disableUserns, node: probe.tools.node, argv: ["node", "-e", script] });
    const file = path.join(root, "filter2.bpf");
    writeFileSync(file, serviceFilter(os.arch()) as Buffer, { mode: 0o600 });
    const fd = openSync(file, "r");
    unlinkSync(file);
    const ran = spawnSync((tools as NonNullable<typeof tools>).bwrap, args, { stdio: ["ignore", "pipe", "pipe", "ignore", fd], encoding: "utf8", timeout: 30_000 });
    closeSync(fd);
    expect(ran.stdout).toContain("_authToken=FXNPMRC-");
  });
});
