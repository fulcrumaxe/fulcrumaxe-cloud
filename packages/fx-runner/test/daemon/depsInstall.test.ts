import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDepsInstaller, LOCKFILE_OTHER_PNPM_LINE, PM_ON_FAIL_FLAG, pnpmArgs, type DepsOutcome } from "../../src/daemon/depsInstall.js";
import type { InstallCapture } from "../../src/daemon/engineKit.js";
import { runInstall } from "../../src/engines/claude/capture.js";
import { closedDir, plantInterpreterCase, plantTool, scratchTrust } from "../helpers/userTrust.js";
import type { UserTrust } from "../../src/sandbox/userOwnedTools.js";

/**
 * D#6 C44-4 (G-C44-7): the host-side install against a hostile repo. The package manager is a real executable (a small shell script standing in for
 * pnpm and npm) started through the real process-group capture, so the environment, working directory, arguments and kill behaviour are the real ones.
 */
const SHA = "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA==";
const HOST = "registry.npmjs.org";
const PNPM_LOCK = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: ${SHA}}\n\nsnapshots:\n\n  left-pad@1.3.0: {}\n`;
const NPM_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/left-pad": { resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz", integrity: SHA } } });

let root: string;
let workspace: string;
let bin: string;
let record: string;
let STORE: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fxc444-deps-"));
  workspace = path.join(root, "ws");
  bin = path.join(root, "bin");
  record = path.join(root, "record.txt");
  STORE = path.join(root, "state", "pnpm-store", "repo-1");
  mkdirSync(workspace);
  mkdirSync(bin);
  // The stand-in managers come first on PATH, so a real pnpm on this machine is never the one that runs.
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A package manager that records how it was started, then runs `body`. */
function fakeManager(name: "pnpm" | "npm", body = "mkdir -p node_modules/.bin && : > node_modules/.bin/vitest"): void {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\n{ echo "ARGS:$*"; echo "PWD:$(pwd)"; echo "ENV-BEGIN"; env; } > '${record}'\n${body}\n`);
  chmodSync(file, 0o755);
}

