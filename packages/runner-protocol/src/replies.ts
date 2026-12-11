/**
 * What the cloud answers a runner on its signed routes (`/api/runner/*`; D#6 R2b-3, C21 section 1). This file is the whole
 * reply set: replies to session routes (approve, the runner list, the execution mode) are not protocol and live with their
 * handlers. Every schema is strict, like the messages, and none has a field that could carry a credential. The local runner
 * client is built against these.
 *
 *  - claim: 200 with a signed job and the lease generation the runner must send back on every write, or 200 `{ retry_after }`
 *    (60 seconds when nothing is waiting, 5 to 15 when work is queued but this runner cannot take it yet), or 429 `{ retry_after }`
 *    for a claim sooner than 4 seconds after the last one;
 *  - heartbeat: 200 `{ continue: true, lease_expires_at }`;
 *  - events: 200 `{ continue: true, accepted, duplicates, lease_expires_at }`, where `accepted` counts the events newly written
 *    and `duplicates` the ones the database dropped (an event already stored under that number);
 *  - every stop (heartbeat, events and done): 409 `{ continue: false, reason }`. `reason` is a closed set, derived from the
 *    run's state and never stored;
 *  - an events batch that starts at or below the last accepted number is not a stop: 409 `{ continue: true, error:
 *    "seq_not_increasing", last_accepted_seq }`, nothing in it written, and the runner drops what is at or below that number and
 *    sends the rest;
 *  - done: 200 `{ continue: false, outcome, failure_reason, pr_number }` (a repeat for the same run and generation replays
 *    what was stored), or 503 `{ retry_after }` when GitHub could not be asked and nothing was written. The route is built in a
 *    later PR; its replies are fixed here so the runner client has one set.
 */
import { z } from "zod";
import { DeployOrderClaimReply, DeployOrderReportReply } from "./deployOrder.js";
import { AppBackendDigest } from "./appBackendJobs.js";
import { MachineJobClaimReply, SetupProgressReply } from "./machineJobs.js";
import { SignedJobSchema } from "./job.js";
import { pairingDigest } from "./pairingDigest.js";
import { SignedMachineCommands } from "./machineCommands.js";
import { SignedSandboxCommands } from "./sandboxCommands.js";
import { WakeGrant } from "./wake.js";

/** A lease lasts 90 seconds from the claim and from each heartbeat or accepted event batch. */
export const RUNNER_LEASE_SECONDS = 90;
/**
 * The whole run may take at most this long from its start: 2 hours. This is the constant of the runner class (D#6 C14
 * section 4); the worker reads the figure through `runnerLimits`, which the runner plan's data replaces (C21 section 8).
 */
export const RUNNER_MAX_RUN_WALL_CLOCK_MS = 7_200_000;
/** A runner may claim at most once in this many seconds. */
export const CLAIM_MIN_INTERVAL_SECONDS = 4;
/** `retry_after` for a claim that found nothing queued. */
export const CLAIM_IDLE_RETRY_AFTER_SECONDS = 60;
/** `retry_after` (inclusive) for a claim that found work it could not take yet. */
export const CLAIM_QUEUED_RETRY_AFTER_SECONDS = { min: 5, max: 15 } as const;
/** `retry_after` of a `done` that could not reach GitHub. */
export const DONE_RETRY_AFTER_SECONDS = 15;

const safeInt = z.number().int().safe();
const retryAfter = (max: number) => safeInt.min(1).max(max);
/** An ISO 8601 timestamp in UTC (`...Z`). */
const utcTimestamp = z.string().datetime();

/**
 * D#6 RUNNER-WAKE R3a: the `wake` grant (wake.ts) rides on the 200 hello and claim replies, and only for a runner whose latest hello listed
 * `wake_v1`. It is optional, so a reply without it parses as before; the schemas stay strict, so the cloud never sends it to a runner that
 * did not ask (an older runner would refuse the reply). A cloud with no wake key configured sends none at all.
 */
const wake = WakeGrant.optional();

