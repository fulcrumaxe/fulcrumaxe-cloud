import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SdkSandbox } from "../../../src/vm/sandboxd/sdkSlice.js";
import { STATE_CREDENTIAL_PATTERNS, StateOutError, UNPACK, canonicalStateTar, checkStateTar, isCredentialName, pullStateTar, sendStateTar } from "../../../src/vm/workspace/stateOut.js";
import { runInGuest } from "../../../src/vm/workspace/guestWorkspace.js";
import { padBlock, paxRecord, paxSizeDesyncTar, ustarHeader } from "../../helpers/tarCraft.js";
import { localGuest, scratchDir, type LocalGuest } from "./helpers.js";

// D#845 MC-9b2: the state directory as one tar out of a guest and into another, on directory-backed guests whose commands are real processes (sh, find, tar, base64).
const stateDirOf = (g: LocalGuest): string => path.join(g.root, "sandbox", ".fx-engine", "team");
const fresh = (): { g: LocalGuest; dir: string } => {
  const g = localGuest();
  const dir = stateDirOf(g);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { g, dir };
};
const put = (dir: string, rel: string, text: string): void => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};
const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return error instanceof StateOutError ? error.code : `other:${String(error)}`;
  }
  return "no error";
};
const tarOf = (dir: string, extra: string[] = []): Buffer => execFileSync("tar", ["--format=ustar", ...extra, "-cf", "-", "-C", dir, ...readdirSync(dir)], { maxBuffer: 1 << 26 });

