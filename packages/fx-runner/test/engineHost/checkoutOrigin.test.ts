import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_HELPER, fetchArgs, originArgs, repoHttpsUrl } from "../../src/engineHost/checkoutOrigin.js";
import { tempDir } from "../helpers/tempTree.js";

/** D#587 bug 113: the URL builder, and the real scripts run by real git in a scratch repository shaped like the runner's checkout (a commit on `fx-work`, no remote). */
const TOKEN = "ghs_ABCDEF0123456789abcdef.-_token";
const baseEnv = (cwd: string): Record<string, string> => ({ PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
const sh = (cwd: string, line: string, env: Record<string, string> = {}) => spawnSync("sh", ["-c", line], { cwd, encoding: "utf8", env: { ...baseEnv(cwd), ...env } });
const run = (cwd: string, spec: { file: string; args: string[] }, env: Record<string, string> = {}) => spawnSync(spec.file, spec.args, { cwd, encoding: "utf8", env: { ...baseEnv(cwd), ...env } });

function checkout(): string {
  const dir = tempDir("fx-origin-");
  const line = "git init -q && git symbolic-ref HEAD refs/heads/fx-work && git config user.name t && git config user.email t@t && echo a >a.txt && git add a.txt && git commit -qm base";
  expect(sh(dir, line).status).toBe(0);
  return dir;
}

describe("repoHttpsUrl", () => {
  it("builds the github.com HTTPS URL from a plain owner/name slug", () => {
    expect(repoHttpsUrl("acme/widgets")).toBe("https://github.com/acme/widgets.git");
    expect(repoHttpsUrl("a-b/c.d_e-f")).toBe("https://github.com/a-b/c.d_e-f.git");
  });
  it.each([undefined, null, 5, "", "acme", "acme/", "/widgets", "a/b/c", "-acme/w", "acme/..", "acme/.", "acme/.hidden", "acme/w.git", "ac me/w", "acme/w x", "acme/w\n", "acme/w?x=1", "acme/w#f", "ac@me/w", "https://github.com/acme/w", "acme\\w", `${"a".repeat(40)}/w`, `acme/${"w".repeat(101)}`])("refuses %j", (slug) => {
    expect(repoHttpsUrl(slug)).toBeUndefined();
  });
});

describe("the origin script and the credential helper, run by real git", () => {
  const URL = "https://github.com/acme/widgets.git";
  it("adds origin, tracking for main and a github.com-only helper; the token is in no config, URL or argument", () => {
    const dir = checkout();
    const done = run(dir, originArgs(URL));
    expect(done.status, done.stderr).toBe(0);
    expect(sh(dir, "git remote get-url origin").stdout.trim()).toBe(URL);
    expect(sh(dir, "git config --get branch.main.remote").stdout.trim()).toBe("origin");
    expect(sh(dir, "git config --get branch.main.merge").stdout.trim()).toBe("refs/heads/main");
    const creds = sh(dir, "git config --local --get-regexp '^credential\\.'").stdout;
    expect(creds).toContain("credential.https://github.com.helper");
    expect(creds).toContain("credential.http://github.com.helper");
    expect(creds).not.toMatch(/^credential\.helper/m); // never a helper for every host
    expect(readFileSync(path.join(dir, ".git", "config"), "utf8")).not.toContain(TOKEN);
    expect(JSON.stringify(originArgs(URL))).not.toContain(TOKEN);
  });
  it("is idempotent, fixes a wrong URL, and moves no branch, file or commit", () => {
    const dir = checkout();
    const head = sh(dir, "git rev-parse HEAD").stdout;
    writeFileSync(path.join(dir, "dirty.txt"), "work in progress\n");
    sh(dir, "git remote add origin https://example.org/other.git");
    expect(run(dir, originArgs(URL)).status).toBe(0);
    const once = readFileSync(path.join(dir, ".git", "config"), "utf8");
    expect(run(dir, originArgs(URL)).status).toBe(0);
    expect(readFileSync(path.join(dir, ".git", "config"), "utf8")).toBe(once);
    expect(sh(dir, "git remote get-url origin").stdout.trim()).toBe(URL);
    expect(sh(dir, "git rev-parse HEAD").stdout).toBe(head);
    expect(sh(dir, "git symbolic-ref --short HEAD").stdout.trim()).toBe("fx-work");
    expect(readFileSync(path.join(dir, "dirty.txt"), "utf8")).toBe("work in progress\n");
  });
  it("outside a repository the script fails and creates none", () => {
    const dir = tempDir("fx-origin-none-");
    mkdirSync(path.join(dir, "sub"));
    expect(run(path.join(dir, "sub"), originArgs(URL), { GIT_CEILING_DIRECTORIES: dir }).status).not.toBe(0);
  });
  it("the helper answers git for github.com with the token file's CURRENT content, never for another host, and nothing without a token", () => {
    const dir = checkout();
    run(dir, originArgs(URL));
    const tokenFile = path.join(dir, "repo-token");
    const fill = (host: string, env: Record<string, string>) => sh(dir, `printf 'protocol=https\\nhost=${host}\\n\\n' | git credential fill`, env);
    writeFileSync(tokenFile, `${TOKEN}\n`);
    const first = fill("github.com", { FX_ENGINE_REPO_TOKEN_FILE: tokenFile });
    expect(first.stdout).toContain("username=x-access-token");
    expect(first.stdout).toContain(`password=${TOKEN}`);
    writeFileSync(tokenFile, "ghs_ROTATED");
    expect(fill("github.com", { FX_ENGINE_REPO_TOKEN_FILE: tokenFile }).stdout).toContain("password=ghs_ROTATED");
    expect(fill("example.org", { FX_ENGINE_REPO_TOKEN_FILE: tokenFile }).status).not.toBe(0);
    writeFileSync(tokenFile, "");
    expect(fill("github.com", { FX_ENGINE_REPO_TOKEN_FILE: tokenFile }).status).not.toBe(0);
    expect(fill("github.com", {}).status).not.toBe(0);
    expect(CREDENTIAL_HELPER).not.toContain(TOKEN);
  });
  it("both scripts reach git only through the guard function (no hooks, fsmonitor or ext transport), and the fetch unshallows", () => {
    expect(originArgs(URL).args[1]).toContain("core.hooksPath=/dev/null");
    expect(fetchArgs().args[1]).toContain("protocol.ext.allow=never");
    expect(fetchArgs().args[1]).toContain("--unshallow");
  });
  it("the fetch script unshallows a shallow checkout from its origin (a local scratch upstream) and fetches in a full one, moving no branch", () => {
    const up = checkout();
    sh(up, "echo b >b.txt && git add b.txt && git commit -qm two && echo c >c.txt && git add c.txt && git commit -qm three");
    const dir = tempDir("fx-origin-shallow-");
    expect(sh(dir, `git clone -q --depth 1 file://${up} work`).status).toBe(0);
    const work = path.join(dir, "work");
    expect(sh(work, "git rev-parse --is-shallow-repository").stdout.trim()).toBe("true");
    const head = sh(work, "git rev-parse HEAD").stdout;
    const done = run(work, fetchArgs());
    expect(done.status, done.stderr).toBe(0);
    expect(sh(work, "git rev-parse --is-shallow-repository").stdout.trim()).toBe("false");
    expect(sh(work, "git rev-list --count HEAD").stdout.trim()).toBe("3");
    expect(sh(work, "git rev-parse HEAD").stdout).toBe(head);
    expect(run(work, fetchArgs()).status).toBe(0); // a full checkout: a plain fetch
  });
  it("the helper itself (run outside git) checks the host: only exactly github.com gets the token, for https and http, and `store` prints nothing", () => {
    const dir = checkout();
    const tokenFile = path.join(dir, "repo-token");
    writeFileSync(tokenFile, TOKEN);
    const helper = (action: string, input: string): string => spawnSync("sh", ["-c", `${CREDENTIAL_HELPER.slice(1)} ${action}`], { cwd: dir, input, encoding: "utf8", env: { ...baseEnv(dir), FX_ENGINE_REPO_TOKEN_FILE: tokenFile } }).stdout;
    for (const host of ["example.org", "github.com.evil.org", "evilgithub.com", "github.com:443", "api.github.com", "GITHUB.COM", ""]) expect(helper("get", `protocol=https\nhost=${host}\n\n`), host).toBe("");
    expect(helper("get", "protocol=https\n\n")).toBe("");
    for (const protocol of ["https", "http"]) expect(helper("get", `protocol=${protocol}\nhost=github.com\n\n`)).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    for (const action of ["store", "erase"]) expect(helper(action, `protocol=https\nhost=github.com\nusername=u\npassword=${TOKEN}\n\n`)).toBe("");
  });
  it("a decoy credential.helper in the global config is ignored for github.com (the empty entry resets the list)", () => {
    const dir = checkout();
    run(dir, originArgs("https://github.com/acme/widgets.git"));
    const tokenFile = path.join(dir, "repo-token");
    writeFileSync(tokenFile, TOKEN);
    const decoy = path.join(dir, "global.cfg");
    writeFileSync(decoy, "[credential]\n\thelper = \"!f() { echo username=decoy; echo password=DECOY; }; f\"\n");
    const out = sh(dir, "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill", { FX_ENGINE_REPO_TOKEN_FILE: tokenFile, GIT_CONFIG_GLOBAL: decoy });
    expect(out.stdout).toContain(`password=${TOKEN}`);
    expect(out.stdout).not.toContain("DECOY");
  });
  it("the origin step removes a stale shallow.lock and index.lock; the fetch step skips (exit 0) while a lock is held and does not touch it", () => {
    const dir = checkout();
    writeFileSync(path.join(dir, ".git", "shallow.lock"), "");
    writeFileSync(path.join(dir, ".git", "index.lock"), "");
    expect(run(dir, originArgs("https://github.com/acme/widgets.git")).status).toBe(0);
    expect(existsSync(path.join(dir, ".git", "shallow.lock"))).toBe(false);
    expect(existsSync(path.join(dir, ".git", "index.lock"))).toBe(false);
    writeFileSync(path.join(dir, ".git", "shallow.lock"), "");
    const skipped = run(dir, fetchArgs());
    expect(skipped.status).toBe(0);
    expect(skipped.stderr).toContain("skipped");
    expect(existsSync(path.join(dir, ".git", "shallow.lock"))).toBe(true);
  });
});