/** D#6 PUBLIC-MERGE PR2a: `merge_order` is only ever true: a merge order waits for this runner. Sent only to a runner whose latest hello listed `plane_merge_v1` (the same gating as `wake`). */
const mergeOrder = z.literal(true).optional();

/**
 * D#749 V2a: `deploy_order` is only ever true: a deploy order waits for this runner (deployOrder.ts). Sent only to a runner whose latest hello listed `deploy_order_v1`, the same gating as `merge_order`.
 * The runner then calls deploy-order-claim; the claim reply carries no order of its own.
 */
const deployOrder = z.literal(true).optional();

/**
 * D#845 ON-8a: `machine_job` is only ever true: a signed machine job waits for this runner (machineJobs.ts). Sent only to a runner whose latest hello listed the job kind's capability at protocol 22 or later,
 * and that is not held; the runner then calls machine-job/claim, and the claim reply carries no job of its own.
 */
const machineJob = z.literal(true).optional();

/** D#587 B-7b: signed sandbox commands for this runner (at most five), sent only to a runner whose latest hello listed `sandbox_commands_v1` at protocol 21 or later. Absent when there are none. */
const sandboxCommands = SignedSandboxCommands.optional();
/** D#845 MC-8a: signed machine commands (the Claude sign-in link) for this runner, at most five, sent only to a runner whose latest hello listed `machine_login_v1` at protocol 22 or later. Absent when there are none. */
const machineCommands = SignedMachineCommands.optional();

/**
 * D#845 ON-13c3: the lease of the engine session this runner holds (`repo_gh_id`, the operate epoch it was renewed under, and the UTC instant it ends). Sent only to a runner whose latest hello listed `engine_lease_v1` and only
 * when this cloud has the lease table, and only while a lease is held; absent otherwise. Unsigned on purpose: it can only extend a session a signed start already allowed, and a runner that hears none stops on its own.
 * While one is held the cloud answers an idle claim with a `retry_after` of at most `ENGINE_LEASE_RETRY_AFTER_MAX_SECONDS`, so the runner hears the next renewal well inside the lease.
 */
export const EngineLease = z.object({ repo_gh_id: safeInt.min(1), operate_epoch: safeInt.min(0), until: utcTimestamp }).strict();
export type EngineLease = z.infer<typeof EngineLease>;
export const ENGINE_LEASE_RETRY_AFTER_MAX_SECONDS = 300;
const engineLease = EngineLease.optional();

/**
 * Forge FA-11b: the digest of the app backends this runner is to run (appBackendJobs.ts). Sent on every claim and heartbeat reply, and only to a runner whose latest hello (protocol 22 or later) listed `app_backend_v1`: an older runner
 * parses these replies strictly, so for it the replies stay byte for byte what they were. A digest that differs from the one the runner last applied tells it to fetch the list and stop anything not on it, without waiting for a job slot.
 */
const appBackendDigest = AppBackendDigest.optional();

/** Nothing for this runner to do right now. */
export const ClaimIdleReply = z.object({ retry_after: retryAfter(3600), wake, merge_order: mergeOrder, deploy_order: deployOrder, machine_job: machineJob, sandbox_commands: sandboxCommands, machine_commands: machineCommands, engine_lease: engineLease, app_backend_digest: appBackendDigest }).strict();
export type ClaimIdleReply = z.infer<typeof ClaimIdleReply>;

/**
 * A run was handed out. `lease_generation` is at least 1: it counts claims, and the runner names the run's branch and every
 * later write with it. `run_id` repeats the signed job's own so a runner can key on it before it opens the job.
 */
export const ClaimedReply = z
  .object({ signed_job: SignedJobSchema, run_id: z.string().uuid(), lease_generation: safeInt.min(1), wake, merge_order: mergeOrder, deploy_order: deployOrder, machine_job: machineJob, sandbox_commands: sandboxCommands, machine_commands: machineCommands, engine_lease: engineLease, app_backend_digest: appBackendDigest })
  .strict()
  .refine((reply) => reply.signed_job.job.run_id === reply.run_id, { message: "run_id must be the signed job's run" });
export type ClaimedReply = z.infer<typeof ClaimedReply>;

