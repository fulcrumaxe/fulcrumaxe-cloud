/**
 * Forge workspace apps FA-11a: the signed jobs that start, stop and delete an app's backend on a person's machine. They are not machine jobs: an install is their home, not a repository, so they have a schema of their own
 * (the machine job schema, which needs `repo_gh_id`, is not widened) and the same signature scheme: the job signer's key and `key_id` over `canonicalJson`, one runner, a life of at most 30 minutes.
 * Every shape is closed, and nothing the author wrote reaches a command line: the runner will exec a fixed argv (`node`, `--`, the entry) with no flag from a job. A job carries secret NAMES only; the values are pulled
 * by the runner over a signed route bound to the delivered job (FA-11b). Which runner is offered one is `appBackendJobOffered` plus the cloud's own isolation check at offer time. No runner build lists `app_backend_v1` yet.
 */
import { createHash, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./jobSignature.js";
import { MACHINE_ONBOARDING_MIN_PROTOCOL } from "./messages.js";
import { MACHINE_JOB_MAX_LIFE_S, type RunnerOffer } from "./machineJobs.js";

export const APP_BACKEND_CAPABILITY = "app_backend_v1" as const;
export const APP_BACKEND_JOB_KINDS = ["app_backend_start", "app_backend_stop", "app_backend_delete"] as const;
export type AppBackendJobKind = (typeof APP_BACKEND_JOB_KINDS)[number];
export const APP_BACKEND_STOP_REASONS = ["person", "uninstall", "takedown", "isolation_lost", "surface_off", "plan", "account_paused"] as const;
/** The ceilings no job may exceed (plan data may only lower them). */
export const APP_BACKEND_CEILINGS = { memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 1024 } as const;
export const APP_BACKEND_MAX_JOB_BYTES = 8192;
/** The message of the schema issue raised for a job over `APP_BACKEND_MAX_JOB_BYTES`, so the issuing route can answer it by name instead of as a fault. */
export const APP_BACKEND_JOB_TOO_LARGE = "the job is over 8 KiB";
export const APP_BACKEND_BUNDLE_DIR = "server-dist/";
/** The path the runner asks every service for before it reads as `running` (FU-638): a `GET` over the service socket answered with a 2xx status. The app template answers it; no credential is sent. */
export const APP_HEALTH_PATH = "/.well-known/fx-health";

/** Names the author may not give a secret: they would change how the process or the platform's own tools run. The database applies the same rule at issue. */
const RESERVED_SECRET_NAME = /^(?:PATH|HOME|USER|SHELL|TMPDIR|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY)$|^(?:NODE_|LD_|DYLD_|FX_|SSL_|NPM_)/i;
/** Names that would change how the host-side tools (systemd-run, env, prlimit, python3, bwrap), the loader or a shell behave. The runner refuses the same names when it builds the spawn environment; it imports this one definition so the two cannot drift. */
export const HOST_TOOL_SECRET_NAME = /^(?:SYSTEMD_|DBUS_|XDG_|LC_|MALLOC_|LD_|BASH_|PYTHON)|^(?:GLIBC_TUNABLES|GCONV_PATH|LOCPATH|LANG|LANGUAGE|TZDIR|HOSTALIASES|RESOLV_HOST_CONF|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|IFS|GLOBIGNORE|POSIXLY_CORRECT|CDPATH|EXECIGNORE|NODE_OPTIONS)$/;
export const isAppBackendSecretName = (value: string): boolean => /^[A-Z][A-Z0-9_]{0,63}$/.test(value) && !RESERVED_SECRET_NAME.test(value) && !HOST_TOOL_SECRET_NAME.test(value);
/** A path inside server-dist: relative, no `.` or `..` segment, no leading dash in any segment, no control character, no backslash. */
export const isAppBackendPath = (value: string): boolean =>
  value.startsWith(APP_BACKEND_BUNDLE_DIR) && value.length <= 200 && !/[\u0000-\u001f\u007f\\]/.test(value) && value.split("/").every((s) => s !== "" && s !== "." && s !== ".." && !s.startsWith("-"));
/** An exact, lowercase DNS name: no wildcard, no address literal, no port, no trailing dot, nothing a URL parser would change (so punycode only). */
export const isAppBackendHost = (value: string): boolean => {
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) return false;
  try {
    return new URL(`https://${value}/`).hostname === value;
  } catch {
    // fx-swallow-ok: a name the URL parser refuses is simply not an allowed host
    return false;
  }
};

