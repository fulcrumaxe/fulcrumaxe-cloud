import { FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE, forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ACCOUNT_LABEL, HetznerError, MachineProviderError, MANAGED_LABEL, MANAGED_LABEL_VALUE, createHetznerClient, type HetznerClient, type HetznerCode, type HetznerOptions } from "@fx/hetzner";
import { ScalewayError, createScalewayClient, createScalewayProvider, mulDecimal, type ScalewayClient, type ScalewayCode, type ScalewayOptions } from "@fx/scaleway";
import { hetznerFakeOptions } from "./hetznerFake.js";
import { scalewayFakeOptions } from "./scalewayFake.js";
import { EPHEMERAL_KEY_LABEL } from "./ephemeralKey.js";
import { publicAddressAccountFull, publicAddressDailyLimit, publicAddressLimits, PUBLIC_ADDRESS_FULL_MESSAGE, WORKSPACES_MIN_MEMORY_GB,WORKSPACES_NOTICE, getsWorkspaces, requireWorkspacesCreate, tunnelSettings, type NetworkKind, type WorkspacesInput } from "./workspaces.js";
import { addressNext, orderTimesToday, recordOrders } from "./addressCount.js";
import { licenceForNewServer } from "./licence.js";
import { TunnelError, certificateRoom, hostsOf, makeTunnel,netName, orderCertificate, refusesOrder, removeTunnel,tunnelHome, tunnelNames, type TunnelConfig, type TunnelHome } from "./tunnel.js";
import { MachineOpsError, machineKekSource, withHetznerToken, withManagedServer, withScalewayCredential, type KekSource } from "@fx/model-connection";
import { reportError } from "@fx/telemetry";
import { RunnerHttpError, hashBootReportSecret, mintServerProvisioningToken, newBootReportSecret, removeProjectsOnRunner, renderUserData, renderWorkspacesUserData, revokeProvisioningToken, type RunnerCloudDeps } from "@fx/runner-cloud";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { MembershipRole } from "@fx/core/src/tenancy/authorize.js";
import { ApiError, DeletionPendingError } from "../errors.js";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/**
 * D#845 MC-4: quote and create a Hetzner Cloud server with the person's own token.
 *
 * Money. Nothing here guesses a price. The quote reads Hetzner's live `/pricing` and `/server_types` through the typed client; when Hetzner does not answer, the
 * answer is 503 and no price is shown. Create reads the live price again and refuses (409 `price_changed`, nothing created) when the price the person was shown
 * differs from it by any amount. The price is stamped into the row when it is made (the columns are not updatable afterwards), so what was agreed is what is kept.
 *
 * Order of a create, each step undone by the ones after it if it fails (a test per point): the price check, the firewall, the `fxrp_` token, the server's row (the
 * stamp), the server, then the IP and the audit row in one transaction. The server is made with an IPv4 address and no IPv6 one: the token-to-IP binding (MC-5) compares
 * an IPv4 source address, so a server that could reach the cloud over IPv6 would be refused as `token_bound_elsewhere`. Pinning IPv4 is the whole answer to that.
 *
 * Idempotency. One key makes one server. A transaction-scoped advisory lock on (account, key) serialises the requests that carry the same key, so the second one
 * waits and then finds the first one's row instead of starting its own; the unique index on (account, key) is the backstop under that. A key that already has a row
 * answers that row, whatever state it is in, and calls nothing. A second advisory lock, on the account alone, is tried (never waited for) after that: a create under a new key
 * while another is running answers 409 `server_creating`, so a reload or a second tab cannot make a second billed server.
 *
 * A crash between two steps (the process dies, not an error) leaves a labelled firewall or server and no finished row: the orphan sweep (MC-7) finds those by their labels.
 */

/** The standard-tier statement of §1.4 step 2, shown before any price. One constant, so the dialog, the quote and the test read the same words. */
export const STANDARD_TIER_NOTICE =
  "Hetzner Cloud servers can't run microVMs (Hetzner doesn't offer nested virtualization on cloud servers). This server will use Standard isolation and host one project. For microVM isolation, add a server you already have that has KVM (see 'A computer or server I have').";
export const BILLED_BY_NOTICE = "Hetzner bills you directly";
/** Debian 13 ("trixie"): it has no AppArmor user-namespace restriction (that is Ubuntu's), so nothing on the server needs relaxing for bubblewrap. */
export const SERVER_IMAGE = "debian-13";

const MONEY = /^[0-9]{1,6}(\.[0-9]{1,6})?$/;
const trimMoney = (s: string): string => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
/** True when two decimal strings are the same amount ("3.7900" and "3.79" are). Both must be plain decimals. */
export const sameMoney = (a: string, b: string): boolean => MONEY.test(a) && MONEY.test(b) && trimMoney(a) === trimMoney(b);

export interface PriceTriple { currency: string; hourly_gross: string; monthly_gross: string; ipv4_monthly_gross: string }
export interface ServerQuote extends PriceTriple {
  /** First on purpose: the tier is read before the price. `kvm_unconfirmed` is Scaleway bare metal: KVM is expected, and proven by the server's first boot. */
  tier: "standard" | "kvm_unconfirmed";
  tier_notice: string;
  billed_by: string;
  server_type: string;
  location: string;
  available: boolean;
  /** Scaleway only (absent for Hetzner): the billing basis the price is for, always hourly; the VAT basis of the list price, `unverified` until recorded live; the caveat in words; the one-time fee, once. */
  provider?: "scaleway_elastic_metal";
  price_period?: "hourly";
  price_basis?: "unverified";
  price_note?: string;
  setup_fee?: string;
}
export interface ParkJobView { direction: "park" | "unpark"; step: string; failed_step: string | null; cancel_requested: boolean }
export interface ServerView {
  id: string;
  name: string;
  kind: "hetzner_cloud";
  status: string;
  server_type: string | null;
  location: string | null;
  public_ipv4: string | null;
  /** D#587: the id of the person's Hetzner SSH key the server was made with (the key the card names), or null for a server made before every server had one. */
  ssh_key_id: number | null;
  failure_code: string | null;
  price: PriceTriple | null;
  /** Derived on each read from the linked runner's own hello (`runners.model_auth_present`), never stamped on the row: true or false once the machine has said, null when no live runner is linked or it has not said. */
  claude_signed_in: boolean | null;
  /** Derived on each read: true when the linked runner's latest hello listed `gh_login_v1` (a GitHub sign-in can be started from here), else false. Not whether GitHub is signed in. */
  gh_login: boolean;
  /** Bug 93, derived on each read: true when the linked runner's latest hello lists `machine_login_v1` and `engine_token_login_v1` and the machine is signed in for its jobs, so the person may connect the engine to Claude (a second sign-in, `purpose: engine_token`). The runner lists `engine_token_login_v1` only on a managed Standard-tier machine (not the microVM engine, and a runner built before it never does) whose stored relay token is the ONLY part its engine session lacks, so it goes false by itself once the token is stored (no repeat tokens) and never shows for a machine a token alone would not fix. */
  engine_token_login: boolean;
  /** Derived on each read: the GitHub login the linked runner last reported as signed in on its machine (`runner_facts.github_login`, state ok), or null when nothing was reported, the machine signed out, GitHub refused the token, or the runner is revoked. Never the token. */
  gh_signed_in_login: string | null;
  created_at: string;
  /** The server's own runner once it has registered, else null. The sign-in panel targets this id, never a name. */
  runner_id: string | null;
  /** When `status` last changed. */
  status_at: string;
  /** True once the person chose to keep an orphan (derived from `kept_at`). */
  kept: boolean;
  /** The linked runner's last contact, null when none is linked or it has not been heard from. */
  last_seen_at: string | null;
  /** D#6: how a Workspaces server is reached. Absent for every other server. */
  network?: NetworkKind;
  /** D#6: a public address server's address. Absent otherwise. */
  address?: string;
  /** D#6: only while a server waits for its certificate after a failed ask: what holds it, when it is asked again, and until when the server waits. */
  address_wait?: { why: "refused" | "no_answer" | "limit" | "over"; next_at: string; ends_at: string };
  /** D#845 ON-26: the stop or start that is still open on this server (its job), or null. Derived on each read from the unfinished job, never stamped. `failed_step` is set while the job waits for Retry or Cancel. */
  job: ParkJobView | null;
  /** FU-471: the last setup step the server's boot script reported (the closed stage name, `started` or `failed`, and the fixed error word of a failure), or null before its first report. `stalled` is derived on each read, never stamped. */
  boot: BootView | null;
  /** D#6, machines profile: the number Hetzner knows the server by, so a person can find it in the Hetzner Console. */
  hetzner_number?: string;
  /** D#6, machines profile: Hetzner has refused to delete it for a day or more, so it may be removed here anyway. */
  remove_offered?: boolean;
  /** Owners and admins only: the projects placed on this server's runner. The key is absent, not empty, for anyone else. */
  placed_projects?: Array<{ repo_id: string; name: string }>;
  /**
   * Owners and admins only (the key is absent for anyone else): how many memory files the server's runner says it holds that are new or changed and not yet sent or refused, and when it said so. Derived on each read from the
   * runner's own last report, never stamped here. Both are null when the runner never reported (an older build, or no memory sync): the delete sheet then says it cannot tell. Absent when the server has no runner yet.
   */
  unsynced_memories?: { count: number | null; as_of: string | null };
}
export interface BootView {
  stage: string;
  status: "started" | "failed";
  error_class: "stage_failed" | null;
  at: string;
  /** True when the last report is older than BOOT_STALL_MINUTES, it did not fail, and the server is still being set up (not ready, signed in, deleting or failed). */
  stalled: boolean;
}
/** FU-471: how long a server may go without reporting a setup step before the card says "Setup stalled". */
export const BOOT_STALL_MINUTES = 20;
/** D#6: how long Hetzner has to keep refusing a delete before "remove it here anyway" is allowed: nobody is locked in for good. */
export const DELETE_REFUSAL_LASTS_HOURS = 24;
/** It counts only when Hetzner also refused within this long before the person asks to remove the server here; and two refusals further apart than the gap below are not one refusal that lasted. */
export const DELETE_REFUSAL_FRESH_MINUTES = 60;
export const DELETE_REFUSAL_GAP_HOURS = 48;