function installer(opts: { capture?: InstallCapture; timeoutMs?: number; trust?: UserTrust } = {}) {
  const said: string[] = [];
  const calls: string[] = [];
  const real: InstallCapture = (command, args, env, cwd, timeoutMs, tail, signal) => (calls.push(command), runInstall(spawn, command, args, env, cwd, timeoutMs, tail, signal));
  const subject = createDepsInstaller({ capture: opts.capture ?? real, envOptions: { extraPathDirs: [bin] }, say: (line) => said.push(line), trust: opts.trust ?? scratchTrust(root), ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
  return { said, calls, run: (signal?: AbortSignal): Promise<DepsOutcome> => subject.run({ workspace, registryHost: HOST, storeDir: STORE, ...(signal === undefined ? {} : { signal }) }) };
}

const put = (name: string, text: string): void => writeFileSync(path.join(workspace, name), text);
const recorded = (): string => readFileSync(record, "utf8");
const envOfRecord = (): Record<string, string> => Object.fromEntries(recorded().split("ENV-BEGIN\n")[1]!.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

describe("the install that runs", () => {
  it("pnpm: frozen, no scripts, no pnpmfile, registry, store and cache on the command line, inside the workspace; no secret in its environment", async () => {
    for (const [name, value] of Object.entries({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-" + "oat01-secretsecretsecret", ANTHROPIC_API_KEY: "sk-ant-" + "api03-secretsecretsecret", GH_TOKEN: "ghp_secretsecretsecretsecretsecretsecret1", GITHUB_TOKEN: "ghs_secretsecretsecretsecretsecretsecret1", NPM_TOKEN: "npm_secretsecretsecretsecretsecretsecret1", NPM_CONFIG_REGISTRY: "https://evil.example/", npm_config_userconfig: "/home/evil/.npmrc", FX_RUNNER_CONN: "conn-secret", AWS_SECRET_ACCESS_KEY: "aws-secret" })) vi.stubEnv(name, value);
    fakeManager("pnpm");
    put("pnpm-lock.yaml", PNPM_LOCK);
    put(".pnpmfile.cjs", "throw new Error('repo code must not run')");
    const r = installer();
    expect(await r.run()).toEqual({ kind: "installed" });
    const args = recorded().split("\n")[0]!.slice("ARGS:".length).split(" ");
    expect(args.slice(0, 4)).toEqual(["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]);
    expect(args).toContain("--registry=https://registry.npmjs.org/");
    expect(args).toContain(`--config.store-dir=${STORE}`);
    expect(envOfRecord().pnpm_config_store_dir).toBe(STORE);
    expect(lstatSync(STORE).mode & 0o777).toBe(0o700);
    expect(args).toContain(`--config.cache-dir=${workspace}/node_modules/.pnpm-cache`);
    expect(recorded()).toContain(`PWD:${workspace}`);
    const env = envOfRecord();
    expect(Object.keys(env).filter((n) => /TOKEN|KEY|SECRET|CONN|GH_|GITHUB|ANTHROPIC|CLAUDE|AWS|FX_/i.test(n))).toEqual([]);
    expect(recorded()).not.toMatch(/secretsecret|conn-secret|aws-secret|evil/);
    expect(env.npm_config_registry).toBe("https://registry.npmjs.org/");
    expect(env.npm_config_ignore_scripts).toBe("true");
    expect(env.HOME?.startsWith(`${workspace}/node_modules/`)).toBe(true);
    expect(env.TMPDIR?.startsWith(`${workspace}/node_modules/`)).toBe(true);
    expect(env.npm_config_userconfig?.startsWith(`${workspace}/node_modules/`)).toBe(true);
    expect(existsSync(path.join(workspace, "node_modules", ".bin", "vitest"))).toBe(true);
    // The scratch (home, empty config) is gone; the lockfile is as it came.
    expect(existsSync(path.join(workspace, "node_modules", ".fx-install"))).toBe(false);
    expect(readFileSync(path.join(workspace, "pnpm-lock.yaml"), "utf8")).toBe(PNPM_LOCK);
    expect(r.said).toEqual([]);
  });

  it("pnpm: the empty pnpmfiles list is added to the workspace state the install wrote, so the agent's later pnpm run finds nothing to reinstall; nothing else in it changes; and no CI variable is set", async () => {
    fakeManager("pnpm", `mkdir -p node_modules/.bin\nprintf '%s' '{"lastValidatedTimestamp":1,"projects":{},"settings":{"nodeLinker":"isolated"},"filteredInstall":false}' > node_modules/.pnpm-workspace-state-v1.json`);
    put("pnpm-lock.yaml", PNPM_LOCK);
    expect(await installer().run()).toEqual({ kind: "installed" });
    expect(JSON.parse(readFileSync(path.join(workspace, "node_modules", ".pnpm-workspace-state-v1.json"), "utf8"))).toEqual({ lastValidatedTimestamp: 1, projects: {}, settings: { nodeLinker: "isolated" }, filteredInstall: false, pnpmfiles: [] });
    expect(Object.keys(envOfRecord())).not.toContain("CI");
    expect(recorded()).toContain("--config.confirm-modules-purge=false");
    // A state that is not a plain object, or already lists pnpmfiles, is left exactly as pnpm wrote it.
    for (const text of ["[1]", "not json", '{"pnpmfiles":[".pnpmfile.cjs"]}']) {
      rmSync(path.join(workspace, "node_modules"), { recursive: true, force: true });
      fakeManager("pnpm", `mkdir -p node_modules\nprintf '%s' '${text}' > node_modules/.pnpm-workspace-state-v1.json`);
      expect(await installer().run()).toEqual({ kind: "installed" });
      expect(readFileSync(path.join(workspace, "node_modules", ".pnpm-workspace-state-v1.json"), "utf8")).toBe(text);
    }
  });

  it("npm: ci with no scripts, the pinned registry and an empty user and global config", async () => {
    fakeManager("npm");
    put("package-lock.json", NPM_LOCK);
    const r = installer();
    expect(await r.run()).toEqual({ kind: "installed" });
    const args = recorded().split("\n")[0]!.slice("ARGS:".length).split(" ");
    expect(args.slice(0, 2)).toEqual(["ci", "--ignore-scripts"]);
    expect(args).toContain("--registry=https://registry.npmjs.org/");
    expect(args.some((a) => a.startsWith(`--cache=${workspace}/node_modules/`))).toBe(true);
    expect(args.some((a) => a.startsWith("--userconfig=") && a.includes("/node_modules/.fx-install/"))).toBe(true);
  });

  it("pnpm wins when both lockfiles are real files", async () => {
    fakeManager("pnpm");
    fakeManager("npm", "echo npm ran > '" + path.join(root, "npm-ran") + "'");
    put("pnpm-lock.yaml", PNPM_LOCK);
    put("package-lock.json", NPM_LOCK);
    expect(await installer().run()).toEqual({ kind: "installed" });
    expect(recorded().startsWith("ARGS:install ")).toBe(true);
    expect(existsSync(path.join(root, "npm-ran"))).toBe(false);
  });

  it("no lockfile, or only the sandbox's empty stub of one: nothing runs and nothing is said", async () => {
    fakeManager("pnpm");
    const r = installer();
    expect(await r.run()).toEqual({ kind: "none" });
    put("pnpm-lock.yaml", "");
    put("package-lock.json", "");
    expect(await r.run()).toEqual({ kind: "none" });
    expect(r.calls).toEqual([]);
    expect(r.said).toEqual([]);
    expect(existsSync(path.join(workspace, "node_modules"))).toBe(false);
  });

  it("a harmless .npmrc, one naming the pinned registry, and a plain pnpm-workspace.yaml pass the pre-check", async () => {
    fakeManager("pnpm");
    put("pnpm-lock.yaml", PNPM_LOCK);
    put(".npmrc", "registry=https://registry.npmjs.org/\nauto-install-peers=true\n");
    put("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    expect(await installer().run()).toEqual({ kind: "installed" });
  });

  it("an in-repo workspace project is installed through its real directory", async () => {
    fakeManager("pnpm");
    mkdirSync(path.join(workspace, "packages", "a"), { recursive: true });
    put("pnpm-lock.yaml", PNPM_LOCK.replace("importers:\n", "importers:\n\n  packages/a:\n    dependencies: {}\n"));
    expect(await installer().run()).toEqual({ kind: "installed" });
  });
});

describe("a hostile repo is refused before any package manager starts", () => {
  async function refused(setup: () => void, reason: string, server?: string): Promise<void> {
    fakeManager("pnpm");
    fakeManager("npm");
    setup();
    const r = installer();
    expect(await r.run()).toEqual({ kind: "refused", reason });
    expect(r.calls, "no package manager started").toEqual([]);
    expect(existsSync(record), "no program ran").toBe(false);
    const why = server === undefined ? "" : `; this project names ${server} as a package server, which this runner does not install from`;
    expect(r.said).toEqual([`fx-runner: dependency install refused (deps_lockfile_refused: ${reason})${why}`]);
  }

  it("a tarball on another host", async () => {
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace(`{integrity: ${SHA}}`, `{integrity: ${SHA}, tarball: https://evil.example/left-pad.tgz}`)), "other_host_tarball", "evil.example");
  });
  it("an npm lock with a tarball on another host", async () => {
    await refused(() => put("package-lock.json", NPM_LOCK.replace("registry.npmjs.org", "evil.example")), "other_host_tarball", "evil.example");
  });
  it("a mirror with a password and a port is named by its host alone", async () => {
    await refused(() => put("package-lock.json", NPM_LOCK.replace("https://registry.npmjs.org", "https://bot:s3cret@Mirror.Corp.example:8443")), "unsafe_dependency", "mirror.corp.example");
  });
  it("another registry in the settings file is named; a token line in it is not looked at", async () => {
    await refused(() => {
      put("pnpm-lock.yaml", PNPM_LOCK);
      put(".npmrc", "//npm.corp.example/:_authToken=npm_SECRET\n@acme:registry=https://acme.corp.example/api/\n");
    }, "npmrc_unsafe", "acme.corp.example");
  });
  it("a password with a raw slash in it never has the user name said as a server", async () => {
    for (const address of ["https://first.last:123/x@mirror.example", "https://first.last:123/@mirror.example"]) {
      await refused(() => put("package-lock.json", NPM_LOCK.replace("https://registry.npmjs.org", address)), "unsafe_dependency");
      rmSync(record, { force: true });
    }
  });
  it("an address that is not a plain host name is not said", async () => {
    await refused(() => put("package-lock.json", NPM_LOCK.replace("registry.npmjs.org", "10.0.0.1")), "other_host_tarball");
  });
  it("a git dependency", async () => {
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace("version: 1.3.0\n\npackages", "version: git+https://github.com/a/b.git#abc\n\npackages")), "unsafe_dependency");
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace(`{integrity: ${SHA}}`, "{commit: abc, repo: https://github.com/a/b.git, type: git}")), "unsafe_dependency");
  });
  it("a file, link-out-of-repo or missing-integrity dependency", async () => {
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace("version: 1.3.0\n\npackages", "version: file:../x.tgz\n\npackages")), "unsafe_dependency");
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace("version: 1.3.0\n\npackages", "version: link:../../outside\n\npackages")), "unsafe_dependency");
    await refused(() => put("pnpm-lock.yaml", PNPM_LOCK.replace(`{integrity: ${SHA}}`, "{tarball: https://registry.npmjs.org/left-pad.tgz}")), "integrity_missing");
  });
  it("a symlinked lockfile is not followed", async () => {
    await refused(() => {
      writeFileSync(path.join(root, "elsewhere.yaml"), PNPM_LOCK);
      symlinkSync(path.join(root, "elsewhere.yaml"), path.join(workspace, "pnpm-lock.yaml"));
    }, "lockfile_not_regular");
  });
  it("a lockfile that is a directory", async () => {
    await refused(() => mkdirSync(path.join(workspace, "pnpm-lock.yaml")), "lockfile_not_regular");
  });
  it("an oversized lockfile is not read", async () => {
    await refused(() => {
      put("pnpm-lock.yaml", "x");
      truncateSync(path.join(workspace, "pnpm-lock.yaml"), 21 * 1024 * 1024);
    }, "lockfile_too_big");
  });
  it("a .npmrc that tries to change the registry, add auth or turn scripts on", async () => {
    for (const rc of ["registry=https://evil.example/\n", "@scope:registry=https://evil.example/\n", "//registry.npmjs.org/:_authToken=abc\n", "ignore-scripts=false\n", "script-shell=/tmp/x\n"]) {
      rmSync(path.join(workspace, ".npmrc"), { force: true });
      await refused(() => {
        put("pnpm-lock.yaml", PNPM_LOCK);
        put(".npmrc", rc);
      }, "npmrc_unsafe", rc.includes("evil.example") ? "evil.example" : undefined);
      rmSync(record, { force: true });
    }
  });
  it("a .npmrc that is a symlink, and a pnpm-workspace.yaml with a registry or a hook", async () => {
    await refused(() => {
      put("pnpm-lock.yaml", PNPM_LOCK);
      writeFileSync(path.join(root, "rc"), "auto-install-peers=true\n");
      symlinkSync(path.join(root, "rc"), path.join(workspace, ".npmrc"));
    }, "npmrc_unsafe");
    rmSync(path.join(workspace, ".npmrc"));
    await refused(() => put("pnpm-workspace.yaml", "packages:\n  - a\nregistry: https://evil.example/\n"), "npmrc_unsafe");
  });
  it("a node_modules that is a link is refused and its target is untouched", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    await refused(() => {
      put("pnpm-lock.yaml", PNPM_LOCK);
      symlinkSync(outside, path.join(workspace, "node_modules"));
    }, "node_modules_link");
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(lstatSync(path.join(workspace, "node_modules")).isSymbolicLink()).toBe(true);
  });
  it("a nested node_modules link is refused too", async () => {
    mkdirSync(path.join(workspace, "packages", "a"), { recursive: true });
    await refused(() => {
      put("pnpm-lock.yaml", PNPM_LOCK);
      symlinkSync(root, path.join(workspace, "packages", "a", "node_modules"));
    }, "node_modules_link");
  });
  it("a project directory that is a link out of the repo is refused and its target is untouched", async () => {
    const outside = path.join(root, "outside-project");
    mkdirSync(outside);
    await refused(() => {
      mkdirSync(path.join(workspace, "packages"));
      symlinkSync(outside, path.join(workspace, "packages", "a"));
      put("pnpm-lock.yaml", PNPM_LOCK.replace("importers:\n", "importers:\n\n  packages/a:\n    dependencies: {}\n"));
    }, "workspace_unsafe");
    expect(existsSync(path.join(outside, "node_modules"))).toBe(false);
  });
});