const strict = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
const safeInt = z.number().int().safe();
const secretName = z.string().refine(isAppBackendSecretName, "not an allowed secret name");
const unique = (l: readonly string[]): boolean => new Set(l).size === l.length;

const BASE = {
  v: z.literal(1),
  job_id: z.string().uuid(),
  runner_id: z.string().uuid(),
  install_id: z.string().uuid(),
  /** Counted up by every start, stop and delete of the install; the runner ignores a job at or below the highest it applied. */
  generation: safeInt.min(1),
  origin: z.enum(["authored", "marketplace"]),
  requires_engine: z.literal("any"),
  issued_at: z.string().datetime(),
  expires_at: z.string().datetime(),
};
const ServerFile = strict({ path: z.string().refine(isAppBackendPath, "not a server-dist path"), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: safeInt.min(0).max(2_097_152) });

export const AppBackendJob = z
  .discriminatedUnion("kind", [
    strict({
      ...BASE,
      kind: z.literal("app_backend_start"),
      runtime: z.literal("node22"),
      entry: z.string().refine(isAppBackendPath, "not a server-dist path"),
      limits: strict({
        memory_mb: safeInt.min(16).max(APP_BACKEND_CEILINGS.memory_mb),
        tasks: safeInt.min(8).max(APP_BACKEND_CEILINGS.tasks),
        cpu_percent: safeInt.min(5).max(APP_BACKEND_CEILINGS.cpu_percent),
        disk_mb: safeInt.min(1).max(APP_BACKEND_CEILINGS.disk_mb),
      }),
      egress_hosts: z.array(z.string().refine(isAppBackendHost, "not an exact host name")).max(20).refine(unique, "hosts must be unique"),
      egress_from_secret: z.array(secretName).max(10).refine(unique, "names must be unique"),
      secret_names: z.array(secretName).max(20).refine(unique, "names must be unique"),
      files: z.array(ServerFile).min(1).max(200),
    }),
    strict({ ...BASE, kind: z.literal("app_backend_stop"), reason: z.enum(APP_BACKEND_STOP_REASONS) }),
    strict({ ...BASE, kind: z.literal("app_backend_delete") }),
  ])
  .superRefine((j, ctx) => {
    const life = Date.parse(j.expires_at) - Date.parse(j.issued_at);
    if (!(life > 0 && life <= MACHINE_JOB_MAX_LIFE_S * 1000)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a job lives 1 ms to 30 min", path: ["expires_at"] });
    if (j.kind !== "app_backend_start") return;
    if (!j.egress_from_secret.every((n) => j.secret_names.includes(n))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "egress_from_secret names a declared secret", path: ["egress_from_secret"] });
    if (!j.files.some((f) => f.path === j.entry)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "the entry is one of the listed files", path: ["entry"] });
    if (!unique(j.files.map((f) => f.path))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a path is listed once", path: ["files"] });
    if (Buffer.byteLength(canonicalJson(j), "utf8") > APP_BACKEND_MAX_JOB_BYTES) ctx.addIssue({ code: z.ZodIssueCode.custom, message: APP_BACKEND_JOB_TOO_LARGE, path: [] });
  });
export type AppBackendJob = z.infer<typeof AppBackendJob>;

/** The body of a start (the machine); a stop and a delete take none. */
export const AppBackendRequest = strict({ runner_id: z.string().uuid().optional() });