/** Staging only, and only when set and not blank: a production deployment never renders a bypass even if the variable were somehow present there. */
export function protectionBypassFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  if (env.FX_DEPLOY_KIND !== "staging") return undefined;
  const v = env.FX_RENTED_SERVER_PROTECTION_BYPASS?.trim();
  return v === undefined || v === "" ? undefined : v;
}
/** Test seams. Production wiring: the machine KEK and the public origin come from the environment, Hetzner is the real API over TLS. */
export const machineServerDeps: {
  getKek: () => KekSource;
  getOrigin: () => string | undefined;
  /** D#587: the separate staging-only secret that lets a rented server pass Vercel Deployment Protection. Undefined (the default everywhere but staging): no bypass is rendered. */
  getProtectionBypass?: () => string | undefined;
  hetznerOptions: () => Omit<HetznerOptions, "token">;
  /** D#587 S3a: the Scaleway client's options (the staging fake's address, or a test's local TLS target). Production: none, so the client talks to Scaleway. */
  scalewayOptions: () => Omit<ScalewayOptions, "secretKey">;
  /** Called at the named step of a create, tests only (ignored unless NODE_ENV is "test"): a throw there is a failure at that point. */
  checkpoint?: (step: CreateStep) => void | Promise<void>;
  /** MC-7: starts the queued status worker of a new server (a Workflow in production, wired by the web app). Absent: nothing is started, and the row stays as the create left it. */
  startStatusWorker?: (a: { accountId: string; userId: string; serverId: string }) => Promise<unknown>;
  /** MC-7: the worker's lease-fail port, which `revokeRunner` needs. Absent, a delete that has a runner to revoke answers 503 `leases_not_failed` after the revoke. */
  failRunnerLeases?: RunnerCloudDeps["failRunnerLeases"];
  /** MC-7: removes the projects placed on a machine. MC-12 wires it to ON-16's cloud parts (no machine parts: the server's disk goes with it). Absent (tests only): a delete asked to remove projects answers 409 `project_removal_unavailable`. */
  removeProjects?: (ctx: ServerCtx, runnerId: string) => Promise<void>;
  /** MC-12: starts the one Workflow run that removes a project's cloud parts and then deletes its server (wired by the web app). Absent: the route answers 503 `not_configured`. */
  startServerDelete?: (a: { accountId: string; userId: string; serverId: string; repoId: string; removalPr: boolean }) => Promise<unknown>;
  /** MC-6a1: starts the queued worker that walks a park job (a Workflow in production, wired by the web app). Absent: the park routes answer 503 `not_configured` before anything is written. */
  startPark?: (a: { accountId: string; userId: string; serverId: string; jobId: string }) => Promise<unknown>;
  /** MC-6b1: starts the queued worker that walks an unpark job (a Workflow in production). Absent: the start routes answer 503 `not_configured` before anything is written. */
  startUnpark?: (a: { accountId: string; userId: string; serverId: string; jobId: string }) => Promise<unknown>;
  /** D#6, test seams: Cloudflare's API, and the look at a public address from outside. Absent (production): the real `fetch`. */
  cloudflareFetch?: typeof fetch;
  publicFetch?: typeof fetch;
  /** D#6, test seam: how long a caller waits for a server's address lock. */
  addressLockWaitMs?: number;
  /** MC-7: how long a delete waits between two looks at Hetzner's delete action. */
  actionWaitMs?: number;
} = {
  getKek: () => machineKekSource(),
  getOrigin: () => process.env.FX_APP_ORIGIN,
  getProtectionBypass: () => protectionBypassFromEnv(),
  hetznerOptions: () => hetznerFakeOptions(),
  scalewayOptions: () => scalewayFakeOptions(),
  removeProjects: removeProjectsOfServer,
};
/** The bypass as a spread for `renderUserData`: nothing at all when there is none, so the input (and the output) is the old one. */
export const bypassInput = (): { protectionBypass?: string } => {
  const v = machineServerDeps.getProtectionBypass?.();
  return v === undefined ? {} : { protectionBypass: v };
};
export type CreateStep = "price" | "firewall" | "token" | "render" | "insert" | "tunnel" | "sshkey" | "server" | "certificate" | "finalize" | "audit" | "present" | "unwind_record";
const checkpoint = async (step: CreateStep): Promise<void> => {
  if (process.env.NODE_ENV === "test") await machineServerDeps.checkpoint?.(step);
};