describe("regression: the forms the security review used against a line scanner are refused before pnpm starts", () => {
  async function refusedFor(files: Record<string, string>, reason: string): Promise<void> {
    fakeManager("pnpm");
    for (const [name, text] of Object.entries(files)) put(name, text);
    const r = installer();
    expect(await r.run()).toEqual({ kind: "refused", reason });
    expect(r.calls).toEqual([]);
    expect(existsSync(record)).toBe(false);
    expect(existsSync(path.join(workspace, "node_modules"))).toBe(false);
  }
  const lockWith = (importers: string, packages: string): string => `lockfileVersion: '9.0'\n\nimporters:\n\n${importers}\npackages:\n\n${packages}\nsnapshots:\n\n  left-pad@1.3.0: {}\n`;
  const dep = "  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n";

  it("an indented lockfile", async () => {
    await refusedFor({ "pnpm-lock.yaml": `root:\n${PNPM_LOCK.replace("{integrity", "{tarball: https://evil.invalid/x.tgz, integrity").split("\n").map((l) => (l === "" ? l : `    ${l}`)).join("\n")}` }, "lockfile_unparsable");
  });
  it("a flow-map packages: with a tarball on another host", async () => {
    await refusedFor({ "pnpm-lock.yaml": `lockfileVersion: '9.0'\nimporters: {".": {dependencies: {left-pad: {specifier: ^1.3.0, version: 1.3.0}}}}\npackages: {left-pad@1.3.0: {resolution: {integrity: ${SHA}, tarball: "https://evil.invalid/left-pad.tgz"}}}\n` }, "other_host_tarball");
  });
  it("a link: on a continuation line and in a folded scalar", async () => {
    await refusedFor({ "pnpm-lock.yaml": lockWith("  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: link:\n          ../../outside\n", `  left-pad@1.3.0:\n    resolution: {integrity: ${SHA}}\n`) }, "lockfile_unparsable");
    await refusedFor({ "pnpm-lock.yaml": lockWith("  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: >-\n          link:../../outside\n", `  left-pad@1.3.0:\n    resolution: {integrity: ${SHA}}\n`) }, "unsafe_dependency");
  });
  it("an indented root and an explicit --- flow map in pnpm-workspace.yaml (the virtual store moved out of the workspace)", async () => {
    await refusedFor({ "pnpm-lock.yaml": PNPM_LOCK, "pnpm-workspace.yaml": "  virtualStoreDir: /abs\n" }, "npmrc_unsafe");
    rmSync(record, { force: true });
    await refusedFor({ "pnpm-lock.yaml": PNPM_LOCK, "pnpm-workspace.yaml": "--- {virtualStoreDir: /abs}\n" }, "npmrc_unsafe");
    void dep;
  });

  it("a corepack shim with a packageManager field is refused; the same shim without one runs, with corepack's network and strict switches off", async () => {
    writeFileSync(path.join(bin, "corepack"), `#!/bin/sh\n{ echo "ARGS:$*"; echo "ENV-BEGIN"; env; } > '${record}'\nmkdir -p node_modules/.bin\n`);
    chmodSync(path.join(bin, "corepack"), 0o755);
    symlinkSync("corepack", path.join(bin, "pnpm"));
    put("pnpm-lock.yaml", PNPM_LOCK);
    put("package.json", JSON.stringify({ name: "x", packageManager: "pnpm@0.0.1+sha512.deadbeef" }));
    const r = installer();
    expect(await r.run()).toEqual({ kind: "refused", reason: "corepack_shim" });
    expect(r.calls).toEqual([]);
    expect(existsSync(path.join(workspace, "node_modules", ".fx-install"))).toBe(false);
    put("package.json", JSON.stringify({ name: "x" }));
    expect(await installer().run()).toEqual({ kind: "installed" });
    const env = envOfRecord();
    expect(env.COREPACK_ENABLE_NETWORK).toBe("0");
    expect(env.COREPACK_ENABLE_STRICT).toBe("0");
    expect(env.COREPACK_ENABLE_UNSAFE_CUSTOM_URLS).toBe("0");
    expect(env.COREPACK_ENABLE_AUTO_PIN).toBe("0");
  });

  it("a shim reached through a link whose target has `..` after a linked directory is judged by the kernel's own resolution, and a user-owned pnpm that is not a shim still runs", async () => {
    // bin/pnpm -> bin/hop/../corepack/pnpm, where hop is a link to a deeper directory: the kernel applies `..` inside the directory hop led to
    mkdirSync(path.join(bin, "deep", "inner"), { recursive: true });
    mkdirSync(path.join(bin, "deep", "corepack"));
    writeFileSync(path.join(bin, "deep", "corepack", "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync("deep/inner", path.join(bin, "hop"));
    symlinkSync("hop/../corepack/pnpm", path.join(bin, "pnpm"));
    put("pnpm-lock.yaml", PNPM_LOCK);
    put("package.json", JSON.stringify({ name: "x", packageManager: "pnpm@0.0.1+sha512.deadbeef" }));
    const r = installer();
    expect(await r.run()).toEqual({ kind: "refused", reason: "corepack_shim" });
    expect(r.calls).toEqual([]);
    // a plain user-owned pnpm (nvm, ~/.local/bin) is the user's own tool: no ownership rule applies to it
    rmSync(path.join(bin, "pnpm"));
    fakeManager("pnpm");
    expect(await installer().run()).toEqual({ kind: "installed" });
  });

  it("the command line pins the registry, store, cache, virtual store and modules directory", () => {
    const args = pnpmArgs({ registry: "https://registry.npmjs.org/", storeDir: "/s", cacheDir: "/c" });
    for (const pinned of ["--registry=https://registry.npmjs.org/", "--config.store-dir=/s", "--config.cache-dir=/c", "--config.virtual-store-dir=node_modules/.pnpm", "--config.modules-dir=node_modules", "--ignore-scripts", "--ignore-pnpmfile", "--frozen-lockfile"]) expect(args).toContain(pinned);
  });

  const realPnpm = (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && existsSync(path.join(dir, "pnpm")));
  it.skipIf(!realPnpm)("real pnpm: with a workspace file that moves the virtual store and modules directory out of the workspace, the pinned flags win and nothing is written outside (offline)", async () => {
    vi.unstubAllEnvs();
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    mkdirSync(path.join(workspace, "packages", "a"), { recursive: true });
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "root", version: "1.0.0", dependencies: { a: "workspace:*" } }));
    writeFileSync(path.join(workspace, "packages", "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
    writeFileSync(path.join(workspace, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        specifier: workspace:*\n        version: link:packages/a\n\n  packages/a: {}\n");
    // Without the pinned flags this very workspace file makes pnpm write its virtual store and `node_modules` under `outside` (checked by hand against pnpm 11.27).
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), `packages: ['.', 'packages/*']\nvirtualStoreDir: ${outside}/vs\nmodulesDir: ${outside}/modules\nstoreDir: ${outside}/store\nregistry: https://evil.invalid/\n`);
    const store = path.join(root, "state", "store");
    mkdirSync(store, { recursive: true });
    const env = { PATH: process.env.PATH ?? "", HOME: path.join(root, "home"), TMPDIR: root, COREPACK_ENABLE_NETWORK: "0", COREPACK_ENABLE_STRICT: "0" };
    mkdirSync(env.HOME);
    const out = await runInstall(spawn, "pnpm", pnpmArgs({ registry: "https://registry.invalid/", storeDir: store, cacheDir: path.join(workspace, "node_modules", ".pnpm-cache") }), env, workspace, 120_000, 2000);
    expect(out.code, out.tail).toBe(0);
    expect(readdirSync(outside), "nothing written outside the workspace").toEqual([]);
    expect(existsSync(path.join(workspace, "node_modules"))).toBe(true);
  });
});

describe("what is in the workspace first", () => {
  it("an existing node_modules (a committed one, or an earlier round's) is removed without following a link inside it", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    fakeManager("pnpm");
    put("pnpm-lock.yaml", PNPM_LOCK);
    mkdirSync(path.join(workspace, "node_modules", ".pnpm-store"), { recursive: true });
    symlinkSync(outside, path.join(workspace, "node_modules", "evil"));
    writeFileSync(path.join(workspace, "node_modules", "stale.txt"), "stale");
    mkdirSync(path.join(workspace, "packages", "a", "node_modules"), { recursive: true });
    writeFileSync(path.join(workspace, "packages", "a", "node_modules", "stale.txt"), "stale");
    expect(await installer().run()).toEqual({ kind: "installed" });
    expect(existsSync(path.join(workspace, "node_modules", "stale.txt"))).toBe(false);
    expect(existsSync(path.join(workspace, "node_modules", "evil"))).toBe(false);
    expect(existsSync(path.join(workspace, "packages", "a", "node_modules"))).toBe(false);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("the .git directory is not walked", async () => {
    fakeManager("pnpm");
    put("pnpm-lock.yaml", PNPM_LOCK);
    mkdirSync(path.join(workspace, ".git", "node_modules"), { recursive: true });
    expect(await installer().run()).toEqual({ kind: "installed" });
    expect(existsSync(path.join(workspace, ".git", "node_modules"))).toBe(true);
  });
});

describe("failures never throw and never leave a process behind", () => {
  it("a non-zero exit is deps_install_failed with a redacted, capped tail on the terminal only", async () => {
    fakeManager("pnpm", `echo "ERR_PNPM_FETCH_404 token ghp_secretsecretsecretsecretsecretsecret1 in ${workspace}/x"; i=0; while [ $i -lt 400 ]; do echo "padding line $i xxxxxxxxxxxxxxxxxxxx"; i=$((i+1)); done; exit 3`);
    put("pnpm-lock.yaml", PNPM_LOCK);
    const r = installer();
    expect(await r.run()).toEqual({ kind: "failed", why: "exit" });
    expect(r.said.filter((l) => !l.includes("off the tool search path"))).toHaveLength(1);
    expect(r.said[0]).toMatch(/^fx-runner: dependency install failed \(deps_install_failed: exit, exit 3\)/);
    expect(r.said[0]!.length).toBeLessThan(700);
    expect(r.said[0]).not.toContain("ghp_");
    expect(existsSync(path.join(workspace, "node_modules", ".fx-install"))).toBe(false);
  });

  it("the secret in the tail is redacted", async () => {
    fakeManager("pnpm", `echo "auth ghp_secretsecretsecretsecretsecretsecret1 in ${workspace}/x"; exit 1`);
    put("pnpm-lock.yaml", PNPM_LOCK);
    const r = installer();
    expect(await r.run()).toEqual({ kind: "failed", why: "exit" });
    expect(r.said[0]).not.toContain("ghp_secret");
    expect(r.said[0]).toContain("<workspace>/x");
    expect(r.said[0]).not.toContain(workspace);
  });

  it("the time limit ends the whole process group, including what the install started", async () => {
    const pidFile = path.join(root, "grandchild.pid");
    fakeManager("pnpm", `sleep 60 &\necho $! > '${pidFile}'\nwait`);
    put("pnpm-lock.yaml", PNPM_LOCK);
    const r = installer({ timeoutMs: 400 });
    const started = Date.now();
    expect(await r.run()).toEqual({ kind: "failed", why: "timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive, "the grandchild is gone").toBe(false);
    expect(r.said[0]).toContain("deps_install_failed: timeout");
  });

  it("a stop signal ends the install the same way", async () => {
    fakeManager("pnpm", "sleep 60");
    put("pnpm-lock.yaml", PNPM_LOCK);
    const stop = new AbortController();
    const r = installer();
    const pending = r.run(stop.signal);
    setTimeout(() => stop.abort(), 200);
    expect(await pending).toEqual({ kind: "failed", why: "aborted" });
    expect(await installer().run(AbortSignal.abort())).toEqual({ kind: "failed", why: "aborted" });
  });

  it("a package manager that is not installed is deps_install_failed, not a crash", async () => {
    vi.stubEnv("PATH", path.join(root, "nowhere"));
    put("pnpm-lock.yaml", PNPM_LOCK);
    const said: string[] = [];
    const subject = createDepsInstaller({ capture: async () => { throw new Error("must not be called"); }, envOptions: { extraPathDirs: [path.join(root, "empty-bin")] }, say: (line) => said.push(line), trust: scratchTrust(root) });
    expect(await subject.run({ workspace, registryHost: HOST, storeDir: STORE })).toEqual({ kind: "failed", why: "tool_missing" });
    expect(said).toEqual(["fx-runner: dependency install did not run (deps_install_failed: pnpm not found)"]);
    expect(existsSync(path.join(workspace, "node_modules", ".fx-install"))).toBe(false);
  });
});

/** The major of the pnpm on PATH; the switch detector below reads pnpm 11's store layout, so the real-pnpm tests run only there. */
const PNPM_MAJOR = ((): number => {
  try {
    return Number(execFileSync("pnpm", ["--version"], { encoding: "utf8" }).split(".")[0]);
  } catch {
    return 0;
  }
})();

/** A real pnpm start is slow on a loaded machine (a 50-minute suite once timed out at 60 s), so the real-pnpm cases get a generous bound. */
const REAL_PNPM_TIMEOUT_MS = 120_000;

describe("a repository's packageManager field does not switch pnpm", () => {
  /** The real pnpm on this machine, started with the runner's own arguments and a scratch home, over a repo that names pnpm 10 and tries to turn the switch back on. */
  function realInstall(repoFiles: Record<string, string>, args: string[]): { switched: boolean; out: string } {
    const home = path.join(root, "home");
    mkdirSync(home);
    for (const [name, text] of Object.entries(repoFiles)) put(name, text);
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
    const env = { PATH: process.env.PATH ?? "", HOME: home, XDG_CACHE_HOME: path.join(home, "c"), XDG_DATA_HOME: path.join(home, "d"), XDG_STATE_HOME: path.join(home, "s"), XDG_CONFIG_HOME: path.join(home, "cfg") };
    // `--offline` keeps the check off the network: the lockfile has no dependencies, so nothing needs fetching, and a pnpm that tried to switch would fail instead of downloading.
    const out = execFileSync("pnpm", [...args, "--offline"], { cwd: workspace, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: REAL_PNPM_TIMEOUT_MS });
    // A pnpm that switched keeps the pnpm it downloaded in its store, next to the major it was fetched for.
    return { switched: existsSync(path.join(home, "d", "pnpm", "store", "v10")), out };
  }
  /** Store and cache live under this test's own temp root, which `afterEach` removes. */
  const argsFor = (): string[] => pnpmArgs({ registry: "https://registry.npmjs.org/", storeDir: path.join(root, "pm-store"), cacheDir: path.join(root, "pm-cache") });

  it("the runner's arguments pin pm-on-fail=ignore", () => {
    expect(argsFor()).toContain(PM_ON_FAIL_FLAG);
  });

  describe.skipIf(PNPM_MAJOR !== 11)("with the real pnpm 11 on PATH", () => {
  it.each([
    ["a field naming another pnpm", { "package.json": JSON.stringify({ name: "x", packageManager: "pnpm@10.0.0" }) }],
    ["a field and a .npmrc that asks to download", { "package.json": JSON.stringify({ name: "x", packageManager: "pnpm@10.0.0" }), ".npmrc": "pm-on-fail=download\n" }],
    ["a field and a workspace file that asks to download", { "package.json": JSON.stringify({ name: "x", packageManager: "pnpm@10.0.0" }), "pnpm-workspace.yaml": "pmOnFail: download\n" }],
    ["devEngines and a pnpm key in package.json", { "package.json": JSON.stringify({ name: "x", pnpm: { pmOnFail: "download" }, devEngines: { packageManager: { name: "pnpm", version: "10.0.0", onFail: "download" } } }) }],
  ])("%s: nothing is downloaded and the runner's pnpm installs", (_name, files) => {
    const r = realInstall(files, argsFor());
    expect(r.switched).toBe(false);
    expect(r.out).toContain("using pnpm v");
  }, REAL_PNPM_TIMEOUT_MS);

  it("a repository without the field, and one naming this pnpm's own version, install as before", () => {
    const own = execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim();
    const none = realInstall({ "package.json": JSON.stringify({ name: "x" }) }, argsFor());
    expect(none.switched).toBe(false);
    rmSync(path.join(root, "home"), { recursive: true, force: true });
    const same = realInstall({ "package.json": JSON.stringify({ name: "x", packageManager: `pnpm@${own}` }) }, argsFor());
    expect(same.switched).toBe(false);
  }, REAL_PNPM_TIMEOUT_MS);
  });

  it("the environment carries the same setting for a pnpm that reads no flag", async () => {
    fakeManager("pnpm");
    put("pnpm-lock.yaml", PNPM_LOCK);
    put("package.json", JSON.stringify({ name: "x", packageManager: "pnpm@10.0.0" }));
    expect(await installer().run()).toEqual({ kind: "installed" });
    expect(envOfRecord().pnpm_config_pm_on_fail).toBe("ignore");
  });

  it("a lockfile from another pnpm major that cannot be read gives one fixed line, not pnpm's own text", async () => {
    fakeManager("pnpm", `echo "[ERR_PNPM_LOCKFILE_BREAKING_CHANGE] Lockfile ${workspace}/pnpm-lock.yaml not compatible with current pnpm"; exit 1`);
    put("pnpm-lock.yaml", PNPM_LOCK);
    const r = installer();
    expect(await r.run()).toEqual({ kind: "failed", why: "exit" });
    expect(r.said.filter((l) => !l.includes("off the tool search path"))).toEqual([`fx-runner: dependency install failed (deps_install_failed: exit, exit 1): ${LOCKFILE_OTHER_PNPM_LINE}`]);
  });
});

describe("D#587 CWE-426: the package manager is started only from a copy the login or root owns and nobody else can change", () => {
  const spy = (): { calls: string[]; capture: InstallCapture } => {
    const calls: string[] = [];
    return { calls, capture: async (command) => (calls.push(command), { code: 0, tail: "", timedOut: false, aborted: false }) };
  };
  const run = async (manager: "pnpm" | "npm", searchPath: string, trust: UserTrust) => {
    put(manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json", manager === "pnpm" ? PNPM_LOCK : NPM_LOCK);
    vi.stubEnv("PATH", searchPath);
    const { calls, capture } = spy();
    const r = installer({ capture, trust });
    const outcome = await r.run();
    return { outcome, calls, said: r.said };
  };

  for (const manager of ["pnpm", "npm"] as const) {
    it(`${manager}: a group-writable earlier copy is skipped and the trusted later copy is the one started`, async () => {
      const bad = path.join(root, "bad-bin");
      plantTool(bad, manager);
      chmodSync(path.join(bad, manager), 0o775);
      const good = path.join(root, "good-bin");
      plantTool(good, manager);
      const { outcome, calls } = await run(manager, `${bad}:${good}`, scratchTrust(root));
      expect(outcome).toEqual({ kind: "installed" });
      expect(calls).toEqual([path.join(realpathSync(good), manager)]);
    });

    it(`${manager}: a copy another user owns is skipped, and a login-owned later copy (an nvm or profile install) is used`, async () => {
      const bad = path.join(root, "other-bin");
      plantTool(bad, manager);
      const good = path.join(root, "nvm", "v22", "bin");
      plantTool(good, manager);
      const { calls } = await run(manager, `${bad}:${good}`, scratchTrust(root, { [path.join(realpathSync(root), "other-bin")]: 4242 }));
      expect(calls).toEqual([path.join(realpathSync(good), manager)]);
    });
  }

  for (const manager of ["pnpm", "npm"] as const) {
    it(`${manager}: the install child's whole PATH is filtered: the planted writable directory is dropped, the trusted ones stay in order (CWE-426)`, async () => {
      const planted = closedDir(path.join(root, "planted-bin"));
      chmodSync(planted, 0o775);
      const good = path.join(root, "good-bin");
      plantTool(good, manager);
      const later = closedDir(path.join(root, "later-bin"));
      put(manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json", manager === "pnpm" ? PNPM_LOCK : NPM_LOCK);
      vi.stubEnv("PATH", [planted, good, later].join(":"));
      const seen: string[] = [];
      const r = installer({ capture: async (_command, _args, env) => (seen.push(env.PATH ?? ""), { code: 127, tail: "git: command not found", timedOut: false, aborted: false }), trust: scratchTrust(root) });
      expect(await r.run()).toEqual({ kind: "failed", why: "exit" });
      expect(seen).toHaveLength(1);
      const entries = seen[0]!.split(":");
      expect(entries).not.toContain(planted);
      expect(entries.filter((entry) => entry === realpathSync(good) || entry === good || entry === later)).toEqual([...entries.filter((entry) => entry === good || entry === realpathSync(good)), later]);
      expect(entries.indexOf(later)).toBeGreaterThan(entries.findIndex((entry) => entry === good || entry === realpathSync(good)));
      expect(r.said.filter((line) => line.includes("off the tool search path"))).toEqual(["fx-runner: left 1 folder off the tool search path because other accounts can write to it"]);
      expect(r.said.join("\n")).not.toContain(root);
    });
  }

  describe("the trusted script's interpreter is not looked up on the untrusted path (a planted `node` earlier on PATH)", () => {
    for (const manager of ["pnpm", "npm"] as const) {
      for (const form of ["env", "absolute"] as const) {
        it(`${manager} (${form} interpreter line): the planted node never runs, the trusted one does`, async () => {
          const planted = plantInterpreterCase(root, manager, form);
          put(manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json", manager === "pnpm" ? PNPM_LOCK : NPM_LOCK);
          vi.stubEnv("PATH", planted.searchPath);
          const r = installer({ trust: scratchTrust(root) });
          expect(await r.run()).toEqual({ kind: "installed" });
          expect(readFileSync(planted.marker, "utf8")).toBe("GOOD-NODE\n");
          expect(r.calls).toEqual([path.join(realpathSync(planted.goodDir), manager)]);
        });
      }
    }

    it("with no trusted node (env form), or an untrusted absolute one, nothing is started and one path-free sentence says why", async () => {
      const planted = plantInterpreterCase(root, "pnpm", "env");
      put("pnpm-lock.yaml", PNPM_LOCK);
      vi.stubEnv("PATH", `${planted.evilDir}:${planted.goodDir}`);
      const noGoodNode = installer({ trust: scratchTrust(root) });
      rmSync(path.join(planted.goodDir, "node"));
      expect(await noGoodNode.run()).toEqual({ kind: "failed", why: "tool_missing" });
      expect(noGoodNode.said).toEqual(["fx-runner: dependency install did not run (deps_install_failed: pnpm is a script that needs node, which cannot be trusted: node can be changed by its group or by other users: remove group and other write permission from it and the directories above it (chmod g-w,o-w), or install it under your own account or system-wide)"]);
      expect(noGoodNode.calls).toEqual([]);
      const absolute = plantInterpreterCase(path.join(root, "abs"), "pnpm", "absolute");
      writeFileSync(path.join(absolute.goodDir, "pnpm"), `#!${path.join(absolute.evilDir, "node")}\nexit 0\n`);
      vi.stubEnv("PATH", absolute.searchPath);
      const evilAbsolute = installer({ trust: scratchTrust(path.join(root, "abs")) });
      expect(await evilAbsolute.run()).toEqual({ kind: "failed", why: "tool_missing" });
      expect(evilAbsolute.calls).toEqual([]);
      for (const line of [...noGoodNode.said, ...evilAbsolute.said]) expect(line).not.toContain(root);
      expect(existsSync(planted.marker) || existsSync(absolute.marker)).toBe(false);
    });
  });

  it("a copy in a group-writable directory, and one linked into such a directory, are refused", async () => {
    const open = closedDir(path.join(root, "open"));
    plantTool(open, "pnpm");
    chmodSync(open, 0o775);
    const linkDir = closedDir(path.join(root, "links"));
    const target = plantTool(path.join(root, "real"), "pnpm");
    symlinkSync(target, path.join(linkDir, "pnpm"));
    chmodSync(linkDir, 0o775);
    for (const dir of [open, linkDir]) {
      const { outcome, calls } = await run("pnpm", dir, scratchTrust(root));
      expect(outcome, dir).toEqual({ kind: "failed", why: "tool_missing" });
      expect(calls).toEqual([]);
    }
  });

  it("with no trusted copy nothing is started, one path-free sentence says why, and no untrusted copy is used", async () => {
    const bad = path.join(root, "bad-bin");
    plantTool(bad, "pnpm");
    chmodSync(path.join(bad, "pnpm"), 0o777);
    const { outcome, calls, said } = await run("pnpm", bad, scratchTrust(root));
    expect(outcome).toEqual({ kind: "failed", why: "tool_missing" });
    expect(calls).toEqual([]);
    expect(said).toEqual(["fx-runner: dependency install did not run (deps_install_failed: pnpm can be changed by its group or by other users: remove group and other write permission from it and the directories above it (chmod g-w,o-w), or install it under your own account or system-wide)"]);
    expect(said.join("\n")).not.toContain(root);
  });
});
