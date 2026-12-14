import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { GH_HOSTS_FILE, ghConfigDirOf, ghHostsYaml, wipeGhHosts, writeGhHosts } from "../../src/engineHost/ghConfig.js";
import { tempDir } from "../helpers/tempTree.js";

/**
 * D#587 bug 101: gh's own config for an engine session (`<token file>.gh/hosts.yml`), so a gh reached through any PATH is signed in. Every token here is synthetic. The last case runs the REAL gh on this
 * machine (when there is one) against a written config, with a dummy token and no network (a dead proxy), and checks only that gh takes the token from that file; its output is masked before any assertion message.
 */
const UID = process.getuid?.() as number;
const TOKEN = "ghs_synthetic_ghconfig_token_0123456789";
const mode = (target: string): number => lstatSync(target).mode & 0o777;
/** A 390-byte installation token of the newer shape seen live (bug 103): `ghs_`, then segments with `.` and `-`. Built from parts, so no scanner sees one literal; every byte is synthetic. */
const longToken = (): string => {
  const seg = (ch: string, n: number): string => ch.repeat(n);
  return ["ghs", seg("A", 40), seg("b", 90) + "-" + seg("C", 20) + "." + seg("d", 100), seg("E", 60) + "-" + seg("f", 30) + "." + seg("9", 31)].join("_").padEnd(390, "z").slice(0, 390);
};
const yamlOf = (token: string): string => `github.com:\n    oauth_token: "${token}"\n    git_protocol: https\n`;

describe("the hosts.yml bytes", () => {
  it("is gh's github.com entry for a token of GitHub's alphabet (ghs_, github_pat_), without the surrounding whitespace", () => {
    expect(ghHostsYaml(Buffer.from(TOKEN)).toString()).toBe(yamlOf(TOKEN));
    expect(ghHostsYaml(Buffer.from(`${TOKEN}\n`)).toString()).toBe(yamlOf(TOKEN));
    expect(ghHostsYaml(Buffer.from(" github_pat_11AB_cd\r\n")).toString()).toBe(yamlOf("github_pat_11AB_cd"));
  });

  it("accepts the 390-byte token with `.` and `-` (bug 103), and the YAML parses back to exactly that token under github.com", () => {
    const token = longToken();
    expect(token.length).toBe(390);
    expect(token).toMatch(/[.]/);
    expect(token).toMatch(/-/);
    const out = ghHostsYaml(Buffer.from(token));
    expect(out.toString()).toBe(yamlOf(token));
    expect(load(out.toString())).toEqual({ "github.com": { oauth_token: token, git_protocol: "https" } });
  });

  it("a value that is only the new characters, or starts with `-`, `.` or a digit, still parses back as the same string", () => {
    for (const text of ["-", "--", "-abc", ".", "...", "1.5", "123", "1e3", "-1", ".inf", "-.inf", ".nan", "a-b.c", "ghs_-.-"]) {
      const out = ghHostsYaml(Buffer.from(text)).toString();
      expect(load(out), JSON.stringify(text)).toEqual({ "github.com": { oauth_token: text, git_protocol: "https" } });
    }
  });

  it("is empty (no login) for an empty token and for any byte outside the alphabet, so nothing can change the YAML", () => {
    for (const text of ["", "   \n", "ghs_a\nevil: 1", "ghs_a b", "ghs_a:b", "ghs_a#b", "ghs_'b", 'ghs_"b', "ghs_a\\b", "ghs_a\tb", "ghs_a\0b", "ghs_a,b", "ghs_a{b", "ghs_a=b", "ghs_a%b", "ghs_a/b", "ghs_a+b", "ghs_é"]) expect(ghHostsYaml(Buffer.from(text)).length, JSON.stringify(text)).toBe(0);
    expect(ghHostsYaml(Buffer.alloc(4097, 0x61)).length).toBe(0);
    expect(ghHostsYaml(Buffer.alloc(4096, 0x61)).length).toBeGreaterThan(4096);
  });

  it("names the directory beside the token file", () => {
    expect(ghConfigDirOf("/run/user/1000/fx-engine-session/fx-engine-7/repo-token")).toBe("/run/user/1000/fx-engine-session/fx-engine-7/repo-token.gh");
  });
});