export const ClaimReply = z.union([ClaimedReply, ClaimIdleReply]);
export type ClaimReply = z.infer<typeof ClaimReply>;

/**
 * What a cloud tells a runner it can do, beyond the protocol number (D#845). `watch_mode`: this cloud's ingest takes the slim status, the detail session and held holes (migration 1043). A protocol
 * number cannot say so: clouds at 23 and 24 exist that do not. The set is closed; the cloud lists a capability only when it is present, and sends the field only to a runner that declared the matching hello capability (`watch_mode` also needs `WATCH_MIN_PROTOCOL` or above) (an older runner parses the reply strictly).
 */
export const WATCH_MODE_CAPABILITY = "watch_mode" as const;
/** D#845 ON-6c: this cloud stores `facts.kvm` (migration 1047). Said only to a runner that declared `kvm_fact_v1`; the runner then sends `kvm` on its later hellos. */
export const KVM_FACT_CAPABILITY = "kvm_fact" as const;
/** D#845 ON-21b: this cloud stores `facts.preflight` (migration 1051). Said only to a runner that declared `preflight_v1`; the runner then sends the codes on its later hellos. */
export const PREFLIGHT_CAPABILITY = "preflight" as const;
/** D#587 FU-179: this cloud takes `sandboxes` on a heartbeat. Said only to a runner that declared `heartbeat_inventory_v1` at protocol 21 or later. */
export const HEARTBEAT_INVENTORY_CAPABILITY = "heartbeat_inventory" as const;
/** D#845 ON-13c3: this cloud keeps the engine session lease (migration 1092) and sends `engine_lease`. Said only to a runner that declared `engine_lease_v1` at protocol 22 or later. */
export const ENGINE_LEASE_CAPABILITY = "engine_lease" as const;
/** D#587 B-7c: this cloud stores `facts.platform` (migration 1122). Said only to a runner that declared `platform_fact_v1`; the runner then sends `platform` on its later hellos. */
export const PLATFORM_FACT_CAPABILITY = "platform_fact" as const;
export const HELLO_REPLY_CAPABILITIES = [WATCH_MODE_CAPABILITY, KVM_FACT_CAPABILITY, PREFLIGHT_CAPABILITY, HEARTBEAT_INVENTORY_CAPABILITY, ENGINE_LEASE_CAPABILITY, PLATFORM_FACT_CAPABILITY] as const;

/** 200 from hello: the protocol version this cloud speaks, the wake grant for a runner that asked for one, and the capabilities of this cloud. */
export const HelloReply = z.object({ protocol_version: safeInt.min(1), wake, capabilities: z.array(z.enum(HELLO_REPLY_CAPABILITIES)).max(HELLO_REPLY_CAPABILITIES.length).refine((list) => new Set(list).size === list.length, { message: "a capability appears once" }).optional() }).strict();
export type HelloReply = z.infer<typeof HelloReply>;

/** 429: a second claim inside `CLAIM_MIN_INTERVAL_SECONDS`. */
export const ClaimRateLimitedReply = z.object({ retry_after: retryAfter(CLAIM_MIN_INTERVAL_SECONDS) }).strict();
export type ClaimRateLimitedReply = z.infer<typeof ClaimRateLimitedReply>;

/**
 * D#599 HO-1 (additive under C8 section 6; the cloud deploys first): the one cloud-to-runner signal for moving a run to the other side.
 * It rides on the 200 heartbeat reply, never on a 409 `StopReason`, because the checkpoint turn needs a live lease. It reaches the
 * runner's daemon and never the agent session (D#597). `requested` is only ever `true`: absence means no request. `deadline` is the
 * moment after which the cloud takes the run's last pushed commit instead; a UTC instant of at most 30 characters. No free text.
 */
export const HANDOFF_DEADLINE_MAX_LENGTH = 30;
export const HandoffSignal = z.object({ requested: z.literal(true), deadline: utcTimestamp.max(HANDOFF_DEADLINE_MAX_LENGTH) }).strict();
export type HandoffSignal = z.infer<typeof HandoffSignal>;