export const SignedAppBackendJob = strict({ job: AppBackendJob, key_id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
export type SignedAppBackendJob = z.infer<typeof SignedAppBackendJob>;

/** What the claim hands over for an app backend job. A runner that does not list the capability is never given one, so its own strict reply schema is untouched. */
export const AppBackendClaimReply = strict({ signed_job: SignedAppBackendJob });

/** Signs `jobToSign` with the cloud's signing key. `key_id` must name that key. */
export function signAppBackendJob(jobToSign: AppBackendJob, keyId: string, privateKey: KeyObject): SignedAppBackendJob {
  const parsed = AppBackendJob.parse(jobToSign);
  return SignedAppBackendJob.parse({ job: parsed, key_id: keyId, signature: sign(null, Buffer.from(canonicalJson(parsed), "utf8"), privateKey).toString("base64url") });
}

/** True when a runner may be offered an app backend job: protocol 22 or later and `app_backend_v1` on its latest hello. The cloud's isolation check (`app_backend_offerable`) comes on top of this. Fails closed. */
export const appBackendJobOffered = (runner: RunnerOffer): boolean => runner.protocol_version >= MACHINE_ONBOARDING_MIN_PROTOCOL && runner.capabilities.includes(APP_BACKEND_CAPABILITY);

/**
 * Forge workspace apps FA-11b: what a runner asks of the cloud about an app backend, over runner-signed routes (each request has its own nonce). Nothing here carries a secret except the one reply of the secrets route, which is
 * `no-store` and which no log line, job row or other reply repeats. Every message is closed: no free text goes either way.
 */
export const APP_BACKEND_SECRETS_PATH = (jobId: string): string => `/api/runner/app-backend/jobs/${jobId}/secrets`;
export const APP_BACKEND_FILE_PATH = (jobId: string): string => `/api/runner/app-backend/jobs/${jobId}/file`;
export const APP_BACKEND_DESIRED_PATH = "/api/runner/app-backend/desired";
export const APP_BACKEND_STATE_PATH = (installId: string): string => `/api/runner/app-backend/installs/${installId}/state`;
export const APP_BACKEND_STATES = ["starting", "running", "crashed", "resource_abuse", "stopped", "failed"] as const;
export const APP_BACKEND_STATE_CODES = ["none", "start_failed", "bundle_mismatch", "secret_unavailable", "exit_nonzero", "out_of_memory", "disk_full", "resource_limit", "egress_abuse", "unsupported"] as const;
/** A secret value is capped in UTF-8 bytes, not characters, so a multi-byte value cannot be larger than its limit says. The reply is still bounded by the runner's 512 KiB transport cap, which JSON escaping of control characters in values can exceed: such a reply is refused closed. */
export const APP_BACKEND_SECRET_VALUE_MAX_BYTES = 16_384;

/** The secrets route takes an empty body: the job id in the path is the whole question. */
export const AppBackendSecretsRequest = strict({});
export const AppBackendSecretsReply = strict({ secrets: z.array(strict({ name: secretName, value: z.string().max(APP_BACKEND_SECRET_VALUE_MAX_BYTES).refine((v) => new TextEncoder().encode(v).byteLength <= APP_BACKEND_SECRET_VALUE_MAX_BYTES, "over the byte cap") })).max(20) });
/** What a runner says about an install: a state and a code, both closed. The install is in the path. */
export const AppBackendStateReport = strict({ state: z.enum(APP_BACKEND_STATES), code: z.enum(APP_BACKEND_STATE_CODES) });
export const AppBackendStateReply = strict({ recorded: z.literal(true) });
export type AppBackendStateReport = z.infer<typeof AppBackendStateReport>;

/** The file route takes the one path to read: it must be one of the job's own signed files (the database checks), and the reply is that file's raw bytes. */
export const AppBackendFileRequest = strict({ path: z.string().refine(isAppBackendPath, "not a server-dist path") });
/** The list route takes an empty body. */
export const AppBackendDesiredRequest = strict({});
const digestString = z.string().regex(/^[0-9a-f]{64}$/);
export const AppBackendDesiredReply = strict({ digest: digestString, installs: z.array(strict({ install_id: z.string().uuid(), generation: safeInt.min(1) })).max(1000) });
export type AppBackendDesiredReply = z.infer<typeof AppBackendDesiredReply>;
/** The digest a claim or heartbeat reply carries, only to a runner that listed `app_backend_v1`: it changes whenever an install enters or leaves the runner's list or its generation moves. */
export const AppBackendDigest = digestString;

/** A hash over the list and every install's generation: the installs sorted by id, one `id:generation` line each, under a fixed prefix. The runner compares it with the one it last applied and fetches the list on a difference. */
export const appBackendDesiredDigest = (installs: readonly { install_id: string; generation: number }[]): string =>
  createHash("sha256")
    .update(`fx-app-backend-desired-v1\n${[...installs].map((i) => `${i.install_id.toLowerCase()}:${i.generation}\n`).sort().join("")}`, "utf8")
    .digest("hex");
