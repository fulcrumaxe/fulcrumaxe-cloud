import { generateKeyPairSync } from 'node:crypto';

/** D#587: real OpenSSH public key lines, made with Node's own key generation (no key text is typed by hand). */
const field = (b: Buffer): Buffer => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
const mpint = (b: Buffer): Buffer => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; const t = b.subarray(i); return field(t[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), t]) : t); };
export const ed25519Line = (comment = ''): string => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(String(publicKey.export({ format: 'jwk' }).x), 'base64url');
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(raw)]).toString('base64')}${comment === '' ? '' : ` ${comment}`}`;
};
export const rsaLine = (bits: number): string => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const j = publicKey.export({ format: 'jwk' });
  return `ssh-rsa ${Buffer.concat([field(Buffer.from('ssh-rsa')), mpint(Buffer.from(String(j.e), 'base64url')), mpint(Buffer.from(String(j.n), 'base64url'))]).toString('base64')}`;
};
export const lineField = field;
