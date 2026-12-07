import { z } from "zod";

/**
 * The workspace app manifest (manifest.json at the root of an app's folder). This file is the source of the emitted
 * `app-manifest.schema.json`; the engine repo vendors that JSON, not this code, so every rule that must hold there is
 * written as a plain JSON Schema keyword (type, pattern, enum, length, uniqueness, additionalProperties).
 */

/** Everything an app may ask for. The Forge set first, then the scopes the pipeline surfaces add. */
export const APP_SCOPES = [
  "engine:timeline:read",
  "engine:repos:read",
  "engine:commands:send",
  "backend:call",
  "identity:token",
  "runs:read",
  "work_items:read",
  "repos:read",
  "usage:read",
  "discussions:read",
  "work_items:write",
  "runs:cancel",
  "comments:write",
  "model:call",
] as const;
export type AppScope = (typeof APP_SCOPES)[number];

/**
 * A relative path inside the bundle: ASCII letters, digits and `._@+~-`, segments split by `/`, no empty segment, no `.` or `..`
 * segment, no leading slash, no backslash. One regular expression, so the emitted JSON Schema carries the same rule.
 */
export const PATH_PATTERN = "^(?:(?!\\.\\.?\\/)[A-Za-z0-9._@+~-]+\\/)*(?!\\.\\.?$)[A-Za-z0-9._@+~-]+$";
export const PATH_MAX_LENGTH = 200;

/** An exact lower-case host name with at least one dot: no wildcard, no port, no path. A numeric last label is not a name (see the pattern). */
export const HOST_PATTERN = "^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$";

/** Text shown to people: no C0 or C1 control characters, no angle brackets, no bidi override or isolate, no zero-width characters. */
const SHOWN_TEXT = "^[^\\u0000-\\u001f\\u007f-\\u009f<>\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]*$";
const shown = (min: number, max: number) => z.string().min(min).max(max).regex(new RegExp(SHOWN_TEXT));
const unique = (l: readonly string[]): boolean => new Set(l).size === l.length;

const path = z.string().max(PATH_MAX_LENGTH).regex(new RegExp(PATH_PATTERN));
const secretName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);

/** The rules a JSON Schema cannot hold (a name list being unique, a name being declared) are checked here; the emitted schema keeps `uniqueItems`, not the cross-field rule. */
export const backendSchema = z
  .object({
    runtime: z.literal("node22"),
    entry: path,
    secrets: z
      .array(z.object({ name: secretName, label: shown(1, 80) }).strict())
      .max(10)
      .refine((l) => unique(l.map((x) => x.name)), "secret names must be unique"),
    egress: z.array(z.string().regex(new RegExp(HOST_PATTERN))).max(20).refine(unique, "egress hosts must be unique"),
    /** Names of declared secrets whose value is a connection string; the host inside it is allowed too. */
    egress_from_secret: z.array(secretName).max(10).refine(unique, "names must be unique"),
    data_mb: z.number().int().min(1).max(1024),
  })
  .strict()
  .refine((b) => b.egress_from_secret.every((n) => b.secrets.some((x) => x.name === n)), {
    message: "egress_from_secret names must be declared secrets",
    path: ["egress_from_secret"],
  });

export const manifestSchema = z
  .object({
    manifest_version: z.literal(1),
    name: shown(1, 60),
    version: z.string().regex(/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/),
    description: shown(0, 280).optional(),
    entry: path,
    scopes: z.array(z.enum(APP_SCOPES)).max(APP_SCOPES.length).refine(unique, "scopes must be unique"),
    backend: backendSchema.optional(),
  })
  .strict();

export type AppManifest = z.infer<typeof manifestSchema>;
