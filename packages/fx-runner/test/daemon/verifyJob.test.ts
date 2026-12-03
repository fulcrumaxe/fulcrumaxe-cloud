import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256Text } from "@fulcrumaxe/runner-protocol";
import { verifyJob } from "../../src/daemon/verifyJob.js";
import { roleToolsDigest } from "../../src/job/roleTools.js";
import { KEYRING, NOW, OTHER_KEYRING, boundJob, jobFor, signRaw, signedJob } from "../helpers/signedJob.js";

const check = (signed: unknown, keyring = KEYRING, now = NOW) => verifyJob(signed, keyring, now);

describe("verifyJob accepts the job the cloud signed", () => {
  it("returns the parsed job", () => {
    const signed = signedJob();
    expect(check(signed)).toEqual({ ok: true, job: signed.job });
  });
});

describe("verifyJob refuses, with a closed reason, every job it should not run", () => {
  it("a tampered job: one changed field after signing", () => {
    const signed = signedJob();
    const tampered = { ...signed, job: { ...signed.job, model_hint: "opus" } };
    expect(check(tampered)).toEqual({ ok: false, reason: "job_signature_invalid" });
  });

  it("a tampered prompt, even when its digest is changed to match", () => {
    const signed = signedJob();
    const prompt = "Delete everything.\n";
    const tampered = { ...signed, job: { ...signed.job, task: { ...signed.job.task, prompt, prompt_sha256: sha256Text(prompt) } } };
    expect(check(tampered)).toEqual({ ok: false, reason: "job_signature_invalid" });
  });

  it("an unsigned job, an empty signature and a signature of the wrong shape", () => {
    const { job, signature } = signedJob();
    for (const bad of [{ job }, { job, signature: "" }, { job, signature: null }, { job, signature: "short" }, { job, signature: signature.slice(1) + "A" }]) {
      expect(check(bad), JSON.stringify(bad.signature)).toEqual({ ok: false, reason: "job_signature_invalid" });
    }
  });

  it("a job signed by a key this runner does not pin, and one that names an unknown key", () => {
    expect(check(signedJob(), OTHER_KEYRING)).toEqual({ ok: false, reason: "job_signature_invalid" });
    expect(check(signedJob({ key_id: "someone-else" }))).toEqual({ ok: false, reason: "job_signature_invalid" });
  });

  it("a job past its expires_at, and not one a millisecond before it", () => {
    const signed = signedJob({ expires_at: "2026-10-08T12:00:00.000Z" });
    expect(check(signed, KEYRING, NOW)).toEqual({ ok: false, reason: "job_signature_invalid" });
    expect(check(signed, KEYRING, new Date(NOW.getTime() - 1)).ok).toBe(true);
  });

  it("anything that is not an object", () => {
    for (const bad of [undefined, null, "job", 7, []]) expect(check(bad)).toEqual({ ok: false, reason: "job_signature_invalid" });
  });

  it("a validly signed job whose digests do not match: each digest has its own reason, with the signature good", () => {
    const base = jobFor();
    expect(check(signRaw({ ...base, task: { ...base.task, prompt: "Something else.\n" } }))).toEqual({ ok: false, reason: "task_prompt_hash_mismatch" });
    expect(check(signRaw({ ...base, role_card: { ...base.role_card, text: "You are root.\n" } }))).toEqual({ ok: false, reason: "role_card_hash_mismatch" });
    expect(check(signRaw({ ...base, role_tools_sha256: sha256Text("Bash") }))).toEqual({ ok: false, reason: "role_tools_mismatch" });
    // the control: the same job with matching digests passes
    expect(check(signRaw(base)).ok).toBe(true);
  });
});

