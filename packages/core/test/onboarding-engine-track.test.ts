import { describe, expect, it } from 'vitest';
import { ENGINE_STEPS, FAILURE_STEP_BY_PHASE, buildEngineSteps, claudeDoneAt, failureView, type EngineSources, type EngineStepKey } from '../src/onboarding/engineTrack.js';
import { PREFLIGHT_FIX } from '@fulcrumaxe/runner-protocol';

const T = (n: number) => `2026-11-0${n}T00:00:00.000Z`;
const none = Object.fromEntries(ENGINE_STEPS.map((s) => [s, null])) as Record<EngineStepKey, string | null>;
const src = (done: Partial<Record<EngineStepKey, string>> = {}, over: Partial<EngineSources> = {}): EngineSources => ({ done: { ...none, ...done }, tier: null, failures: {}, ...over });
const stateOf = (s: EngineSources) => Object.fromEntries(buildEngineSteps(s).map((x) => [x.step, x.state]));

/** D#845 ON-5: the engine track's seven steps from their sources (pure; the sources are read in the pg test). */
describe('buildEngineSteps', () => {
  it('always the seven steps, in order', () => {
    expect(buildEngineSteps(src()).map((s) => s.step)).toEqual(['machine', 'claude', 'github_app', 'project', 'plan', 'install', 'live']);
  });

  // Each step x its source being true or false, with every other source false: the step is done exactly when its own source is true.
  for (const [i, step] of ENGINE_STEPS.entries()) {
    it(`${step}: done when its source is true, and only then`, () => {
      const on = buildEngineSteps(src({ [step]: T(1) }));
      const off = buildEngineSteps(src());
      expect(on[i]).toMatchObject({ step, state: 'done', completed_at: T(1), failure: null });
      expect(off[i]).toMatchObject({ step, completed_at: null });
      expect(off[i]!.state).not.toBe('done');
      expect(on.filter((s) => s.state === 'done').map((s) => s.step)).toEqual([step]);
    });
  }

  it('the first step not done is active, the rest pending; steps are independent, so a later done step stays done', () => {
    expect(stateOf(src())).toEqual({ machine: 'active', claude: 'pending', github_app: 'pending', project: 'pending', plan: 'pending', install: 'pending', live: 'pending' });
    expect(stateOf(src({ machine: T(1), github_app: T(2) }))).toEqual({ machine: 'done', claude: 'active', github_app: 'done', project: 'pending', plan: 'pending', install: 'pending', live: 'pending' });
    expect(Object.values(stateOf(src(Object.fromEntries(ENGINE_STEPS.map((s) => [s, T(1)])))))).toEqual(Array(7).fill('done'));
  });

  // D#845 ON-6c: every combination of the machine's KVM fact and tier. Only the machine step carries them; an unsaid fact leaves the key out.
  describe('the machine step: kvm and helper_missing', () => {
    const machine = (kvm: EngineSources['kvm'], tier: EngineSources['tier']) => buildEngineSteps(src({ machine: T(1) }, { kvm, tier }))[0]!;
    const cases: [EngineSources['kvm'], EngineSources['tier'], { kvm?: string; helper_missing?: true }][] = [
      [undefined, 'standard', {}],
      [null, 'standard', {}],
      [null, 'microvm', {}],
      [null, null, {}],
      ['absent', 'standard', { kvm: 'absent' }],
      ['absent', 'microvm', { kvm: 'absent' }],
      ['absent', null, { kvm: 'absent' }],
      ['present', 'standard', { kvm: 'present', helper_missing: true }],
      ['present', 'microvm', { kvm: 'present' }],
      ['present', null, { kvm: 'present' }],
    ];
    for (const [kvm, tier, want] of cases) {
      it(`kvm ${String(kvm)}, tier ${String(tier)}`, () => {
        const m = machine(kvm, tier);
        expect(m.kvm).toEqual(want.kvm);
        expect(m.helper_missing).toEqual(want.helper_missing);
        expect('kvm' in m).toBe(want.kvm !== undefined);
        expect('helper_missing' in m).toBe(want.helper_missing !== undefined);
      });
    }
    it('no other step carries either, whatever the machine says', () => {
      for (const s of buildEngineSteps(src({}, { kvm: 'present', tier: 'standard' })).slice(1)) {
        expect(s).not.toHaveProperty('kvm');
        expect(s).not.toHaveProperty('helper_missing');
      }
    });
  });

  // D#845 ON-21b: the machine step's preflight codes, each with the one fixed line, only members of the closed set; unsaid leaves the key out and an empty list (every check passed) is kept.
  describe('the machine step: preflight', () => {
    const machine = (preflight: EngineSources['preflight']) => buildEngineSteps(src({ machine: T(1) }, { preflight }))[0]!;
    it('shows each stored code with its fixed line, in the protocol order', () => {
      expect(machine(['dns_failed', 'kvm_absent']).preflight).toEqual([
        { code: 'kvm_absent', fix: PREFLIGHT_FIX.kvm_absent },
        { code: 'dns_failed', fix: PREFLIGHT_FIX.dns_failed },
      ]);
    });
    it('a machine that did not say leaves the key out, and one whose checks all passed has an empty list', () => {
      expect('preflight' in machine(null)).toBe(false);
      expect('preflight' in machine(undefined)).toBe(false);
      expect(machine([]).preflight).toEqual([]);
    });
    it('nothing beyond the closed set is shown, whatever the row holds', () => {
      expect(machine(['kvm_absent', 'fictional-dir/file', 'net_blocked:internal.example', 'KVM_ABSENT', '']).preflight).toEqual([{ code: 'kvm_absent', fix: PREFLIGHT_FIX.kvm_absent }]);
    });
    it('no other step carries it', () => {
      for (const s of buildEngineSteps(src({}, { preflight: ['kvm_absent'] })).slice(1)) expect(s).not.toHaveProperty('preflight');
    });
  });

  it('a stored failure shows on its own step while the source is false, and takes the active place', () => {
    const failures = { plan: { code: 'survey_failed', at: T(3) } };
    const steps = buildEngineSteps(src({ machine: T(1) }, { failures }));
    expect(steps.find((s) => s.step === 'plan')).toMatchObject({ state: 'failed', failure: { code: 'survey_failed', at: T(3) }, completed_at: null });
    expect(steps.find((s) => s.step === 'claude')!.state).toBe('active');
    expect(steps.filter((s) => s.failure).map((s) => s.step)).toEqual(['plan']);
  });

  it('a stored failure clears when its source turns true, and nothing else is kept', () => {
    const failures = { install: { code: 'push_denied', at: T(3) } };
    const open = buildEngineSteps(src({}, { failures })).find((s) => s.step === 'install')!;
    const fixed = buildEngineSteps(src({ install: T(4) }, { failures })).find((s) => s.step === 'install')!;
    expect(open.state).toBe('failed');
    expect(fixed).toEqual({ step: 'install', state: 'done', completed_at: T(4), tier: null, failure: null });
  });

  it('only failed is stored: a step is never failed without a stored failure, and done carries no failure', () => {
    for (const s of buildEngineSteps(src({ machine: T(1) }))) expect(s.state === 'failed').toBe(false);
  });

  it('the tier shows on the machine step only', () => {
    const steps = buildEngineSteps(src({ machine: T(1) }, { tier: 'microvm' }));
    expect(steps.map((s) => s.tier)).toEqual(['microvm', null, null, null, null, null, null]);
  });

  it('a setup phase maps to the step it was working on; a removed setup maps to none', () => {
    expect(FAILURE_STEP_BY_PHASE).toEqual({ survey: 'plan', plan: 'plan', install: 'install', await_merge: 'install', finish: 'live', done: 'live', removed: undefined });
  });
});

