import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JobSchema, type Job } from "../src/job.js";
import { JobSignatureError, canonicalJson, signJob, verifyJob, type JobSignatureErrorCode } from "../src/jobSignature.js";
import { GOLDEN_JOBS, GOLDEN_KEY } from "./helpers/goldenJobs.js";
import { sampleJob } from "./helpers/sampleJob.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const keyring = { "job-key-1": publicKey };
const NOW = new Date("2026-10-04T12:30:00Z");
const job = sampleJob() as Job;
type Loose = { [key: string]: unknown; repo: Record<string, unknown>; spec: { text: string; [key: string]: unknown }; task: Record<string, unknown>; role_card: Record<string, unknown> };

function codeOf(run: () => unknown): JobSignatureErrorCode | "returned" {
  try {
    run();
    return "returned";
  } catch (error) {
    if (!(error instanceof JobSignatureError)) throw error;
    return error.code;
  }
}

describe("canonicalJson", () => {
  it("sorts keys at every depth and writes no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x y" } })).toBe('{"a":{"c":"x y","d":[3,{"y":2,"z":1}]},"b":1}');
  });

  it("does not depend on the order keys were written in", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("refuses values JSON cannot carry", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson(() => 1)).toThrow(TypeError);
  });
});

describe("job signature over memory (D#601 MEM-3b)", () => {
  const withMemory = { ...job, memory: { person: "[repo/convention id@v1] use pnpm", fenced: "[repo/fact id@v2] agent note" } } as Job;

  it("signs the memory: it verifies as signed, and a changed string, a swapped pair or an added key fails", () => {
    const signed = signJob(withMemory, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW })).toEqual(withMemory);
    const edit = (memory: Record<string, unknown>) => ({ ...signed, job: { ...signed.job, memory } });
    expect(codeOf(() => verifyJob(edit({ ...withMemory.memory, person: "[repo/convention id@v1] use npm" }), keyring, { now: NOW }))).not.toBe("returned");
    expect(codeOf(() => verifyJob(edit({ person: withMemory.memory!.fenced, fenced: withMemory.memory!.person }), keyring, { now: NOW }))).not.toBe("returned");
    expect(codeOf(() => verifyJob(edit({ ...withMemory.memory, extra: "x" }), keyring, { now: NOW }))).not.toBe("returned");
  });

  it("a job without memory signs to the same bytes as before the field existed", () => {
    expect(canonicalJson(job)).not.toContain("memory");
  });
});

describe("job signature over excludes (D#600 CX-5c)", () => {
  const withExcludes = { ...job, excludes: ["secret/a.txt", "keys"] } as Job;

  it("signs the excludes: it verifies as signed, and an added, removed, changed or reordered path, or a stripped list, fails", () => {
    const signed = signJob(withExcludes, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW })).toEqual(withExcludes);
    const edit = (excludes: unknown) => ({ ...signed, job: { ...signed.job, excludes } });
    for (const altered of [["secret/a.txt", "keys", "extra"], ["secret/a.txt"], ["secret/b.txt", "keys"], ["keys", "secret/a.txt"], ["secret/a.txt", "keys2"]]) {
      expect(codeOf(() => verifyJob(edit(altered), keyring, { now: NOW })), JSON.stringify(altered)).toBe("bad_signature");
    }
    const { excludes: dropped, ...stripped } = signed.job as Job & { excludes?: string[] };
    void dropped;
    expect(codeOf(() => verifyJob({ ...signed, job: stripped }, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("a job without excludes signs to the same bytes as before the field existed, and adding the field after signing fails", () => {
    expect(canonicalJson(job)).not.toContain("excludes");
    const signed = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...signed, job: { ...signed.job, excludes: ["secret/a.txt"] } }, keyring, { now: NOW }))).toBe("bad_signature");
  });
});