/** Hetzner's own words are never passed on: each code has fixed plain copy, and the code itself is the stamp on a failed row. */
const HETZNER_ANSWER: Record<HetznerCode, { status: number; message: string }> = {
  unauthorized: { status: 409, message: "Hetzner refused the stored token. It may have been revoked. Remove it and add a new one" },
  forbidden: { status: 409, message: "The Hetzner token can't do that. It needs Read & Write access" },
  resource_limit_exceeded: { status: 409, message: "Hetzner's server limit for your Hetzner account was reached. Ask Hetzner to raise it, or delete a server" },
  resource_unavailable: { status: 409, message: "That size isn't available in this location right now. Choose another size or location" },
  placement_error: { status: 409, message: "That size isn't available in this location right now. Choose another size or location" },
  rate_limit_exceeded: { status: 429, message: "Hetzner asked us to slow down. Try again in a minute" },
  uniqueness_error: { status: 409, message: "Hetzner says that name is already used. Choose another name" },
  invalid_input: { status: 422, message: "Hetzner refused the request as invalid" },
  server_error: { status: 503, message: "Hetzner didn't answer. Try again in a minute" },
  unavailable: { status: 503, message: "Hetzner didn't answer. Try again in a minute" },
  not_found: { status: 409, message: "Hetzner doesn't have something this request names (an SSH key, for one)" },
  locked: { status: 409, message: "Hetzner reports the item is busy. Try again in a minute" },
};
/** D#587 S3a: Scaleway's own words are never passed on either. The code is `scaleway_<code>`; the quota and stock answers are the ones a create returns. */
export const SCALEWAY_ANSWER: Record<ScalewayCode, { status: number; message: string }> = {
  unauthorized: { status: 409, message: "Scaleway refused the stored key. It may have been revoked. Remove it and add a new one" },
  forbidden: { status: 409, message: "This Scaleway key can't do that in that project. Check the key's policy allows Elastic Metal" },
  not_found: { status: 409, message: "Scaleway doesn't have something this request names" },
  conflict: { status: 409, message: "Scaleway reports a conflict. Try again in a minute" },
  rate_limited: { status: 429, message: "Scaleway asked us to slow down. Try again in a minute" },
  quota: { status: 409, message: "Your Scaleway quota for that server is used up. Ask Scaleway to raise it, or choose another" },
  out_of_stock: { status: 409, message: "That server isn't in stock right now. Choose another size or location" },
  invalid_input: { status: 422, message: "Scaleway refused the request as invalid" },
  unavailable: { status: 503, message: "Scaleway didn't answer. Try again in a minute" },
  outcome_unknown: { status: 503, message: "Scaleway didn't answer, so it isn't known whether the server was made. Check your Scaleway console before trying again" },
};
export const failureCodeOf = (e: unknown): string => (e instanceof HetznerError ? `hetzner_${e.code}` : "create_failed");
/** A Hetzner error as the API error a caller sees; anything else passes through. */
export function toApiError(e: unknown): unknown {
  // The token service speaks RunnerHttpError (fixed text and a closed code, such as 409 `token_limit`); this API speaks ApiError.
  if (e instanceof RunnerHttpError) return new ApiError(e.status, e.code, e.message);
  if (e instanceof ScalewayError) {
    const a = SCALEWAY_ANSWER[e.code];
    return new ApiError(a.status, `scaleway_${e.code}`, a.message, undefined, e.retryAfter === undefined ? undefined : { retry_after: e.retryAfter });
  }
  // Cloudflare's words are never passed on.
  if (e instanceof TunnelError && e.code === "elsewhere") return new ApiError(409, "public_address_elsewhere", "This server's public address was made in a Cloudflare account or zone that the settings no longer lead to. Whoever runs this site has to set them back or, if that account or zone is gone, write its names off");
  if (e instanceof TunnelError && e.code === "unnamed") return new ApiError(409, "public_address_unnamed", "This server's public address was stored without its names, so it can't be removed from here. Whoever runs this site has to remove its records and tunnel in Cloudflare and write the names off, then press Delete");
  if (e instanceof TunnelError && e.code === "bare") return new ApiError(503, "address_no_certificate", "The earlier certificate was removed and no new one could be ordered, so this server has none right now");
  if (e instanceof TunnelError && e.code === "stuck") return new ApiError(503, "address_old_certificates", "Cloudflare hasn't let the earlier certificates be removed, so no new one was asked for");
  if (e instanceof TunnelError) return new ApiError(503, "public_address_failed","The public address couldn't be made or removed. Try again in a minute");
  if (!(e instanceof HetznerError)) return e;
  if (e.extra.hetznerCode === "protected") return new ApiError(409, "hetzner_protected", "Hetzner shows delete protection on this, so it can't be deleted. Turn protection off in the Hetzner Console, then try again");
  // A code we don't know on a 4xx is an answer (delete protection, for one), not silence.
  if (e.code === "unavailable" && e.status !== undefined && e.status >= 400 && e.status < 500) return new ApiError(409, "hetzner_refused", "Hetzner refused this. Check the server in the Hetzner Console (delete protection, for one), then try again");
  const a = HETZNER_ANSWER[e.code];
  return new ApiError(a.status, `hetzner_${e.code}`, a.message, undefined, e.retryAfter === undefined ? undefined : { retry_after: e.retryAfter });
}

/** `role` is optional; only "owner" and "admin" see `placed_projects`, so a caller that does not say gets the narrower view. */
export interface Caller { accountId: string; userId: string; role?: MembershipRole }
export interface ServerCtx { pool: Pool; principal: Caller }

export const clientFor = (token: string): HetznerClient => {
  try {
    return createHetznerClient({ ...machineServerDeps.hetznerOptions(), token });
  } catch (e) {
    // fx-swallow-ok: a token the client refuses to hold is one Hetzner does not issue; the error names no value
    if (e instanceof HetznerError) throw new MachineOpsError("credential_invalid");
    throw e;
  }
};
const opsCtx = (ctx: ServerCtx) => ({ pool: ctx.pool, principal: ctx.principal, kek: machineServerDeps.getKek() });

/**
 * The one door to the stored Hetzner token for the rest of the machines code: it opens the token through the machine-ops reader (which writes the audit row for the unseal)
 * and hands `f` a Hetzner client, never the token itself. Other files in this folder (the server lifecycle) call this and name no machine-ops symbol of their own,
 * which keeps the set of files that touch the sealed token pinned by the static guard in model-connection.
 */
export const withHetznerClient = <T>(ctx: ServerCtx, f: (client: HetznerClient) => Promise<T>): Promise<T> => withHetznerToken(opsCtx(ctx), (token) => f(clientFor(token)));

/**
 * MC-7b: the same door for a call on ONE server. The machine-ops reader refuses with `server_not_managed`, before the seal is read and before any Hetzner call, unless the id
 * is one of this account's `managed_servers` that is not deleted, and the unseal audit row names the server.
 */
export const withHetznerServerClient = <T>(ctx: ServerCtx, providerServerId: string, f: (client: HetznerClient) => Promise<T>): Promise<T> =>
  withManagedServer(opsCtx(ctx), providerServerId, (token) => f(clientFor(token)));

export const scalewayClientFor = (secretKey: string): ScalewayClient => {
  try {
    return createScalewayClient({ ...machineServerDeps.scalewayOptions(), secretKey });
  } catch (e) {
    // fx-swallow-ok: a key the client refuses to hold is one Scaleway does not issue; the error names no value
    if (e instanceof ScalewayError) throw new MachineOpsError("credential_invalid");
    throw e;
  }
};
/** The one door to the stored Scaleway key for the machines code, as `withHetznerClient` is for Hetzner's: the key and project id are opened through machine-ops (audited) and `f` gets a client and the project id, never the key. */
export const withScalewayClient = <T>(ctx: ServerCtx, f: (client: ScalewayClient, projectId: string) => Promise<T>): Promise<T> =>
  withScalewayCredential(opsCtx(ctx), ({ secretKey, projectId }) => f(scalewayClientFor(secretKey), projectId));

/**
 * THE HOURLY SEAM (owner: never monthly). The live hourly quote of one Scaleway offer in one zone, or null when no HOURLY offer of that name is listed there (a monthly-only offer is null,
 * however it is priced), or it has no hourly price. Read from Scaleway on every call, never cached. The quote route calls this; the create (the next slice) calls it AGAIN right before
 * ordering and refuses on null or on any difference from what the person was shown, so the quote and the order can never disagree about the billing period.
 */
export async function scalewayHourlyQuote(ctx: ServerCtx, input: { serverType: string; location: string }) {
  return withScalewayClient(ctx, (client, projectId) => createScalewayProvider(client, { projectId }).quote(input.serverType, input.location));
}
export const SCALEWAY_QUOTE_NOTICE = "Real bare metal. Whether it can run microVMs is confirmed when the server first starts";
export const SCALEWAY_BILLED_BY_NOTICE = "Scaleway bills you directly, by the started hour";
export const SCALEWAY_PRICE_NOTE = "Hourly list price, billed per started hour, no monthly commitment. Scaleway's list price: whether it includes VAT is unverified. A powered-off server still costs this until you delete it";

/** GET quote for Scaleway: hourly only. A Scaleway failure of any kind but a refused key is 503 with no price. */
export async function quoteScalewayServer(ctx: ServerCtx, input: { serverType: string; location: string }): Promise<ServerQuote> {
  try {
    const q = await scalewayHourlyQuote(ctx, input);
    if (q === null) throw new ApiError(422, "unknown_size", "Scaleway doesn't sell that server by the hour in that location");
    return {
      tier: "kvm_unconfirmed", tier_notice: SCALEWAY_QUOTE_NOTICE, billed_by: SCALEWAY_BILLED_BY_NOTICE, server_type: input.serverType, location: input.location, available: q.available,
      currency: q.currency, hourly_gross: q.hourlyGross,
      // The monthly figure is an estimate from the hourly price (730 hours), never Scaleway's monthly-plan price; the IPv4 address is part of the server (unverified).
      monthly_gross: mulDecimal(q.hourlyGross, 730), ipv4_monthly_gross: "0.00",
      provider: "scaleway_elastic_metal", price_period: "hourly", price_basis: q.priceBasis, price_note: SCALEWAY_PRICE_NOTE, setup_fee: q.setupFee,
    };
  } catch (raw) {
    // The provider wraps every Scaleway error as a MachineProviderError that keeps Scaleway's code in `extra.providerCode`; turn it back so one table answers both the catalog and the quote.
    const e = raw instanceof MachineProviderError && raw.extra.providerCode !== undefined && raw.extra.providerCode in SCALEWAY_ANSWER
      ? new ScalewayError(raw.extra.providerCode as ScalewayCode, raw.message, { ...(raw.extra.status === undefined ? {} : { status: raw.extra.status }), ...(raw.extra.retryAfter === undefined ? {} : { retryAfter: raw.extra.retryAfter }) })
      : raw;
    if (e instanceof ScalewayError && (e.code === "invalid_input" || e.code === "not_found")) throw new ApiError(422, "unknown_size", "Scaleway doesn't sell that server by the hour in that location");
    if (e instanceof ScalewayError && e.code !== "unauthorized" && e.code !== "forbidden" && e.code !== "rate_limited") throw noPrice();
    throw toApiError(e);
  }
}