/**
 * 200 from heartbeat: the lease now ends at `lease_expires_at`. `handoff` is optional: a cloud that has no request leaves it out, so a
 * reply from a cloud older than D#599 parses unchanged. The schema stays strict, so a runner built before `handoff` existed refuses a
 * reply that carries it; the cloud therefore sends it only to a run whose runner can read it (D#599 HO-2a).
 */
export const HeartbeatReply = z.object({ continue: z.literal(true), lease_expires_at: utcTimestamp, handoff: HandoffSignal.optional(), sandboxes_recorded: z.literal(true).optional(), engine_lease: engineLease, app_backend_digest: appBackendDigest }).strict();
export type HeartbeatReply = z.infer<typeof HeartbeatReply>;

/** 200 from events: `accepted` rows were newly written, `duplicates` were dropped by the database guard. */
export const EventsReply = z
  .object({ continue: z.literal(true), accepted: safeInt.min(0), duplicates: safeInt.min(0), lease_expires_at: utcTimestamp })
  .strict();
export type EventsReply = z.infer<typeof EventsReply>;

/** Why a runner no longer holds a run. Derived from the run's state and the clock; never stored. */
export const STOP_REASONS = ["stale_generation", "lease_expired", "run_terminal", "wall_clock_limit"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** 409 from heartbeat, events and done: the runner does not hold this run any more, so it stops and discards its work. */
export const StopReply = z.object({ continue: z.literal(false), reason: z.enum(STOP_REASONS) }).strict();
export type StopReply = z.infer<typeof StopReply>;

/** 409 from events: the batch starts at or below the last accepted number. The runner carries on after trimming it. */
export const SeqNotIncreasingReply = z
  .object({ continue: z.literal(true), error: z.literal("seq_not_increasing"), last_accepted_seq: safeInt.min(0) })
  .strict();
export type SeqNotIncreasingReply = z.infer<typeof SeqNotIncreasingReply>;

/** 200 from done: the cloud's own verdict on the run. A runner reports a hint; this is what the cloud decided. */
export const DoneReply = z
  .object({ continue: z.literal(false), outcome: z.enum(["succeeded", "failed"]), failure_reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).nullable(), pr_number: safeInt.min(1).nullable() })
  .strict();
export type DoneReply = z.infer<typeof DoneReply>;

/** 503 from done: GitHub could not be asked, nothing was written, and the runner keeps its lease alive and sends done again. */
export const DoneRetryReply = z.object({ retry_after: retryAfter(3600) }).strict();
export type DoneRetryReply = z.infer<typeof DoneRetryReply>;

/**
 * 200 from git-ticket (D#6 R5a-2b, C27 section 1.2): a compact JWS the cloud signed for this one run, valid for 5 minutes, and the
 * origin of the GitHub proxy it is good for. The cloud issues it and it names one run, so it is not a credential channel from the
 * runner (G1 bars those); the field is called `ticket` for that reason. The runner trusts `proxy_origin` only if its own pinned table lists it.
 */
export const GIT_TICKET_LIFETIME_SECONDS = 300;
export const GitTicketReply = z
  .object({
    ticket: z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
    expires_at: utcTimestamp,
    proxy_origin: z.string().max(256).regex(/^https:\/\/[^\s/?#@]+$/),
  })
  .strict();
export type GitTicketReply = z.infer<typeof GitTicketReply>;

const CODE_REPO = z
  .string()
  .max(140)
  .regex(/^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/)
  .refine((v) => ![".", ".."].includes(v.split("/")[1]!), "code_repo is not a repository name");

/**
 * The public pull request text (D#598 P1f-2b), built by the cloud from its own rows (the core `planePushText` module). One plain line of at most 100
 * characters for the title and a short fixed body: nothing here is chosen by an agent.
 */
const PlanePushText = z
  .object({
    title: z.string().min(1).max(100).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/),
    body: z.string().min(1).max(2000).regex(/^[^\u0000]+$/),
  })
  .strict();

/** The platform's own commit identity (D#598 P1f-2b), from the cloud's settings. The patterns are the ones the run-end route applies. */
const PlanePushIdentity = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9 ._-]{1,100}$/),
    email: z.string().regex(/^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,100}$/),
  })
  .strict();