describe("the microVM writer", () => {
  const setup = () => {
    const root = tempDir("fx-ghcfg-");
    return { root, dir: ghConfigDirOf(path.join(root, "repo-token")) };
  };

  it("makes the directory 0700 and the file 0600 whatever the umask, replaces the file whole at every refresh, and leaves no temporary file", () => {
    const { dir } = setup();
    const old = process.umask(0);
    try {
      writeGhHosts(dir, Buffer.from(TOKEN), UID);
    } finally {
      process.umask(old);
    }
    const file = path.join(dir, GH_HOSTS_FILE);
    expect(mode(dir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(yamlOf(TOKEN));
    const first = lstatSync(file).ino;
    writeGhHosts(dir, Buffer.from("ghs_synthetic_second"), UID);
    expect(lstatSync(file).ino).not.toBe(first);
    expect(readFileSync(file, "utf8")).toBe(yamlOf("ghs_synthetic_second"));
    expect(readdirSync(dir)).toEqual([GH_HOSTS_FILE]);
  });

  it("never writes through a link: a link at the directory, the file or the temporary name is replaced, and what it pointed at is untouched", () => {
    const { root, dir } = setup();
    const decoyDir = path.join(root, "decoy-dir");
    mkdirSync(decoyDir);
    const decoy = path.join(root, "decoy");
    writeFileSync(decoy, "untouched");
    symlinkSync(decoyDir, dir);
    writeGhHosts(dir, Buffer.from(TOKEN), UID);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(decoyDir)).toEqual([]);
    // a link at the name itself and at the temporary name
    const file = path.join(dir, GH_HOSTS_FILE);
    rmSync(file);
    symlinkSync(decoy, file);
    symlinkSync(decoy, `${file}.new`);
    writeGhHosts(dir, Buffer.from("ghs_synthetic_after_links"), UID);
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(yamlOf("ghs_synthetic_after_links"));
    expect(readFileSync(decoy, "utf8")).toBe("untouched");
  });

  it("a directory of the right owner but a wider mode is made again 0700 (its old content gone)", () => {
    const { dir } = setup();
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    writeFileSync(path.join(dir, "config.yml"), "aliases:\n    x: '!sh'\n");
    writeGhHosts(dir, Buffer.from(TOKEN), UID);
    expect(mode(dir)).toBe(0o700);
    expect(readdirSync(dir)).toEqual([GH_HOSTS_FILE]);
  });

  it("the stop zeroes the file in place before it removes the names (a hard link someone kept sees zeros), and keeps the directory", () => {
    const { root, dir } = setup();
    writeGhHosts(dir, Buffer.from(TOKEN), UID);
    const kept = path.join(root, "kept");
    linkSync(path.join(dir, GH_HOSTS_FILE), kept);
    writeFileSync(path.join(dir, `${GH_HOSTS_FILE}.new`), TOKEN);
    wipeGhHosts(dir);
    expect(readdirSync(dir)).toEqual([]);
    expect(readFileSync(kept).every((b) => b === 0)).toBe(true);
    wipeGhHosts(dir); // nothing there: nothing to do, no error
    wipeGhHosts(path.join(root, "never-made"));
  });

  it("writes the 390-byte token with `.` and `-` into a 0700 directory and a 0600 file, and the file is not empty (bug 103)", () => {
    const { dir } = setup();
    const token = longToken();
    const old = process.umask(0);
    try {
      writeGhHosts(dir, Buffer.from(token), UID);
    } finally {
      process.umask(old);
    }
    const file = path.join(dir, GH_HOSTS_FILE);
    expect(mode(dir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(yamlOf(token));
    expect(readdirSync(dir)).toEqual([GH_HOSTS_FILE]);
  });

  it("a token with an injection byte makes an empty hosts.yml, and nothing else is written", () => {
    const { dir } = setup();
    writeGhHosts(dir, Buffer.from(TOKEN), UID);
    writeGhHosts(dir, Buffer.from(`${longToken().slice(0, 100)}"\nevil: 1`), UID);
    expect(readFileSync(path.join(dir, GH_HOSTS_FILE), "utf8")).toBe("");
    expect(readdirSync(dir)).toEqual([GH_HOSTS_FILE]);
  });

  it("an empty token makes an empty hosts.yml (no login)", () => {
    const { dir } = setup();
    writeGhHosts(dir, Buffer.from(TOKEN), UID);
    writeGhHosts(dir, Buffer.alloc(0), UID);
    expect(readFileSync(path.join(dir, GH_HOSTS_FILE), "utf8")).toBe("");
  });
});

/** The real gh on this machine, if any (looked up on the test's PATH; never a gh of the test's own). */
function realGh(): string | undefined {
  for (const entry of (process.env["PATH"] ?? "").split(":")) {
    if (entry === "" || !path.isAbsolute(entry)) continue;
    try {
      accessSync(path.join(entry, "gh"), constants.X_OK);
      return path.join(entry, "gh");
    } catch {
      // fx-swallow-ok: not in this directory
    }
  }
  return undefined;
}
const GH = realGh();
const mask = (text: string): string => text.replace(/gh[a-z]_[A-Za-z0-9_.-]+|github_pat_[A-Za-z0-9_.-]+/g, "<token>");

describe.skipIf(GH === undefined)("the real gh reads the written config (dummy token, no network)", () => {
  it("gh auth token answers the whole 390-byte token with `.` and `-` from the quoted hosts.yml (bug 103)", () => {
    const root = tempDir("fx-ghcfg-real-long-");
    const dir = ghConfigDirOf(path.join(root, "repo-token"));
    const token = longToken();
    writeGhHosts(dir, Buffer.from(token), UID);
    mkdirSync(path.join(root, "home"));
    const env = { HOME: path.join(root, "home"), PATH: path.dirname(GH as string), GH_CONFIG_DIR: dir, HTTPS_PROXY: "http://127.0.0.1:9", GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1" };
    const out = spawnSync(GH as string, ["auth", "token"], { env, encoding: "utf8", timeout: 20_000 });
    expect(out.status, mask(out.stderr)).toBe(0);
    expect(out.stdout.trim() === token, "gh auth token did not answer the written long token").toBe(true);
  });

  it("gh auth token answers the token of hosts.yml from a read-only config directory, and gh auth status names that file as the token's source", () => {
    const root = tempDir("fx-ghcfg-real-");
    const dir = ghConfigDirOf(path.join(root, "repo-token"));
    const dummy = "ghs_DUMMYrealghcheck0000000000000000";
    writeGhHosts(dir, Buffer.from(dummy), UID);
    chmodSync(dir, 0o500); // as the standard tier's sandbox shows it: read-only
    mkdirSync(path.join(root, "home"));
    const env = { HOME: path.join(root, "home"), PATH: path.dirname(GH as string), GH_CONFIG_DIR: dir, HTTPS_PROXY: "http://127.0.0.1:9", GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1" };
    try {
      const token = spawnSync(GH as string, ["auth", "token"], { env, encoding: "utf8", timeout: 20_000 });
      expect(token.status, mask(token.stderr)).toBe(0);
      expect(token.stdout.trim() === dummy, "gh auth token did not answer the written token").toBe(true);
      const status = spawnSync(GH as string, ["auth", "status"], { env, encoding: "utf8", timeout: 20_000 });
      expect(mask(`${status.stdout}${status.stderr}`)).toContain(path.join(dir, GH_HOSTS_FILE));
      expect(readdirSync(dir)).toEqual([GH_HOSTS_FILE]); // gh wrote nothing into the directory
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