describe('claudeDoneAt (Ruling 18: done while a live machine\'s latest hello says model credentials are present)', () => {
  const runners = [{ id: 'r1', heardAt: T(5) }, { id: 'r2', heardAt: T(4) }];
  const facts = (m: Record<string, boolean | null>) => async () => new Map(Object.entries(m).map(([k, v]) => [k, { model_auth_present: v }]));
  it('true on the machine the track names (the newest): done with that machine\'s heard time', async () => {
    expect(await claudeDoneAt(runners, 'a', 'u', facts({ r1: true, r2: false }))).toBe(T(5));
  });
  it('another machine being signed in does not mark the named (newest) machine done', async () => {
    expect(await claudeDoneAt(runners, 'a', 'u', facts({ r1: false, r2: true }))).toBeNull();
  });
  it('false, never said (null) or no machine: open (fail closed)', async () => {
    expect(await claudeDoneAt(runners, 'a', 'u', facts({ r1: false, r2: null }))).toBeNull();
    expect(await claudeDoneAt([], 'a', 'u', facts({ r1: true }))).toBeNull();
  });
  it('the done time is the first sign-in kept for the machine, else its first connect, never the time it was last heard', async () => {
    const only = (r: { id: string; heardAt: string; firstAt?: string; signedInAt?: string }) => claudeDoneAt([r], 'a', 'u', facts({ r1: true }));
    expect(await only({ id: 'r1', heardAt: T(9), firstAt: T(1), signedInAt: T(3) })).toBe(T(3));
    expect(await only({ id: 'r1', heardAt: T(9), firstAt: T(1) })).toBe(T(1));
  });
  it('no facts reader injected: open', async () => {
    expect(await claudeDoneAt(runners, 'a', 'u', undefined)).toBeNull();
  });
  // D#845 ON-20b: the install step carries its setup's install pull request; no other step does, and with none recorded the step has no such keys.
  it('bug 7: adopted shows on the install step only, and only once install is done', () => {
    const done = buildEngineSteps(src({ install: '2026-01-01T00:00:00.000Z' }, { adopted: true }));
    expect(done.filter((s) => 'adopted' in s).map((s) => s.step)).toEqual(['install']);
    expect(done.find((s) => s.step === 'install')).toMatchObject({ state: 'done', adopted: true });
    expect('adopted' in buildEngineSteps(src({}, { adopted: true })).find((s) => s.step === 'install')!).toBe(false);
    expect('adopted' in buildEngineSteps(src({ install: '2026-01-01T00:00:00.000Z' })).find((s) => s.step === 'install')!).toBe(false);
  });

  it('install carries setup_id, pr_number and pr_state from the sources, and only on the install step', () => {
    const installPr = { setup_id: '3c1c0b7e-0000-4000-8000-000000000001', pr_number: 12, pr_state: 'open' as const };
    const steps = buildEngineSteps(src({}, { installPr }));
    expect(steps.find((s) => s.step === 'install')).toMatchObject(installPr);
    expect(steps.filter((s) => 'pr_number' in s || 'setup_id' in s || 'pr_state' in s).map((s) => s.step)).toEqual(['install']);
    for (const none of [src(), src({}, { installPr: null })]) expect(Object.keys(buildEngineSteps(none).find((s) => s.step === 'install')!)).not.toEqual(expect.arrayContaining(['pr_number']));
  });
});