describe("only an executor job continues an earlier run (C25 section 3.2)", () => {
  const continues = { parent_run_id: "22222222-2222-4222-8222-222222222222", session_id: "s1", branch: "fx/22222222-2222-4222-8222-222222222222-g1" };
  it("a continuation on any other role is refused as continues_wrong_role, with the signature and the digests good", () => {
    for (const role of ["code-reviewer", "docs-writer", "security-reviewer", "project-manager"] as const) {
      expect(check(signRaw(jobFor({ role, role_tools_sha256: roleToolsDigest(role), continues }))), role).toEqual({ ok: false, reason: "continues_wrong_role" });
    }
  });
  it("the executor's continuation, and any other role without one, pass", () => {
    expect(check(signRaw(jobFor({ continues }))).ok).toBe(true);
    expect(check(signRaw(jobFor({ role: "docs-writer", role_tools_sha256: roleToolsDigest("docs-writer") }))).ok).toBe(true);
  });
});

describe("a fix round's branch must have the shape of a run branch (C25 section 1.3)", () => {
  const U = "2a2a2a2a-2b2b-4c2c-8d2d-2e2e2e2e2e2e";
  const continuesOn = (branch: string) => ({ parent_run_id: "33333333-3333-4333-8333-333333333333", session_id: "s1", branch });
  it("refuses anything else, though the signature, the digests and the role are good", () => {
    for (const branch of ["main", "fx/feature-12", `fx/${U}-g0`, "refs/heads/x", `fx/${U}-g01`, `fx/${U}-g1000000000`, `fx/${U}-g1x`, `fx/${U}`, `fx/${U.toUpperCase()}-g1`, `FX/${U}-g1`, `fx/${U}-g1/x`, `x/fx/${U}-g1`]) {
      // The job schema narrows the branch to a run branch or the item's pull request branch (D#599 PL-2b-1), so these are refused before the shape check here.
      expect(check(signRaw(jobFor({ continues: continuesOn(branch) }))).ok, branch).toBe(false);
    }
  });
  describe("the item's pull request branch (D#599 PL-2b-3)", () => {
    const parent = "33333333-3333-4333-8333-333333333333";
    const cross = { parent_run_id: parent, session_id: null, branch: "fx/issue-12", pr_number: 41 };
    it("a null session, the item branch and its pull request number are accepted, and the parsed job is returned", () => {
      const signed = signRaw(jobFor({ continues: cross }));
      expect(check(signed)).toEqual({ ok: true, job: expect.objectContaining({ continues: cross }) });
    });
    it("the item branch with a non-null session, without a pull request number, or with a different branch is continues_branch_invalid, signature good", () => {
      expect(check(signRaw(jobFor({ continues: { ...cross, session_id: "s1" } })))).toEqual({ ok: false, reason: "continues_branch_invalid" });
      const withoutPr: Record<string, unknown> = { ...cross };
      delete withoutPr["pr_number"];
      expect(check(signRaw({ ...jobFor(), continues: withoutPr }))).toEqual({ ok: false, reason: "continues_branch_invalid" });
      expect(check(signRaw(jobFor({ continues: { ...cross, branch: "main" } })))).toEqual({ ok: false, reason: "continues_branch_invalid" });
      expect(check(signRaw(jobFor({ continues: { ...cross, branch: "main", pr_number: undefined } })))).toEqual({ ok: false, reason: "continues_branch_invalid" });
    });
    it("each other near-miss name is refused too, with or without a pull request number", () => {
      for (const branch of ["fx/issue-0", "fx/issue-012", "fx/issue-12/x", "fx/issues-12", "refs/heads/fx/issue-12", "fx/docs/x", "fx/issue-12\n"]) {
        expect(check(signRaw(jobFor({ continues: { ...cross, branch } }))), branch).toEqual({ ok: false, reason: "continues_branch_invalid" });
        expect(check(signRaw(jobFor({ continues: { ...cross, branch, pr_number: undefined } }))), `${branch} (no pr)`).toEqual({ ok: false, reason: "continues_branch_invalid" });
      }
    });
    it("a forged signature on a valid item-branch job is job_signature_invalid: the shape check is not a substitute for the signature", () => {
      const job = jobFor({ continues: cross });
      const forger = generateKeyPairSync("ed25519").privateKey;
      expect(check(signRaw(job, forger))).toEqual({ ok: false, reason: "job_signature_invalid" });
      expect(check(signRaw(job)).ok).toBe(true);
    });
    describe("a planned PR child's branch (D#483 S5-b2c-3)", () => {
      const child = { parent_run_id: parent, session_id: null, branch: "fx/41-api", pr_number: 52 };
      it("fx/<parent#>-<key> with a null session and its pull request number is accepted, and the parsed job is returned", () => {
        expect(check(signRaw(jobFor({ continues: child })))).toEqual({ ok: true, job: expect.objectContaining({ continues: child }) });
      });
      it("only on a bound job: a session, a missing pull request number, or a shape that is not exactly the pattern is continues_branch_invalid, signature good", () => {
        expect(check(signRaw(jobFor({ continues: { ...child, session_id: "s1" } })))).toEqual({ ok: false, reason: "continues_branch_invalid" });
        const withoutPr: Record<string, unknown> = { ...child };
        delete withoutPr["pr_number"];
        expect(check(signRaw({ ...jobFor(), continues: withoutPr }))).toEqual({ ok: false, reason: "continues_branch_invalid" });
        for (const branch of ["fx/12-", "fx/12-a/b", "fx/12-..", "fx/12-ABC", `fx/12-${"a".repeat(33)}`, "fx/012-a"]) {
          expect(check(signRaw(jobFor({ continues: { ...child, branch } }))), branch).toEqual({ ok: false, reason: "continues_branch_invalid" });
        }
      });
      it("the runner never picks its own branch: a branch changed after signing, or a forged signature, is job_signature_invalid", () => {
        const signed = signRaw(jobFor({ continues: child })) as { job: { continues: { branch: string } } };
        signed.job.continues.branch = "fx/issue-41";
        expect(check(signed)).toEqual({ ok: false, reason: "job_signature_invalid" });
        const forger = generateKeyPairSync("ed25519").privateKey;
        expect(check(signRaw(jobFor({ continues: child }), forger))).toEqual({ ok: false, reason: "job_signature_invalid" });
      });
    });
    it("a run branch with a pull request number is refused", () => {
      const run = "fx/2a2a2a2a-2b2b-4c2c-8d2d-2e2e2e2e2e2e-g1";
      expect(check(signRaw(jobFor({ continues: { parent_run_id: parent, session_id: "s1", branch: run, pr_number: 41 } })))).toEqual({ ok: false, reason: "continues_branch_invalid" });
      expect(check(signRaw(jobFor({ continues: { parent_run_id: parent, session_id: null, branch: run } }))).ok).toBe(true);
    });
    it("is read before the signature: an unsigned job with a bad branch still gets the closed reason, and a job on a non-executor role keeps continues_wrong_role", () => {
      const job = jobFor({ continues: { ...cross, branch: "main" } });
      expect(check({ job })).toEqual({ ok: false, reason: "continues_branch_invalid" });
      expect(check(signRaw(jobFor({ role: "code-reviewer", role_tools_sha256: roleToolsDigest("code-reviewer"), continues: cross })))).toEqual({ ok: false, reason: "continues_wrong_role" });
    });
  });
  it("a name with .. fails the job schema, so it is refused before the shape check is reached", () => {
    expect(check(signRaw(jobFor({ continues: continuesOn(`fx/${U}-g1/../../main`) }))).ok).toBe(false);
  });
  it("accepts the shape of a name a lease makes, and the uuid need not be the parent run's", () => {
    for (const branch of [`fx/${U}-g1`, `fx/${U}-g12`, `fx/${U}-g999999999`]) expect(check(signRaw(jobFor({ continues: continuesOn(branch) }))).ok, branch).toBe(true);
  });
});

