/**
 * Redaction applied to a `run_events.payload` value BEFORE it is ever
 * written to Postgres (D#2 H11, corrected by D#31 comment 18494573 (C5):
 * "Redaction at source: events are redacted before insert into
 * run_events for injected fake secrets ... A test inserts events
 * containing each and asserts the stored payload and the stream both
 * lack them.").
 *
 * Shape-based only -- unlike `packages/runtime/src/redact.ts` (which also
 * strips a caller-supplied list of exact known-secret strings for the
 * local runner's own onEvent/log path), this module never sees the
 * plaintext of a customer's model key or an installation token as a
 * "known value" to blacklist; the only thing it can do at this layer is
 * recognize a credential BY SHAPE and strip it, so that is the whole
 * contract here.
 *
 * Patterns, one per H11 criterion 2 (plus the D#31/D#37 additions the
 * Spec correction folded in):
 *   - `vck_...`   -- a Vercel AI Gateway API key ("the gateway key"),
 *     same shape `packages/runtime/src/redact.ts` already redacts.
 *   - `ghs_...`   -- a GitHub App installation token.
 *   - `sk_live_.../sk_test_...` -- a Stripe secret key.
 *   - `whsec_...` -- a webhook signing secret (Stripe's own, and D#31
 *     API-4's `FX_WEBHOOK_KEK_V1`-sealed secrets use the same prefix
 *     convention; D#37 correction C4 adds this exact source to the
 *     workspace's own secret-pattern list).
 *   - `fxat_...`  -- a D#31 API token (D#37 correction C4's own source).
 *   - a JWT-shaped string -- three base64url segments, the first
 *     starting `eyJ` (base64 for `{"`).
 *   - D#31 API-5b fix round 1 (security S1), aligned with the shapes the
 *     runtime redactor and the site-kit leak scanner already recognise:
 *     GitHub tokens `ghp_`/`gho_`/`ghu_`/`ghr_` and `github_pat_`,
 *     Anthropic keys `sk-ant-...` (api/oat/admin and the bare prefix),
 *     and AWS access key ids `AKIA...`/`ASIA...`.
 *
 * Both string VALUES and object KEYS are rewritten: a payload that uses a
 * secret as a key name is as much a leak as one that uses it as a value.
 *
 * Exported as a plain function over a JSON-like value (not tied to any
 * one caller's "known secrets" list) so the Spec's own reuse note holds
 * without an extra indirection: "Recorded fixtures: capture from runner
 * (a) with haiku, check them in under packages/runtime/fixtures, and
 * redact before commit. The H11 redaction function is reused for this."
 */

import { GITLAB_PAT_PATTERN_SOURCE, GOOGLE_API_KEY_PATTERN_SOURCE, NPM_TOKEN_PATTERN_SOURCE, TELEMETRY_SHAPES } from '@fulcrumaxe/runner-protocol';

const REDACTED = '[redacted]';

/** Pattern SOURCES (strings, not compiled `RegExp`s) -- see
 * `packages/runtime/src/redact.ts`'s doc comment for why: every one of
 * these is used both `.replace(/…/g, …)` (global) here and potentially
 * `.test(…)` elsewhere, and sharing one `/g`-flagged instance across
 * calls is unsafe (a global regex's `.test()` advances its own
 * `lastIndex`). No fixed tail length is required for any of these --
 * requiring a long-enough run of token-alphabet characters avoids
 * matching a bare prefix inside unrelated prose without hard-coding a
 * length none of these shapes actually documents. */
export const AI_GATEWAY_KEY_PATTERN_SOURCE = 'vck_[A-Za-z0-9_-]{10,}';
export const GH_INSTALLATION_TOKEN_PATTERN_SOURCE = 'ghs_[A-Za-z0-9]{20,}';
export const STRIPE_SECRET_KEY_PATTERN_SOURCE = 'sk_(?:live|test)_[A-Za-z0-9]{10,}';
/** D#37 correction C4's own source, verbatim (`fxat_[0-9A-Za-z]{49}` --
 * matches `packages/api/src/tokens/format.ts`'s `TOKEN_FORMAT_RE`, whose
 * anchored form is `fxat_` + 43 + 6 = 49 token characters). */
export const API_TOKEN_PATTERN_SOURCE = 'fxat_[0-9A-Za-z]{49}';
/** D#37 correction C4's own source, verbatim. Covers both a Stripe
 * webhook secret and a D#31 API-4 webhook secret -- same prefix
 * convention, same shape. */
export const WEBHOOK_SECRET_PATTERN_SOURCE = 'whsec_[0-9A-Za-z+/=_-]{20,}';
/**
 * Three base64url segments, the first starting `eyJ` (base64 for the two ASCII bytes `{"`, i.e. every JSON JWT header).
 * The lookbehind leaves only the first `eyJ` in a run of token characters (a later one can succeed only where the first
 * does), so the time grows with the length of the text and not with its square. What stands in front of it (a name glued
 * to the token, as in `x_eyJ...`) is kept.
 */
export const JWT_SHAPE_PATTERN_SOURCE = 'eyJ(?<!eyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}';