/** The live prices of one size in one location, or null when Hetzner does not list a price there. Reads nothing but Hetzner. */
async function livePrice(client: HetznerClient, serverType: string, location: string): Promise<(PriceTriple & { available: boolean; ipv4_hourly_gross: string; memory_gb: number; architecture: string }) | null> {
  const [pricing, types] = await Promise.all([client.getPricing(), client.listServerTypes()]);
  const price = pricing.serverTypes.find((t) => t.name === serverType)?.prices.find((p) => p.location === location);
  const ipv4 = pricing.primaryIps.find((p) => p.type === "ipv4")?.prices.find((p) => p.location === location);
  const type = types.find((t) => t.name === serverType);
  if (!price || !ipv4 || !type) return null;
  return { currency: pricing.currency, hourly_gross: price.hourlyGross, monthly_gross: price.monthlyGross, ipv4_monthly_gross: ipv4.monthlyGross, ipv4_hourly_gross: ipv4.hourlyGross, memory_gb: type.memory, architecture: type.architecture, available: type.locations.some((l) => l.name === location && l.available) };
}
const noPrice = (): ApiError => new ApiError(503, "price_unavailable", "Prices couldn't be loaded");

/** GET quote. Owner or admin (the stored token is opened for it). A Hetzner failure of any kind is 503 and carries no price. */
export async function quoteServer(ctx: ServerCtx, input: { serverType: string; location: string }): Promise<ServerQuote> {
  try {
    const live = await withHetznerToken(opsCtx(ctx), (token) => livePrice(clientFor(token), input.serverType, input.location));
    if (live === null) throw new ApiError(422, "unknown_size", "Hetzner doesn't offer that size in that location");
    return {
      tier: "standard", tier_notice: getsWorkspaces() ? WORKSPACES_NOTICE : STANDARD_TIER_NOTICE, billed_by: BILLED_BY_NOTICE, server_type: input.serverType, location: input.location, available: live.available,
      currency: live.currency, hourly_gross: live.hourly_gross, monthly_gross: live.monthly_gross, ipv4_monthly_gross: live.ipv4_monthly_gross,
    };
  } catch (e) {
    if (e instanceof HetznerError && e.code !== "unauthorized") throw noPrice();
    throw toApiError(e);
  }
}

interface Row {
  id: string; name: string; status: string; server_type: string | null; location: string | null; public_ipv4: string | null; failure_code: string | null;
  price_hourly_gross: string | null; price_monthly_gross: string | null; ipv4_monthly_gross: string | null; currency: string; claude_signed_in: boolean | null; gh_login: boolean; engine_token_login: boolean; gh_signed_in_login: string | null; created_at: Date;
  runner_id: string | null; status_at: Date; kept: boolean; last_seen_at: Date | null; job: ParkJobView | null; ssh_key_id: string | null;
  boot_stage: string | null; boot_stage_status: "started" | "failed" | null; boot_error_class: "stage_failed" | null; boot_stage_at: Date | null; boot_stalled: boolean;
  net_kind: NetworkKind | null; net_domain: string | null; net_hosts: string[] | null; net_gone_at: Date | null; provider_server_id: string | null; remove_offered: boolean;
  address_failures: number; address_failed_at: Date | null; address_failure: "refused" | "no_answer" | null;
}
const COLUMNS = `id, name, status, server_type, location, host(public_ipv4) AS public_ipv4, failure_code, price_hourly_gross::text, price_monthly_gross::text, ipv4_monthly_gross::text, currency,
  (SELECT r.model_auth_present FROM runners r WHERE r.account_id = managed_servers.account_id AND r.id = managed_servers.runner_id AND r.revoked_at IS NULL) AS claude_signed_in,
  COALESCE((SELECT 'gh_login_v1' = ANY (c.capabilities) FROM runner_capabilities c JOIN runners r ON r.id = c.runner_id AND r.account_id = c.account_id WHERE c.account_id = managed_servers.account_id AND c.runner_id = managed_servers.runner_id AND r.revoked_at IS NULL), false) AS gh_login,
  COALESCE((SELECT 'machine_login_v1' = ANY (c.capabilities) AND 'engine_token_login_v1' = ANY (c.capabilities) AND r.model_auth_present IS TRUE FROM runner_capabilities c JOIN runners r ON r.id = c.runner_id AND r.account_id = c.account_id WHERE c.account_id = managed_servers.account_id AND c.runner_id = managed_servers.runner_id AND r.revoked_at IS NULL), false) AS engine_token_login,
  (SELECT f.github_login FROM runner_facts f JOIN runners r ON r.id = f.runner_id AND r.account_id = f.account_id WHERE f.account_id = managed_servers.account_id AND f.runner_id = managed_servers.runner_id AND r.revoked_at IS NULL AND f.github_state = 'ok') AS gh_signed_in_login, created_at,
  runner_id, status_at, (kept_at IS NOT NULL) AS kept, (SELECT r.last_seen_at FROM runners r WHERE r.account_id = managed_servers.account_id AND r.id = managed_servers.runner_id AND r.revoked_at IS NULL) AS last_seen_at,
  (SELECT json_build_object('direction', j.direction, 'step', j.step, 'failed_step', j.failed_step, 'cancel_requested', j.cancel_requested_at IS NOT NULL) FROM machine_park_jobs j WHERE j.account_id = managed_servers.account_id AND j.server_id = managed_servers.id AND j.finished_at IS NULL) AS job, provider_ssh_key_id AS ssh_key_id,
  boot_stage, boot_stage_status, boot_error_class, boot_stage_at, net_kind, net_domain, net_hosts, net_gone_at,provider_server_id::text AS provider_server_id,
  CASE WHEN net_gone_at IS NULL AND boot_stage = 'ws-address' AND status IN ('creating', 'booting', 'installing', 'registering') THEN address_failures ELSE 0 END AS address_failures, address_failed_at, address_failure,
  COALESCE(delete_refused_since < now() - make_interval(hours => ${DELETE_REFUSAL_LASTS_HOURS}) AND delete_refused_last >= now() - make_interval(mins => ${DELETE_REFUSAL_FRESH_MINUTES}), false) AS remove_offered,
  -- A Workspaces step may rightly take most of the hour; its own limit is what fails it.
  COALESCE(boot_stage_status = 'started' AND boot_stage NOT LIKE 'ws-%' AND boot_stage_at < now() - interval '${BOOT_STALL_MINUTES} minutes' AND status IN ('creating', 'booting', 'installing', 'registering'), false) AS boot_stalled`;
const viewOf = (r: Row): ServerView => ({
  id: r.id, name: r.name, kind: "hetzner_cloud", status: r.status, server_type: r.server_type, location: r.location, public_ipv4: r.public_ipv4, ssh_key_id: r.ssh_key_id === null || !/^[0-9]{1,15}$/.test(r.ssh_key_id) ? null : Number(r.ssh_key_id), failure_code: r.failure_code,
  // A server found by the orphan sweep was not made through a create, so no price was stamped: it has none, and says so.
  price: r.price_hourly_gross === null || r.price_monthly_gross === null || r.ipv4_monthly_gross === null ? null : { currency: r.currency, hourly_gross: r.price_hourly_gross, monthly_gross: r.price_monthly_gross, ipv4_monthly_gross: r.ipv4_monthly_gross }, claude_signed_in: r.claude_signed_in, gh_login: r.gh_login, engine_token_login: r.engine_token_login, gh_signed_in_login: r.gh_signed_in_login, created_at: r.created_at.toISOString(),
  runner_id: r.runner_id, status_at: r.status_at.toISOString(), kept: r.kept, last_seen_at: r.last_seen_at === null ? null : r.last_seen_at.toISOString(), job: r.job,
  boot: r.boot_stage === null || r.boot_stage_status === null || r.boot_stage_at === null ? null : { stage: r.boot_stage, status: r.boot_stage_status, error_class: r.boot_error_class, at: r.boot_stage_at.toISOString(), stalled: r.boot_stalled === true },
  // The number the Hetzner Console shows, so a person can find the server there (machines profile).
  ...(getsWorkspaces() && r.provider_server_id !== null ? { hetzner_number: r.provider_server_id } : {}),
  ...(getsWorkspaces() && r.remove_offered ? { remove_offered: true } : {}),
  ...(r.net_kind === null ? {} : { network: r.net_kind }),
  // Names an operator has written off (their Cloudflare account is gone) are not shown as an address.
  ...(r.net_domain === null || r.net_gone_at !== null ? {} : { address: `https://${hostsOf(r.id, r.net_domain, r.net_hosts)[0]}` }),
});

