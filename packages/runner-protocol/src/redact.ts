/**
 * Credential redaction. Applied to every string a runtime is about to hand
 * to `onEvent`, a thrown error, or a log call, so a secret that legitimately
 * has to sit in a spawned process's env (the owner's OAuth token, a
 * tenant's brokered key) never has to be readable in the emitted event
 * stream, an error message, or logs (Spec H04 pass/fail 7; fix-round item
 * 4 added shape-based redaction on top of exact-value redaction; fix-round
 * 2 item 6 fixed the vck_ pattern's truncated tail, added sk-ant-admin, and
 * made redactError preserve the error's class and recurse into `.cause`).
 */

const REDACTED = "[redacted]";

/** Replace every occurrence of any non-empty secret in `secrets` with a
 * fixed placeholder. Order-independent, exact substring match — this is a
 * safety net for known values, not a general secret-shape detector; pair it
 * with `redactShapes` below for values we never captured verbatim. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

/**
 * Token-shape pattern SOURCES (strings, not compiled `RegExp`s) for the
 * credential shapes this runtime's env can legitimately hold, matched
 * independently of whether we ever captured the exact value as a "known
 * secret" — e.g. a token that arrived inside model output text we never set
 * ourselves. Exported as named sources — not a single opaque array — so
 * `src/production/guard.ts` can import and test against the EXACT SAME
 * pattern this module redacts with (fix-round 2 item 2: the guard used to
 * have its own hand-rolled `startsWith` check that had quietly drifted from
 * this module's actual redaction shape).
 *
 * Kept as strings rather than pre-built `RegExp` objects because every one
 * of these gets used both for `.replace(/…/g, …)` (global) and for a plain
 * existence `.test(…)` (non-global) — sharing one `/g`-flagged `RegExp`
 * instance across repeated `.test()` calls is a classic footgun (a global
 * regex's `.test()` advances its own `lastIndex`, so alternating calls on
 * different strings silently return false on every other call). `compile()`
 * below always builds a fresh instance, so neither call site can trip it.
 *
 *   - `sk-ant-oat…`   — Claude Code subscription OAuth token.
 *   - `sk-ant-api…`   — a raw Anthropic API key.
 *   - `sk-ant-admin…` — an Anthropic admin API key.
 *   - `vck_…`         — a Vercel AI Gateway API key (confirmed prefix in
 *     the AI Gateway API-key documentation, which shows keys masked as
 *     `vck_••••1234`).
 *
 * Anchored on the prefix plus a run of token-alphabet characters — no fixed
 * length, since none of these shapes documents one, and requiring a long
 * tail avoids matching the bare prefix inside unrelated prose. The
 * character class includes `-` and `_`: fix-round 2 item 6 found the old
 * `vck_` pattern's class (`[A-Za-z0-9]` only) left a real key's `-`/`_`
 * characters — and everything after the first one — outside the match,
 * redacting only the token's head and leaving its tail printed in full.
 */
export const SK_ANT_OAT_PATTERN_SOURCE = "sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{10,}";
export const SK_ANT_API_PATTERN_SOURCE = "sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{10,}";
export const SK_ANT_ADMIN_PATTERN_SOURCE = "sk-ant-admin[0-9]{2}-[A-Za-z0-9_-]{10,}";
export const VCK_PATTERN_SOURCE = "vck_[A-Za-z0-9_-]{10,}";

/** A Google API key, a GitLab personal access token and an npm access token. Named here so that every list that masks can use the same sources. */
export const GOOGLE_API_KEY_PATTERN_SOURCE = "(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}";
export const GITLAB_PAT_PATTERN_SOURCE = "(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}";
export const NPM_TOKEN_PATTERN_SOURCE = "npm_[A-Za-z0-9]{36,}";

export const TOKEN_SHAPE_PATTERN_SOURCES: readonly string[] = [
  SK_ANT_OAT_PATTERN_SOURCE,
  SK_ANT_API_PATTERN_SOURCE,
  SK_ANT_ADMIN_PATTERN_SOURCE,
  VCK_PATTERN_SOURCE,
];

