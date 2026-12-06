import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAppSecretSealer, createMachineLoginSealer, machineKekSource, MachineOpsError } from '../src/index.js';

/** Forge FA-11b: an installed app's secret value is sealed under the machine key, bound to account, install and name. */
const key = (fill: number) => ({ FX_MACHINE_KEK_V1: Buffer.alloc(32, fill).toString('base64') });
const sealer = (fill = 9) => createAppSecretSealer(machineKekSource(key(fill)));
const ids = () => ({ accountId: randomUUID(), installId: randomUUID(), name: 'DATABASE_URL' });
const PLAIN = 'postgres://user:SENTINEL@db.example.test/app';

describe('createAppSecretSealer', () => {
  it('round-trips a value, and the blob holds it in the clear nowhere', () => {
    const s = sealer();
    const i = ids();
    const blob = s.seal(i, PLAIN);
    expect(blob.includes(Buffer.from('SENTINEL'))).toBe(false);
    expect(s.open(i, blob)).toBe(PLAIN);
    expect(s.seal(i, PLAIN).equals(blob)).toBe(false);
  });

  it('does not open for another account, install or name: the AAD binds all three', () => {
    const s = sealer();
    const i = ids();
    const blob = s.seal(i, PLAIN);
    for (const moved of [{ ...i, accountId: randomUUID() }, { ...i, installId: randomUUID() }, { ...i, name: 'API_KEY' }]) {
      expect(() => s.open(moved, blob)).toThrowError(expect.objectContaining({ code: 'unseal_failed' }));
    }
    expect(s.open({ ...i, accountId: i.accountId.toUpperCase(), installId: i.installId.toUpperCase() }, blob)).toBe(PLAIN);
  });

  it('is not interchangeable with the sign-in sealer: a blob of one does not open as the other', () => {
    const i = ids();
    const blob = sealer().seal(i, PLAIN);
    expect(() => createMachineLoginSealer(machineKekSource(key(9))).open({ accountId: i.accountId, requestId: i.installId, runnerId: randomUUID() }, 'code', blob)).toThrow(MachineOpsError);
  });

  it('does not open under another key, a changed byte or a short blob, and fails closed without the machine key', () => {
    const i = ids();
    const blob = sealer(9).seal(i, PLAIN);
    expect(() => sealer(8).open(i, blob)).toThrowError(expect.objectContaining({ code: 'unseal_failed' }));
    for (const at of [0, 1, 20, blob.length - 1]) {
      const bad = Buffer.from(blob);
      bad[at] = bad[at]! ^ 1;
      expect(() => sealer(9).open(i, bad), `byte ${at}`).toThrow(MachineOpsError);
    }
    expect(() => sealer(9).open(i, blob.subarray(0, 40))).toThrow(MachineOpsError);
    for (const env of [{}, { FX_KEK_V1: Buffer.alloc(32, 3).toString('base64') }, { FX_MACHINE_KEK_V1: 'short' }]) {
      expect(() => createAppSecretSealer(machineKekSource(env)).seal(i, 'x')).toThrowError(expect.objectContaining({ code: 'machine_kek_unset' }));
    }
  });
});
