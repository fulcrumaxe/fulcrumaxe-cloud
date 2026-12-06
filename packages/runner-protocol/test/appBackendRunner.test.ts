import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AppBackendJob, AppBackendRefusal, canonicalJson, JobSignatureError, appBackendArgv, appBackendDataDir, appBackendDesiredDigest, checkAppBackendFile, checkAppBackendFiles, parseAppBackendDesired, parseAppBackendSecrets, signAppBackendJob,
  verifyAppBackendJob,
} from "../src/index.js";

/** Forge FA-11c: the runner's strict parsing and checks of the app backend messages (C3 argv, C6 delete target, C7 no secret in an error). */
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const CODE = "console.log(1)";
const pair = generateKeyPairSync("ed25519");
const ring = { k1: pair.publicKey };
const RUNNER = randomUUID();
const now = new Date("2026-12-05T10:05:00.000Z");
type Start = Extract<AppBackendJob, { kind: "app_backend_start" }>;
const startJob = (over: Record<string, unknown> = {}): Start =>
  AppBackendJob.parse({
    v: 1, job_id: randomUUID(), runner_id: RUNNER, install_id: randomUUID(), generation: 1, origin: "authored", requires_engine: "any", issued_at: "2026-12-05T10:00:00.000Z", expires_at: "2026-12-05T10:10:00.000Z", kind: "app_backend_start",
    runtime: "node22", entry: "server-dist/main.js", limits: { memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 100 }, egress_hosts: [], egress_from_secret: [], secret_names: ["API_KEY", "DB_URL"],
    files: [{ path: "server-dist/main.js", sha256: sha(CODE), size: CODE.length }, { path: "server-dist/lib/a.js", sha256: sha("a"), size: 1 }], ...over,
  }) as Start;
const refusal = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppBackendRefusal ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

describe("verifyAppBackendJob", () => {
  const signed = () => signAppBackendJob(startJob(), "k1", pair.privateKey);
  it("returns a job signed by a pinned key for this runner", () => {
    expect(verifyAppBackendJob(signed(), ring, RUNNER, now).kind).toBe("app_backend_start");
  });
  it.each([
    ["an unsigned job", () => ({ ...signed(), signature: "" }), "missing_signature"],
    ["an unknown key", () => ({ ...signed(), key_id: "k2" }), "unknown_key_id"],
    ["a changed job", () => ({ ...signed(), job: { ...signed().job, generation: 9 } }), "bad_signature"],
    ["an extra field", () => ({ ...signed(), extra: 1 }), "malformed"],
    ["not an object", () => "x", "malformed"],
  ])("refuses %s", (_n, make, code) => {
    expect(() => verifyAppBackendJob(make(), ring, RUNNER, now)).toThrow(expect.objectContaining({ code }));
  });
  it("refuses a job over 8 KiB even when it is signed for this runner by a pinned key", () => {
    const files = Array.from({ length: 150 }, (_, i) => ({ path: `server-dist/${"d".repeat(60)}${i}.js`, sha256: sha("a"), size: 1 }));
    const big = { ...startJob(), files, entry: files[0]!.path };
    expect(AppBackendJob.safeParse(big).success).toBe(false);
    const signature = sign(null, Buffer.from(canonicalJson(big), "utf8"), pair.privateKey).toString("base64url");
    expect(() => verifyAppBackendJob({ job: big, key_id: "k1", signature }, ring, RUNNER, now)).toThrow(expect.objectContaining({ code: "malformed" }));
  });
  it("refuses another runner's job, an expired one and one issued in the future", () => {
    expect(() => verifyAppBackendJob(signed(), ring, randomUUID(), now)).toThrow(JobSignatureError);
    expect(() => verifyAppBackendJob(signed(), ring, RUNNER, new Date("2026-12-05T10:11:00.000Z"))).toThrow(expect.objectContaining({ code: "expired" }));
    expect(() => verifyAppBackendJob(signed(), ring, RUNNER, new Date("2026-12-05T09:00:00.000Z"))).toThrow(expect.objectContaining({ code: "expired" }));
  });
});

describe("parseAppBackendDesired", () => {
  const installs = [{ install_id: randomUUID(), generation: 2 }, { install_id: randomUUID(), generation: 5 }];
  it("takes a list whose digest is its own, empty included", () => {
    expect(parseAppBackendDesired({ digest: appBackendDesiredDigest(installs), installs }).installs).toHaveLength(2);
    expect(parseAppBackendDesired({ digest: appBackendDesiredDigest([]), installs: [] }).installs).toEqual([]);
  });
  it("refuses a digest of another list, a repeated install, an unknown field and a bad generation", () => {
    expect(refusal(() => parseAppBackendDesired({ digest: appBackendDesiredDigest([]), installs }))).toBe("digest_mismatch");
    const twice = [installs[0]!, { ...installs[0]!, install_id: installs[0]!.install_id.toUpperCase() }];
    expect(refusal(() => parseAppBackendDesired({ digest: appBackendDesiredDigest(twice), installs: twice }))).toBe("bad_list");
    expect(refusal(() => parseAppBackendDesired({ digest: appBackendDesiredDigest(installs), installs, extra: 1 }))).toBe("bad_list");
    expect(refusal(() => parseAppBackendDesired({ digest: appBackendDesiredDigest([]), installs: [{ install_id: installs[0]!.install_id, generation: 0 }] }))).toBe("bad_list");
  });
});

