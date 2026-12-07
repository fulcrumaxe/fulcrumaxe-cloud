/**
 * Reads the first bytes a client sends through a tunnel and answers one question: is this a TLS ClientHello that names exactly one server, and is it
 * the one the tunnel was opened for. Nothing is intercepted or terminated; the caller forwards the bytes unchanged when the answer is `ok`.
 * Anything it cannot read as a plain, complete ClientHello is `bad` (no SNI, a second SNI, ECH, ESNI, non-TLS bytes, a hello over 16 KiB).
 */
export const MAX_HELLO_BYTES = 16 * 1024;
const EXT_SERVER_NAME = 0x0000;
// The ECH extension (0xfe0d) and its draft codepoints (0xfe08 to 0xfe0c).
const EXT_ECH_FIRST = 0xfe08;
const EXT_ECH_LAST = 0xfe0d;
/** A hello spread over more records than this is refused, so a one-byte-record drip cannot make each data event re-parse a long list. */
export const MAX_HELLO_RECORDS = 64;
const EXT_ESNI = 0xffce;

export type HelloResult = { status: "need_more" } | { status: "bad"; why: "not_tls" | "malformed" | "too_big" | "ech" | "no_sni" } | { status: "ok"; sni: string };

export function readClientHello(input: Buffer): HelloResult {
  // Gather the handshake bytes from consecutive handshake records (a hello may span several).
  let at = 0;
  const parts: Buffer[] = [];
  let have = 0;
  let want = -1;
  let records = 0;
  for (;;) {
    const left = input.length - at;
    if ((left >= 1 && input[at] !== 0x16) || (left >= 2 && input[at + 1] !== 3)) return { status: "bad", why: "not_tls" };
    if (left < 5) return { status: "need_more" };
    records += 1;
    if (records > MAX_HELLO_RECORDS) return { status: "bad", why: "malformed" };
    const len = input.readUInt16BE(at + 3);
    if (len === 0 || len > MAX_HELLO_BYTES) return { status: "bad", why: "malformed" };
    if (input.length - at - 5 < len) return { status: "need_more" };
    parts.push(input.subarray(at + 5, at + 5 + len));
    have += len;
    at += 5 + len;
    if (want < 0 && have >= 4) {
      const head = Buffer.concat(parts);
      if (head[0] !== 1) return { status: "bad", why: "malformed" };
      want = 4 + head.readUIntBE(1, 3);
      if (want > MAX_HELLO_BYTES) return { status: "bad", why: "too_big" };
    }
    if (want >= 0 && have >= want) break;
  }
  return parseBody(Buffer.concat(parts).subarray(4, want));
}

function parseBody(b: Buffer): HelloResult {
  const bad: HelloResult = { status: "bad", why: "malformed" };
  let p = 34; // version(2) + random(32)
  const skip = (lenBytes: 1 | 2): boolean => {
    if (p + lenBytes > b.length) return false;
    const n = lenBytes === 1 ? b.readUInt8(p) : b.readUInt16BE(p);
    p += lenBytes + n;
    return p <= b.length;
  };
  if (b.length < p || !skip(1) || !skip(2) || !skip(1)) return bad; // session id, cipher suites, compression
  if (p + 2 > b.length) return { status: "bad", why: "no_sni" };
  const extEnd = p + 2 + b.readUInt16BE(p);
  p += 2;
  if (extEnd !== b.length) return bad;
  const seen = new Set<number>();
  let sni: string | undefined;
  while (p < extEnd) {
    if (p + 4 > extEnd) return bad;
    const type = b.readUInt16BE(p);
    const len = b.readUInt16BE(p + 2);
    const body = b.subarray(p + 4, p + 4 + len);
    if (p + 4 + len > extEnd || seen.has(type)) return bad;
    seen.add(type);
    p += 4 + len;
    if ((type >= EXT_ECH_FIRST && type <= EXT_ECH_LAST) || type === EXT_ESNI) return { status: "bad", why: "ech" };
    if (type !== EXT_SERVER_NAME) continue;
    // server_name_list: exactly one entry, of type host_name (0), that fills the list.
    if (body.length < 5 || body.readUInt16BE(0) !== body.length - 2 || body[2] !== 0 || body.readUInt16BE(3) !== body.length - 5) return bad;
    const name = body.subarray(5);
    if (name.length === 0 || name.some((c) => c < 0x21 || c > 0x7e)) return bad;
    sni = name.toString("ascii").toLowerCase();
  }
  return sni === undefined ? { status: "bad", why: "no_sni" } : { status: "ok", sni };
}
