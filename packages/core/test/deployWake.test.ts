import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEPLOY_WAKE_TTL_SECONDS, deployWakeKeyFor, resetDeployWakeMemo, wakeSweepsOnDeploy } from '../src/deployWake.js';
import { setPendingHooks, type PendingStore, type SweepName } from '../src/pendingWork.js';

/** An in-memory store shared by "instances" (the Runtime Cache is shared by the instances of one region) and a kick log. */
function install(store: Map<string, { value: number; ttl: number }>, kicks: SweepName[], opts: { failRead?: boolean } = {}): void {
  const s: PendingStore = {
    get: async (key) => {
      if (opts.failRead) throw new Error('cache down');
      return store.get(key)?.value ?? null;
    },
    set: async (key, value, ttl) => void store.set(key, { value, ttl }),
    delete: async (key) => void store.delete(key),
  };
  setPendingHooks({ store: s, kick: (name) => void kicks.push(name), keepAlive: () => {} });
}

beforeEach(() => resetDeployWakeMemo());
afterEach(() => setPendingHooks(null));

describe('wakeSweepsOnDeploy', () => {
  it('wakes stage-resume and proposal-verify once: marker set and a kick for each', async () => {
    const store = new Map<string, { value: number; ttl: number }>();
    const kicks: SweepName[] = [];
    install(store, kicks);
    expect(await wakeSweepsOnDeploy('dpl_a')).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(kicks.sort()).toEqual(['proposal-verify-sweep', 'stage-resume-sweep']);
    expect(store.has('pending:stage-resume-sweep')).toBe(true);
    expect(store.has('pending:proposal-verify-sweep')).toBe(true);
    expect(store.get(deployWakeKeyFor('dpl_a'))?.ttl).toBe(DEPLOY_WAKE_TTL_SECONDS);
  });

  it('a second call in the same process and deployment does not fire again', async () => {
    const kicks: SweepName[] = [];
    install(new Map(), kicks);
    await wakeSweepsOnDeploy('dpl_a');
    expect(await wakeSweepsOnDeploy('dpl_a')).toBe(false);
    expect(kicks).toHaveLength(2);
  });

  it('another instance of the same deployment (fresh memo, shared store) does not fire again', async () => {
    const store = new Map<string, { value: number; ttl: number }>();
    const kicks: SweepName[] = [];
    install(store, kicks);
    await wakeSweepsOnDeploy('dpl_a');
    resetDeployWakeMemo();
    expect(await wakeSweepsOnDeploy('dpl_a')).toBe(false);
    expect(kicks).toHaveLength(2);
  });

  it('a new deployment id wakes again', async () => {
    const kicks: SweepName[] = [];
    install(new Map(), kicks);
    await wakeSweepsOnDeploy('dpl_a');
    expect(await wakeSweepsOnDeploy('dpl_b')).toBe(true);
    expect(kicks).toHaveLength(4);
  });

  it('a store that cannot answer still wakes (one extra kick is the worst case)', async () => {
    const kicks: SweepName[] = [];
    install(new Map(), kicks, { failRead: true });
    expect(await wakeSweepsOnDeploy('dpl_a')).toBe(true);
    expect(kicks).toHaveLength(2);
  });

  it('no deployment id (a test, local dev) or no hooks does nothing', async () => {
    const kicks: SweepName[] = [];
    install(new Map(), kicks);
    expect(await wakeSweepsOnDeploy(undefined)).toBe(false);
    expect(await wakeSweepsOnDeploy('')).toBe(false);
    setPendingHooks(null);
    expect(await wakeSweepsOnDeploy('dpl_a')).toBe(false);
    expect(kicks).toHaveLength(0);
  });
});
