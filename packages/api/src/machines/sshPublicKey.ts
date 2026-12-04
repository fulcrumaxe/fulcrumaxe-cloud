/**
 * D#587: strict reading of an OpenSSH public key line. Only two kinds are accepted: `ssh-ed25519`, and `ssh-rsa` with a modulus of at least 3072 bits. Anything else (other
 * types, a short RSA key, a private key, several lines, a blob whose own type or length disagrees with the line) is refused. The answer is the normalised `type base64`
 * (the comment is dropped, so nothing the caller typed after the key is ever sent to Hetzner). No regular expression runs over the text: it is split on plain spaces and the blob
 * is read as the length-prefixed fields it is, so a long pathological input costs one pass.
 */
export const MAX_PUBLIC_KEY_CHARS = 2048;
export const MIN_RSA_BITS = 3072;
const MAX_RSA_BITS = 16384;

export type ParsedPublicKey = { ok: true; type: "ssh-ed25519" | "ssh-rsa"; line: string } | { ok: false };
const BAD: ParsedPublicKey = { ok: false };

const isBase64Char = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
function strictBase64(s: string): Buffer | null {
  if (s.length === 0 || s.length % 4 !== 0) return null;
  let pad = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) { pad++; continue; }
    if (pad > 0 || !isBase64Char(c)) return null;
  }
  if (pad > 2) return null;
  const buf = Buffer.from(s, "base64");
  return buf.toString("base64") === s ? buf : null;
}

/** The length-prefixed strings of an SSH blob, or null when any length runs past the end. */
function fields(blob: Buffer): Buffer[] | null {
  const out: Buffer[] = [];
  let at = 0;
  while (at < blob.length) {
    if (at + 4 > blob.length) return null;
    const n = blob.readUInt32BE(at);
    at += 4;
    if (n > blob.length - at) return null;
    out.push(blob.subarray(at, at + n));
    at += n;
  }
  return out;
}

const bitLength = (mpint: Buffer): number => {
  let i = 0;
  while (i < mpint.length && mpint[i] === 0) i++;
  if (i === mpint.length) return 0;
  return (mpint.length - i) * 8 - Math.clz32(mpint[i]!) + 24;
};

export function parseOpenSshPublicKey(raw: unknown): ParsedPublicKey {
  if (typeof raw !== "string") return BAD;
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_PUBLIC_KEY_CHARS) return BAD;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return BAD; // one line, no control characters
  }
  const parts = text.split(" ");
  const type = parts[0];
  const b64 = parts[1];
  if ((type !== "ssh-ed25519" && type !== "ssh-rsa") || b64 === undefined) return BAD;
  const blob = strictBase64(b64);
  if (blob === null) return BAD;
  const f = fields(blob);
  if (f === null || f[0] === undefined || f[0].toString("latin1") !== type) return BAD;
  if (type === "ssh-ed25519") {
    if (f.length !== 2 || f[1]!.length !== 32) return BAD;
  } else {
    if (f.length !== 3) return BAD;
    const e = f[1]!;
    const n = f[2]!;
    const bits = bitLength(n);
    if (bits < MIN_RSA_BITS || bits > MAX_RSA_BITS) return BAD;
    // An exponent that is zero or even is not an RSA public exponent.
    if (e.length === 0 || (e[e.length - 1]! & 1) === 0 || (e.length === 1 && e[0] === 1)) return BAD;
  }
  return { ok: true, type, line: `${type} ${b64}` };
}