/** GitHub user/OAuth/refresh/personal tokens (`ghs_` installation tokens have their own source above). */
export const GH_TOKEN_PATTERN_SOURCE = 'gh[pour]_[A-Za-z0-9]{20,}';
/** GitHub fine-grained personal access token. */
export const GH_FINE_GRAINED_PAT_PATTERN_SOURCE = 'github_pat_[A-Za-z0-9_]{20,}';
/** Anthropic API / OAuth / admin keys, and any other `sk-ant-` key (`sk-ant-api03-...`). */
export const ANTHROPIC_KEY_PATTERN_SOURCE = 'sk-ant-[A-Za-z0-9_-]{10,}';
/** AWS access key id (long-term `AKIA`, temporary `ASIA`). */
export const AWS_ACCESS_KEY_PATTERN_SOURCE = '(?:AKIA|ASIA)[0-9A-Z]{16}';

/** D#845 MC-2: a Hetzner Cloud API token, exactly 64 letters and digits with no prefix. A run with no non-hex letter (a sha-256 digest) is not one, so it is kept; a token with no digit is still redacted. */
export const HETZNER_TOKEN_PATTERN_SOURCE = '(?<![A-Za-z0-9])(?=[A-Za-z0-9]{0,63}[G-Zg-z])[A-Za-z0-9]{64}(?![A-Za-z0-9])';

export const RUN_EVENT_SECRET_PATTERN_SOURCES: readonly string[] = [
  AI_GATEWAY_KEY_PATTERN_SOURCE,
  GH_INSTALLATION_TOKEN_PATTERN_SOURCE,
  STRIPE_SECRET_KEY_PATTERN_SOURCE,
  WEBHOOK_SECRET_PATTERN_SOURCE,
  API_TOKEN_PATTERN_SOURCE,
  JWT_SHAPE_PATTERN_SOURCE,
  GH_TOKEN_PATTERN_SOURCE,
  GH_FINE_GRAINED_PAT_PATTERN_SOURCE,
  ANTHROPIC_KEY_PATTERN_SOURCE,
  AWS_ACCESS_KEY_PATTERN_SOURCE,
  HETZNER_TOKEN_PATTERN_SOURCE,
  // The runner protocol's own sources, so this list and that one cannot drift apart on them.
  GOOGLE_API_KEY_PATTERN_SOURCE,
  GITLAB_PAT_PATTERN_SOURCE,
  NPM_TOKEN_PATTERN_SOURCE,
];

/** Shapes taken as they stand from the shared list, with its flags and replacement (a URL keeps its user name and host). */
const SHARED_NAMES = [
  'pem_private_key',
  'postgres_uri',
  'url_userinfo',
  'openai_proj_key',
  'openai_legacy_key',
  'fxat',
  'fxrp',
  'fxrr',
  'slack_token',
  'vercel_token',
];
const SHARED_SHAPES = SHARED_NAMES.map((name) => {
  const shape = TELEMETRY_SHAPES.find((s) => s.name === name);
  if (shape === undefined) throw new Error(`run-event redaction: the shared key list has no shape ${name}`);
  return shape;
});

function compileGlobal(source: string): RegExp {
  return new RegExp(source, 'g');
}

/** Redact every substring of `text` matching any known run-event secret
 * shape. The regular expression engine gives up with a `RangeError` on one
 * unbroken run of millions of characters; a text it cannot be read through is
 * hidden whole, so this never throws and never lets such a text out unread. */
export function redactEventText(text: string): string {
  try {
    let out = text;
    for (const source of RUN_EVENT_SECRET_PATTERN_SOURCES) {
      out = out.replace(compileGlobal(source), REDACTED);
    }
    for (const shape of SHARED_SHAPES) {
      out = out.replace(new RegExp(shape.source, shape.flags), shape.replacement);
    }
    return out;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return REDACTED;
  }
}

function redactAny(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactEventText(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactAny);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const nextSuffix = new Map<string, number>();
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const redactedKey = redactEventText(key);
      let safeKey = redactedKey;
      if (redactedKey !== key) {
        // Two secret keys can both collapse to the same redacted text; keep both values (redacted) under distinct names.
        // The next free number is remembered per text, so many such keys do not try every earlier number again.
        let n = nextSuffix.get(redactedKey) ?? 2;
        while (Object.prototype.hasOwnProperty.call(out, safeKey)) safeKey = `${redactedKey}#${n++}`;
        nextSuffix.set(redactedKey, n);
      }
      out[safeKey] = redactAny(val);
    }
    return out;
  }
  return value;
}

/** Recursively redact every string value and every object key in a JSON-like `run_events`
 * payload. The insert path (`packages/runner/src/runStatusWriter.ts`'s
 * `insertRunEvent`) calls this on every payload immediately before
 * `JSON.stringify`, so a payload containing any of the shapes above is
 * never written to Postgres in the first place -- there is no separate
 * "redact on read" step, and the read side (`listRunEvents`, this same
 * package's `read.ts`) returns exactly what is stored. */
export function redactEventPayload<T>(payload: T): T {
  return redactAny(payload) as T;
}