describe("job signature over pins (D#600 CX-5c2)", () => {
  const withPins = { ...job, pins: { paths: ["docs/a.md", "README.md"], budget_bytes: 35_840 } } as Job;

  it("signs the pin paths and the budget: an added, removed, changed or reordered path, a changed budget, or a stripped field fails", () => {
    const signed = signJob(withPins, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW })).toEqual(withPins);
    const edit = (pins: unknown) => ({ ...signed, job: { ...signed.job, pins } });
    const altered: unknown[] = [
      { paths: ["docs/a.md", "README.md", "extra.md"], budget_bytes: 35_840 },
      { paths: ["docs/a.md"], budget_bytes: 35_840 },
      { paths: ["docs/b.md", "README.md"], budget_bytes: 35_840 },
      { paths: ["README.md", "docs/a.md"], budget_bytes: 35_840 },
      { paths: ["docs/a.md", "README.md"], budget_bytes: 1 },
      { paths: ["docs/a.md", "README.md"] },
    ];
    for (const pins of altered) expect(codeOf(() => verifyJob(edit(pins), keyring, { now: NOW })), JSON.stringify(pins)).toBe("bad_signature");
    const { pins: dropped, ...stripped } = signed.job as Job & { pins?: unknown };
    void dropped;
    expect(codeOf(() => verifyJob({ ...signed, job: stripped }, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("a job without pins signs to the same bytes as before the field existed, and adding the field after signing fails", () => {
    expect(canonicalJson(job)).not.toContain("pins");
    const signed = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...signed, job: { ...signed.job, pins: { paths: ["README.md"] } } }, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("the signed bytes of a job with pins hold the paths and nothing of any file", () => {
    const text = canonicalJson(withPins);
    expect(text).toContain("docs/a.md");
    expect(Object.keys((withPins.pins as object))).toEqual(["paths", "budget_bytes"]);
  });
});

describe("job signature over spill (D#600 CX-4b)", () => {
  const withSpill = { ...job, spill: [{ code: "note", text: "the whole note" }, { code: "findings", text: "the whole findings" }] } as Job;

  it("signs the spill: an edited text, a changed or reordered code, a stripped or added list fails", () => {
    const signed = signJob(withSpill, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW })).toEqual(withSpill);
    const edit = (spill: unknown) => ({ ...signed, job: { ...signed.job, spill } });
    for (const altered of [[{ code: "note", text: "the whole note!" }, { code: "findings", text: "the whole findings" }], [{ code: "map", text: "the whole note" }, { code: "findings", text: "the whole findings" }], [{ code: "findings", text: "the whole findings" }, { code: "note", text: "the whole note" }], [{ code: "note", text: "the whole note" }]]) {
      expect(codeOf(() => verifyJob(edit(altered), keyring, { now: NOW }))).toBe("bad_signature");
    }
    const { spill: dropped, ...stripped } = signed.job as Job & { spill?: unknown };
    void dropped;
    expect(codeOf(() => verifyJob({ ...signed, job: stripped }, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("a job without a spill signs to the same bytes as before the field existed", () => {
    expect(canonicalJson(job)).not.toContain("spill");
    const signed = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...signed, job: { ...signed.job, spill: [{ code: "note", text: "x" }] } }, keyring, { now: NOW }))).toBe("bad_signature");
  });
});

describe("job signature", () => {
  it("verifies a signed job and returns it", () => {
    expect(verifyJob(signJob(job, privateKey), keyring, { now: NOW })).toEqual(job);
  });

  it("accepts a public key given as a JWK", () => {
    const jwk = publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string };
    expect(verifyJob(signJob(job, privateKey), { "job-key-1": jwk }, { now: NOW })).toEqual(job);
  });

  it("keeps the H07 fence markers byte for byte through sign, serialise, parse and verify", () => {
    const text = "before\r\n<<UNTRUSTED EXTERNAL CONTENT>>\n  indented   😀 \"quoted\" \\ back\n<<END UNTRUSTED>>\nafter\t";
    const signed = signJob({ ...job, spec: { ...job.spec!, text } }, privateKey);
    const wire = JSON.stringify(signed);
    const verified = verifyJob(JSON.parse(wire), keyring, { now: NOW });
    expect(verified.spec!.text).toBe(text);
    expect(Buffer.from(verified.spec!.text).equals(Buffer.from(text))).toBe(true);
  });

  it("fails with bad_signature when any single field changes", () => {
    const signed = signJob(job, privateKey);
    const changes: Array<[string, (j: Loose) => void]> = [
      ["job_id", (j) => (j.job_id = "7b9d1c6e-4f0a-4c53-9a58-2f0d5b6c3a12")], ["run_id", (j) => (j.run_id = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5f")],
      ["repo.id", (j) => (j.repo.id = "3c1e5a7b-2d4f-4a6c-8e0b-1a2b3c4d5e70")], ["repo.owner", (j) => (j.repo.owner = "evil")],
      ["repo.name", (j) => (j.repo.name = "other")], ["role_tools_sha256", (j) => (j.role_tools_sha256 = "c".repeat(64))], ["task.kind", (j) => (j.task.kind = "review")], ["task.prompt", (j) => (j.task.prompt += " ")], ["role_card.text", (j) => (j.role_card.text += " ")], ["continues", (j) => (j.continues = { parent_run_id: "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5f", session_id: "s1", branch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" })], ["spec", (j) => (j.spec = null as never)],
      ["role", (j) => (j.role = "docs-writer")], ["mode", (j) => (j.mode = "verified")],
      ["spec.discussion", (j) => (j.spec.discussion = 7)], ["spec.version", (j) => (j.spec.version = 2)],
      ["spec.sha256", (j) => (j.spec.sha256 = "b".repeat(64))], ["spec.text", (j) => (j.spec.text += " ")],
      ["branch_prefix", (j) => (j.branch_prefix = "evil/")], ["model_hint", (j) => (j.model_hint = "opus")],
      ["issued_at", (j) => (j.issued_at = "2026-10-04T11:00:00.000Z")], ["expires_at", (j) => (j.expires_at = "2026-10-05T13:00:00.000Z")],
    ];
    for (const [name, change] of changes) {
      const copy = JSON.parse(JSON.stringify(signed));
      change(copy.job);
      expect(codeOf(() => verifyJob(copy, keyring, { now: NOW })), name).toBe("bad_signature");
    }
  });

  it("treats a job of another schema_version as malformed, not as signed", () => {
    const copy = JSON.parse(JSON.stringify(signJob(job, privateKey)));
    copy.job.schema_version = 2;
    expect(codeOf(() => verifyJob(copy, keyring, { now: NOW }))).toBe("malformed");
  });

  it("fails with unknown_key_id when the job names a key the runner does not trust", () => {
    const signed = signJob({ ...job, key_id: "job-key-2" }, privateKey);
    expect(codeOf(() => verifyJob(signed, keyring, { now: NOW }))).toBe("unknown_key_id");
    // Names inherited from Object.prototype are not keys.
    const proto = signJob({ ...job, key_id: "__proto__" }, privateKey);
    expect(codeOf(() => verifyJob(proto, keyring, { now: NOW }))).toBe("unknown_key_id");
  });

  it("fails with bad_signature when another key signed it", () => {
    expect(codeOf(() => verifyJob(signJob(job, other.privateKey), keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("fails with expired once expires_at has passed", () => {
    const signed = signJob(job, privateKey);
    expect(codeOf(() => verifyJob(signed, keyring, { now: new Date(job.expires_at) }))).toBe("expired");
    expect(codeOf(() => verifyJob(signed, keyring, { now: new Date("2026-10-04T12:59:59Z") }))).toBe("returned");
  });

  it("fails with missing_signature when there is none", () => {
    expect(codeOf(() => verifyJob({ job }, keyring, { now: NOW }))).toBe("missing_signature");
    expect(codeOf(() => verifyJob({ job, signature: "" }, keyring, { now: NOW }))).toBe("missing_signature");
    expect(codeOf(() => verifyJob({ job, signature: null }, keyring, { now: NOW }))).toBe("missing_signature");
  });

  it("only ever throws JobSignatureError, whatever it is given", () => {
    const signed = signJob(job, privateKey);
    const junk: unknown[] = [undefined, null, 1, "x", [], {}, { job: 1, signature: "x" }, { job: {}, signature: signed.signature }, { job, signature: 5 }, { job, signature: "short" }];
    for (const value of junk) expect(["malformed", "missing_signature"], JSON.stringify(value)).toContain(codeOf(() => verifyJob(value, keyring, { now: NOW })));
  });

  it("reports a keyring entry that is not a usable key as malformed, not as a crash", () => {
    const signed = signJob(job, privateKey);
    expect(codeOf(() => verifyJob(signed, { "job-key-1": { kty: "OKP", crv: "Ed25519", x: "not-a-key" } }, { now: NOW }))).toBe("malformed");
  });

  it("signs and verifies a job with a null spec and one that continues a session", () => {
    const review = { ...job, spec: null, role: "code-reviewer", task: { ...job.task, kind: "review" } } as Job;
    expect(verifyJob(signJob(review, privateKey), keyring, { now: NOW })).toEqual(review);
    const fix = { ...job, task: { ...job.task, kind: "fix" }, continues: { parent_run_id: "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5f", session_id: "sess_01-a.b", branch: "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1" } } as Job;
    expect(verifyJob(signJob(fix, privateKey), keyring, { now: NOW })).toEqual(fix);
  });

  it("refuses to sign a job whose prompt or card digest does not match its text", () => {
    expect(() => signJob({ ...job, task: { ...job.task, prompt_sha256: "d".repeat(64) } }, privateKey)).toThrow(/digest/);
    expect(() => signJob({ ...job, role_card: { ...job.role_card, sha256: "d".repeat(64) } }, privateKey)).toThrow(/digest/);
  });

  it("treats a signed job for a public repo as malformed", () => {
    const copy = JSON.parse(JSON.stringify(signJob(job, privateKey)));
    copy.job.repo.private = false;
    expect(codeOf(() => verifyJob(copy, keyring, { now: NOW }))).toBe("malformed");
  });

  it("refuses to sign a job that does not match the schema", () => {
    expect(() => signJob({ ...job, role: "browser-tester" } as unknown as Job, privateKey)).toThrow();
  });
});

describe("job.review and the signature (D#6 R4d-4a, C33)", () => {
  const golden = (name: string): string => readFileSync(new URL(`./golden/${name}`, import.meta.url), "utf8");

  it.each(["executor", "advise", "docs-writer"] as const)("G2: the %s job's canonical JSON and signature are byte-identical to the ones made before `review` existed, and carry no review key", (name) => {
    const signed = signJob(GOLDEN_JOBS[name], GOLDEN_KEY);
    expect(canonicalJson(signed.job)).toBe(golden(`job-${name}.canonical.json`));
    expect(signed.signature).toBe(golden(`job-${name}.signature.txt`));
    expect(canonicalJson(signed.job)).not.toContain('"review"');
    expect("review" in signed.job).toBe(false);
  });

  const reviewJob = (): Job => ({ ...job, role: "code-reviewer", task: { ...job.task, kind: "review" }, review: { head_sha: "a".repeat(40) } });

  it("G3: changing review.head_sha on a signed job makes verifyJob throw JobSignatureError", () => {
    const signed = signJob(reviewJob(), privateKey);
    expect(verifyJob(signed, keyring, { now: NOW }).review).toEqual({ head_sha: "a".repeat(40) });
    const tampered = { ...signed, job: { ...signed.job, review: { head_sha: "b".repeat(40) } } };
    expect(codeOf(() => verifyJob(tampered, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("G3: removing review from, or adding it to, a signed job also fails the signature", () => {
    const signed = signJob(reviewJob(), privateKey);
    const without: Record<string, unknown> = { ...signed.job };
    delete without.review;
    expect(codeOf(() => verifyJob({ ...signed, job: without }, keyring, { now: NOW }))).toBe("bad_signature");
    const plain = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...plain, job: { ...plain.job, review: { head_sha: "a".repeat(40) } } }, keyring, { now: NOW }))).toBe("bad_signature");
  });
});

describe("job.sandbox_allowances and the signature (D#6 R7a, C35)", () => {
  const golden = (name: string): string => readFileSync(new URL(`./golden/${name}`, import.meta.url), "utf8");
  const allowances = { entries: [{ kind: "domain" as const, value: "registry.npmjs.org", access: "connect" as const, reason: "pnpm install --frozen-lockfile fetches the locked packages" }], command_timeout_s: 900 };
  const withAllowances = (): Job => ({ ...GOLDEN_JOBS.executor, sandbox_allowances: allowances });

  it("the job with allowances has a pinned canonical JSON and signature", () => {
    const signed = signJob(withAllowances(), GOLDEN_KEY);
    expect(canonicalJson(signed.job)).toBe(golden("job-allowances.canonical.json"));
    expect(signed.signature).toBe(golden("job-allowances.signature.txt"));
  });

  it("the same job without the key is the executor golden: adding the field to the schema changed nothing for other jobs", () => {
    const signed = signJob(GOLDEN_JOBS.executor, GOLDEN_KEY);
    expect(canonicalJson(signed.job)).toBe(golden("job-executor.canonical.json"));
    expect(canonicalJson(signed.job)).not.toContain("sandbox_allowances");
  });

  it("changing, adding or removing an entry, or the timeout, on a signed job makes verifyJob throw bad_signature", () => {
    const signed = signJob(withAllowances(), privateKey);
    expect(verifyJob(signed, keyring, { now: NOW }).sandbox_allowances).toEqual(allowances);
    const entry = allowances.entries[0] as (typeof allowances.entries)[number];
    const variants: Array<Record<string, unknown>> = [
      { entries: [{ ...entry, value: "example.com" }], command_timeout_s: 900 },
      { entries: [entry, { ...entry, value: "example.com" }], command_timeout_s: 900 },
      { entries: [{ ...entry, access: "connect", reason: "another reason" }], command_timeout_s: 900 },
      { entries: [entry], command_timeout_s: 1800 },
    ];
    for (const sandbox_allowances of variants) expect(codeOf(() => verifyJob({ ...signed, job: { ...signed.job, sandbox_allowances } }, keyring, { now: NOW }))).toBe("bad_signature");
    const stripped = { ...signed, job: { ...signed.job } };
    delete stripped.job.sandbox_allowances;
    expect(codeOf(() => verifyJob(stripped, keyring, { now: NOW }))).toBe("bad_signature");
    const added = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...added, job: { ...added.job, sandbox_allowances: allowances } }, keyring, { now: NOW }))).toBe("bad_signature");
  });
});

describe("a job's approved check (D#6 R-CHK-1)", () => {
  const check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };

  it("is signed: it verifies as issued, and a changed command, shell flag or time cap, or one removed or added, is a bad signature", () => {
    const signed = signJob(sampleJob({ check }) as Job, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW }).check).toEqual(check);
    for (const changed of [{ ...check, argv: ["bash", "-c", "true"] }, { ...check, dev_shell: false }, { ...check, timeout_s: 60 }]) {
      expect(codeOf(() => verifyJob({ ...signed, job: { ...signed.job, check: changed } }, keyring, { now: NOW }))).toBe("bad_signature");
    }
    const stripped = { ...signed, job: { ...signed.job } };
    delete stripped.job.check;
    expect(codeOf(() => verifyJob(stripped, keyring, { now: NOW }))).toBe("bad_signature");
    const plain = signJob(job, privateKey);
    expect(codeOf(() => verifyJob({ ...plain, job: { ...plain.job, check } }, keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("a job without one has the bytes it always had: no check key at all", () => {
    expect(canonicalJson(signJob(job, privateKey).job)).not.toContain('"check"');
  });

  it("is refused by the parse of a runner that predates the key, which is why the cloud gates the job", () => {
    expect(JobSchema.omit({ check: true }).safeParse(sampleJob({ check })).success).toBe(false);
    expect(JobSchema.safeParse(sampleJob({ check: null })).success).toBe(false);
  });
});

describe("continues.base_sha and the signature (FIXROUND-BASE-SYNC R2-b)", () => {
  const parent = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5f";
  const item = { parent_run_id: parent, session_id: null, branch: "fx/issue-12", pr_number: 7 };
  const base = "a".repeat(40);
  const withBase = sampleJob({ continues: { ...item, base_sha: base } }) as Job;
  const without = sampleJob({ continues: item }) as Job;
  const reContinues = (signed: ReturnType<typeof signJob>, continues: Record<string, unknown> | null) => ({ ...signed, job: { ...signed.job, continues } });

  it("is signed: it verifies as issued, and a different base is a bad signature", () => {
    const signed = signJob(withBase, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW }).continues).toEqual({ ...item, base_sha: base });
    for (const other of ["b".repeat(40), "a".repeat(39) + "b"]) expect(codeOf(() => verifyJob(reContinues(signed, { ...item, base_sha: other }), keyring, { now: NOW })), other).toBe("bad_signature");
  });

  it("removing it after signing is a bad signature", () => {
    const signed = signJob(withBase, privateKey);
    expect(codeOf(() => verifyJob(reContinues(signed, item), keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("adding it after signing is a bad signature", () => {
    const signed = signJob(without, privateKey);
    expect(codeOf(() => verifyJob(reContinues(signed, { ...item, base_sha: base }), keyring, { now: NOW }))).toBe("bad_signature");
  });

  it("a continuation without one has the bytes it always had: no base_sha key at all", () => {
    expect(canonicalJson(signJob(without, privateKey).job)).not.toContain("base_sha");
    expect(canonicalJson(signJob(withBase, privateKey).job)).toContain(`"base_sha":"${base}"`);
  });

  it("on a run-branch continuation (R2-c0) it is signed the same way: verifies as issued, and any change or removal is a bad signature", () => {
    const run = { parent_run_id: parent, session_id: "s-1", branch: "fx/0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5f-g1" };
    const signed = signJob(sampleJob({ continues: { ...run, base_sha: base } }) as Job, privateKey);
    expect(verifyJob(signed, keyring, { now: NOW }).continues).toEqual({ ...run, base_sha: base });
    expect(codeOf(() => verifyJob(reContinues(signed, { ...run, base_sha: "b".repeat(40) }), keyring, { now: NOW }))).toBe("bad_signature");
    expect(codeOf(() => verifyJob(reContinues(signed, run), keyring, { now: NOW }))).toBe("bad_signature");
  });
});