/** The line we see when Cloudflare would not give a certificate, with the cause: the token lacks the right, Cloudflare refused, or it did not answer. */
export function reportCertificate(e: unknown, route: string): void {
  const status = e instanceof TunnelError ? e.status : undefined;
  const cause = status === 401 || status === 403 ? "token_without_right" : status !== undefined && status < 500 ? "refused" : "no_answer";
  reportError(e, { stage: "machine_server.certificate", branch: cause, ...(status === undefined ? {} : { status }), route });
}

/** The settings to remove a server's tunnel with: today's account and token, and the domain its names were made under. */
export function tunnelConfigFor(netDomain: string): TunnelConfig {
  const config = tunnelSettings();
  if (config === null) throw new ApiError(503, "tunnel_not_set", "The public address couldn't be removed: the tunnel settings are missing");
  return { ...config, domain: netDomain };
}

/**
 * The rows as views. An owner or admin also gets `placed_projects` (a repo with no name falls back to its product label, never null). Both tables carry an explicit account predicate,
 * and so does the join, on top of row security and the composite foreign keys. A member's view has no such key and the query is not run.
 */
async function present(ctx: ServerCtx, rows: Row[]): Promise<ServerView[]> {
  const views = rows.map(viewOf);
  const { accountId, userId, role } = ctx.principal;
  // D#6: a server whose last certificate ask failed says why, when it is asked again, and until when the server waits. Derived on each read.
  if (rows.some((r) => r.address_failures > 0)) {
    const orders = await withTenant(ctx.pool, accountId, userId, (c) => orderTimesToday(c, accountId));
    rows.forEach((r, i) => {
      if (r.address_failures <= 0) return;
      const next = addressNext({ failures: r.address_failures, failedAt: r.address_failed_at, createdAt: r.created_at }, orders, publicAddressLimits().orders);
      const why = next.at >= next.ends ? "over" : next.limited ? "limit" : (r.address_failure ?? "no_answer");
      views[i]!.address_wait = { why, next_at: next.at.toISOString(), ends_at: next.ends.toISOString() };
    });
  }
  if (role !== "owner" && role !== "admin") return views;
  const runnerIds = rows.flatMap((r) => (r.runner_id === null ? [] : [r.runner_id]));
  const by = new Map<string, Array<{ repo_id: string; name: string }>>();
  if (runnerIds.length > 0) {
    const placed = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ runner_id: string; repo_id: string; name: string }>(
      `SELECT p.runner_id, r.id AS repo_id, COALESCE(r.gh_owner || '/' || r.gh_name, r.product) AS name FROM project_placements p JOIN repos r ON r.account_id = p.account_id AND r.id = p.repo_id
        WHERE p.account_id = $1 AND p.runner_id = ANY($2::uuid[]) ORDER BY name, r.id`, [accountId, runnerIds])).rows);
    for (const p of placed) by.set(p.runner_id, [...(by.get(p.runner_id) ?? []), { repo_id: p.repo_id, name: p.name }]);
  }
  const reported = new Map<string, { count: number | null; as_of: string | null }>();
  if (runnerIds.length > 0) {
    const mem = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<{ id: string; memory_unsynced: number | null; memory_unsynced_at: Date | null }>(
      `SELECT id, memory_unsynced, memory_unsynced_at FROM runners WHERE account_id = $1 AND id = ANY($2::uuid[]) AND revoked_at IS NULL`, [accountId, runnerIds])).rows);
    for (const m of mem) reported.set(m.id, { count: m.memory_unsynced, as_of: m.memory_unsynced_at === null ? null : m.memory_unsynced_at.toISOString() });
  }
  return views.map((v, i) => {
    const runnerId = rows[i]!.runner_id;
    return { ...v, placed_projects: (runnerId === null ? undefined : by.get(runnerId)) ?? [], ...(runnerId === null || !reported.has(runnerId) ? {} : { unsynced_memories: reported.get(runnerId)! }) };
  });
}

/** One of the account's servers, or null. The id must be a UUID (the caller checks; a malformed one never reaches the database). */
export async function getServer(ctx: ServerCtx, id: string): Promise<ServerView | null> {
  const row = await withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, async (c) => (await c.query<Row>(`SELECT ${COLUMNS} FROM managed_servers WHERE account_id = $1 AND id = $2`, [ctx.principal.accountId, id])).rows[0]);
  return row ? (await present(ctx, [row]))[0]! : null;
}

/**
 * The account's servers that are not deleted, newest first, with the fields of `getServer`. The account predicate is explicit, on top of row security.
 * With `repoId` (MC-12): only the server, not already being deleted, whose runner holds that repo's placement (so at most one).
 */
export async function listServers(ctx: ServerCtx, repoId?: string): Promise<ServerView[]> {
  const { accountId, userId } = ctx.principal;
  const only = repoId === undefined ? "" : "AND status <> 'deleting' AND runner_id IN (SELECT runner_id FROM project_placements WHERE account_id = $1 AND repo_id = $2)";
  const rows = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<Row>(`SELECT ${COLUMNS} FROM managed_servers WHERE account_id = $1 AND status <> 'deleted' ${only} ORDER BY created_at DESC, id LIMIT 500`, repoId === undefined ? [accountId] : [accountId, repoId])).rows);
  return present(ctx, rows);
}

/** MC-12: the seam MC-7's delete calls for "remove projects too": ON-16's removal of every repo placed on the runner, cloud parts only, in the caller's own tenant transaction. */
async function removeProjectsOfServer(ctx: ServerCtx, runnerId: string): Promise<void> {
  const { accountId, userId } = ctx.principal;
  try {
    await withTenant(ctx.pool, accountId, userId, (c) => removeProjectsOnRunner(c, { accountId, userId }, runnerId, { machineParts: false }));
  } catch (e) {
    throw toApiError(e);
  }
}

export interface CreateInput {
  /** The Idempotency-Key header: one key, one server. */
  idempotencyKey: string;
  serverType: string;
  location: string;
  name?: string;
  /** D#587: a Hetzner SSH key id in the person's project (one of the keys they manage here). Every server is made with one, so the person is never locked out and Hetzner never emails a root password; port 22 is open on the server's firewall. */
  sshKeyId: number;
  /** The price the person was shown. Any difference from the live price is 409 `price_changed`. */
  quoted: PriceTriple;
  /** D#6: only in the machines profile, where the server gets Workspaces. */
  workspaces?: WorkspacesInput;
}

/** What a create has made so far, so that a failure can undo exactly that. */
interface Made { /** The domain a tunnel was asked for under, set before the first call so that an answer that is lost is still undone. */ netDomain?: string; netHome?: TunnelHome;firewallId?: number;tokenId?: string; serverRowId?: string; hetznerServerId?: number; /** The server create was sent (whatever came back): a failure without an id may still be a server that is being made. */ serverSent?: boolean }

/** Hetzner answers that mean the request was refused and nothing was made. Every other failure after a create was sent leaves it unknown whether a server exists. */
const REFUSED = new Set<HetznerCode>(["unauthorized", "forbidden", "resource_limit_exceeded", "resource_unavailable", "placement_error", "invalid_input", "uniqueness_error", "not_found"]);
/** How long the undo waits for a server's delete to finish before the firewall (Hetzner refuses a firewall that is still applied to a server being deleted). */
const DELETE_WAIT_MS = 60_000;

/** How long a caller waits for another to finish with a server's address before it is told to try again. A waiting caller holds a database connection, so the wait is short. */
export const ADDRESS_LOCK_WAIT_MS = 5_000;
const addressBusy = () => new ApiError(409, "address_busy", "This server's public address is being changed right now. Try again in a moment");

/**
 * One server's address is changed by one caller at a time. Delete, the sweep, the undo of a create and the ordering of a certificate would otherwise cross, and a certificate ordered while the
 * names go stays for good. The transaction that holds the lock does the database work too, so no second connection is needed while it is held. `waitMs` 0 does not wait at all.
 */