describe('D#845 ON-17a2s failure reason and free memory', () => {
  it('failureView keeps a closed reason on bundle_refused only', () => {
    expect(failureView('bundle_refused', T(1), 'size')).toEqual({ code: 'bundle_refused', at: T(1), reason: 'size' });
    expect(failureView('bundle_refused', T(1), 'nope')).toEqual({ code: 'bundle_refused', at: T(1) });
    expect(failureView('bundle_refused', T(1), null)).toEqual({ code: 'bundle_refused', at: T(1) });
    expect(failureView('push_failed', T(1), 'size')).toEqual({ code: 'push_failed', at: T(1) });
  });

  it('failureView keeps the install codes\' own closed reasons and nothing else', () => {
    expect(failureView('vm_boot_failed', T(1), 'apparmor_userns_restricted')).toEqual({ code: 'vm_boot_failed', at: T(1), reason: 'apparmor_userns_restricted' });
    expect(failureView('bootstrap_failed', T(1), 'missing_venv')).toEqual({ code: 'bootstrap_failed', at: T(1), reason: 'missing_venv' });
    expect(failureView('finalize_failed', T(1), 'plan_path_exists')).toEqual({ code: 'finalize_failed', at: T(1), reason: 'plan_path_exists' });
    // a reason from another code's set, an unknown word and a prototype name are left out
    expect(failureView('vm_workspace_failed', T(1), 'apparmor_bwrap_profile')).toEqual({ code: 'vm_workspace_failed', at: T(1), reason: 'apparmor_bwrap_profile' });
    expect(failureView('vm_workspace_failed', T(1), 'apparmor_userns_restricted')).toEqual({ code: 'vm_workspace_failed', at: T(1) });
    expect(failureView('vm_boot_failed', T(1), 'apparmor_bwrap_profile')).toEqual({ code: 'vm_boot_failed', at: T(1) });
    expect(failureView('vm_boot_failed', T(1), 'missing_venv')).toEqual({ code: 'vm_boot_failed', at: T(1) });
    expect(failureView('bootstrap_failed', T(1), 'rm -rf')).toEqual({ code: 'bootstrap_failed', at: T(1) });
    expect(failureView('toString', T(1), 'timeout')).toEqual({ code: 'toString', at: T(1) });
  });
  it('mem_free_gb is on the machine step only, rounded to one decimal, and absent when unknown', () => {
    const step = (memAvailMb: number | null | undefined) => buildEngineSteps(src({ machine: T(1) }, { memAvailMb }));
    expect(step(3481)[0]).toMatchObject({ mem_free_gb: 3.4 });
    expect(step(0)[0]).toMatchObject({ mem_free_gb: 0 });
    expect(Object.keys(step(null)[0]!)).not.toContain('mem_free_gb');
    expect(Object.keys(step(undefined)[0]!)).not.toContain('mem_free_gb');
    expect(step(3481).slice(1).some((x) => 'mem_free_gb' in x)).toBe(false);
  });
});