/**
 * OPS-T1: the shapes the telemetry logger adds on top of the four above (the engine's
 * `backend/redaction.py` patterns, this cloud's own shapes, and context secrets). A SEPARATE
 * list: `TOKEN_SHAPE_PATTERN_SOURCES` and the production guard's env-refusal lists are
 * untouched, while `redactShapes` applies both. Shapes that keep their label replace with
 * `$1[redacted]`. Every pattern must stay linear (CWE-1333): a literal anchor first, bounded
 * repetition before any required character; `test/redaction-timing.test.ts` enforces it.
 */
const JWT_SEGMENT_MAX = 16384;

export interface TelemetryShape {
  readonly name: string;
  readonly source: string;
  readonly flags: string;
  readonly replacement: string;
  /** When set, the match is KEPT if its value (group 2) plus the rest of the line (group 3, if any) is plain prose. */
  readonly prose?: boolean;
}

/** A credential word as a whole SEGMENT anywhere in a name: bounded before by the start, a non-alphanumeric
 * (`_ . -`) or a camel step, and after by the end, a non-alphanumeric or an upper-case step (apiKeyId); an
 * all-upper-case run ending in the word counts too (DBPASS). Boundaries are lookbehinds and lookaheads, with no
 * prefix quantifier, so a name of any length is found. Kept on purpose: not a whole segment (keyboard, bypass,
 * passport), TOKENS plural (max_tokens), and the word followed directly by a measurement segment (token_count,
 * token_limit, KEY_TYPE). The tail after the word is bounded, as on main. */
const CRED_WORDS = ["KEY", "KEYS", "APIKEY", "APIKEYS", "TOKEN", "SECRET", "SECRETS", "PASSWORD", "PASSWORDS", "PASSWD", "PASS", "PWD", "CREDENTIAL", "CREDENTIALS"];
const MEASURE_WORDS = ["COUNT", "COUNTS", "LIMIT", "LEN", "LENGTH", "SIZE", "TYPE", "TTL"];
const anyCase = (w: string): string => w.replace(/./g, (c) => `[${c}${c.toLowerCase()}]`);
const capitalised = (w: string): string => w[0] + w.slice(1).toLowerCase();
const CRED_NAME =
  `(?:(?<![A-Za-z0-9])(?:${CRED_WORDS.map((w) => w.toLowerCase()).join("|")})(?![a-z])` +
  `|(?:(?<=[a-z0-9])|(?<![A-Za-z0-9]))(?:${CRED_WORDS.map(capitalised).join("|")})(?![a-z])` +
  `|(?<![a-z])(?:${CRED_WORDS.join("|")})(?![A-Za-z]))` +
  `(?![_.-]?(?:${MEASURE_WORDS.map(anyCase).join("|")})(?![A-Za-z0-9]))`;
// Atomic (a lookahead capture, group 2): the run before the delimiter is read once, never re-scanned by backtracking.
const NAME_TAIL = String.raw`(?=([A-Za-z0-9_.-]{0,64}))\2`;
/** A quoted value (quotes may carry up to 8 backslashes; group 3 is the opener) or, failing that, `unquoted`.
 * The quoted body may cross newlines (a PEM key) and runs to its closing quote or, if there is none, to the end
 * of the string (fail closed). Each character is consumed once, so it stays linear. */
const quotedOr = (unquoted: string): string =>
  String.raw`(?:(\\{0,8}["'])(?:(?!\3)(?:\\[^]|[^\\]))*(?:\3)?|${unquoted})`;

const PROSE = /^[A-Za-z]{1,15}[.,;!?]?(?:[ \t]+[A-Za-z]{1,15}[.,;!?]?){2,}$/;
const AUTH_SCHEME = /^(?:basic|bearer|digest|negotiate|ntlm|token|hmac|apikey|api-key|oauth|jwt|mac|hawk|bot)\b/i;
/** Plain prose: three or more letters-only words (none over 15 letters, a trailing . , ; ! ? allowed), nothing
 * else, at most 256 characters, and not a scheme word followed by a token. Everything else is a secret. Only
 * header values and a Bearer value may be prose; a value after a credential NAME never is. */
function isProse(text: string): boolean {
  const t = text.trimEnd();
  return t.length <= 256 && PROSE.test(t) && !AUTH_SCHEME.test(t);
}