describe("pullStateTar and sendStateTar", () => {
  it("carry the memory across, byte for byte, replace what the new directory held, and leave no tar behind in either guest", async () => {
    const old = fresh();
    put(old.dir, "decisions/D1.md", "the decision\n");
    put(old.dir, "notes.md", "# notes\n");
    put(old.dir, "deep/er/still.txt", "x".repeat(5000));
    const tar = await pullStateTar(old.g.guest, old.dir, { stage: old.g.paths.stage });
    expect(readdirSync(old.g.paths.stage)).toEqual([]); // the guest's own tar is removed again, so a snapshot never keeps a copy
    const next = fresh();
    put(next.dir, "stale.txt", "from an earlier life\n");
    await sendStateTar(next.g.guest, next.dir, tar, next.g.paths.stage);
    expect(readFileSync(path.join(next.dir, "decisions/D1.md"), "utf8")).toBe("the decision\n");
    expect(readFileSync(path.join(next.dir, "deep/er/still.txt"), "utf8")).toBe("x".repeat(5000));
    expect(existsSync(path.join(next.dir, "stale.txt"))).toBe(false);
    expect(statSync(next.dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(next.g.paths.stage)).toEqual([]);
    // only the fixed programs ran: no model CLI, no gh, nothing the memory could name
    for (const c of [...old.g.sent.commands, ...next.g.sent.commands]) expect(["sh", "base64"]).toContain(c.cmd);
  });

  it("leaves credential-shaped files out of the tar, whatever directory they are in, and keeps a name that only looks like one", async () => {
    const { g, dir } = fresh();
    const secrets = [".env", ".env.local", "a/b/deploy.pem", "k.key", "id_rsa", "ssh/id_ed25519.pub", ".netrc", ".npmrc", ".credentials.json", "repo-token", "x/repo-token.tmp", "api.token"];
    for (const rel of secrets) put(dir, rel, "SECRET-VALUE\n");
    for (const rel of ["notes.md", "keys.md", "environment.txt", "a/token-notes.md"]) put(dir, rel, "fine\n");
    const tar = await pullStateTar(g.guest, dir, { stage: g.paths.stage });
    expect(tar.includes(Buffer.from("SECRET-VALUE"))).toBe(false);
    const names = checkStateTar(tar).map((e) => e.path).filter((n) => n !== ".");
    for (const rel of ["notes.md", "keys.md", "environment.txt", "a/token-notes.md"]) expect(names).toContain(rel);
    for (const rel of secrets) expect(names, rel).not.toContain(rel);
  });

  it("the host refuses a tar that holds a credential-shaped name or an entry that could leave the directory", () => {
    const d = scratchDir("fxs-host-");
    put(d, "ok.md", "ok\n");
    put(d, ".env", "SECRET\n");
    expect(() => checkStateTar(tarOf(d))).toThrowError(StateOutError); // the guest was told to skip it; a tar that has it was not made by the guest's script
    expect(() => checkStateTar(tarOf(d, ["--exclude=.env", "--transform=s,^,../,"]))).toThrowError(StateOutError); // a name that climbs out
    const g = scratchDir("fxs-git-");
    put(g, ".git/config", "x\n");
    expect(() => checkStateTar(tarOf(g))).toThrowError(StateOutError);
    for (const pattern of STATE_CREDENTIAL_PATTERNS) expect(isCredentialName(pattern.replace("*", "x")), pattern).toBe(true);
  });

  it("refuses a symbolic link in the guest BEFORE any tar is made, and the host refuses one in a tar that has it", async () => {
    const { g, dir } = fresh();
    put(dir, "ok.md", "ok\n");
    symlinkSync("/etc/hostname", path.join(dir, "link-out"));
    expect(await codeOf(() => pullStateTar(g.guest, dir, { stage: g.paths.stage }))).toBe("link");
    expect(g.sent.commands.some((c) => c.args.includes("fx-state-tar"))).toBe(false); // nothing was archived, so nothing could be sent
    const host = scratchDir("fxs-link-");
    put(host, "ok.md", "ok\n");
    symlinkSync("ok.md", path.join(host, "inside"));
    expect(() => checkStateTar(tarOf(host))).toThrowError(expect.objectContaining({ code: "link" }));
  });

  it("refuses a FIFO below the directory, and a state directory that is itself a link, a missing one, and a directory name that could climb", async () => {
    const { g, dir } = fresh();
    execFileSync("mkfifo", [path.join(dir, "pipe")]);
    expect(await codeOf(() => pullStateTar(g.guest, dir, { stage: g.paths.stage }))).toBe("link");
    const other = fresh();
    const real = scratchDir("fxs-real-");
    put(real, "a.md", "a\n");
    const linked = path.join(other.g.root, "sandbox", ".fx-engine", "team-link");
    symlinkSync(real, linked);
    expect(await codeOf(() => pullStateTar(other.g.guest, linked, { stage: other.g.paths.stage }))).toBe("export_failed");
    expect(await codeOf(() => pullStateTar(other.g.guest, path.join(other.g.root, "nowhere"), { stage: other.g.paths.stage }))).toBe("export_failed");
    const ran = other.g.sent.commands.length;
    for (const bad of ["relative/dir", "/", "/a/../b", "/a//b"]) {
      expect(await codeOf(() => pullStateTar(other.g.guest, bad))).toBe("export_failed");
      expect(await codeOf(() => sendStateTar(other.g.guest, bad, Buffer.alloc(1024)))).toBe("export_failed");
    }
    expect(other.g.sent.commands.length).toBe(ran); // refused before a script was run
  });

  it("is refused for size before a byte is sent: over the bundle cap, and over the entry cap", async () => {
    const { g, dir } = fresh();
    writeFileSync(path.join(dir, "big.bin"), "");
    truncateSync(path.join(dir, "big.bin"), 51 * 1024 * 1024); // a sparse file: the size is what counts, and it costs no disk
    expect(await codeOf(() => pullStateTar(g.guest, dir, { stage: g.paths.stage }))).toBe("too_large");
    expect(g.sent.commands.some((c) => c.args.includes("fx-state-tar"))).toBe(false);
    const many = fresh();
    for (let i = 0; i < 8; i++) put(many.dir, `f${i}.md`, "x\n");
    expect(await codeOf(() => pullStateTar(many.g.guest, many.dir, { stage: many.g.paths.stage, maxEntries: 5 }))).toBe("too_large");
    expect(await codeOf(() => pullStateTar(many.g.guest, many.dir, { stage: many.g.paths.stage, maxBytes: 1024 }))).toBe("too_large"); // the tar itself is over a small cap
  });

  it("holds a lying guest to the size it named: a reader that is sent more stops, and a reader that is sent less fails", async () => {
    /** The same guest, whose `base64` output is changed on its way to the host. */
    const altered = (inner: SdkSandbox, change: (text: string) => string): SdkSandbox =>
      ({
        ...inner,
        runCommand: async (params: Parameters<SdkSandbox["runCommand"]>[0]) => {
          const command = await inner.runCommand(params);
          if (params.cmd !== "base64") return command;
          return {
            ...command,
            async *logs() {
              for await (const chunk of command.logs()) yield { ...chunk, data: typeof chunk.data === "string" && chunk.stream === "stdout" ? change(chunk.data) : chunk.data };
            },
          };
        },
      }) as unknown as SdkSandbox;
    for (const change of [(t: string) => t.slice(0, 40), (t: string) => t + "A".repeat(200_000)]) {
      const { g, dir } = fresh();
      put(dir, "a.md", "a\n");
      expect(await codeOf(() => pullStateTar(altered(g.guest, change), dir, { stage: g.paths.stage }))).toBe("export_failed");
    }
  });

  it("reads untrusted bytes in linear time: 64 KiB of garbage, of a name, and of a base64 look-alike are each judged in under 50 ms", () => {
    const started = performance.now();
    expect(() => checkStateTar(Buffer.alloc(64 * 1024, 0x41))).toThrowError(StateOutError);
    expect(() => checkStateTar(Buffer.from("*".repeat(64 * 1024)))).toThrowError(StateOutError);
    for (const name of ["a".repeat(64 * 1024), `.env.${"x".repeat(64 * 1024)}`, `${"ab*".repeat(10_000)}.token`]) isCredentialName(name);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("the guest's bytes are never the bytes that go on (a parser differential between the host's reader and GNU tar)", () => {
  /** The same guest, whose tar is swapped for `crafted` on the way out: the size it names and the base64 it prints both describe the crafted bytes. */
  const swapped = (inner: SdkSandbox, crafted: Buffer): SdkSandbox =>
    ({
      ...inner,
      runCommand: async (params: Parameters<SdkSandbox["runCommand"]>[0]) => {
        const command = await inner.runCommand(params);
        const make = params.cmd === "sh" && (params.args ?? []).includes("fx-state-tar");
        if (params.cmd !== "base64" && !make) return command;
        return {
          ...command,
          async *logs() {
            for await (const chunk of command.logs()) yield { ...chunk, data: typeof chunk.data === "string" && chunk.stream === "stdout" ? (make ? `${String(crafted.length)}\n` : crafted.toString("base64")) : chunk.data };
          },
        };
      },
    }) as unknown as SdkSandbox;
  const listing = (tar: Buffer): string[] => execFileSync("tar", ["-tvf", "-"], { input: tar, encoding: "utf8" }).split("\n").filter((l) => l !== "");

  it("the pax-size archive is refused by the host's reader, on the way out of the old guest and on the way into the new one, and nothing of it reaches a guest", async () => {
    const outside = scratchDir("fxs-outside-");
    const crafted = paxSizeDesyncTar(outside);
    expect(() => checkStateTar(crafted)).toThrowError(StateOutError);
    const old = fresh();
    put(old.dir, "a.md", "x\n");
    expect(await codeOf(() => pullStateTar(swapped(old.g.guest, crafted), old.dir, { stage: old.g.paths.stage }))).toBe("export_failed");
    const next = fresh();
    put(next.dir, "keep.md", "kept\n");
    expect(await codeOf(() => sendStateTar(next.g.guest, next.dir, crafted, next.g.paths.stage))).toBe("export_failed");
    expect(next.g.sent.files).toEqual([]); // not one byte of it was written into the guest
    expect(readFileSync(path.join(next.dir, "keep.md"), "utf8")).toBe("kept\n"); // and the directory was not emptied
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses every pax key but path and linkpath: size, the sparse keys and an unknown key, in an entry's header and in the archive-wide one; the commit id a repository archive carries is still read", () => {
    const withPax = (type: string, key: string, value: string, name = "a.md"): Buffer => {
      const pax = Buffer.from(paxRecord(key, value));
      return Buffer.concat([ustarHeader("pax", type, pax.length), padBlock(pax), ustarHeader(name, "0", 2), padBlock(Buffer.from("x\n")), Buffer.alloc(1024)]);
    };
    for (const [key, value] of [["size", "0"], ["size", "99999"], ["GNU.sparse.map", "0,1"], ["GNU.sparse.size", "9"], ["GNU.sparse.major", "1"], ["mtime", "1.5"], ["uid", "0"], ["anything.else", "1"]] as const) {
      for (const type of ["x", "g"]) expect(() => checkStateTar(withPax(type, key, value)), `${type} ${key}`).toThrowError(StateOutError);
    }
    expect(checkStateTar(withPax("x", "path", "renamed.md")).map((e) => e.path)).toEqual(["renamed.md"]);
    expect(checkStateTar(withPax("g", "comment", "0123456789abcdef")).map((e) => e.path)).toEqual(["a.md"]);
    expect(() => checkStateTar(withPax("g", "path", "elsewhere.md"))).toThrowError(StateOutError); // a global path would rename every entry after it
  });

  it("refuses GNU long-name and long-link entries, which GNU tar obeys and the reader has no meaning for", () => {
    for (const type of ["L", "K"]) {
      const body = padBlock(Buffer.from("long-name-for-the-next-entry\0"));
      const tar = Buffer.concat([ustarHeader("././@LongLink", type, 29), body, ustarHeader("a.md", "0", 2), padBlock(Buffer.from("x\n")), Buffer.alloc(1024)]);
      expect(() => checkStateTar(tar), type).toThrowError(StateOutError);
    }
  });

  it("applies the ustar prefix field only to a header whose magic is ustar: old-GNU data in that place is not a directory name", () => {
    const entry = (magic: string): Buffer => {
      const h = ustarHeader("a.md", "0", 2);
      h.write(magic, 257, "latin1");
      h.write("hidden-dir", 345, "latin1");
      h.fill(0x20, 148, 156);
      let sum = 0;
      for (const b of h) sum += b;
      h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
      return Buffer.concat([h, padBlock(Buffer.from("x\n")), Buffer.alloc(1024)]);
    };
    expect(checkStateTar(entry("ustar\0")).map((e) => e.path)).toEqual(["hidden-dir/a.md"]);
    expect(checkStateTar(entry("ustar  \0")).map((e) => e.path)).toEqual(["a.md"]);
  });

  it("sends a rebuilt archive: an archive the reader accepts (long pax path, group-writable files, real owners and times) arrives as plain ustar of files and directories only, with the same files", async () => {
    const src = scratchDir("fxs-rebuild-");
    const deep = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}/file.md`; // 190 bytes: a pax path in the original, a prefix in the rebuilt one
    put(src, deep, "deep\n");
    put(src, "run.sh", "#!/bin/sh\n");
    execFileSync("chmod", ["0775", path.join(src, "run.sh")]);
    put(src, "notes.md", "# notes\n");
    execFileSync("chmod", ["0666", path.join(src, "notes.md")]);
    const original = execFileSync("tar", ["--format=pax", "--pax-option=delete=atime,delete=ctime,delete=mtime", "-cf", "-", "-C", src, ...readdirSync(src)], { maxBuffer: 1 << 26 });
    expect(original.includes(Buffer.from("PaxHeaders"))).toBe(true); // the original really is a pax archive
    const next = fresh();
    await sendStateTar(next.g.guest, next.dir, original, next.g.paths.stage);
    const sentFile = next.g.sent.files.find((f) => f.path.endsWith("state.b64"));
    const sent = Buffer.from((sentFile as { content: string }).content, "base64");
    expect(sent.equals(original)).toBe(false);
    expect(sent.includes(Buffer.from("PaxHeaders"))).toBe(false);
    const lines = listing(sent);
    for (const line of lines) expect(line[0], line).toMatch(/^[-d]$/); // GNU tar's own view: no link, no FIFO, no device
    expect(lines.some((l) => l.includes("file.md"))).toBe(true);
    expect(readFileSync(path.join(next.dir, deep), "utf8")).toBe("deep\n");
    expect(readFileSync(path.join(next.dir, "notes.md"), "utf8")).toBe("# notes\n");
    expect(statSync(path.join(next.dir, "run.sh")).mode & 0o111).not.toBe(0); // the execute bit stays
    expect(statSync(path.join(next.dir, "notes.md")).mode & 0o077).toBe(0); // 0666 is not carried
    expect(sent.subarray(100, 108).toString("latin1")).toMatch(/^0000(644|755)\0$/); // the first entry's mode is normalised to 0644 / 0755
    for (const entry of checkStateTar(sent)) expect(["file", "dir"]).toContain(entry.kind);
  });

  it("a rebuilt archive rebuilds to the same bytes, and an empty carry stays a tar of nothing", () => {
    const d = scratchDir("fxs-idem-");
    put(d, "a/b/c.md", "c\n");
    put(d, "z.md", "z\n");
    const once = canonicalStateTar(tarOf(d));
    expect(canonicalStateTar(once).equals(once)).toBe(true);
    expect(checkStateTar(once).map((e) => `${e.kind}:${e.path}`)).toEqual(expect.arrayContaining(["dir:a", "dir:a/b", "file:a/b/c.md", "file:z.md"]));
    const nothing = canonicalStateTar(Buffer.alloc(10240));
    expect(checkStateTar(nothing)).toEqual([]);
    expect(canonicalStateTar(nothing).equals(nothing)).toBe(true);
  });

  it("the guest's unpack step empties the directory and fails when anything that is not a file or a directory came out (defence in depth, for a tar that no host check saw)", async () => {
    const next = fresh();
    put(next.dir, "old.md", "old\n");
    const hostile = scratchDir("fxs-hostile-");
    put(hostile, "a.md", "a\n");
    symlinkSync("/nonexistent-fictional-target", path.join(hostile, "evil"));
    const raw = execFileSync("tar", ["--format=ustar", "-cf", "-", "-C", hostile, "a.md", "evil"], { maxBuffer: 1 << 26 });
    const stage = next.g.paths.stage;
    mkdirSync(stage, { recursive: true });
    writeFileSync(path.join(stage, "state.b64"), raw.toString("base64"));
    const ran = await runInGuest(next.g.guest, { cmd: "sh", args: ["-c", UNPACK, "fx-state-unpack", next.dir, stage] }, 60_000);
    expect(ran.exitCode).toBe(5);
    expect(readdirSync(next.dir)).toEqual([]); // emptied, not half-unpacked
    expect(readdirSync(stage)).toEqual([]);
  });

  it("reads 64 KiB of pax records in linear time (under 50 ms)", () => {
    const many = Buffer.from("20 path=a-b-c-d-e-f\n".repeat(3200)); // 64000 bytes of well-formed records, the last one wins
    const tar = Buffer.concat([ustarHeader("pax", "x", many.length), padBlock(many), ustarHeader("a.md", "0", 0), Buffer.alloc(1024)]);
    const started = performance.now();
    expect(checkStateTar(tar).map((e) => e.path)).toEqual(["a-b-c-d-e-f"]);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("carries the other credential-shaped names too: credentials.json, .git-credentials, *.p12, *.pfx, .pgpass and hosts.yml, in the guest's tar and in the host's check", async () => {
    const { g, dir } = fresh();
    const secrets = ["credentials.json", "a/.git-credentials", "cert.p12", "x/y/cert.pfx", ".pgpass", ".config/gh/hosts.yml"];
    for (const rel of secrets) put(dir, rel, "SECRET-VALUE\n");
    for (const rel of ["notes.md", "credentials-notes.md", "hosts.yml.md", "p12.md"]) put(dir, rel, "fine\n");
    const tar = await pullStateTar(g.guest, dir, { stage: g.paths.stage });
    expect(tar.includes(Buffer.from("SECRET-VALUE"))).toBe(false);
    const names = checkStateTar(tar).map((e) => e.path);
    for (const rel of ["notes.md", "credentials-notes.md", "hosts.yml.md", "p12.md"]) expect(names).toContain(rel);
    for (const name of ["credentials.json", ".git-credentials", "cert.p12", "cert.pfx", ".pgpass", "hosts.yml"]) {
      expect(isCredentialName(name), name).toBe(true);
      const d = scratchDir("fxs-cred-");
      put(d, "ok.md", "ok\n");
      put(d, name, "SECRET\n");
      expect(() => checkStateTar(tarOf(d)), name).toThrowError(StateOutError); // a tar that holds one was not made by the guest's script
    }
  });
});

describe("PH-4.1 F7: the carry scans file contents, not only names", () => {
  const ghToken = ["gh", "p_", "Zq81XyPw0kLmN3".repeat(3)].join("");
  const pemText = `${["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ")}\nAAAAB3NzaC1yc2EAAAADAQABAAABAQC7\n${["-----END", "OPENSSH", "PRIVATE KEY-----"].join(" ")}\n`;

  it("drops a file whose name no pattern lists but whose contents hold a secret shape, keeps the rest, and reports a count only", async () => {
    const d = scratchDir("fxs-content-");
    put(d, "notes.md", "# notes\nwe chose option B\n");
    put(d, "auth.json", `{"note":"x","blob":"${ghToken}"}`);
    put(d, "deep/session.sqlite", `junk ${ghToken} junk`);
    put(d, "deep/deploy", pemText);
    put(d, "deep/plain.txt", "nothing to see\n");
    expect(isCredentialName("auth.json")).toBe(false);
    let dropped = 0;
    const out = canonicalStateTar(tarOf(d), { onDropped: (n) => (dropped = n) });
    expect(dropped).toBe(3);
    const names = checkStateTar(out).map((e) => e.path).sort();
    expect(names).toEqual(["deep", "deep/plain.txt", "notes.md"]);
    expect(out.includes(Buffer.from(ghToken))).toBe(false);
    expect(out.includes(Buffer.from("AAAAB3NzaC1yc2E"))).toBe(false);
  });

  it("scans the first bytes of a large file and does not drop a clean one", () => {
    const d = scratchDir("fxs-content2-");
    put(d, "big.txt", `${"clean line\n".repeat(30_000)}`);
    put(d, "early.txt", `${ghToken}\n${"clean line\n".repeat(30_000)}`);
    let dropped = 0;
    const names = checkStateTar(canonicalStateTar(tarOf(d), { onDropped: (n) => (dropped = n) })).map((e) => e.path);
    expect(dropped).toBe(1);
    expect(names).toEqual(["big.txt"]);
  });

  it("keeps ordinary notes that only mention a password, a key or a token, and a 64-character build id; drops a token, a JWT and a PEM block", () => {
    const d = scratchDir("fxs-content3-");
    const jwt = ["ey", "Jhbgc", "iOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0", ".", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV"].join("");
    put(d, "prose1.md", "API key: rotate monthly\n");
    put(d, "prose2.md", "password: see the vault entry\n");
    put(d, "prose3.md", "The secret: never commit .env files.\n");
    put(d, "prose4.md", "wire the token = refresh loop\n");
    put(d, "build.txt", `build id ${"a1B2c3D4".repeat(8)}\n`);
    put(d, "real-token.txt", `x ${ghToken}\n`);
    put(d, "jwt.txt", `bearer-less ${jwt}\n`);
    put(d, "key.pem.txt", pemText);
    let dropped = 0;
    const names = checkStateTar(canonicalStateTar(tarOf(d), { onDropped: (n) => (dropped = n) })).map((e) => e.path).sort();
    expect(dropped).toBe(3);
    expect(names).toEqual(["build.txt", "prose1.md", "prose2.md", "prose3.md", "prose4.md"]);
  });

  it("pullStateTar reports the count through onDropped", async () => {
    const { g, dir } = fresh();
    put(dir, "ok.md", "fine\n");
    put(dir, "oauth-token-file", ghToken);
    let dropped = 0;
    const tar = await pullStateTar(g.guest, dir, { stage: g.paths.stage, onDropped: (n) => (dropped = n) });
    expect(dropped).toBe(1);
    expect(checkStateTar(tar).map((e) => e.path)).toEqual(["ok.md"]);
  });
});
