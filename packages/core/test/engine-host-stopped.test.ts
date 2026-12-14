import { describe, expect, it } from 'vitest';
import { bridgeFactsOf, hostStopReasonOf, hostStoppedOf, sessionStateOf } from '../src/engine/sessionFacts.js';

/** D#587 live bug 65: the machine host's own newest word decides whether the engine reads as running, whatever the bridge's heartbeats say. */
describe('machine host stopped (bug 65)', () => {
  it('a newest host_stopped or host_resumed (nothing started) is a stopped host; only host_started clears it', () => {
    expect(hostStoppedOf('host_stopped')).toBe(true);
    expect(hostStoppedOf('host_resumed')).toBe(true);
    for (const k of ['host_started', null, undefined, 'host_heartbeat']) expect(hostStoppedOf(k)).toBe(false);
  });

  it('a stopped host with no sandbox is stopped, live or stale, and never running', () => {
    for (const liveness of ['live', 'stale'] as const) expect(sessionStateOf({ liveness, halted: false, sandbox: null, hostStopped: true })).toBe('stopped');
    expect(sessionStateOf({ liveness: 'live', halted: false, sandbox: null, hostStopped: false })).toBe('running');
    expect(sessionStateOf({ liveness: 'live', halted: false, sandbox: null })).toBe('running');
  });

  it('D#587 bug 100: a session the machine no longer lists is stopped, whatever its liveness; halt, a removed runner and a listed sandbox still win', () => {
    for (const liveness of ['live', 'stale', 'never'] as const) expect(sessionStateOf({ liveness, halted: false, sandbox: null, sessionGone: true })).toBe('stopped');
    expect(sessionStateOf({ liveness: 'live', halted: true, sandbox: null, sessionGone: true })).toBe('halted');
    expect(sessionStateOf({ liveness: 'runner_removed', halted: false, sandbox: null, sessionGone: true })).toBe('runner_removed');
    expect(sessionStateOf({ liveness: 'live', halted: false, sandbox: 'running', sessionGone: true })).toBe('running');
    expect(sessionStateOf({ liveness: 'stale', halted: false, sandbox: null, sessionGone: false })).toBe('stale');
  });

  it('keeps the order of every other state: removed runner, halt, a listed sandbox and a never-seen repo win or stay as they were', () => {
    expect(sessionStateOf({ liveness: 'runner_removed', halted: false, sandbox: null, hostStopped: true })).toBe('runner_removed');
    expect(sessionStateOf({ liveness: 'live', halted: true, sandbox: null, hostStopped: true })).toBe('halted');
    expect(sessionStateOf({ liveness: 'live', halted: false, sandbox: 'running', hostStopped: true })).toBe('running');
    expect(sessionStateOf({ liveness: 'never', halted: false, sandbox: null, hostStopped: false })).toBe('never');
  });

  it('draws the reasons the Team page already has, and claims "operate was turned off" only while operate is off', () => {
    expect(hostStopReasonOf('stopped_by_person', true)).toBe('person');
    expect(hostStopReasonOf('halted', false)).toBe('halt');
    expect(hostStopReasonOf('operate_off', false)).toBe('operate_off');
    expect(hostStopReasonOf('operate_off', true)).toBeNull();
    for (const r of ['crash_loop', 'machine_shutdown', undefined, null, 'anything else']) expect(hostStopReasonOf(r, false)).toBeNull();
  });
});

/** D#587 live bug 78: what the runner last said about bridging the repo, as a fact. */
describe("the runner's bridging word (bug 78)", () => {
  const at = new Date('2026-12-11T10:00:00.000Z');
  it('a refusal is a refusal with its closed reason; a recovery is a recovery; nothing said is nothing', () => {
    expect(bridgeFactsOf({ kind: 'bridge_refused', reason: 'unsafe_manifest', at, beatAfter: false })).toEqual({ state: 'refused', reason: 'unsafe_manifest', at: at.toISOString(), runner_name: null });
    expect(bridgeFactsOf({ kind: 'bridge_recovered', reason: null, at, beatAfter: false })).toEqual({ state: 'recovered', reason: null, at: at.toISOString(), runner_name: null });
    expect(bridgeFactsOf({ kind: 'bridge_refused', reason: 'unsafe_manifest', at, beatAfter: false, runnerName: 'Studio laptop' })?.runner_name).toBe('Studio laptop');
    expect(bridgeFactsOf({ kind: null, reason: null, at: null, beatAfter: false })).toBeNull();
    expect(bridgeFactsOf({ kind: 'host_stopped', reason: null, at, beatAfter: false })).toBeNull();
  });
  it('a refusal the bridge has been heard after is over, a recovery stays whatever follows, and a reason outside the list reads as unexpected, never as text', () => {
    expect(bridgeFactsOf({ kind: 'bridge_refused', reason: 'unsafe_manifest', at, beatAfter: true })).toBeNull();
    expect(bridgeFactsOf({ kind: 'bridge_recovered', reason: null, at, beatAfter: true })).toMatchObject({ state: 'recovered' });
    for (const reason of ['engine-install.json is group writable', null, undefined, 'constructor']) expect(bridgeFactsOf({ kind: 'bridge_refused', reason, at, beatAfter: false })).toMatchObject({ reason: 'unexpected' });
  });
});