describe("parseAppBackendSecrets (C7)", () => {
  const job = startJob();
  const CANARY = "canary-secret-value-91ac";
  it("takes exactly the declared names", () => {
    const got = parseAppBackendSecrets({ secrets: [{ name: "DB_URL", value: CANARY }, { name: "API_KEY", value: "k" }] }, job);
    expect(got.get("DB_URL")).toBe(CANARY);
  });
  it.each([
    ["a name the job did not declare", [{ name: "API_KEY" }, { name: "DB_URL" }, { name: "OTHER" }], "secret_mismatch"],
    ["a declared name missing", [{ name: "API_KEY" }], "secret_mismatch"],
    ["a name twice", [{ name: "API_KEY" }, { name: "API_KEY" }], "secret_mismatch"],
    ["a name twice among others", [{ name: "API_KEY" }, { name: "DB_URL" }, { name: "API_KEY" }], "secret_mismatch"],
    ["a reserved name", [{ name: "NODE_OPTIONS" }], "bad_secrets"],
  ])("refuses %s, and the refusal carries no value", (_n, names, code) => {
    let seen = "";
    try {
      parseAppBackendSecrets({ secrets: names.map((s) => ({ ...s, value: CANARY })) }, job);
    } catch (e) {
      seen = JSON.stringify(e, Object.getOwnPropertyNames(e));
      expect((e as AppBackendRefusal).code).toBe(code);
    }
    expect(seen).not.toBe("");
    expect(seen).not.toContain(CANARY);
  });
  it("refuses a value that is not text and an extra field on the reply", () => {
    expect(refusal(() => parseAppBackendSecrets({ secrets: [{ name: "API_KEY", value: 5 }, { name: "DB_URL", value: "b" }] }, job))).toBe("bad_secrets");
    expect(refusal(() => parseAppBackendSecrets({ secrets: [], note: CANARY }, startJob({ secret_names: [] })))).toBe("bad_secrets");
  });
});

describe("the files (G2)", () => {
  const job = startJob();
  const bytes = (s: string) => new Uint8Array(Buffer.from(s));
  const good = () => new Map([["server-dist/main.js", bytes(CODE)], ["server-dist/lib/a.js", bytes("a")]]);
  it("takes exactly the signed set", () => {
    expect(refusal(() => checkAppBackendFiles(job, good()))).toBeUndefined();
  });
  it("refuses an unlisted file, a missing one, a changed one and a changed size", () => {
    expect(refusal(() => checkAppBackendFiles(job, new Map([...good(), ["server-dist/extra.js", bytes("x")]])))).toBe("file_unlisted");
    expect(refusal(() => checkAppBackendFiles(job, new Map([["server-dist/main.js", bytes(CODE)]])))).toBe("file_missing");
    expect(refusal(() => checkAppBackendFiles(job, new Map([...good(), ["server-dist/main.js", bytes("console.log(2)")]])))).toBe("file_mismatch");
    expect(refusal(() => checkAppBackendFile(job, "server-dist/lib/a.js", bytes("aa")))).toBe("file_mismatch");
    expect(refusal(() => checkAppBackendFile(job, "server-dist/../etc", bytes("a")))).toBe("file_unlisted");
  });
});

describe("C3 argv and C6 delete target", () => {
  it("the command is node, --, the entry; no other job field reaches it", () => {
    const job = startJob({ egress_hosts: ["evil.example.com"], secret_names: ["DB_URL"], origin: "marketplace" });
    expect(appBackendArgv(job)).toEqual(["node", "--", "server-dist/main.js"]);
    expect(Object.isFrozen(appBackendArgv(job))).toBe(true);
  });
  it("refuses an entry the schema should have refused, if one gets past it", () => {
    for (const entry of ["../x.js", "/etc/passwd", "-r", "server-dist/../x.js", "server-dist/-x", "server-dist//x.js"]) {
      expect(refusal(() => appBackendArgv({ ...startJob(), entry })), entry).toBe("file_unlisted");
    }
  });
  it("a delete's directory comes from the install's UUID under the runner's own root, and nothing else is accepted", () => {
    const id = randomUUID();
    expect(appBackendDataDir("/state", id.toUpperCase())).toBe(`/state/app-backends/${id}`);
    for (const bad of ["../x", "/etc", `${id}/..`, `${id}\n`, ""]) expect(refusal(() => appBackendDataDir("/state", bad)), bad).toBe("bad_install_id");
    const forged = { v: 1, job_id: randomUUID(), runner_id: RUNNER, install_id: id, generation: 3, origin: "authored", requires_engine: "any", issued_at: "2026-12-05T10:00:00.000Z", expires_at: "2026-12-05T10:10:00.000Z", kind: "app_backend_delete", path: "/home" };
    expect(AppBackendJob.safeParse(forged).success).toBe(false);
  });
});
