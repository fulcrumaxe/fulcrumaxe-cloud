import type { PoolClient } from 'pg';
import { ForbiddenError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import type { RunActionCtx } from '../runActions/request.js';
import { emitDomainEvent } from '../domain-events/emit.js';
import { planGateOf, readEngineCoverage, type EngineCoverage, type PlanGate } from './engineCoverage.js';
import { MACHINE_ONBOARDING_MIN_PROTOCOL, SURVEY_FAILURE_CODES, SURVEY_FAILURE_REASONS, preflightView, type SurveyFailureReason } from '@fulcrumaxe/runner-protocol';

/**
 * D#845 ON-5: the engine track of onboarding. The seven steps are DERIVED from current rows on every read, so a step reopens when what it stands for goes away.
 * The only thing stored is a failure (`project_setups.failure_code` and `failure_at`), and it is shown only while its own step's source is still false, so it
 * clears by itself when that source turns true. The person's track choice is the one stamp that is the person's own decision (`onboarding_tracks`).
 */

export const ENGINE_STEPS = ['machine', 'claude', 'github_app', 'project', 'plan', 'install', 'live'] as const;
export type EngineStepKey = (typeof ENGINE_STEPS)[number];
export const TRACKS = ['engine', 'pipeline'] as const;
export type Track = (typeof TRACKS)[number];

/** `done`: the source is true. `failed`: a stored failure for this step while the source is false. `active`: the first step not done. `pending`: the rest. */
export type EngineStepState = 'done' | 'active' | 'pending' | 'failed';
export interface EngineStep {
  step: EngineStepKey;
  state: EngineStepState;
  completed_at: string | null;
  /** The machine step's isolation tier; null on every other step, and on a machine that has not reported one. */
  tier: 'microvm' | 'standard' | null;
  /** D#845 ON-6c, machine step only: what the machine's latest hello said about a usable KVM device. Left out when it did not say (a runner built before it): unknown, never a guess. */
  kvm?: 'present' | 'absent';
  /** D#845 ON-6c, machine step only: true when the machine has KVM but its engine is not microvm (so it could run microVMs and the helper is not set up). Left out otherwise. */
  helper_missing?: true;
  /** D#845 ON-22, project step only: why the Engine plan does not cover one more engine (`plan_required`, `engine_quantity`, `plan_ended`, `unavailable`). Left out when it does, and when the caller did not say whether the plan is offered. Derived on every read. */
  plan_gate?: PlanGate;
  /** D#845 ON-22, project step only: the engines the plan pays for and the engines live now, when the plan has a quantity (the "Add an engine" prompt needs it). Counts only. */
  engines?: { quantity: number; live: number };
  /** D#845 ON-21b, machine step only: the preflight codes the machine's latest hello reported that are not ok, each with its one fixed line, only members of the closed set. Left out when the machine did not say; an empty list says every check passed. */
  preflight?: Array<{ code: string; fix: string }>;
  /** D#845 ON-20b, install step only: the account's active setup that has an install pull request, with that pull request's number and state. Left out when no setup has one. Derived on every read. */
  setup_id?: string;
  pr_number?: number;
  pr_state?: InstallPrState;
  /** Bug 7, install step only: true when the person kept the engine already in the repository (no install, no pull request). The step then reads "Kept the existing engine" and says the approved plan was not written. Derived from the setup on every read. */
  adopted?: true;
  /** D#845 ON-17a2s, machine step only: the free memory the machine last reported, in GB to one decimal, for the "has N GB free" line. Left out when the machine never reported its load (or reports an older protocol): unknown, never a guess. A claim by a semi-trusted machine, for display only. */
  mem_free_gb?: number;
  /** The stored failure for this step; null unless `state` is `failed`. `reason` is on a `bundle_refused` failure only: one of `BUNDLE_REFUSED_REASONS`. */
  failure: { code: string; at: string; reason?: FailureReason; path?: string } | null;
}

/** D#845 ON-17a2s: the closed reasons a refused install bundle carries (the runner's `BUNDLE_REASONS` in fx-runner setupPolicy.ts; a test keeps the two lists equal). */
export const BUNDLE_REFUSED_REASONS = ['size', 'symlink', 'path', 'workflow'] as const;
export type BundleRefusedReason = (typeof BUNDLE_REFUSED_REASONS)[number];

/**
 * D#587 (12-08 live install): the closed reasons the runner records beside the install codes it names, so the install step can say what stopped and not only that it did. `vm_boot_failed` with
 * `apparmor_userns_restricted` is the stable, machine-readable cause a later consent flow keys off; `missing_venv` / `missing_ensurepip` are the python modules the engine's deps step needs; `engine_deps_failed` is the setup's own install of the engine's Python packages (before the engine's bootstrap) failing; `plan_path_exists` is a
 * plan file the repository already holds; `vm_workspace_failed` with `apparmor_bwrap_profile` is Ubuntu's bubblewrap profile refusing the sandbox's second level at the first guest command. A test keeps these equal to the runner's own words.
 */
export const INSTALL_FAILURE_REASONS = {
  vm_boot_failed: ['apparmor_userns_restricted'],
  vm_workspace_failed: ['apparmor_bwrap_profile'],
  bootstrap_failed: ['missing_venv', 'missing_ensurepip', 'engine_deps_failed', 'timeout'],
  finalize_failed: ['plan_path_exists', 'timeout', 'no_commit'],
} as const;
const ALL_INSTALL_REASONS = [...INSTALL_FAILURE_REASONS.vm_boot_failed, ...INSTALL_FAILURE_REASONS.vm_workspace_failed, ...INSTALL_FAILURE_REASONS.bootstrap_failed, ...INSTALL_FAILURE_REASONS.finalize_failed] as const;
/** Every reason the answer may carry, for the route's schema. */
export const FAILURE_REASONS = [...new Set<string>([...BUNDLE_REFUSED_REASONS, ...ALL_INSTALL_REASONS])] as [string, ...string[]];
export type FailureReason = string;

/** The failure the answer carries: `reason` only for a code that has a closed set (`bundle_refused` and the install codes above) and only when it is a member of that code's set; anything else (free-form words, other codes) is left out. */
export function failureView(code: string, at: string, reason: string | null | undefined): { code: string; at: string; reason?: FailureReason } {
  const allowed: readonly string[] = code === 'bundle_refused' ? BUNDLE_REFUSED_REASONS : Object.hasOwn(INSTALL_FAILURE_REASONS, code) ? INSTALL_FAILURE_REASONS[code as keyof typeof INSTALL_FAILURE_REASONS] : [];
  return allowed.includes(reason ?? '') ? { code, at, reason: reason as string } : { code, at };
}

/** The install pull request as the setup's own rows say: `merged` once the setup is past the merge, `closed` when it was closed without one, else `open`. */
export type InstallPrState = 'open' | 'merged' | 'closed';

/** D#845 ON-11a1: the one setup the engine track's screens work on: its id and where it is. Ids and closed values only. */
export const SETUP_PHASES = ['survey', 'plan', 'install', 'await_merge', 'finish', 'done', 'removed'] as const;
export const SETUP_STATES = ['started', 'ok', 'failed', 'skipped'] as const;
export interface EngineSetup {
  id: string;
  phase: (typeof SETUP_PHASES)[number];
  state: (typeof SETUP_STATES)[number];
  /** D#845 ON-10e2b: the survey's run, or null while none has started (a public repo's survey waits for the person's consent). The survey card shows only while this is null. */
  survey_run_id: string | null;
  /** D#845 FU-297: the setup's repository, so a page reload can still tell which repo the survey and plan choice belong to. */
  repo_id: string;
  /** D#845 ON-12: whether the setup places an existing repository or starts a new project. The door into the project interview shows for a new one only. */
  kind: 'existing' | 'new';
  /** D#845 bug 6: why a failed survey stopped, one closed word of the survey's own set (`SURVEY_FAILURE_REASONS`). null unless the setup sits at the survey, failed, with a survey failure code and a reason in that set; stored free text never reaches here. */
  failure_reason: SurveyFailureReason | null;
}

/** The survey's closed failure reason for a setup row, or null. Only a failed survey (phase survey, a survey code) carries one, and only a member of the closed set. */
export function surveyFailureReason(row: { phase: string; state: string; failure_code: string | null; failure_reason: string | null }): SurveyFailureReason | null {
  const ok = row.phase === 'survey' && row.state === 'failed' && (SURVEY_FAILURE_CODES as readonly string[]).includes(row.failure_code ?? '') && (SURVEY_FAILURE_REASONS as readonly string[]).includes(row.failure_reason ?? '');
  return ok ? (row.failure_reason as SurveyFailureReason) : null;
}

/** What each step's source says: its time when true, null when false. */
export interface EngineSources {
  /** D#845 ON-11a1: the account's one live setup (phase not done or removed, the newest), else null. Absent only on a hand-built source. */
  setup?: EngineSetup | null;
  done: Record<EngineStepKey, string | null>;
  tier: EngineStep['tier'];
  /** The most recently heard machine's KVM fact; null when it never said. */
  kvm?: 'present' | 'absent' | null;
  /** D#845 ON-22: whether the plan covers one more engine; absent when the caller did not supply the billing fact it needs. */
  coverage?: EngineCoverage;
  /** The most recently heard machine's stored preflight codes; null when it never said. */
  preflight?: string[] | null;
  /** The latest-heard machine's reported free memory in MB; null when it never reported (or on an older protocol). */
  memAvailMb?: number | null;
  failures: Partial<Record<EngineStepKey, { code: string; at: string; reason?: FailureReason }>>;
  /** D#845 ON-20b: the account's active setup that holds an install pull request; null or absent when none does. */
  installPr?: { setup_id: string; pr_number: number; pr_state: InstallPrState } | null;
  /** Bug 7: the install step's subject setup was finished by keeping the existing engine. */
  adopted?: boolean;
}

/** The step a stored failure belongs to, by the setup's phase. Survey failures (a mirror or a survey run) surface on the plan the survey was to produce. */
export const FAILURE_STEP_BY_PHASE: Record<string, EngineStepKey | undefined> = {
  survey: 'plan',
  plan: 'plan',
  install: 'install',
  await_merge: 'install',
  finish: 'live',
  done: 'live',
  removed: undefined,
};

/** The steps from their sources. Pure. A failure is shown only on a step whose source is false. */
export function buildEngineSteps(src: EngineSources): EngineStep[] {
  let activeTaken = false;
  return ENGINE_STEPS.map((step) => {
    const completed_at = src.done[step];
    const failure = completed_at === null ? (src.failures[step] ?? null) : null;
    let state: EngineStepState = 'pending';
    if (completed_at !== null) state = 'done';
    else if (failure) state = 'failed';
    else if (!activeTaken) state = 'active';
    if (state !== 'done' && state !== 'pending') activeTaken = true;
    const machine =
      step === 'machine'
        ? { ...(src.kvm ? { kvm: src.kvm } : {}), ...(src.kvm === 'present' && src.tier === 'standard' ? { helper_missing: true as const } : {}), ...(src.preflight ? { preflight: preflightView(src.preflight) } : {}), ...(typeof src.memAvailMb === 'number' ? { mem_free_gb: Math.round(Math.max(0, src.memAvailMb) / 102.4) / 10 } : {}) }
        : {};
    // A placed project needs no purchase prompt; only an ended plan still matters then (its engine is stopped).
    const gate = step === 'project' && src.coverage ? planGateOf(src.coverage) : null;
    const showGate = gate !== null && (gate === 'plan_ended' || completed_at === null);
    const engines = step === 'project' && src.coverage && 'quantity' in src.coverage ? { engines: { quantity: src.coverage.quantity, live: src.coverage.live } } : {};
    const pr = step === 'install' && src.installPr ? { setup_id: src.installPr.setup_id, pr_number: src.installPr.pr_number, pr_state: src.installPr.pr_state } : {};
    const adopted = step === 'install' && src.adopted === true && completed_at !== null ? { adopted: true as const } : {};
    return { step, state, completed_at, tier: step === 'machine' ? src.tier : null, ...machine, ...(showGate ? { plan_gate: gate } : {}), ...engines, ...pr, ...adopted, failure };
  });
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** The per-machine facts the caller supplies (ON-1b's `readMachineFacts` lives in a package that depends on this one, so it is injected). */
export type MachineFactsReader = (accountId: string, userId: string) => Promise<Map<string, { model_auth_present: boolean | null }>>;

/**
 * Reads the engine sources inside the caller's tenant transaction. Every query names the account itself, on top of row security.
 * `machine`: a live (not revoked) runner whose hello is recorded (it holds a protocol version and a time heard); the tier is the one the most recently heard machine reports.
 * `github_app`: `githubAppAt`, the same team installation the pipeline track's write step reads. `project`: a placement. `plan`: an approved draft.
 * `install`: a setup in phase finish or done. `live`: an engine session (not the bridge's own) that has heard a heartbeat.
 */
export const MANAGED_SERVER_HIDDEN_PREFLIGHT: readonly string[] = ['kvm_absent', 'kvm_no_vt', 'kvm_no_access'];

/** A live machine as the engine track hears it. firstAt is when it first connected; signedInAt is when its first Claude sign-in through the cloud was started (one that finished ok), left out when none is kept. */
export type EngineRunner = { id: string; heardAt: string; firstAt?: string; signedInAt?: string };

export async function readEngineSources(
  client: PoolClient,
  accountId: string,
  githubAppAt: string | null,
  /** D#845 ON-22: whether the Engine plan can be bought. Leave it out and no coverage is read, so no step carries a plan gate. */
  enginePlanOffered?: boolean,
): Promise<{ sources: EngineSources; runners: EngineRunner[] }> {
  const rn = (
    await client.query<{ id: string; last_seen_at: Date; sandbox_engine: string | null; kvm: string | null; preflight: string[] | null; managed: boolean; protocol_version: number | null; host_mem_avail_mb: number | null; created_at: Date; claude_login_at: Date | null }>(
      `SELECT rn.id, rn.last_seen_at, rn.created_at, (SELECT min(l.created_at) FROM machine_login_requests l WHERE l.account_id = rn.account_id AND l.runner_id = rn.id AND l.kind = 'claude' AND l.status = 'done') AS claude_login_at, rn.kvm, rn.preflight, rn.protocol_version, f.host_mem_avail_mb, f.sandbox_engine, EXISTS (SELECT 1 FROM managed_servers s WHERE s.account_id = rn.account_id AND s.runner_id = rn.id AND s.deleted_at IS NULL AND s.status NOT IN ('deleting', 'deleted', 'failed', 'orphaned')) AS managed FROM runners rn LEFT JOIN runner_facts f ON f.account_id = rn.account_id AND f.runner_id = rn.id
        WHERE rn.account_id = $1 AND rn.revoked_at IS NULL AND rn.protocol_version IS NOT NULL AND rn.last_seen_at IS NOT NULL ORDER BY rn.last_seen_at DESC, rn.id`,
      [accountId],
    )
  ).rows;
  const one = async (sql: string): Promise<string | null> => iso((await client.query<{ t: Date | null }>(sql, [accountId])).rows[0]?.t);
  const project = await one(`SELECT min(placed_at) AS t FROM project_placements WHERE account_id = $1`);
  // D#845 Ruling 102.1: the one live setup (any phase but done or removed, the newest), else null. After `done` the track's own step states carry the history.
  const setupRow = (await client.query<Omit<EngineSetup, 'failure_reason'> & { failure_code: string | null; failure_reason: string | null }>(`SELECT id, phase, state, survey_run_id, repo_id, kind, failure_code, failure_reason FROM project_setups WHERE account_id = $1 AND phase NOT IN ('done', 'removed') ORDER BY created_at DESC, id LIMIT 1`, [accountId])).rows[0] ?? null;
  const setup: EngineSetup | null = setupRow ? { id: setupRow.id, phase: setupRow.phase, state: setupRow.state, survey_run_id: setupRow.survey_run_id, repo_id: setupRow.repo_id, kind: setupRow.kind, failure_reason: surveyFailureReason(setupRow) } : null;
  // FU-483: every setup-scoped step (plan, install, live and the install pull request) comes from ONE setup, the subject: the live one, else the newest by
  // created_at that was not removed. Mixing rows of several setups let an older setup's date or merged pull request show on a newer project. With no subject
  // (no setup yet, or only removed ones) the steps keep reading the account's history as before.
  const subject = (
    await client.query<{ id: string; phase: string; repo_id: string; updated_at: Date; install_pr: number | null; failure_code: string | null; adopted_existing: boolean }>(
      `SELECT id, phase, repo_id, updated_at, install_pr, failure_code, adopted_existing FROM project_setups WHERE account_id = $1 AND phase <> 'removed' ORDER BY (phase = 'done') ASC, created_at DESC, id LIMIT 1`,
      [accountId],
    )
  ).rows[0] ?? null;
  // FU-308: the plan step reads the subject's own approved draft; with no subject, the history of setups that were not removed (a removed project's approval is not this one's).
  const plan = subject
    ? iso((await client.query<{ t: Date | null }>(`SELECT min(approved_at) AS t FROM project_drafts WHERE account_id = $1 AND status = 'approved' AND setup_id = $2`, [accountId, subject.id])).rows[0]?.t)
    : await one(`SELECT min(d.approved_at) AS t FROM project_drafts d WHERE d.account_id = $1 AND d.status = 'approved' AND NOT EXISTS (SELECT 1 FROM project_setups s WHERE s.account_id = d.account_id AND s.id = d.setup_id AND s.phase = 'removed')`);
  const install = subject
    ? (['finish', 'done'].includes(subject.phase) ? iso(subject.updated_at) : null)
    : await one(`SELECT min(updated_at) AS t FROM project_setups WHERE account_id = $1 AND phase IN ('finish', 'done')`);
  // FU-390: `live` is the CURRENT project's go-live. While the subject is still open (any phase before `done`) an engine heartbeat stamped by an earlier setup does not count; the step then reads as in progress or failed.
  // FU-483: once the subject is done, only heartbeats of its own repository count.
  const live = subject
    ? subject.phase === 'done'
      ? iso((await client.query<{ t: Date | null }>(`SELECT min(last_heartbeat_at) AS t FROM engine_sessions WHERE account_id = $1 AND repo_id = $2 AND session_kind = 'engine' AND last_heartbeat_at IS NOT NULL`, [accountId, subject.repo_id])).rows[0]?.t)
      : null
    : await one(`SELECT min(last_heartbeat_at) AS t FROM engine_sessions WHERE account_id = $1 AND session_kind = 'engine' AND last_heartbeat_at IS NOT NULL`);
  const setups = (
    await client.query<{ phase: string; failure_code: string; failure_reason: string | null; failure_at: Date }>(
      // FU-483: with a subject, only its own stored failure counts; another or older setup's failure never shows on the current project's steps.
      `SELECT phase, failure_code, failure_reason, failure_at FROM project_setups WHERE account_id = $1 AND failure_code IS NOT NULL AND ($2::uuid IS NULL OR id = $2::uuid) ORDER BY failure_at DESC`,
      [accountId, subject?.id ?? null],
    )
  ).rows;
  const failures: EngineSources['failures'] = {};
  for (const s of setups) {
    const step = FAILURE_STEP_BY_PHASE[s.phase];
    if (step && !failures[step]) failures[step] = failureView(s.failure_code, s.failure_at.toISOString(), s.failure_reason);
  }
  // D#845 ON-20b: the install pull request is the subject's own (FU-483), so an older setup's merged pull request never counts for a newer one.
  const installPr: EngineSources['installPr'] =
    subject && subject.install_pr !== null && ['await_merge', 'finish', 'done'].includes(subject.phase)
      ? { setup_id: subject.id, pr_number: subject.install_pr, pr_state: subject.phase !== 'await_merge' ? 'merged' : subject.failure_code === 'pr_closed' ? 'closed' : 'open' }
      : null;
  // The machine step describes the machine the project is placed on (the subject's own placement, else the newest placement), not whichever runner was seen last: another
  // machine on the account must never speak for it (its KVM, isolation, memory and preflight). With no placement the newest runner stands in, as before.
  const placedRunner = (
    await client.query<{ runner_id: string }>(
      subject
        ? `SELECT runner_id FROM project_placements WHERE account_id = $1 AND repo_id = $2 LIMIT 1`
        : `SELECT runner_id FROM project_placements WHERE account_id = $1 ORDER BY placed_at DESC, repo_id LIMIT 1`,
      subject ? [accountId, subject.repo_id] : [accountId],
    )
  ).rows[0]?.runner_id;
  const host = rn.find((r) => r.id === placedRunner) ?? rn[0];
  const tier = host?.sandbox_engine === 'microvm' ? 'microvm' : host?.sandbox_engine === 'os_sandbox' ? 'standard' : null;
  const runners = rn.map((r) => ({ id: r.id, heardAt: r.last_seen_at.toISOString(), firstAt: r.created_at.toISOString(), ...(r.claude_login_at ? { signedInAt: r.claude_login_at.toISOString() } : {}) }));
  const read: { sources: EngineSources; runners: EngineRunner[] } = {
    sources: { setup, ...(subject && subject.phase === 'done' && subject.adopted_existing ? { adopted: true } : {}), ...(enginePlanOffered === undefined ? {} : { coverage: await readEngineCoverage(client, accountId, enginePlanOffered) }), done: { machine: iso(host?.created_at), claude: null, github_app: githubAppAt, project, plan, install, live }, tier, memAvailMb: host && (host.protocol_version ?? 0) >= MACHINE_ONBOARDING_MIN_PROTOCOL ? host.host_mem_avail_mb : null, kvm: host?.kvm === 'present' || host?.kvm === 'absent' ? host.kvm : null, failures, installPr },
    runners,
  };
  // A server the cloud made is a Hetzner Cloud server, which cannot do nested virtualization: the BIOS / provider / KVM-group hints would send the person after something that cannot be done. Its isolation is Standard.
  read.sources.preflight = host?.preflight == null ? null : host.managed ? host.preflight.filter((c) => !MANAGED_SERVER_HIDDEN_PREFLIGHT.includes(c)) : host.preflight;
  return read;
}

/** The `claude` step: done while the machine the track names (the newest heard) says in its latest hello that it holds model credentials. A machine that never said (null) does not count: fail closed. */
export async function claudeDoneAt(
  runners: EngineRunner[],
  accountId: string,
  userId: string,
  readFacts: MachineFactsReader | undefined,
): Promise<string | null> {
  if (!readFacts || runners.length === 0) return null;
  const facts = await readFacts(accountId, userId);
  // Only the machine the machine step names (the newest heard, runners[0]): another machine being signed in must not mark this step done under the newest machine's name.
  const named = runners[0]!;
  return facts.get(named.id)?.model_auth_present === true ? (named.signedInAt ?? named.firstAt ?? named.heardAt) : null;
}

/** Which tracks the account chose, with when. A track never chosen is absent. */
export async function readChosenTracks(client: PoolClient, accountId: string): Promise<Map<Track, string>> {
  const { rows } = await client.query<{ track: Track; chosen_at: Date }>(`SELECT track, chosen_at FROM onboarding_tracks WHERE account_id = $1`, [accountId]);
  return new Map(rows.map((r) => [r.track, r.chosen_at.toISOString()]));
}

/**
 * The person picks a track (owner or admin, session only; the route enforces the role). The row is the person's own decision, so it is stored; choosing a
 * track again changes nothing and writes no second audit row. Both tracks may be chosen ("Add the other track").
 */
export async function chooseTrack(ctx: RunActionCtx, track: Track): Promise<{ track: Track; chosen_at: string; created: boolean }> {
  const { accountId, userId, tokenId } = ctx.principal;
  if (tokenId) throw new ForbiddenError('onboarding: a token cannot choose a track');
  const attempt = () => withTenant(ctx.pool, accountId, userId, async (client) => {
    const choose = () => client.query<{ chosen_at: Date }>(
      `INSERT INTO onboarding_tracks (account_id, track, chosen_by) VALUES ($1, $2, $3) ON CONFLICT (account_id, track) DO NOTHING RETURNING chosen_at`,
      [accountId, track, userId],
    );
    let ins = await choose();
    // D#6: a track a running check chose stays once a person chooses it too (migration 1251), and the choice is then theirs in the audit as well. Asked AFTER the
    // write: the write waits for a check's write that is still open, so its record is there to close.
    const kept = (await client.query<{ n: number }>(`SELECT verify_person_keeps('onboarding_tracks', $1) AS n`, [track])).rows[0]!.n;
    // A put-back that was taking the track away as it was chosen is done by now: the person's track is written again.
    if (!ins.rows[0]) ins = await choose();
    if (ins.rows[0] || kept > 0) await client.query(`SELECT audit_write('onboarding.track_chosen', $1::jsonb)`, [JSON.stringify({ track })]);
    if (ins.rows[0]) {
      return { track, chosen_at: ins.rows[0].chosen_at.toISOString(), created: true };
    }
    const cur = await client.query<{ chosen_at: Date }>(`SELECT chosen_at FROM onboarding_tracks WHERE account_id = $1 AND track = $2`, [accountId, track]);
    return { track, chosen_at: cur.rows[0]!.chosen_at.toISOString(), created: false };
  });
  // A put-back or a check writing in the same instant takes the locks the other way round, and Postgres may end this transaction for it (40P01). It wrote
  // nothing, so it is made once more: the person's choice is not the one that fails.
  try {
    return await attempt();
  } catch (e) {
    if ((e as { code?: string }).code !== '40P01') throw e;
    return attempt();
  }
}

/** Two seconds: one notice per setup in this window is enough for a screen that re-reads on it. */
export const SETUP_CHANGED_WINDOW_S = 2;

/**
 * D#845 ON-5: tells open screens that a setup moved, so they re-read. Ids only. It runs on the writer's own client, so the notice and the change commit or roll
 * back together. At most one per setup per window: a read against the real clock (clock_timestamp, not the transaction start; after a per-setup advisory lock, so two writers cannot both pass it) skips a notice
 * the window already holds. Returns whether it wrote one. Stream-only: it is not a webhook type, and it rides the stream's tick, not the nudge trigger.
 */
export async function emitSetupChanged(client: PoolClient, args: { accountId: string; setupId: string; repoId: string }): Promise<boolean> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('setup.changed'), hashtext($1))`, [args.setupId]);
  const recent = await client.query(
    `SELECT 1 FROM domain_events WHERE account_id = $1 AND type = 'setup.changed' AND subject_id = $2 AND created_at > clock_timestamp() - make_interval(secs => $3) LIMIT 1`,
    [args.accountId, args.setupId, SETUP_CHANGED_WINDOW_S],
  );
  if (recent.rows.length > 0) return false;
  // Stamped from the real clock, not the transaction start: now() freezes at BEGIN, so a writer that held its transaction open for a while would be
  // stamped in the past and a later writer could pass the guard right after it.
  const stamp = await client.query<{ at: Date }>(`SELECT clock_timestamp() AS at`);
  await emitDomainEvent(client, {
    type: 'setup.changed',
    accountId: args.accountId,
    subjectId: args.setupId,
    payload: { setup_id: args.setupId, repo_id: args.repoId },
    createdAt: stamp.rows[0]!.at,
  });
  return true;
}
