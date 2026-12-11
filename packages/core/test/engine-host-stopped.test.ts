import { describe, expect, it } from 'vitest';
import { hostStopReasonOf, hostStoppedOf, sessionStateOf } from '../src/engine/sessionFacts.js';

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