export function withAddressLock<T>(ctx: ServerCtx, serverId: string, work: (c: import("pg").PoolClient) => Promise<T>, waitMs: number = machineServerDeps.addressLockWaitMs ?? ADDRESS_LOCK_WAIT_MS): Promise<T> {
  return withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, async (c) => {
    const key = `machine-server-address:${serverId}`;
    if (waitMs <= 0) {
      const { rows } = await c.query<{ got: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got", [key]);
      if (rows[0]?.got !== true) throw addressBusy();
    } else {
      await c.query("SELECT set_config('lock_timeout', $1, true)", [String(Math.ceil(waitMs))]);
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]).catch((e: unknown) => {
        throw (e as { code?: string }).code === "55P03" ? addressBusy() : e;
      });
      await c.query("SET LOCAL lock_timeout TO DEFAULT");
    }
    return work(c);
  });
}

/** Removes one server's public names and marks its row, under the lock. */
export async function removeNames(ctx: ServerCtx, serverId: string, netDomain: string, home: TunnelHome | null, waitMs?: number): Promise<void> {
  await withAddressLock(ctx, serverId, async (c) => {
    await removeTunnel(tunnelConfigFor(netDomain), serverId, home, machineServerDeps.cloudflareFetch);
    await c.query("UPDATE managed_servers SET net_gone_at = now() WHERE account_id = $1 AND id = $2", [ctx.principal.accountId, serverId]);
  }, waitMs);
}

/**
 * Undoes `made`, newest first:the server, then (once its delete has finished) the firewall, which Hetzner refuses to delete while it is applied, the token, and the row is marked failed.
 * When the server create was sent and nothing says whether it landed (any answer but a plain refusal), an empty search by label proves nothing: a create Hetzner is still
 * processing appears later and bills. That row is stamped `cleanup_failed`, never a clean failure, so the sweep and the status worker look again by label.
 */
async function unwind(ctx: ServerCtx, client: HetznerClient, deps: RunnerCloudDeps, serverId: string, made: Made, failureCode: string, cause: unknown): Promise<{ outcomeUnknown: boolean }> {
  let clean = true;
  const attempt = async (f: () => Promise<unknown>): Promise<boolean> => {
    try { await f(); return true; } catch {
      // fx-swallow-ok: one failed undo must not stop the others; the row below records that something was left, and the sweep finds it by its labels
      return false;
    }
  };
  let serverGone = true;
  const deleteAndWait = async (id: number): Promise<void> => {
    const a = await client.deleteServer(id);
    if (a !== null) await client.waitForAction(a.id, { timeoutMs: DELETE_WAIT_MS });
  };
  if (made.hetznerServerId !== undefined) serverGone = await attempt(() => deleteAndWait(made.hetznerServerId!));
  else if (made.serverRowId !== undefined) {
    // The create may have landed without an answer we could read: look for it by the label the server carries.
    const unconfirmed = made.serverSent === true && !(cause instanceof HetznerError && !cause.ambiguous && REFUSED.has(cause.code));
    serverGone = await attempt(async () => {
      const found = await client.listServers({ labelSelector: `fx-server=${serverId}` });
      for (const s of found) await deleteAndWait(s.id);
      if (unconfirmed && found.length === 0) throw new Error("the create was sent and no server was found: it may still be made");
    });
  }
  clean = serverGone;
  // Names that were removed are marked so: they no longer count against the account, and nobody asks Cloudflare about them again.
  if (made.netDomain !== undefined) clean = (await attempt(() => removeNames(ctx, serverId, made.netDomain!, made.netHome ?? null))) && clean;
  if (made.firewallId !== undefined) clean = (serverGone ? await attempt(() => client.deleteFirewall(made.firewallId!)) : false) && clean;
  if (made.tokenId !== undefined) clean = (await attempt(() => revokeProvisioningToken(deps, ctx.principal, made.tokenId!).catch((e: unknown) => {
    // A token that is already used or revoked answers 404: it can no longer be redeemed, which is what the undo is for.
    if (!(e instanceof RunnerHttpError && e.status === 404)) throw e;
  }))) && clean;
  if (made.serverRowId !== undefined) {
    await checkpoint("unwind_record");
    await withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, (c) =>
      c.query(
        `UPDATE managed_servers SET status = 'failed', status_at = now(), failure_code = $3, provider_server_id = $4, provider_firewall_id = $5
          WHERE account_id = $1 AND id = $2 AND status <> 'deleted'`,
        [ctx.principal.accountId, serverId, clean ? failureCode : "cleanup_failed", clean || made.hetznerServerId === undefined ? null : String(made.hetznerServerId), clean || made.firewallId === undefined ? null : String(made.firewallId)],
      ),
    );
  }
  // A create was sent, no id came back, and the undo could not rule a server out: the caller must not read the cause (a lock, a rate limit, a revoked token) as "nothing was made".
  return { outcomeUnknown: !clean && made.serverSent === true && made.hetznerServerId === undefined };
}

/** The one answer when a server create was sent and nobody can say whether it landed. Fixed text; the underlying Hetzner code is logged, never sent. */
export const outcomeUnknown = (): ApiError => new ApiError(503, "server_outcome_unknown", "We couldn't tell whether the server was made. Check the Servers list; if a server appears there that you didn't expect, delete it.");

const KEY_LOCK_TIMEOUT = "120s";

/**
 * POST create. Owner or admin. Returns the server and whether it is the answer to an earlier request with the same key.
 * The advisory lock lives on one connection for the whole flow (a transaction that does nothing else), so a second request with the same key waits for the first.
 */
export async function createServer(ctx: ServerCtx, input: CreateInput): Promise<{ server: ServerView; reused: boolean }> {
  // The full product makes runner servers only, and takes nothing that belongs to the other kind.
  if (input.workspaces !== undefined && !getsWorkspaces()) throw new ApiError(422, "validation_failed", "This deployment doesn't make Workspaces servers.");
  const release = await takeCreateSlot(ctx.pool);
  try {
    return await createUnderLock(ctx, input);
  } finally {
    release();
  }
}

/**
 * A create holds one pool connection (the advisory lock) for its whole flow, and every step of the flow takes a second one for a moment. If as many creates ran at once as the
 * pool has connections, each would hold its first and wait for a second that none can give: a deadlock the lock timeout cannot see, because nobody waits on the lock. So at most
 * (pool size - 1) creates hold a lock connection at once per pool; at least one connection is never held by a create, and each flow gets it in turn. Waiting here holds no
 * connection, and gives up after SLOT_WAIT_MS with a 503 instead of hanging.
 */
const SLOT_WAIT_MS = 60_000;
const slots = new WeakMap<Pool, { used: number; waiters: Array<() => void> }>();
async function takeCreateSlot(pool: Pool): Promise<() => void> {
  const max = Math.max(1, (pool.options.max ?? 10) - 1);
  let st = slots.get(pool);
  if (!st) { st = { used: 0, waiters: [] }; slots.set(pool, st); }
  const state = st;
  if (state.used >= max) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.waiters.splice(state.waiters.indexOf(wake), 1);
        reject(new ApiError(503, "busy", "Too many servers are being made right now. Try again in a minute"));
      }, SLOT_WAIT_MS);
      const wake = (): void => { clearTimeout(timer); resolve(); };
      state.waiters.push(wake);
    });
  } else state.used++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = state.waiters.shift();
    if (next) next(); // the slot passes to the next waiter, so `used` is unchanged
    else state.used--;
  };
}

async function createUnderLock(ctx: ServerCtx, input: CreateInput): Promise<{ server: ServerView; reused: boolean }> {
  const lock = await ctx.pool.connect();
  let broken = false;
  // A connection that dies between two queries emits `error`; with no listener that would end the process. The next query on it fails and says so (see assertLockAlive).
  const onLockError = (): void => { broken = true; };
  lock.on("error", onLockError);
  try {
    await lock.query("BEGIN");
    await markVerifyTransaction(lock);
    await lock.query(`SET LOCAL lock_timeout = '${KEY_LOCK_TIMEOUT}'`);
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`machine-server-create:${ctx.principal.accountId}:${input.idempotencyKey}`]);
    return await createLocked(ctx, input, lock);
  } catch (e) {
    broken = true;
    throw e;
  } finally {
    try { await lock.query(broken ? "ROLLBACK" : "COMMIT"); } catch {
      // fx-swallow-ok: the connection is dropped below, which ends the transaction and frees the lock either way
      broken = true;
    }
    lock.off("error", onLockError);
    lock.release(broken);
  }
}

/** How long a `creating` row with no Hetzner id still counts as a create in progress, when its lock is gone (a create that was killed). */
const CREATING_WINDOW = "10 minutes";
const SERVER_CREATING = "A server is already being made for this account. Wait for it to finish, then try again";