/**
 * 200 from plane-push-token (D#598 P1f-2): the ONE restricted token this run's hook may push to the paired public repo with, minted for this
 * request alone and never stored by the cloud. The repo, the branch and the base are the cloud's own rows. The `token` field is the one
 * credential a cloud reply carries; the G1 walk allows it here and a test keeps any runner-to-cloud message from having one.
 */
export const PlanePushTokenReply = z
  .object({
    token: z.string().min(20).max(512).regex(/^[A-Za-z0-9_.-]+$/),
    expires_at: utcTimestamp,
    code_repo: CODE_REPO,
    branch: z.string().max(80).regex(/^fx\/p-[0-9a-f-]{36}$/),
    base: z.literal("main"),
    pr: PlanePushText,
    identity: PlanePushIdentity,
    /** FIXROUND-REPUBLISH (R2-c1): present only for a fix round of an item whose public pull request is open: the branch head the platform last pushed (the stamp). The push replaces exactly that head or nothing. */
    replaces_head: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  })
  .strict();
export type PlanePushTokenReply = z.infer<typeof PlanePushTokenReply>;

/**
 * 200 from plane-push-pairing (D#598 P1f-2b): the repository's pairing as it is now, answered only while its digest still equals the one stamped
 * when the build started. The reply is checked on parse: the digest is recomputed from the other fields and a reply that disagrees with its own
 * `pairing_digest` is refused. That catches truncation, a reordered list and a hosted bug; it is not authentication (the reply is trusted
 * because it came over TLS from the cloud origin the runner is registered with).
 */
