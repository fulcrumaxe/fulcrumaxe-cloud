import { describe, expect, it } from 'vitest';
import { MAX_PUBLIC_KEY_CHARS, parseOpenSshPublicKey } from '../src/machines/sshPublicKey.js';
import { cleanKeyName } from '../src/machines/sshKeys.js';
import { ed25519Line, lineField as field, rsaLine } from './helpers/sshKeyLines.js';

/** D#587: the strict reader of an OpenSSH public key line, on real keys made here. */
describe('parseOpenSshPublicKey', () => {
  it('accepts an ed25519 key, drops the comment, and returns the normalised line', () => {
    const line = ed25519Line();
    expect(parseOpenSshPublicKey(`  ${line} me@laptop  `)).toEqual({ ok: true, type: 'ssh-ed25519', line });
  });

  it('accepts an RSA key of 3072 bits and refuses 2048', () => {
    const big = rsaLine(3072);
    expect(parseOpenSshPublicKey(big)).toEqual({ ok: true, type: 'ssh-rsa', line: big });
    expect(parseOpenSshPublicKey(rsaLine(2048))).toEqual({ ok: false });
  });

  it('refuses every other kind of text', () => {
    const good = ed25519Line();
    const [, b64] = good.split(' ');
    const bad: unknown[] = [
      undefined, null, 5, '', '   ', 'ssh-ed25519', `ssh-ed25519 ${b64!.slice(0, -4)}`, `ssh-ed25519 ${b64}x`, `ecdsa-sha2-nistp256 ${b64}`, `ssh-dss ${b64}`,
      `ssh-rsa ${b64}`, // the blob names ed25519
      `${good}\nssh-ed25519 ${b64}`, `ssh-ed25519\r${b64}`, `ssh-ed25519\t${b64}`, `ssh-ed25519 ${b64}\u0000`,
      '-----' + 'BEGIN OPENSSH PRIVATE ' + 'KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----' + 'END OPENSSH PRIVATE ' + 'KEY-----',
      `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(Buffer.alloc(31))]).toString('base64')}`, // short key
      `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(Buffer.alloc(32)), field(Buffer.alloc(1))]).toString('base64')}`, // trailing field
      `ssh-ed25519 ${'A'.repeat(MAX_PUBLIC_KEY_CHARS)}`,
    ];
    for (const b of bad) expect(parseOpenSshPublicKey(b), String(b).slice(0, 40)).toEqual({ ok: false });
  });

  it('reads a 64 KiB pathological input in under 50 ms', () => {
    for (const evil of ['ssh-ed25519 ' + 'A'.repeat(64 * 1024), ' '.repeat(64 * 1024) + 'x', 'ssh-rsa ' + '= '.repeat(32 * 1024), 'a'.repeat(64 * 1024)]) {
      const t = performance.now();
      expect(parseOpenSshPublicKey(evil)).toEqual({ ok: false });
      expect(performance.now() - t).toBeLessThan(50);
    }
  });
});

describe('cleanKeyName', () => {
  it('keeps a plain name and refuses anything else', () => {
    expect(cleanKeyName('  my laptop-2 ')).toBe('my laptop-2');
    for (const bad of ['', '   ', 'x'.repeat(65), 'a<b', 'tab\there', 'new\nline', 'ключ', 5, null, undefined]) expect(cleanKeyName(bad), String(bad)).toBeNull();
  });
});