export const TELEMETRY_SHAPES: readonly TelemetryShape[] = [
  { name: "github_pat", source: "github_pat_[A-Za-z0-9_]{36,}", flags: "g", replacement: REDACTED },
  { name: "github_prefixed_token", source: "gh[pshour]_[A-Za-z0-9]{36,}", flags: "g", replacement: REDACTED },
  // A Hetzner Cloud API token: exactly 64 letters and digits, no prefix. A run that is all hex (a sha-256 digest) is not one, so it is kept; a token with no digit is still redacted.
  { name: "hetzner_token", source: "(?<![A-Za-z0-9])(?=[A-Za-z0-9]{0,63}[G-Zg-z])[A-Za-z0-9]{64}(?![A-Za-z0-9])", flags: "g", replacement: REDACTED },
  {
    // A bare 40-hex run is a git SHA, so the classic PAT form needs a token-context keyword before it.
    name: "classic_gh_pat",
    source:
      "((?:Authorization\\s{0,16}:\\s{0,16}token\\s{1,16})|(?:x-access-token\\s{0,16}:\\s{0,16})|(?:(?:token|pat|github[_-]token|gh[_-]token|x[_-]auth[_-]token)\\s{0,16}[=:]\\s{0,16}))" +
      "[0-9a-f]{40}(?![0-9a-f])",
    flags: "gi",
    replacement: `$1${REDACTED}`,
  },
  { name: "slack_token", source: "xox[pbar]-[A-Za-z0-9-]{10,}", flags: "g", replacement: REDACTED },
  { name: "sk_ant_key", source: "sk-ant-[A-Za-z0-9_-]{20,}", flags: "g", replacement: REDACTED },
  // G2: the whole sk-ant family, whatever its kind word, with a short tail too (the pattern above needs 20+ characters,
  // so an invented `sk-ant-zzz42-` variant with a shorter tail would slip past it). Kind and digits are bounded.
  { name: "sk_ant_family", source: "sk-ant-[a-z]{1,32}[0-9]{0,8}-[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  // PH-4.1 F8: a bare PEM private-key block (`cat deploy_key`), with no credential name in front. From the BEGIN line to its END line when there is
  // one; a block with no END (cut off) is redacted to the end of its body, so a truncated key fails closed. The body is base64, PEM headers
  // (`Proc-Type: 4,ENCRYPTED`) and the backslash of a JSON-escaped newline; a hyphen is part of it only when it is not the start of a `-----` marker,
  // so the body never runs through the END line into the text after it. Every alternative starts with a different character (linear), the body is
  // capped at 16384 characters, and the label before `PRIVATE KEY` is at most 32 letters and spaces.
  {
    name: "pem_private_key",
    source: "-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----(?:[A-Za-z0-9+/=\\s:,.\\\\]|-(?!-)){0,16384}(?:-----END [A-Z ]{0,32}PRIVATE KEY-----)?",
    flags: "g",
    replacement: REDACTED,
  },
  // G2: GitHub app and personal tokens with a short tail (the shape above needs 36+), and the runner registration code.
  { name: "github_short_token", source: "gh[ps]_[A-Za-z0-9]{10,}", flags: "g", replacement: REDACTED },
  { name: "fxrr", source: "fxrr_[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  { name: "fxrp", source: "fxrp_[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  // OpenAI: `sk-proj-...`, and legacy `sk-` + 32+ alphanumerics after a non-token char ("task-force" never matches).
  { name: "openai_proj_key", source: "sk-proj-[A-Za-z0-9_-]{20,}", flags: "g", replacement: REDACTED },
  { name: "openai_legacy_key", source: "(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{32,}", flags: "g", replacement: REDACTED },
  { name: "aws_access_key", source: "(?:AKIA|ASIA)[0-9A-Z]{16}", flags: "g", replacement: REDACTED },
  { name: "google_api_key", source: GOOGLE_API_KEY_PATTERN_SOURCE, flags: "g", replacement: REDACTED },
  { name: "gitlab_pat", source: GITLAB_PAT_PATTERN_SOURCE, flags: "g", replacement: REDACTED },
  { name: "npm_token", source: NPM_TOKEN_PATTERN_SOURCE, flags: "g", replacement: REDACTED },
  // Bounded userinfo: an unbounded `[^@\s]+` before a required `@` is quadratic on "postgres://postgres://...".
  { name: "postgres_uri", source: "postgres(?:ql)?://[^@\\s]{1,256}@[^\\s\"']+", flags: "g", replacement: REDACTED },
  { name: "fxat", source: "fxat_[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  { name: "vercel_token", source: "vc[pia]_[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  { name: "whsec", source: "whsec_[A-Za-z0-9+/=_-]{10,}", flags: "g", replacement: REDACTED },
  { name: "stripe_key", source: "(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}", flags: "g", replacement: REDACTED },
  {
    name: "session_cookie",
    source: "(__Host-fx(?:_ops)?_session=)[^\\s;,\"'\\\\]+",
    flags: "g",
    replacement: `$1${REDACTED}`,
  },
  { name: "gh_token_env", source: "GH_TOKEN=[^\\s\"']+", flags: "g", replacement: `GH_TOKEN=${REDACTED}` },
  {
    name: "bearer_token",
    source: "(Bearer\\s{1,64})([A-Za-z0-9\\-._~+/]+=*)(?=([^\\r\\n\"']{0,257}))",
    flags: "gi",
    replacement: `Bearer ${REDACTED}`,
    prose: true,
  },
  // The lookbehind allows a start only at the head of a token-character run: "eyJeyJeyJ..." has one
  // start, not one per "eyJ" (the unanchored form was quadratic, 26 s at 240k characters).
  {
    name: "jwt_token",
    source: `(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{1,${JWT_SEGMENT_MAX}}\\.[A-Za-z0-9_-]{1,${JWT_SEGMENT_MAX}}(?:\\.[A-Za-z0-9_-]{0,${JWT_SEGMENT_MAX}})?`,
    flags: "g",
    replacement: REDACTED,
  },
  // CONTEXT secrets: the VALUE is redacted by where it sits, whatever it looks like.
  // URL query parameters with a credential-ish name.
  {
    name: "url_query_secret",
    source: "([?&;](?:access_token|token|api_key|apikey|key|secret|password|auth)=)[^&\\s#\"']+",
    flags: "gi",
    replacement: `$1${REDACTED}`,
  },
  // URL userinfo, "scheme://user:PASS@host".
  { name: "url_userinfo", source: "(?<=://)([^\\s:/@]{0,256}:)[^\\s@/]{1,256}(?=@)", flags: "g", replacement: `$1${REDACTED}` },
  // Header values (the rest of the line, or up to a closing quote when JSON-encoded; quotes may be backslash-escaped).
  {
    name: "secret_header",
    source:
      "\\b((?:authorization|x-api-key|api-key|x-auth-token|set-cookie|cookie)\\\\{0,8}[\"']?\\s{0,8}[:=]\\s{0,8}\\\\{0,8}[\"']?)([^\\r\\n\"']+)",
    flags: "gi",
    replacement: `$1${REDACTED}`,
    prose: true,
  },
  // CREDENTIAL-NAMED values: NAME=value, `NAME: value` (rest of the line) and JSON "NAME": "value" (the whole string).
  { name: "env_secret", source: `(${CRED_NAME}${NAME_TAIL}[ \\t]{0,8}={1,3}[ \\t]{0,8})${quotedOr(String.raw`[^\s"'&;]+`)}`, flags: "g", replacement: `$1${REDACTED}` },
  { name: "label_secret", source: `(${CRED_NAME}${NAME_TAIL}\\s{0,8}:\\s{0,8})${quotedOr(String.raw`[^\r\n]+`)}`, flags: "g", replacement: `$1${REDACTED}` },
  {
    name: "json_secret",
    source: `(${CRED_NAME}${NAME_TAIL}\\\\{0,8}["']\\s{0,8}:\\s{0,8}(\\\\{0,8}["']))(?:(?!\\3)(?:\\\\[^]|[^\\\\]))*`,
    flags: "g",
    replacement: `$1${REDACTED}`,
  },
];

export const TELEMETRY_SHAPE_PATTERN_SOURCES: readonly string[] = TELEMETRY_SHAPES.map((shape) => shape.source);

function compile(source: string, flags: string): RegExp {
  return new RegExp(source, flags);
}

/** True if `text` contains a substring matching `patternSource` ANYWHERE —
 * not just as a prefix or a full match (fix-round 2 item 2: the guard's old
 * `value.startsWith(prefix)` check let `"Bearer sk-ant-oat01-…"` or
 * `" sk-ant-oat01-…"` through). Builds a fresh non-global `RegExp` per call
 * — see the module doc comment above for why a shared `/g` instance would
 * be unsafe here. */
export function matchesShape(text: string, patternSource: string): boolean {
  return compile(patternSource, "").test(text);
}

/** Strings are scanned in windows of this many characters (CWE-1333: no input can make one regex
 * run span an unbounded text). Nothing is dropped: the whole string comes back, redacted. */
export const SCAN_CHUNK_CHARS = 64 * 1024;
/** Look-ahead past a window's chunk, so a match that starts inside the chunk is seen whole. The
 * longest span a bounded pattern needs is the JWT (three segments of JWT_SEGMENT_MAX plus two dots
 * and `eyJ`); every other bounded span (userinfo 514, Bearer 70, ...) is far smaller. Patterns with
 * an unbounded tail are handled by growing the window instead (see `replaceChunked`). */
export const SCAN_OVERLAP_CHARS = 3 * JWT_SEGMENT_MAX + 256;
/** Characters of look-behind kept so the lookbehind patterns (JWT, userinfo, legacy `sk-`) see the
 * same context they would in an unchunked scan; the longest lookbehind is `://`. */
const SCAN_CONTEXT_CHARS = 3;
/** A match that ends within this many characters of its window's end may have been cut short by the window,
 * not by the pattern, so the window is regrown. The pattern with the longest look-ahead is a quoted body: it
 * stops where its closing delimiter (up to 8 backslashes plus a quote, 9 characters) or an escape pair
 * (backslash plus the escaped character) is only partly inside the window. Such a stop lies at most 8
 * characters from the end (a delimiter of 9 with 8 present) or 1 (a lone trailing backslash), so
 * `e > win.length - 9` catches every one; matches ending earlier were ended by the text itself. */
const SCAN_END_MARGIN = 9;

/** `text.replace(new RegExp(source, flags), replacement)` for a global pattern, run window by window.
 * Matches are taken in order and never overlap, exactly as in one unchunked pass. A match that
 * reaches the end of its window might continue past it, so the window restarts at that match with
 * twice the reach (amortised linear); a match that starts in the chunk always fits in the overlap. */
function replaceChunked(text: string, source: string, flags: string, replacement: string, prose = false): string {
  const base = SCAN_CHUNK_CHARS + SCAN_OVERLAP_CHARS;
  if (text.length <= base && !prose) return text.replace(compile(source, flags), replacement);
  const expand = (m: RegExpMatchArray): string =>
    prose && isProse((m[2] ?? "") + (m[3] ?? "")) ? m[0] : replacement.startsWith("$1") ? (m[1] ?? "") + replacement.slice(2) : replacement;
  let out = "";
  let pos = 0;
  let reach = base;
  while (pos < text.length) {
    const from = Math.max(0, pos - SCAN_CONTEXT_CHARS);
    const ctx = pos - from;
    const win = text.slice(from, Math.min(text.length, pos + reach));
    const last = from + win.length === text.length;
    let cursor = ctx;
    let regrow = false;
    for (const m of win.matchAll(compile(source, flags))) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      if (s < ctx) continue;
      if (!last && s - ctx >= SCAN_CHUNK_CHARS) break;
      if (!last && e > win.length - SCAN_END_MARGIN) {
        out += win.slice(cursor, s);
        pos = from + s;
        reach *= 2;
        regrow = true;
        break;
      }
      out += win.slice(cursor, s) + expand(m);
      cursor = e;
    }
    if (regrow) continue;
    const next = last ? text.length : Math.max(pos + SCAN_CHUNK_CHARS, from + cursor);
    out += win.slice(cursor, next - from);
    pos = next;
    reach = base;
  }
  return out;
}

/**
 * The shapes that stop a change from being published: the ones that are secrets by their own form, plus three of the context forms. The heuristics that read a
 * credential word, `NAME=value`, a JSON key or a header are left out: ordinary code and tests match them all the time.
 */
const PUBLISH_CONTEXT_NAMES: readonly string[] = ["hetzner_token", "classic_gh_pat", "gh_token_env"];
const refusesPublish = (name: string): boolean => HIGH_CONFIDENCE_NAMES.includes(name) || PUBLISH_CONTEXT_NAMES.includes(name);

/** The two shapes that read the password of an address. */
const ADDRESS_SHAPES: readonly string[] = ["url_userinfo", "postgres_uri"];

/** Hosts an address may carry a password for: this machine, and the names reserved for examples and tests. Compared whole, or as the end after a dot. */
const HARMLESS_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
const RESERVED_TOP_NAMES: readonly string[] = ["test", "invalid", "localhost"];
/** The `example` domain is reserved under these three endings. */
const EXAMPLE_ENDINGS: readonly string[] = ["com", "org", "net"];

function harmlessHost(hostAndPort: string): boolean {
  const parts = /^(\[::1\]|[A-Za-z0-9.-]{1,253})(?::(?:\d{1,5}|\$\{[A-Za-z_][A-Za-z0-9_.]{0,64}\}))?$/.exec(hostAndPort.replace(/[),;.]+$/, ""));
  if (parts === null) return false;
  const host = parts[1]!.toLowerCase();
  const labels = host.split(".");
  const example = labels.length >= 2 && labels.at(-2) === "example" && EXAMPLE_ENDINGS.includes(labels.at(-1)!);
  return HARMLESS_HOSTS.includes(host) || RESERVED_TOP_NAMES.includes(labels.at(-1)!) || example;
}

/**
 * A password that is only a reference to one (`${token}`, `$TOKEN`, `***`) is no key: code that builds an address from a variable is ordinary. Inside
 * `${…}` a shell default or alternative (`:-`, `:=`, `:+` and the forms without the colon) and quotes carry a value of their own, so those are not.
 */
const REFERENCE_ONLY = /^(?:\$\{(?![^{}]{0,200}:[-=+])(?![A-Za-z_][A-Za-z0-9_]{0,100}[-=+])[^{}"'`]{0,200}\}|\$[A-Za-z_][A-Za-z0-9_]{0,100}|\*{1,100})$/;

/**
 * The text with the user and password taken out of every address whose host is harmless, or whose password is only a reference. The host is what follows the
 * LAST `@` of the authority.
 */
function withoutHarmlessUserinfo(text: string): string {
  return text.replace(/:\/\/([^\s/?#"'`<>]{1,600})/g, (whole: string, authority: string) => {
    const at = authority.lastIndexOf("@");
    if (at < 0) return whole;
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    const harmless = harmlessHost(authority.slice(at + 1)) || (colon >= 0 && REFERENCE_ONLY.test(userinfo.slice(colon + 1)));
    return harmless ? `://${authority.slice(at + 1)}` : whole;
  });
}

/**
 * What the bare 64-character shape would take out of a hash: the value of a `sha256-`/`sha384-`/`sha512-` integrity, and a base64 value of 80 characters or
 * more. A token between slashes or before one makes a shorter run. A run does not begin after `.`, `:`, `-` or `_`, so the path of a host's address is not
 * read as base64, however long it is.
 */
const HASH_PIECES = /(?<=sha(?:256|384|512)-)[A-Za-z0-9+/]{1,200}={0,2}|(?<![A-Za-z0-9+/=.:_-])[A-Za-z0-9+/]{80,}={0,2}/g;

/** What each shape reads: the text, less what that shape would wrongly take for a key. */
function readFor(shape: string, text: string): string {
  if (shape === "hetzner_token") return text.replace(HASH_PIECES, " ");
  if (ADDRESS_SHAPES.includes(shape)) return withoutHarmlessUserinfo(text);
  return text;
}

/**
 * What publishing reads for `GH_TOKEN=` in place of the masking shape: a value that looks like a token has to follow, so code that writes the name, a
 * variable or a command does not stop a change. A shell default (`${X:-…}`) and a command's argument (`$(echo …)`) are read.
 */
const PUBLISH_GH_TOKEN =
  "GH_TOKEN=[\"'`\\\\]{0,4}(?:\\$[({][^)}{/\\r\\n]{0,200}?)?[\"'`\\\\ ]{0,4}(?:[A-Za-z0-9]{1,12}[._]){0,3}(?=[A-Za-z0-9]{0,200}?[0-9])[A-Za-z0-9]{20,}";

/** Formats with a prefix of their own that only publishing refuses; masking is left as it is. */
const PUBLISH_ONLY_SHAPES: ReadonlyArray<readonly [name: string, source: string]> = [
  ["sendgrid_key", "(?<![A-Za-z0-9_-])SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}"],
  ["digitalocean_token", "(?<![A-Za-z0-9_-])do[opr]_v1_[a-f0-9]{64}"],
  ["openai_service_key", "(?<![A-Za-z0-9_-])sk-svcacct-[A-Za-z0-9_-]{20,}"],
  ["slack_app_token", "(?<![A-Za-z0-9_-])xapp-[0-9]-[A-Za-z0-9-]{20,}"],
  // With a digit, so that an ordinary name that begins `npg_` is not one.
  ["neon_password", "(?<![A-Za-z0-9_-])npg_(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{12,}"],
];

/**
 * The name of the first key shape in the text that stops publishing, or null. Never returns or keeps any of the text. A token of the four token patterns is
 * `platform_token`.
 */
export function publishKeyShape(text: string): string | null {
  for (const source of TOKEN_SHAPE_PATTERN_SOURCES) if (replaceChunked(text, source, "g", REDACTED) !== text) return "platform_token";
  for (const shape of TELEMETRY_SHAPES) {
    if (!refusesPublish(shape.name)) continue;
    const read = readFor(shape.name, text);
    const source = shape.name === "gh_token_env" ? PUBLISH_GH_TOKEN : shape.source;
    if (replaceChunked(read, source, shape.flags, REDACTED, shape.prose) !== read) return shape.name;
  }
  for (const [name, source] of PUBLISH_ONLY_SHAPES) if (replaceChunked(text, source, "g", REDACTED) !== text) return name;
  return null;
}

/** Redact every substring matching a known credential shape, regardless of
 * whether its exact value was ever captured as a "known secret". */
export function redactShapes(text: string): string {
  return redactWith(text, TELEMETRY_SHAPES);
}

function redactWith(text: string, shapes: readonly TelemetryShape[]): string {
  let out = text;
  for (const source of TOKEN_SHAPE_PATTERN_SOURCES) {
    out = replaceChunked(out, source, "g", REDACTED);
  }
  for (const shape of shapes) {
    out = replaceChunked(out, shape.source, shape.flags, shape.replacement, shape.prose);
  }
  return out;
}

/**
 * Shapes that are masked and are never a reason to refuse, block or hold work. A Google API key stands in many web apps' own config by design (Firebase, Maps).
 */
export const MASK_ONLY_NAMES: readonly string[] = ["google_api_key"];

/** True when a shape that may refuse something stands in the text: what `redactShapes` would change, less the mask-only shapes. Every refusal asks this. */
export function hasRefusedShape(text: string): boolean {
  return redactWith(text, TELEMETRY_SHAPES.filter((shape) => !MASK_ONLY_NAMES.includes(shape.name))) !== text;
}

/**
 * PH-4.1 F7: the shapes that are secrets by their own form, whatever the words around them: prefixed tokens, a JWT, a PEM private key, URL userinfo and a
 * postgres URI. A SUBSET of the lists above (never a second list: it is picked out of them by name and source). It leaves out the heuristics that read
 * a credential word, `NAME=value`, a JSON key, a header or a bare 64-character run, which also match ordinary notes ("API key: rotate monthly").
 */
export const HIGH_CONFIDENCE_NAMES: readonly string[] = [
  "github_pat", "github_prefixed_token", "slack_token", "sk_ant_key", "sk_ant_family", "pem_private_key", "github_short_token", "fxrr", "fxrp",
  "openai_proj_key", "openai_legacy_key", "aws_access_key", "postgres_uri", "fxat", "vercel_token", "whsec", "stripe_key", "jwt_token", "url_userinfo",
  "gitlab_pat", "npm_token",
];
export const HIGH_CONFIDENCE_SHAPES: readonly TelemetryShape[] = Object.freeze(TELEMETRY_SHAPES.filter((shape) => HIGH_CONFIDENCE_NAMES.includes(shape.name)));

/** What a look for a key shown in pieces masks: the high-confidence shapes and the mask-only ones. For masking only, never to refuse. */
export const SPLIT_MASK_SHAPES: readonly TelemetryShape[] = Object.freeze(TELEMETRY_SHAPES.filter((shape) => HIGH_CONFIDENCE_NAMES.includes(shape.name) || MASK_ONLY_NAMES.includes(shape.name)));

/** True when `text` holds a high-confidence secret shape (`HIGH_CONFIDENCE_SHAPES` and the token shape list). Read in windows like `redactShapes`. */
export function hasHighConfidenceSecret(text: string): boolean {
  for (const source of TOKEN_SHAPE_PATTERN_SOURCES) if (replaceChunked(text, source, "g", REDACTED) !== text) return true;
  for (const shape of HIGH_CONFIDENCE_SHAPES) if (replaceChunked(text, shape.source, shape.flags, shape.replacement, shape.prose) !== text) return true;
  return false;
}

/** `redactSecrets` (known exact values) followed by `redactShapes`
 * (credential-shaped values generally) — the combination every emission
 * path in this package uses. */
export function redactText(text: string, secrets: readonly (string | undefined)[]): string {
  return redactShapes(redactSecrets(text, secrets));
}

/** Recursively redact every string value in a JSON-like structure with
 * `redactText`. Used to sanitize a `NormalizedEvent` (or any object) before
 * it is emitted or logged. */
export function redactDeep<T>(value: T, secrets: readonly (string | undefined)[]): T {
  const activeSecrets = secrets.filter((secret): secret is string => Boolean(secret));
  return redactAny(value, activeSecrets) as T;
}

function redactAny(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAny(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactAny(val, secrets);
    }
    return result;
  }
  return value;
}

/** Recursively redact an error's `.cause` chain — a `cause` may itself be an
 * `Error` (redact it the same way, preserving ITS class too), a string, or
 * any other JSON-ish value. */
function redactCause(cause: unknown, secrets: readonly (string | undefined)[]): unknown {
  if (cause instanceof Error) return redactError(cause, secrets);
  if (typeof cause === "string") return redactText(cause, secrets);
  if (cause !== null && typeof cause === "object") return redactDeep(cause, secrets);
  return cause;
}

/**
 * Redact a thrown/caught error's message, stack, and (recursively) its
 * `.cause` before it is rethrown, logged, or otherwise surfaced — an error
 * from a spawned process can legitimately quote its own env or command
 * line, which is exactly where a credential would otherwise leak.
 *
 * Preserves the error's actual prototype/class (fix-round 2 item 6): the
 * previous version collapsed every redacted error to a plain `Error` with
 * `.name` copied over as a string, so `redactError(err) instanceof
 * LocalRunnerRefused` was false even when `err` was one — a caller
 * upstream of a redaction point (e.g. a test, or future orchestration code)
 * that does an `instanceof` check on a specific error class would silently
 * stop matching the moment that error passed through redaction. Builds via
 * `Object.create(Object.getPrototypeOf(error))` rather than calling the
 * original constructor, since a constructor might require arguments this
 * function doesn't have.
 */
export function redactError(error: unknown, secrets: readonly (string | undefined)[]): Error {
  if (error instanceof Error) {
    const redacted = Object.create(Object.getPrototypeOf(error)) as Error & { cause?: unknown };
    redacted.message = redactText(error.message, secrets);
    redacted.name = error.name;
    if (error.stack) redacted.stack = redactText(error.stack, secrets);
    if ("cause" in error) {
      redacted.cause = redactCause((error as { cause?: unknown }).cause, secrets);
    }
    return redacted;
  }
  return new Error(redactText(String(error), secrets));
}