/** A cheap round trip on the connection that holds the create locks. A dead one means the locks are released, so the create stops before it spends anything. */
async function assertLockAlive(lock: PoolClient): Promise<void> {
  try {
    await lock.query("SELECT 1");
  } catch {
    // fx-swallow-ok: the failure is the answer; it becomes a refusal that says nothing was sent
    throw new ApiError(503, "create_lock_lost", "The server was not created: the connection that guards creates was lost before anything was sent. Try again");
  }
}

async function createLocked(ctx: ServerCtx, input: CreateInput, lock: PoolClient): Promise<{ server: ServerView; reused: boolean }> {
  const { accountId, userId } = ctx.principal;
  const existing = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<Row>(`SELECT ${COLUMNS} FROM managed_servers WHERE account_id = $1 AND idempotency_key = $2`, [accountId, input.idempotencyKey])).rows[0]);
  if (existing) {
    if (existing.status === "failed" && existing.failure_code === "cleanup_failed") throw outcomeUnknown();
    return { server: (await present(ctx, [existing]))[0]!, reused: true };
  }
  // A repeat of a create that has begun is answered above; a new server is not offered.
  // D#6: the machines profile makes servers while nothing new is taken for the engine; its server gets Workspaces and asks the engine for nothing.
  const workspaces = getsWorkspaces();
  if (!forgeIntake.open && !workspaces) throw new ApiError(409, FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE);
  const forWorkspaces = workspaces ? requireWorkspacesCreate(input.workspaces) : null;
  // One create per account at a time, whatever the key: a reload or a second tab has lost the first key. The per-key lock above is already held, so a retry with the same key
  // has been answered by the lookup above and never gets here. This one does not wait, and it is held (on the same transaction) for as long as the per-key lock.
  const got = await lock.query<{ got: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got", [`machine-server-create-account:${accountId}`]);
  if (got.rows[0]?.got !== true) throw new ApiError(409, "server_creating", SERVER_CREATING);
  // A create is several transactions (the row is committed before the Hetzner calls), so a create killed after its row, before the server, holds no lock but may still have
  // a server landing at Hetzner. Its row, with no Hetzner id yet and under another key, blocks a new create for a few minutes. A finished create has its id and does not.
  const busy = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query(
    `SELECT 1 FROM managed_servers WHERE account_id = $1 AND status = 'creating' AND provider_server_id IS NULL AND idempotency_key IS DISTINCT FROM $2 AND created_at > now() - interval '${CREATING_WINDOW}' LIMIT 1`,
    [accountId, input.idempotencyKey])).rowCount);
  if (busy) throw new ApiError(409, "server_creating", SERVER_CREATING);
  // D#6: a new Workspaces server needs a licence with a free place. Asked here, under the account's create lock, so that two creates can't take the same place.
  const licenceId = forWorkspaces === null ? null : await withTenant(ctx.pool, accountId, userId, (c) => licenceForNewServer(c, accountId, forWorkspaces.input.people));
  const origin = machineServerDeps.getOrigin();
  if (origin === undefined || origin === "") throw new ApiError(503, "not_configured", "Hetzner Cloud servers are not available right now");

  const deps: RunnerCloudDeps = { appUserPool: ctx.pool, origin, failRunnerLeases: null };
  const serverId = randomUUID();
  const name = input.name ?? `fx-${serverId.slice(0, 8)}`;
  const made: Made = {};
  // The undo of a failed create calls Hetzner, so it runs INSIDE the token's scope, on the client the scope made. The client is never kept past the callback.
  let undone: { outcomeUnknown: boolean } | undefined;
  try {
    return await withHetznerToken(opsCtx(ctx), async (token) => {
      const c = clientFor(token);
      try {
        // 1. The live price, against the one the person saw.
        await checkpoint("price");
        const live = await livePrice(c, input.serverType, input.location);
        if (live === null) throw noPrice();
        if (!live.available) throw new HetznerError("resource_unavailable", "not available there");
        if (forWorkspaces !== null && live.memory_gb < WORKSPACES_MIN_MEMORY_GB) throw new ApiError(422, "server_too_small", `Workspaces needs a server with at least ${WORKSPACES_MIN_MEMORY_GB} GB of memory. Choose a larger size.`);
        if (forWorkspaces !== null && live.architecture !== "x86") throw new ApiError(422, "server_wrong_kind", "Workspaces needs an x86 server. Choose another size.");
        const q = input.quoted;
        if (q.currency !== live.currency || !sameMoney(q.hourly_gross, live.hourly_gross) || !sameMoney(q.monthly_gross, live.monthly_gross) || !sameMoney(q.ipv4_monthly_gross, live.ipv4_monthly_gross)) {
          throw new ApiError(409, "price_changed", "The price changed. Check the new price and confirm again", undefined, {
            live: { currency: live.currency, hourly_gross: live.hourly_gross, monthly_gross: live.monthly_gross, ipv4_monthly_gross: live.ipv4_monthly_gross },
          });
        }
        // 2. The key the person chose must be one of theirs in this Hetzner project (never a throwaway of an older version), before anything is made.
        await checkpoint("sshkey");
        const keys = await c.listSshKeys();
        if (!keys.some((k) => k.id === input.sshKeyId && !(EPHEMERAL_KEY_LABEL in k.labels))) throw new ApiError(422, "ssh_key_not_found", "That SSH key isn't in your Hetzner project. Choose one of your keys, or add one first");
        const tunnel = forWorkspaces?.input.network === "tunnel" ? tunnelSettings() : null;
        // Each public server takes a certificate, and the zone holds only so many: asked before anything is made, so a full zone never leaves half a server.
        if (tunnel !== null) {
          // This account's own share first. One create per account runs at a time (the lock above), so the count holds until the row is written.
          const limits = publicAddressLimits();
          const had = await withTenant(ctx.pool, accountId, userId, async (cl) => ({
            ...(await cl.query<{ live: number; today: number }>(
              `SELECT count(*) FILTER (WHERE status <> 'deleted' AND net_gone_at IS NULL)::int AS live, count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS today
                 FROM managed_servers WHERE account_id = $1 AND net_domain IS NOT NULL`, [accountId])).rows[0]!,
            orders: (await orderTimesToday(cl, accountId)).length,
          }));
          if (had.live >= limits.live) throw new ApiError(409, "public_address_account_full", publicAddressAccountFull(limits.live));
          if (had.today >= limits.perDay) throw new ApiError(409, "public_address_daily_limit", publicAddressDailyLimit(limits.perDay));
          // A new server's first certificate is an order too, and refused ones stay counted after their server is gone.
          if (had.orders >= limits.orders) throw new ApiError(409, "public_address_daily_limit", "This account has sent as many certificate orders as it may in a day. Try again later, or choose Private only.");
        }
        if (tunnel !== null && !(await certificateRoom(tunnel, machineServerDeps.cloudflareFetch).catch((e: unknown) => { reportCertificate(e, "/api/v1/machine-servers"); throw e; }))) {
          reportError(new Error("public address refused: the zone holds its limit of certificates"), { stage: "machine_server.public_address_full", route: "/api/v1/machine-servers" });
          throw new ApiError(409, "public_address_full", PUBLIC_ADDRESS_FULL_MESSAGE);
        }
        // 3. The firewall: SSH only (port 22), so the person can log in with their key. For a public address it is made only once the names are in.
        const makeFirewall = async (): Promise<number> => {
          await checkpoint("firewall");
          const fw = await c.createFirewall({
            name: `fx-${serverId}`, labels: { [MANAGED_LABEL]: MANAGED_LABEL_VALUE, "fx-server": serverId, [ACCOUNT_LABEL]: accountId },
            rules: [{ direction: "in", protocol: "tcp", port: "22", sourceIps: ["0.0.0.0/0", "::/0"], description: "SSH" }],
          });
          made.firewallId = fw.id;
          return fw.id;
        };
        let firewallId = tunnel === null ? await makeFirewall() : 0;
        // 3. The single-use token, then the user_data that carries it.
        await checkpoint("token");
        const issued = await mintServerProvisioningToken(deps, ctx.principal, "subscription");
        made.tokenId = issued.id;
        // A Workspaces server runs no runner: the row must name a token, so one is made and ended at once, and it is never sent to the server.
        if (forWorkspaces !== null) await revokeProvisioningToken(deps, ctx.principal, issued.id);
        await checkpoint("render");
        // FU-471: the boot-report secret goes into the user_data (a root-only file the bootstrap removes) and its SHA-256, only, onto the row below.
        const bootReportSecret = newBootReportSecret();
        const bootReportSha256 = hashBootReportSecret(bootReportSecret);
        if (bootReportSha256 === null) throw new Error("the boot report secret is not in its own form");
        const workspacesData = (network: Parameters<typeof renderWorkspacesUserData>[0]["network"]): string =>
          renderWorkspacesUserData({ origin, bootReportSecret, ...bypassInput(), ...forWorkspaces!.source, hostname: name, network, ownerCodeSha256: forWorkspaces!.input.ownerCodeSha256, people: forWorkspaces!.input.people });
        // A tunnel is made after the row, so that what is made is always named by a row; its script is rendered then.
        let userData = forWorkspaces === null
          ? renderUserData({ origin, credentialMode: "subscription", token: issued, bootReportSecret, ...bypassInput() })
          : tunnel === null ? workspacesData({ kind: "tailscale", authKey: forWorkspaces.input.tailscaleAuthKey ?? "" }) : "";
        // The names go on the row as they are made: removal goes by these, never by how names happen to be built later.
        const home = tunnel === null ? null : { ...(await tunnelHome(tunnel, machineServerDeps.cloudflareFetch)), hosts: Object.values(tunnelNames(netName(serverId), tunnel.domain)) };
        // 4. The row, with the price stamped (its price columns cannot be changed afterwards). It exists before the server so the server's label names it.
        await checkpoint("insert");
        await withTenant(ctx.pool, accountId, userId, async (cl) => {
          // D#6: an account that is leaving gets no new public names. Asked in the transaction that writes the row, under the lock a deletion request takes.
          if (tunnel !== null) {
            await cl.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`account-delete:${accountId}`]);
            if ((await cl.query("SELECT 1 FROM accounts WHERE id = $1 AND deletion_requested_at IS NOT NULL", [accountId])).rowCount) throw new DeletionPendingError();
          }
          await cl.query(
            `INSERT INTO managed_servers (id, account_id, kind, credential_id, name, server_type, location, status, price_hourly_gross, price_monthly_gross, ipv4_monthly_gross, ipv4_hourly_gross, currency, provisioning_token_id, created_by, idempotency_key, provider_ssh_key_id, boot_report_sha256, net_kind, net_domain, net_account_id, net_zone_id, net_hosts, licence_id)
             VALUES ($1, $2, 'hetzner_cloud', (SELECT id FROM machine_provider_credentials WHERE account_id = $2 AND provider = 'hetzner_cloud' AND removed_at IS NULL), $3, $4, $5, 'creating', $6, $7, $8, $13, $9, $10, $11, $12, $14, $15, $16, $17, $18, $19, $20, $21)`,
            // The SSH key the server is made with is kept on its row, so an unpark adds the same one.
            [serverId, accountId, name, input.serverType, input.location, live.hourly_gross, live.monthly_gross, live.ipv4_monthly_gross, live.currency, issued.id, userId, input.idempotencyKey, live.ipv4_hourly_gross, String(input.sshKeyId), bootReportSha256, forWorkspaces?.input.network ?? null, tunnel?.domain ?? null, home?.accountId ?? null, home?.zoneId ?? null, home?.hosts ?? null, licenceId],
          );
        });
        made.serverRowId = serverId;
        if (tunnel !== null) {
          await checkpoint("tunnel");
          made.netDomain = tunnel.domain;
          made.netHome = home!;
          const t = await makeTunnel(tunnel, serverId, home!, machineServerDeps.cloudflareFetch);
          userData = workspacesData({ kind: "tunnel", runToken: t.runToken, names: t.names });
          firewallId = await makeFirewall();
        }
        // 5. The server: IPv4 only (see the header), labelled with the row's id, and named by the create key so a retry finds it instead of making a second.
        await checkpoint("server");
        // The per-account create lock lives on one connection. If that connection has died, the lock is gone and a second create could run beside this one, so nothing is sent.
        await assertLockAlive(lock);
        made.serverSent = true;
        const created = await c.createServer({
          name, serverType: input.serverType, location: input.location, image: SERVER_IMAGE, userData, firewalls: [firewallId], sshKeys: [input.sshKeyId],
          labels: { [MANAGED_LABEL]: MANAGED_LABEL_VALUE, "fx-server": serverId, [ACCOUNT_LABEL]: accountId }, publicNet: { enableIpv4: true, enableIpv6: false }, idempotencyKey: serverId,
        });
        made.hetznerServerId = created.server.id;
        const actionId = created.action?.id;
        // The certificate last, now that there is a server to wait for it. Refused, everything made so far is taken back.
        if (tunnel !== null) {
          await checkpoint("certificate");
          const refused = await withAddressLock(ctx, serverId, async (cl) => {
            // A delete that got in first has removed the names, or is about to: no certificate for them.
            const { rowCount } = await cl.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND id = $2 AND status = 'creating' AND net_gone_at IS NULL", [accountId, serverId]);
            if (rowCount !== 1) throw new Error("the server's row is gone or is no longer being created");
            try {
              await orderCertificate(tunnel, serverId, home!, machineServerDeps.cloudflareFetch);
            } catch (e) {
              reportCertificate(e, "/api/v1/machine-servers");
              // A refused order was sent: it is written down and committed before the create is undone.
              if (!refusesOrder(e)) throw e;
              await recordOrders(cl, accountId, serverId, 1);
              return { error: e };
            }
            await recordOrders(cl, accountId, serverId, 1);
            return null;
          });
          if (refused !== null) throw refused.error;
        }
        // 6. The IP the token is bound to, and the audit row, together: either both are there or neither is and the whole create is undone.
        await checkpoint("finalize");
        const row = await withTenant(ctx.pool, accountId, userId, async (cl) => {
          const { rows } = await cl.query<Row>(
            `UPDATE managed_servers SET provider_server_id = $3, provider_firewall_id = $4, public_ipv4 = $5::inet, create_action_id = $6, status_at = now()
              WHERE account_id = $1 AND id = $2 AND status = 'creating' RETURNING ${COLUMNS}`,
            [accountId, serverId, String(created.server.id), String(firewallId), created.server.ipv4, actionId === undefined ? null : String(actionId)],
          );
          // A delete that got in first has made the row `deleted`: the server just made must not live on under it, so this throws and the whole create is undone.
          if (!rows[0]) throw new Error("the server's row is gone or is no longer being created");
          await checkpoint("audit");
          await cl.query("SELECT audit_write('server.create_confirmed', $1::jsonb)", [JSON.stringify({ server_id: serverId, server_type: input.serverType, location: input.location })]);
          return rows[0];
        });
        // Only the row is returned here: reading it back for the reply happens after this try, so a read that fails once the server is confirmed can never reach the unwind below.
        return row;
      } catch (e) {
        // The original error is rethrown unchanged, so the token reader still sees a 401 and marks the credential invalid.
        try {
          undone = await unwind(ctx, c, deps, serverId, isUniqueKey(e) ? { ...made, serverRowId: undefined } : made, failureCodeOf(e), e);
        } catch (u) {
          // The undo itself failed (its row update). The original error must still win: it marks a refused token invalid, and a sent create with no id must not read as "nothing was made".
          reportError(u, { stage: "machine_server.create_unwind_failed", route: "/api/v1/machine-servers" });
          undone = { outcomeUnknown: made.serverSent === true };
        }
        throw e;
      }
    }).then(async (row) => {
      // The queued status worker follows the row to ready or failed. A start that is refused does not undo a server that now exists and is billed: it is reported, and the person's Delete still works.
      try { await machineServerDeps.startStatusWorker?.({ accountId, userId, serverId: row.id }); } catch (e) { reportError(e, { stage: "machine_server.start_status_worker", route: "/api/v1/machine-servers" }); }
      // Outside the unwind: a failure to read the confirmed server back answers an error but never deletes a server that is already billed.
      await checkpoint("present");
      return { server: (await present(ctx, [row]))[0]!, reused: false };
    });
  } catch (e) {
    const raced = isUniqueKey(e);
    if (undone?.outcomeUnknown === true && !raced) {
      reportError(e, { stage: "machine_server.create_outcome_unknown", route: "/api/v1/machine-servers" });
      throw outcomeUnknown();
    }
    if (raced) {
      const again = await withTenant(ctx.pool, accountId, userId, async (c) => (await c.query<Row>(`SELECT ${COLUMNS} FROM managed_servers WHERE account_id = $1 AND idempotency_key = $2`, [accountId, input.idempotencyKey])).rows[0]);
      if (again) return { server: (await present(ctx, [again]))[0]!, reused: true };
    }
    throw toApiError(e);
  }
}

/** The unique index on (account, key) refused the insert: another request with the same key got there first. */
const isUniqueKey = (e: unknown): boolean => typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505" && /managed_servers_idempotency_key/.test(String((e as { constraint?: unknown }).constraint ?? ""));