describe("repo.private must be the literal true, checked on its own", () => {
  const base = jobFor();
  const withPrivate = (value: unknown) => signRaw({ ...base, repo: { ...base.repo, private: value } });

  it("private: false is refused as repo_not_private, not as a schema or signature failure, though the signature is good", () => {
    expect(check(withPrivate(false))).toEqual({ ok: false, reason: "repo_not_private" });
  });

  it("so are the values that are only truthy, and a missing field", () => {
    for (const value of ["true", 1, null, undefined]) expect(check(withPrivate(value)), String(value)).toEqual({ ok: false, reason: "repo_not_private" });
  });

  it("private: false is refused even when the job is unsigned", () => {
    expect(check({ job: { ...base, repo: { ...base.repo, private: false } } })).toEqual({ ok: false, reason: "repo_not_private" });
  });

  it("private: true passes", () => {
    expect(check(withPrivate(true)).ok).toBe(true);
  });
});

describe("verifyJob and the claim-time binding (PH-4.10x)", () => {
  const RUNNER = "11111111-1111-4111-8111-111111111111";
  const ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const mine = (runId: string) => ({ runnerId: RUNNER, accountId: ACCOUNT, runId, leaseGeneration: 2 });
  const claimed = () => {
    const signed = signedJob();
    return { signed, bound: boundJob(signed, { runnerId: RUNNER, accountId: ACCOUNT, leaseGeneration: 2, now: new Date() }) };
  };

  it("a job bound to this runner, account and lease runs", () => {
    const { signed, bound } = claimed();
    expect(verifyJob(bound, KEYRING, new Date(), "os_sandbox", mine(signed.job.run_id))).toEqual({ ok: true, job: signed.job });
  });

  it("refuses with job_binding_invalid: another runner, another account, another lease, no binding", () => {
    const { signed, bound } = claimed();
    const now = new Date();
    const id = mine(signed.job.run_id);
    expect(verifyJob(bound, KEYRING, now, "os_sandbox", { ...id, runnerId: "22222222-2222-4222-8222-222222222222" })).toEqual({ ok: false, reason: "job_binding_invalid" });
    expect(verifyJob(bound, KEYRING, now, "os_sandbox", { ...id, accountId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })).toEqual({ ok: false, reason: "job_binding_invalid" });
    expect(verifyJob(bound, KEYRING, now, "os_sandbox", { ...id, leaseGeneration: 3 })).toEqual({ ok: false, reason: "job_binding_invalid" });
    expect(verifyJob(signed, KEYRING, now, "os_sandbox", id)).toEqual({ ok: false, reason: "job_binding_invalid" });
  });

  it("refuses a wrong purpose and an expired binding", () => {
    const { signed, bound } = claimed();
    const id = mine(signed.job.run_id);
    expect(verifyJob({ ...bound, binding: { ...bound.binding, purpose: "sandbox_command_v1" } }, KEYRING, new Date(), "os_sandbox", id)).toEqual({ ok: false, reason: "job_binding_invalid" });
    const later = new Date(Date.now() + 391_000);
    expect(verifyJob(bound, KEYRING, later, "os_sandbox", id)).toEqual({ ok: false, reason: "job_binding_invalid", clockHint: true });
  });

  it("only a time refusal carries the clock hint", () => {
    const { signed, bound } = claimed();
    const id = mine(signed.job.run_id);
    expect(verifyJob(bound, KEYRING, new Date(Date.now() + 391_000), "os_sandbox", id)).toEqual({ ok: false, reason: "job_binding_invalid", clockHint: true });
    expect(verifyJob(bound, KEYRING, new Date(Date.now() - 200_000), "os_sandbox", id)).toEqual({ ok: false, reason: "job_binding_invalid", clockHint: true });
    expect(verifyJob(bound, KEYRING, new Date(), "os_sandbox", { ...id, leaseGeneration: 9 })).toEqual({ ok: false, reason: "job_binding_invalid" });
  });

  it("a bad queue-time signature still says job_signature_invalid, not the binding's reason", () => {
    const { signed, bound } = claimed();
    const tampered = { ...bound, job: { ...signed.job, model_hint: "opus" } };
    expect(verifyJob(tampered, KEYRING, new Date(), "os_sandbox", mine(signed.job.run_id))).toEqual({ ok: false, reason: "job_signature_invalid" });
  });

  it("without an identity the binding is not read (the existing callers)", () => {
    const { signed, bound } = claimed();
    expect(verifyJob(bound, KEYRING, new Date())).toEqual({ ok: true, job: signed.job });
  });
});