const pairingPath = z
  .string()
  .regex(/^[A-Za-z0-9._/*?{},@+=~-]{1,200}$/)
  .refine((p) => !p.startsWith("/") && !p.includes("//") && !/(^|\/)\.\.(\/|$)/.test(p), "not a relative path inside the repository");
const rulesPath = pairingPath.refine((p) => !/[*?{},]/.test(p), "a rule file is one plain path");
export const MAX_PLANE_PUSH_GLOBS = 100;

export const PlanePushPairingReply = z
  .object({
    code_repo: CODE_REPO,
    overlay_globs: z.array(pairingPath).min(1).max(MAX_PLANE_PUSH_GLOBS).refine((g) => new Set(g).size === g.length, "a glob is listed twice"),
    identifier_rules_path: rulesPath.nullable(),
    plan_data_rules_path: rulesPath.nullable(),
    pairing_digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
  .refine(
    (r) => pairingDigest({ codeRepo: r.code_repo, overlayGlobs: r.overlay_globs, identifierRulesPath: r.identifier_rules_path, planDataRulesPath: r.plan_data_rules_path }) === r.pairing_digest,
    { message: "the pairing does not match its digest" },
  );
export type PlanePushPairingReply = z.infer<typeof PlanePushPairingReply>;

/** 200 from plane-push-report: the report was understood. What the cloud recorded is read from the item, never from this reply. */
export const PlanePushReportReply = z.object({ recorded: z.literal(true) }).strict();
export type PlanePushReportReply = z.infer<typeof PlanePushReportReply>;

/**
 * D#601 MEM-6: 200 from memory-proposals. Counts only: how many proposals were stored as pending entries and how many the cloud's checks refused (the same checks any proposal meets).
 * `already_ingested` means the run's proposals were taken in before; nothing was written now. No reason text, so nothing from the cloud reaches the person's screen but the runner's own sentences.
 */
export const MemoryProposalsReply = z.object({ status: z.enum(["ingested", "already_ingested"]), stored: z.number().int().min(0).max(3), refused: z.number().int().min(0).max(3) }).strict();
export type MemoryProposalsReply = z.infer<typeof MemoryProposalsReply>;

/**
 * D#601 memory sync: 200 from POST memory-sync. One entry per file, in the order sent: the name the runner chose and what the cloud did, as a fixed word; `stored` also names the new card's id. Never a byte of any
 * file's text. `already_known` counts `duplicate` and `previously_rejected` (not errors: the runner stops re-sending that sha); `refused` counts the rest, `pending_full` included (twenty cards already wait for
 * review, so the runner stops sending until the queue drains).
 */
export const MEMORY_SYNC_RESULTS = ["stored", "duplicate", "previously_rejected", "secret_detected", "pending_full", "invalid_message", "invalid_proposal", "scope_unresolved"] as const;
export const MemorySyncReply = z
  .object({
    stored: z.number().int().min(0).max(20),
    already_known: z.number().int().min(0).max(20),
    refused: z.number().int().min(0).max(20),
    files: z.array(z.object({ name: z.string().max(132), result: z.enum(MEMORY_SYNC_RESULTS), id: z.string().uuid().optional() }).strict()).max(20),
  })
  .strict();
export type MemorySyncReply = z.infer<typeof MemorySyncReply>;
/**
 * D#601 memory sync: 200 from GET memory-sync. The approved repository-scope memories of the project placed on this runner (the repository's cap is 200), and the ids of that repository's memories that are no longer
 * approved (retired, deleted or replaced by a newer version; the 400 most recently changed), so the runner can remove the files it wrote for them. A purged id is in neither list, and its file is left alone.
 * A runner with no placed project, or whose repository the cloud cannot name, gets two empty lists.
 */
export const MemorySyncDownReply = z
  .object({
    memories: z.array(z.object({ id: z.string().uuid(), version: z.number().int().min(1), kind: z.enum(["convention", "command", "fact", "gotcha", "preference", "decision"]), body: z.string().min(1).max(1024), why: z.string().max(256).nullable(), content_sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).max(200),
    not_approved: z.array(z.string().uuid()).max(400),
  })
  .strict();
export type MemorySyncDownReply = z.infer<typeof MemorySyncDownReply>;

/**
 * D#473 FA-10b2: 200 from app-publish. The ids of the app and of the new PENDING version, the version hash the owner will see, and whether this publish made the app. `marketplace_submitted` is always false here: a request to submit is
 * accepted when the marketplace is on and recorded nowhere (FA-17 owns submission). Nothing in it approves or installs anything.
 */
export const AppPublishReply = z
  .object({ status: z.literal("pending"), app_id: z.string().uuid(), version_id: z.string().uuid(), version_hash: z.string().regex(/^[0-9a-f]{64}$/), created: z.boolean(), marketplace_submitted: z.literal(false), pending_url: z.string().url().max(600) })
  .strict();
export type AppPublishReply = z.infer<typeof AppPublishReply>;

/** D#6 PUBLIC-MERGE PR2a: an order lasts at most this long from its placement; a runner holds a claim for at most the lease. */
export const PLANE_MERGE_ORDER_DEADLINE_MINUTES = 60;
export const PLANE_MERGE_LEASE_SECONDS = 600;
export const PLANE_MERGE_MAX_ATTEMPTS = 3;

const gitSha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
const mergeReason = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/** A short-lived credential the cloud minted for the code repository alone; its kind is the cloud's business, the runner only presents it. */
const MergeCredential = z.object({ token: z.string().min(20).max(512).regex(/^[A-Za-z0-9_.-]+$/), expires_at: utcTimestamp }).strict();

/**
 * D#483 S5-j2c1: the repository's ordered-resource configuration as the cloud's `readOrderedConfig` accepted it (an entry that failed validation is already dropped), and nothing else of the repository's settings.
 * At most five resources; the runner checks them again with the same compiler. `configured` false means the default (the detected migrations directory) applies.
 */
export const PlaneMergeOrderedConfig = z
  .object({
    configured: z.boolean(),
    resources: z
      .array(
        z
          .object({
            name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/),
            path_pattern: z.string().min(1).max(200),
            key_pattern: z.string().min(1).max(120),
            key_kind: z.enum(["integer", "text"]),
          })
          .strict(),
      )
      .max(5),
  })
  .strict();
export type PlaneMergeOrderedConfig = z.infer<typeof PlaneMergeOrderedConfig>;

/**
 * 200 from plane-merge-claim: an order and the bound facts, all from the cloud's rows, with the READ credential (the code repository, contents read,
 * at most one per order and lease generation). Or `{ retry_after }` when nothing is waiting for this runner.
 */
export const PlaneMergeClaimedReply = z
  .object({
    order_id: z.string().uuid(),
    lease_generation: safeInt.min(1),
    code_repo: CODE_REPO,
    pr_number: safeInt.min(1).max(2_147_483_647),
    public_branch: z.string().max(80).regex(/^fx\/p-[0-9a-f-]{36}$/),
    expected_public_head: gitSha,
    reviewed_head: gitSha,
    private_repo: z.object({ id: z.string().uuid(), owner: z.string().regex(/^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/), name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/) }).strict(),
    overlay_globs: z.array(pairingPath).min(1).max(MAX_PLANE_PUSH_GLOBS),
    pairing_digest: z.string().regex(/^[0-9a-f]{64}$/),
    read: MergeCredential,
    /** D#483 S5-j2c1: only to a runner whose latest hello listed `ordered_facts_v1` (an older runner's strict parse never sees the key). */
    ordered_config: PlaneMergeOrderedConfig.optional(),
  })
  .strict();
export const PlaneMergeClaimReply = z.union([PlaneMergeClaimedReply, z.object({ retry_after: retryAfter(3600) }).strict()]);
export type PlaneMergeClaimReply = z.infer<typeof PlaneMergeClaimReply>;

/**
 * 200 from plane-merge-verify, after the cloud ran the whole gate again from fresh reads: go with the ONE write credential of this order (never
 * issued twice) and the sha the merge must name, or no go with closed reason codes, or no go because a head moved (the workflow re-reviews).
 */
export const PlaneMergeVerifyReply = z.union([
  // D#694 B7-1: `merge_mode` (the code repository's queue mode as the cloud read it) goes only to a runner that listed `plane_merge_queue_v1`; absent reads as `direct` (a cloud from before it).
  MergeCredential.extend({ go: z.literal(true), sha: gitSha, merge_mode: z.enum(["queue", "direct"]).optional() }).strict(),
  z.object({ go: z.literal(false), reasons: z.array(mergeReason).min(1).max(40) }).strict(),
  z.object({ go: z.literal(false), head_moved: z.literal(true) }).strict(),
]);
export type PlaneMergeVerifyReply = z.infer<typeof PlaneMergeVerifyReply>;

/** 200 from plane-merge-report: understood. What the cloud recorded is read from the item. */
export const PlaneMergeReportReply = z.object({ recorded: z.literal(true) }).strict();
/** 503 from plane-merge-report: GitHub could not be asked, nothing was recorded, send the report again. */
export const PlaneMergeRetryReply = z.object({ retry_after: retryAfter(3600) }).strict();

/** The complete set of runner-route replies. A test pins these keys. */
export const RUNNER_REPLIES = {
  hello: HelloReply,
  claim: ClaimReply,
  claim_rate_limited: ClaimRateLimitedReply,
  heartbeat: HeartbeatReply,
  git_ticket: GitTicketReply,
  plane_push_token: PlanePushTokenReply,
  plane_push_pairing: PlanePushPairingReply,
  plane_push_report: PlanePushReportReply,
  memory_proposals: MemoryProposalsReply,
  memory_sync: MemorySyncReply,
  memory_sync_down: MemorySyncDownReply,
  app_publish: AppPublishReply,
  plane_merge_claim: PlaneMergeClaimReply,
  plane_merge_verify: PlaneMergeVerifyReply,
  plane_merge_report: PlaneMergeReportReply,
  plane_merge_retry: PlaneMergeRetryReply,
  machine_job_claim: MachineJobClaimReply,
  setup_progress: SetupProgressReply,
  deploy_order_claim: DeployOrderClaimReply,
  deploy_order_report: DeployOrderReportReply,
  events: EventsReply,
  stop: StopReply,
  seq_not_increasing: SeqNotIncreasingReply,
  done: DoneReply,
  done_retry: DoneRetryReply,
} as const;
