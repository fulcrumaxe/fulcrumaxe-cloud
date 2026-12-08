import { generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JWKS_MAX_BYTES, JWKS_STALE_AFTER_MS, JWKS_UNKNOWN_KID_MIN_MS, createJwksSnapshot, jwksDir, parseJwks, readJwksFile, realJwksFetch, serializeJwks, writeJwksFile, type JwksFetch } from "../src/daemon/appBackendJwks.js";
import { JWKS_MOUNT_DIR, JWKS_MOUNT_FILE, serviceBwrapArgs, serviceEnv } from "../src/sandbox/serviceSandbox.js";

/** Forge FA-13d: the runner's JWKS snapshot: strict parsing, the atomic write, the refresh triggers and the bind and environment the service is given. */
const publicKey = (): { x: string; d: string } => {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as { x: string; d: string };
  return { x: jwk.x, d: jwk.d };
};
const member = (kid: string, x = publicKey().x): Record<string, string> => ({ kty: "OKP", crv: "Ed25519", x, kid, alg: "EdDSA", use: "sig" });
const body = (keys: unknown[], extra: Record<string, unknown> = {}): Buffer => Buffer.from(JSON.stringify({ keys, ...extra }));
let root: string;
let counter = 0;
beforeAll(() => void (root = mkdtempSync(path.join(os.tmpdir(), "fxsvc-jwks-"))));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const fresh = (): string => {
  const dir = path.join(root, `s${++counter}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};

describe("strict parsing", () => {
  it("accepts one key and two keys, and the file is the re-serialised keys in a fixed order", () => {
    const a = member("k-1");
    expect(parseJwks(body([a]))).toHaveLength(1);
    expect(parseJwks(body([a, member("k-2")]))).toHaveLength(2);
    const reordered = Buffer.from(`{"keys":[{"use":"sig","alg":"EdDSA","kid":"k-1","x":"${a["x"]}","crv":"Ed25519","kty":"OKP"}]}`);
    expect(serializeJwks(parseJwks(reordered) as never)).toBe(JSON.stringify({ keys: [{ kty: "OKP", crv: "Ed25519", x: a["x"], kid: "k-1", alg: "EdDSA", use: "sig" }] }));
  });

  const good = member("k-1");
  const refused: Array<[string, Buffer]> = [
    ["not JSON", Buffer.from("<html>")],
    ["an array at the top", Buffer.from("[]")],
    ["no keys member", Buffer.from("{}")],
    ["an extra top-level member", body([good], { other: 1 })],
    ["no keys", body([])],
    ["three keys", body([member("a"), member("b"), member("c")])],
    ["a duplicate kid", body([member("a"), member("a")])],
    ["private key material (d)", body([{ ...good, d: publicKey().d }])],
    ["another member", body([{ ...good, key_ops: ["verify"] }])],
    ["a missing member", body([{ kty: "OKP", crv: "Ed25519", x: good["x"], kid: "k-1", alg: "EdDSA" }])],
    ["the wrong kty", body([{ ...good, kty: "EC" }])],
    ["the wrong crv", body([{ ...good, crv: "Ed448" }])],
    ["the wrong alg", body([{ ...good, alg: "RS256" }])],
    ["alg none", body([{ ...good, alg: "none" }])],
    ["the wrong use", body([{ ...good, use: "enc" }])],
    ["an x of the wrong length", body([{ ...good, x: (good["x"] as string).slice(1) }])],
    ["an x with a non-canonical tail", body([{ ...good, x: `${(good["x"] as string).slice(0, 42)}B` === good["x"] ? `${(good["x"] as string).slice(0, 42)}C` : `${(good["x"] as string).slice(0, 42)}B` }])],
    ["an x that is not base64url", body([{ ...good, x: "!".repeat(43) }])],
    ["a kid with a bad character", body([{ ...good, kid: "a b" }])],
    ["an empty kid", body([{ ...good, kid: "" }])],
    ["a key that is not an object", body(["x"])],
    ["a body over 16 KiB (valid JSON, padded)", Buffer.from(`${JSON.stringify({ keys: [good] })}${" ".repeat(JWKS_MAX_BYTES)}`)],
  ];
  it("accepts a key id with dots, as the signer's pattern allows, and refuses a slash or an over-long id", () => {
    for (const kid of ["app.2026-12", ".", "a.b.c_d-e", "a".repeat(64)]) expect(parseJwks(body([member(kid)]))?.[0]?.kid, kid).toBe(kid);
    for (const kid of ["a/b", "a".repeat(65)]) expect(parseJwks(body([member(kid)])), kid).toBeUndefined();
  });
  it.each(refused)("refuses %s", (_name, bytes) => expect(parseJwks(bytes)).toBeUndefined());
});

describe("the atomic write", () => {
  it("writes 0600 in a 0700 directory and reads back through the strict parser", () => {
    const dir = path.join(fresh(), "app-backend-jwks");
    writeJwksFile(dir, serializeJwks(parseJwks(body([member("k-1")])) as never));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, "jwks.json")).mode & 0o777).toBe(0o600);
    expect(readJwksFile(dir)?.keys.map((k) => k.kid)).toEqual(["k-1"]);
    expect(readdirSync(dir)).toEqual(["jwks.json"]);
  });

  it("a stop before the rename leaves the old file byte for byte and no temporary file", () => {
    const dir = path.join(fresh(), "j");
    const oldText = serializeJwks(parseJwks(body([member("old")])) as never);
    writeJwksFile(dir, oldText);
    expect(() => writeJwksFile(dir, serializeJwks(parseJwks(body([member("new")])) as never), { beforeRename: () => { throw new Error("crash"); } })).toThrow("crash");
    expect(readFileSync(path.join(dir, "jwks.json"), "utf8")).toBe(oldText);
    expect(readdirSync(dir)).toEqual(["jwks.json"]);
  });

  it("a temporary file a crashed write left behind is swept by the next write and never read as the snapshot", () => {
    const dir = path.join(fresh(), "j");
    writeJwksFile(dir, serializeJwks(parseJwks(body([member("a")])) as never));
    writeFileSync(path.join(dir, "jwks.json.0123456789ab.tmp"), '{"keys":[');
    expect(readJwksFile(dir)?.keys[0]?.kid).toBe("a");
    writeJwksFile(dir, serializeJwks(parseJwks(body([member("b")])) as never));
    expect(readdirSync(dir)).toEqual(["jwks.json"]);
  });

  it("a link where the directory should be is refused, and nothing is written through it", () => {
    const base = fresh();
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    const link = path.join(base, "app-backend-jwks");
    symlinkSync(elsewhere, link);
    expect(() => writeJwksFile(link, "{}")).toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("a link where the file is replaces it with a regular file, never writing through the link", () => {
    const dir = path.join(fresh(), "j");
    mkdirSync(dir, { mode: 0o700 });
    const target = path.join(dir, "..", "victim");
    writeFileSync(target, "keep");
    symlinkSync(target, path.join(dir, "jwks.json"));
    expect(readJwksFile(dir)).toBeUndefined();
    writeJwksFile(dir, serializeJwks(parseJwks(body([member("k")])) as never));
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(lstatSync(path.join(dir, "jwks.json")).isFile()).toBe(true);
  });

  it("a directory that is too open is made 0700", () => {
    const dir = path.join(fresh(), "j");
    mkdirSync(dir, { mode: 0o755 });
    writeJwksFile(dir, serializeJwks(parseJwks(body([member("k")])) as never));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});

function rig(replies: Array<Buffer | "refused">, start = 1_000_000) {
  const stateDir = fresh();
  const clock = { t: start };
  const calls = { n: 0 };
  const said: string[] = [];
  const fetchJwks: JwksFetch = async () => {
    calls.n++;
    const next = replies[Math.min(calls.n - 1, replies.length - 1)] as Buffer | "refused";
    return next === "refused" ? { kind: "refused" } : { kind: "bytes", bytes: next };
  };
  const snapshot = createJwksSnapshot({ stateDir, fetchJwks, now: () => clock.t, say: (l) => void said.push(l) });
  return { snapshot, stateDir, clock, calls, said, dir: jwksDir(stateDir) };
}

describe("the refresh triggers", () => {
  it("a start with no snapshot fetches one; a start within the hour does not fetch again; one past the hour does", async () => {
    const r = rig([body([member("k-1")])]);
    expect(await r.snapshot.ensureFresh()).toBe(true);
    expect(r.calls.n).toBe(1);
    r.clock.t += JWKS_STALE_AFTER_MS - 1;
    expect(await r.snapshot.ensureFresh()).toBe(true);
    expect(r.calls.n).toBe(1);
    r.clock.t += 2;
    expect(await r.snapshot.ensureFresh()).toBe(true);
    expect(r.calls.n).toBe(2);
  });

  it("no snapshot ever obtained means not usable, and the file is not created", async () => {
    const r = rig(["refused"]);
    expect(await r.snapshot.ensureFresh()).toBe(false);
    expect(existsSync(r.dir)).toBe(false);
    expect(r.said.join("\n")).toContain("the last good snapshot stays");
    const bad = rig([body([member("k-1")], { extra: true })]);
    expect(await bad.snapshot.ensureFresh()).toBe(false);
    expect(existsSync(path.join(bad.dir, "jwks.json"))).toBe(false);
  });

  it("a failed or refused refresh keeps the last good file and it stays usable", async () => {
    const good = body([member("k-1")]);
    const r = rig([good, "refused", body([{ ...member("k-2"), d: publicKey().d }])]);
    await r.snapshot.refresh();
    const before = readFileSync(path.join(r.dir, "jwks.json"), "utf8");
    expect(await r.snapshot.refresh()).toBe(false);
    expect(await r.snapshot.refresh()).toBe(false);
    expect(readFileSync(path.join(r.dir, "jwks.json"), "utf8")).toBe(before);
    r.clock.t += JWKS_STALE_AFTER_MS + 1;
    expect(await r.snapshot.ensureFresh()).toBe(true);
  });

  it("a snapshot an earlier run left on disk is used, and its age is its file time", async () => {
    const r = rig([body([member("k-9")])]);
    writeJwksFile(r.dir, serializeJwks(parseJwks(body([member("k-1")])) as never));
    utimesSync(path.join(r.dir, "jwks.json"), new Date(r.clock.t), new Date(r.clock.t));
    expect(await r.snapshot.ensureFresh()).toBe(true);
    expect(r.calls.n).toBe(0);
    expect(await r.snapshot.refreshIfUnknownKid("k-1")).toBe("known");
  });

  it("callers that arrive during a fetch share it", async () => {
    const r = rig([body([member("k-1")])]);
    await Promise.all([r.snapshot.refresh(), r.snapshot.refresh(), r.snapshot.ensureFresh()]);
    expect(r.calls.n).toBe(1);
  });
});

describe("refreshIfUnknownKid", () => {
  it("a known id fetches nothing; an unknown one fetches once and learns a rotated key", async () => {
    const r = rig([body([member("k-1")]), body([member("k-1"), member("k-2")])]);
    await r.snapshot.refresh();
    expect(await r.snapshot.refreshIfUnknownKid("k-1")).toBe("known");
    expect(r.calls.n).toBe(1);
    expect(await r.snapshot.refreshIfUnknownKid("k-2")).toBe("refreshed");
    expect(r.calls.n).toBe(2);
    expect(await r.snapshot.refreshIfUnknownKid("k-2")).toBe("known");
  });

  it("a key id with a dot is written, kept on disk and found as known", async () => {
    const r = rig([body([member("app.2026-12")]), body([member("app.2026-12"), member("app.2027-01")])]);
    expect(await r.snapshot.refresh()).toBe(true);
    expect(readFileSync(path.join(r.dir, "jwks.json"), "utf8")).toContain('"kid":"app.2026-12"');
    expect(readJwksFile(r.dir)?.keys.map((k) => k.kid)).toEqual(["app.2026-12"]);
    expect(await r.snapshot.refreshIfUnknownKid("app.2026-12")).toBe("known");
    expect(await r.snapshot.refreshIfUnknownKid("app.2027-01")).toBe("refreshed");
    expect(await r.snapshot.refreshIfUnknownKid("app.2027-01")).toBe("known");
  });

  it("is limited to one fetch a minute whatever ids are asked for, and the limit lifts after the minute", async () => {
    const r = rig([body([member("k-1")])]);
    await r.snapshot.refresh();
    expect(await r.snapshot.refreshIfUnknownKid("evil-1")).toBe("unknown");
    expect(r.calls.n).toBe(2);
    for (let i = 0; i < 50; i++) expect(await r.snapshot.refreshIfUnknownKid(`evil-${i + 2}`)).toBe("rate_limited");
    r.clock.t += JWKS_UNKNOWN_KID_MIN_MS - 1;
    expect(await r.snapshot.refreshIfUnknownKid("evil-x")).toBe("rate_limited");
    expect(r.calls.n).toBe(2);
    r.clock.t += 1;
    expect(await r.snapshot.refreshIfUnknownKid("evil-y")).toBe("unknown");
    expect(r.calls.n).toBe(3);
  });

  it("a failed fetch counts against the limit, and a malformed id costs nothing", async () => {
    const r = rig(["refused"]);
    expect(await r.snapshot.refreshIfUnknownKid("a b")).toBe("invalid");
    expect(r.calls.n).toBe(0);
    expect(await r.snapshot.refreshIfUnknownKid("k-1")).toBe("unknown");
    expect(await r.snapshot.refreshIfUnknownKid("k-2")).toBe("rate_limited");
    expect(r.calls.n).toBe(1);
  });
});

describe("what the service is given", () => {
  const args = (jwksDir?: string): string[] => serviceBwrapArgs({ runtime: { binds: ["/nix/store"], links: [], masks: [] }, bundleDir: "/s/b", dataDir: "/s/d", seccompFd: 4, disableUserns: false, node: "/n/node", argv: ["node", "--", "x.js"], ...(jwksDir === undefined ? {} : { jwksDir }) });
  it("binds the snapshot directory read-only at /run/fx-jwks, and nothing writable", () => {
    const a = args("/state/app-backend-jwks");
    const at = a.indexOf(JWKS_MOUNT_DIR);
    expect(a.slice(at - 2, at + 1)).toEqual(["--ro-bind", "/state/app-backend-jwks", JWKS_MOUNT_DIR]);
    expect(a.filter((x) => x === "--bind")).toHaveLength(1);
    expect(args()).not.toContain(JWKS_MOUNT_DIR);
    expect(() => args("relative")).toThrow();
  });

  it("gives the file, audience and issuer as environment, and a secret cannot take those names", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const env = serviceEnv([], "/run/user/1000", { installId: id.toUpperCase(), issuer: "https://cloud.example" });
    expect(env["FX_APP_JWKS_FILE"]).toBe(JWKS_MOUNT_FILE);
    expect(env["FX_APP_TOKEN_AUDIENCE"]).toBe(`fx-app-backend:${id}`);
    expect(env["FX_APP_TOKEN_ISSUER"]).toBe("https://cloud.example");
    for (const name of ["FX_APP_JWKS_FILE", "FX_APP_TOKEN_AUDIENCE", "FX_APP_TOKEN_ISSUER"]) expect(() => serviceEnv([{ name, value: "x" }], "/run/user/1000", { installId: id, issuer: "https://c" }), name).toThrow();
    expect(Object.keys(serviceEnv([], "/run/user/1000"))).not.toContain("FX_APP_JWKS_FILE");
  });
});

describe("the real fetch", () => {
  let server: http.Server;
  let origin: string;
  let behaviour: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => undefined;
  const seen: Array<{ method: string | undefined; url: string | undefined; signature: string | undefined }> = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => (seen.push({ method: req.method, url: req.url, signature: req.headers["signature"] as string | undefined }), behaviour(req, res)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  it("asks the pinned origin for the well-known path, unsigned, and reads the body", async () => {
    const text = body([member("k-1")]);
    behaviour = (_req, res) => void res.writeHead(200, { "content-type": "application/json" }).end(text);
    const got = await realJwksFetch({ origin, fetchFn: fetch })();
    expect(got).toEqual({ kind: "bytes", bytes: text });
    expect(seen.at(-1)).toEqual({ method: "GET", url: "/.well-known/jwks.json", signature: undefined });
  });

  it("an oversized body, a redirect and an error status are refusals", async () => {
    behaviour = (_req, res) => void res.writeHead(200).end("a".repeat(JWKS_MAX_BYTES + 10));
    expect(await realJwksFetch({ origin, fetchFn: fetch })()).toEqual({ kind: "refused" });
    behaviour = (_req, res) => void res.writeHead(302, { location: "http://127.0.0.1:1/x" }).end();
    expect(await realJwksFetch({ origin, fetchFn: fetch })()).toEqual({ kind: "refused" });
    behaviour = (_req, res) => void res.writeHead(500).end("x");
    expect(await realJwksFetch({ origin, fetchFn: fetch })()).toEqual({ kind: "refused" });
  });
});
