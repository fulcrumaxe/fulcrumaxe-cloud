import { PROVISIONING_TOKEN_PREFIX } from "./provisioningTokens.js";

/**
 * D#845 MC-5: the cloud-init `user_data` of a rented Hetzner Cloud server. It is a pure function of three inputs (the cloud's origin, the credential mode and one
 * issued provisioning token) and writes nothing anywhere. The one secret in it is the token, in a root-only 0600 file that the bootstrap script deletes as it
 * finishes. The runner itself is not fetched or verified here: the install stage is ONE fixed command that runs the cloud's own install script, which pins the
 * TUF root and checks the target hash (ON-4). A second hash or verifier in `user_data` would be a second thing to keep in step with it.
 *
 * The output is `#cloud-config` followed by JSON, which is YAML (every string is quoted and escaped, so no value can break the structure) and keeps the
 * structural test free of a YAML library.
 */

/** Hetzner takes at most 32 KiB of user_data. */
export const USER_DATA_MAX_BYTES = 32 * 1024;
/** S-2: a server's token lives half an hour and carries no repositories. Both are enforced where the token is made (`mintServerProvisioningToken`) and again here. */
export const SERVER_TOKEN_TTL_SECONDS = 30 * 60;
export const SERVER_TOKEN_REPO_COUNT = 0;
/** The directory the stage markers are written to, one empty file per finished stage, and `failed` naming the stage that stopped the run. */
export const STAGE_DIR = "/var/lib/fx/stage";
export const TOKEN_FILE = "/root/.fx-provisioning-token";
export const BOOTSTRAP_SCRIPT = "/usr/local/sbin/fx-bootstrap";
export const METADATA_ADDRESS = "169.254.169.254";
/**
 * Staging only (D#587, FU-407): the Vercel Deployment Protection bypass for a rented server. It is OFF unless the caller hands one in; with none, nothing below
 * changes by a single byte. The secret is written by cloud-init to a root-only staging file, and the bootstrap moves it, once the `fx` user exists, to the file the runner
 * reads (`FX_RUNNER_PROTECTION_BYPASS_FILE`: under the service account's home, mode 0600, owned by it). It is never in a command line (the install curl reads its
 * header from a file, and the header file is built by a shell builtin), never logged and never a Hetzner label.
 *
 * Accepted only because the server is made with the person's OWN Hetzner token, which can read `user_data` back from Hetzner, and on staging every account is ours.
 * Production sets no such secret. It is a separate, revocable bypass secret, not the operator's own.
 */
export const BYPASS_DIR = "/home/fx/.fx-runner";
export const BYPASS_FILE = `${BYPASS_DIR}/bypass`;
export const BYPASS_STAGING_FILE = "/root/.fx-bypass-staging";
export const BYPASS_ENV_NAME = "FX_RUNNER_PROTECTION_BYPASS_FILE";
export const BYPASS_HEADER = "x-vercel-protection-bypass";
/** What a bypass secret may look like (Vercel's are 32 letters and digits). Anything else is refused WITHOUT echoing it. */
export const BYPASS_SECRET = /^[A-Za-z0-9_-]{16,256}$/;
/**
 * FU-471 (D#587): the boot report. The server tells the cloud which setup step it is on, so a server that sits in "Registering" can say where it is. The one secret is a per-server
 * report secret (`fxbr_` and 40 characters), minted when the row is made; only its SHA-256 is stored. It is NOT the provisioning token (single use, IP bound, consumed at stage 07), and the
 * report route can do nothing but write a step name. The secret is in a root-only 0600 file that the bootstrap's EXIT trap removes, and in the request only as a header read from a
 * file (the header line is made by the printf builtin, so the value is in no process's argv); the body holds the stage, the status and a fixed error word and nothing else.
 */
export const BOOT_REPORT_FILE = "/root/.fx-boot-report";
export const BOOT_REPORT_PATH = "/api/machine-boot/report";
export const BOOT_REPORT_HEADER = "x-fx-boot-report";
export const BOOT_REPORT_PREFIX = "fxbr_";
/** What a report secret looks like. The route and the render check the same form. */
export const BOOT_REPORT_SECRET = new RegExp(`^${BOOT_REPORT_PREFIX}[A-Za-z0-9]{40}$`);
/** Seconds one report may take. A report never fails or blocks the boot: it is cut off here and its failure is ignored. */
export const BOOT_REPORT_TIMEOUT_SECONDS = 5;
/** The error word a failed stage reports. The only one: the server never sends text of its own. */
export const BOOT_ERROR_CLASS = "stage_failed";
/**
 * The primary-key fingerprint of NodeSource's apt signing key: the key at deb.nodesource.com/gpgkey/nodesource-repo.gpg.key, which NodeSource's own setup_22.x
 * script installs. Read from that key with `gpg --show-keys --with-colons` on 2026-11-21 (pub 2F59B5F99B1BE0B4, created 2016-05-23). NodeSource's repository does
 * not state the fingerprint anywhere I could find, so this pins what the host serves today (it stops a later swap of the key there); it is not a second source.
 */
export const NODESOURCE_KEY_FINGERPRINT = "6F71F525282841EEDAF851B42F59B5F99B1BE0B4"; // gitleaks:allow (public apt signing-key fingerprint, not a secret)
/**
 * The primary-key fingerprint of the key GitHub signs its apt repository for the GitHub CLI with today: 7F38BBB5..., no expiry. The keyring served at
 * cli.github.com/packages holds TWO primary keys, this one and the older 2C6106201985B60E6C7AC87323F3D4EA75716059, which expired on 2026-09-05. GitHub's install
 * guide (cli/cli docs/install_linux.md) lists both. The stage imports the served file into a throwaway gpg home, requires this fingerprint to be present and not
 * expired or revoked, and installs ONLY an export of this key as the apt keyring, so apt trusts exactly this key whatever else the served file carries.
 * Pinned the way the NodeSource key is. The distribution's own gh (2.46 on Debian 13 and Ubuntu 26.04) is too old: it has no `--skip-ssh-key`, which the runner's GitHub sign-in passes.
 */
export const GH_KEY_FINGERPRINT = "7F38BBB59D064DBCB3D84D725612B36462313325"; // gitleaks:allow (public apt signing-key fingerprint, not a secret)
/** The GitHub CLI comes from GitHub's own signed apt repository, not the distribution (see GH_KEY_FINGERPRINT). */
export const GH_PACKAGE = "gh";
/**
 * Packages the stage installs from the distribution (node 22 comes from its own apt repository, below). Together with gh and nodejs they must provide every command
 * the engine's host needs (`ENGINE_HOST_COMMANDS` in fx-runner's engineHostTools.ts); a test pins that, so a command added there cannot silently miss the server.
 */
export const SERVER_PACKAGES = ["git", "python3", "python3-venv", "python3-pip", "bubblewrap", "socat", "build-essential", "jq", "rsync"] as const;
/** The stages in order; each is a marker file `<STAGE_DIR>/<name>`, and `done` is written last. */
export const STAGE_NAMES = ["01-metadata-drop", "02-user", "03-upgrades", "04-packages", "05-claude", "06-runner", "07-register", "08-service", "09-ssh", "10-verify", "done"] as const;

/**
 * D#587 (Scaleway Elastic Metal): where the server runs. `hetzner_cloud` is what every render was before this field existed and is the default: its output is byte-for-byte unchanged (a golden
 * test pins it). `scaleway_elastic_metal` is a real bare-metal box with a public address and NO provider-side firewall, so its bootstrap adds a host firewall as the very first stage, and a
 * microVM stage last (only where the box has KVM).
 */
export type ServerTarget = "hetzner_cloud" | "scaleway_elastic_metal";
/** A Scaleway box is delivered and installed by Scaleway first (5 to 20 minutes), so its token lives 90 minutes. Everything else about the token (single use, IP bound, no repositories) is the same. */
export const SCALEWAY_TOKEN_TTL_SECONDS = 90 * 60;
/** The token life for a target, in seconds. Enforced where the token is made (`mintServerProvisioningToken`) and again in `renderUserData`. */
export function serverTokenTtlSeconds(target: ServerTarget = "hetzner_cloud"): number {
  return target === "scaleway_elastic_metal" ? SCALEWAY_TOKEN_TTL_SECONDS : SERVER_TOKEN_TTL_SECONDS;
}
/** The two stages only a Scaleway render has: the host firewall before everything, and the optional microVM install after the verify. */
export const HOST_FIREWALL_STAGE = "00-host-firewall";
export const MICROVM_STAGE = "11-microvm";
/** The stages of a Scaleway render, in order. `11-microvm` runs after `07-register` and BEFORE `08-service` (nothing but the bootstrap runs as the runner user then), and is the only stage that can fail without failing the boot. */
export const SCALEWAY_STAGE_NAMES = [HOST_FIREWALL_STAGE, ...STAGE_NAMES.slice(0, 7), MICROVM_STAGE, ...STAGE_NAMES.slice(7)] as const;
/** What the Scaleway render writes the host firewall to. Debian's `nftables.service` loads this file at every boot. */
export const NFT_RULES_FILE = "/etc/nftables.conf";
export const NFT_TABLE = "fx_host";
/**
 * Scaleway's instance metadata address. Read on 2026-12-14 from cloud-init's own Scaleway datasource (cloudinit/sources/DataSourceScaleway.py, DS_BASE_URLS: http://169.254.42.42 and
 * http://[fd00:42::42]). UNVERIFIED for Elastic Metal: Scaleway's docs refused every automated fetch, and that datasource is written for Scaleway's instances, so a bare-metal box may use another
 * address or none. Dropping a route nothing uses is harmless. Confirm both addresses on the first live box (L5).
 */
export const SCALEWAY_METADATA_ADDRESS = "169.254.42.42";
/** The same datasource's IPv6 metadata address. Dropped for non-root users by the host firewall (nft), where the IPv4 one is dropped by that and by the iptables unit. */
export const SCALEWAY_METADATA_ADDRESS_V6 = "fd00:42::42";
/** The sudoers file the microVM stage writes for the one root call `vm install` makes, and removes on every exit. */
export const MICROVM_SUDOERS_FILE = "/etc/sudoers.d/90-fx-vm-install";
/** Removes that sudoers file at every boot, in the tmpfiles setup that runs long before any user session (`user@.service`) can start the runner. */
export const MICROVM_TMPFILES_FILE = "/etc/tmpfiles.d/fx-vm-install.conf";
/** The root-owned copy of the runner program the install runs from and sudoers names: the one under the `fx` home is `fx`'s to overwrite. Removed with the sudoers file. */
export const MICROVM_COPY_DIR = "/usr/local/libexec/fx-vm-install";
/** Seconds the microVM install may take before the stage gives up (and the boot goes on without it). */
export const MICROVM_INSTALL_TIMEOUT_SECONDS = 20 * 60;

/** What the render's caller hands over: the secret and the two facts about how it was issued, which the render checks. */
export interface IssuedServerToken {
  secret: string;
  ttlSeconds: number;
  repoCount: number;
}

export interface UserDataInput {
  /** The cloud's origin, `https://host[:port]` and nothing else. */
  origin: string;
  credentialMode: "subscription" | "api_key";
  token: IssuedServerToken;
  /** Staging only: the separate bypass secret for Vercel Deployment Protection. Absent: the user_data is exactly what it was without this field. */
  protectionBypass?: string;
  /** FU-471: the per-server boot-report secret (`fxbr_...`). Absent: the user_data is exactly what it was without this field. */
  bootReportSecret?: string;
  /**
   * D#587: the customer's explicit consent to relax the server's AppArmor user-namespace restriction for the runner's own copy of bubblewrap (one root-owned binary). Absent or false: the user_data has no copy step and
   * no staged profile, exactly as before the step existed. Nothing in the product sets it yet; the consent step that does is a later change.
   */
  bwrapCopyConsent?: boolean;
  /** D#587: where the server runs. Absent is `hetzner_cloud`, and the output is then exactly what it was before this field existed. */
  target?: ServerTarget;
}

const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;
/**
 * Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns=1`, which makes bubblewrap fail ("loopback: Failed RTM_NEWADDR: Operation not permitted") and fails the runner's
 * sandbox probe at stage 06. The fix is the runner's own preferred profile: user namespaces for the bubblewrap binary only, never the sysctl that lifts the restriction host-wide.
 * The text restates `apparmorProfile()` / `APPARMOR_PROFILE_PATH` in fx-runner's sandboxFix.ts (this package does not depend on fx-runner); a test pins the two equal.
 */
export const BWRAP_APPARMOR_PATH = "/etc/apparmor.d/bwrap";
/** The runner's user unit (fx-runner's SYSTEMD_UNIT_NAME; this package does not depend on fx-runner, and a test pins the two equal). */
export const RUNNER_UNIT = "fx-runner.service";
export const BWRAP_APPARMOR_DIR = "/etc/apparmor.d";
export const BWRAP_APPARMOR_LOADED = "/sys/kernel/security/apparmor/profiles";
export const BWRAP_APPARMOR_UBUNTU_FILE = "/etc/apparmor.d/bwrap-userns-restrict";
/**
 * The managed server runs Debian 13. Ubuntu's `kernel.apparmor_restrict_unprivileged_userns` restriction is not on by default there (the sysctl may be missing, or present and set to 0), so `s_apparmor` and `s_bwrapcopy`
 * return 0 at once. What Debian does have is `kernel.unprivileged_userns_clone` (1 by default; absent on kernels without the patch) and the generic `user.max_user_namespaces`. `s_userns` fails the boot, with the cause on the
 * log, when either turns user namespaces off for the `fx` user, or when bubblewrap cannot make one as `fx`, alone or nested (the standard tier runs a bubblewrap inside a bubblewrap). Read through the procfs files, so it needs no sysctl binary.
 */
export const USERNS_CLONE_FILE = "/proc/sys/kernel/unprivileged_userns_clone";
export const USERNS_MAX_FILE = "/proc/sys/user/max_user_namespaces";
/** Can the runtime user make a user and network namespace with bubblewrap. Run before anything is installed and again after the load. */
export const BWRAP_PROBE = "runuser -u fx -- bwrap --ro-bind / / --unshare-user --unshare-net true >/dev/null 2>&1";
/** The nested test as the runtime user, with the system bubblewrap at both levels: the same argv as nestedProbeArgv("bwrap") in fx-runner's setup/bwrapCopy.ts (a test pins the two equal). */
export const BWRAP_NESTED_PROBE = "runuser -u fx -- bwrap --unshare-user --dev-bind / / --proc /proc -- bwrap --die-with-parent --new-session --unshare-pid --dev-bind / / --proc /proc -- true >/dev/null 2>&1";
export const BWRAP_APPARMOR_STAGING_FILE = "/root/.fx-bwrap-apparmor";
export const BWRAP_APPARMOR_PROFILE = ["abi <abi/4.0>,", "", "profile bwrap /usr/bin/bwrap flags=(unconfined) {", "  userns,", "", "  include if exists <local/bwrap>", "}"];
/**
 * D#587 (standard tier on Ubuntu 24.04+, build plan item 4): the runner's own root-owned copy of bubblewrap and the `fx-runner-bwrap` profile that lets only that copy make nested user namespaces. A rented server
 * gets both here, before the runner starts, so it never asks for a sudo prompt. These restate COPY_PARENT_DIR, COPY_DIR, COPY_PATH, COPY_MODE, COPY_PROFILE_PATH, `renderCopyProfile()` and `copyProbeArgv()` in
 * fx-runner's setup/bwrapCopy.ts (this package does not depend on fx-runner at build time); a test pins every one equal to the source, so they cannot drift.
 */
export const BWRAP_COPY_PARENT_DIR = "/usr/local/libexec";
export const BWRAP_COPY_DIR = "/usr/local/libexec/fx-runner";
export const BWRAP_COPY_PATH = "/usr/local/libexec/fx-runner/bwrap";
export const BWRAP_COPY_SOURCE = "/usr/bin/bwrap";
export const BWRAP_COPY_PROFILE_PATH = "/etc/apparmor.d/fx-runner-bwrap";
export const BWRAP_COPY_PROFILE_STAGING_FILE = "/root/.fx-bwrap-copy-profile";
export const BWRAP_COPY_PROFILE = [
  "abi <abi/4.0>,",
  "",
  `profile fx-runner-bwrap ${BWRAP_COPY_PATH} flags=(unconfined) {`,
  "  userns,",
  "",
  "  include if exists <local/fx-runner-bwrap>",
  "}",
];
/** The nested test of the copy as the runtime user (the copy as the outer level starting the copy as the inner level), the same argv as copyProbeArgv() in fx-runner. */
export const BWRAP_COPY_PROBE = `runuser -u fx -- ${BWRAP_COPY_PATH} --unshare-user --dev-bind / / --proc /proc -- ${BWRAP_COPY_PATH} --die-with-parent --new-session --unshare-pid --dev-bind / / --proc /proc -- true >/dev/null 2>&1`;
const TOKEN = new RegExp(`^${PROVISIONING_TOKEN_PREFIX}[A-Za-z0-9]{40}$`);

const sh = (lines: string[]): string => lines.join("\n") + "\n";

/** The metadata drop: a unit that runs before the network is up on EVERY boot, so a reboot does not lose it. Root keeps the address (cloud-init needs it). */
export function metadataDropUnit(addresses: readonly string[] = [METADATA_ADDRESS]): string {
  // One command per address, each idempotent (`-C` finds the rule, else `-I` adds it), so running the unit again, or a rule already in place, succeeds. One address gives exactly the text it always did.
  const exec = addresses.map((a) => `iptables -C OUTPUT -d ${a} -m owner ! --uid-owner 0 -j DROP 2>/dev/null || iptables -I OUTPUT -d ${a} -m owner ! --uid-owner 0 -j DROP`).join("; ");
  return sh([
    "[Unit]",
    "Description=Keep every user but root away from the cloud metadata address",
    "DefaultDependencies=no",
    "After=local-fs.target",
    "Before=network-pre.target",
    "Wants=network-pre.target",
    "",
    "[Service]",
    "Type=oneshot",
    "RemainAfterExit=yes",
    `ExecStart=/bin/sh -c '${exec}'`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
  ]);
}

/**
 * `report <stage> <started|failed> [class]`: best effort, and it can NEVER fail or block the boot. The whole body runs in a subshell whose every exit is swallowed (`|| true`), with the output
 * and the input closed, and curl is cut off after BOOT_REPORT_TIMEOUT_SECONDS. A missing file, a missing curl, a down network, a refusal: all are the same silent no-op. The header file is made
 * by printf (a builtin) in a private temp file that curl reads with -H @file and that is removed on every exit of the subshell. On staging the Vercel protection bypass header is added
 * when its file exists (it exists only from stage 02 on, so a stage 01 report may be refused there: accepted).
 */
export function reportHelper(origin: string, bypass: boolean): string[] {
  const bypassPart = bypass ? ` [ -r ${BYPASS_FILE} ] && printf "${BYPASS_HEADER}: %s\\n" "$(cat ${BYPASS_FILE})";` : "";
  return [
    "report() {",
    "  (",
    '    [ -r "$REPORT_FILE" ] || exit 0',
    "    h=$(mktemp) || exit 0",
    `    trap 'rm -f "$h"' EXIT`,
    `    { printf "${BOOT_REPORT_HEADER}: %s\\n" "$(cat "$REPORT_FILE")";${bypassPart} } >"$h"`,
    '    b="{\\"stage\\":\\"$1\\",\\"status\\":\\"$2\\"}"',
    '    [ -n "${3:-}" ] && b="{\\"stage\\":\\"$1\\",\\"status\\":\\"$2\\",\\"class\\":\\"$3\\"}"',
    `    curl -m ${BOOT_REPORT_TIMEOUT_SECONDS} --proto =https --tlsv1.2 -fsS -o /dev/null -H @"$h" -H 'content-type: application/json' --data "$b" ${origin}${BOOT_REPORT_PATH}`,
    "  ) >/dev/null 2>&1 </dev/null || true",
    "  return 0",
    "}",
    "",
  ];
}

function bwrapCopyStep(): string[] {
  return [
    // D#587 item 4, only with the customer's consent (the caller passes bwrapCopyConsent). Only where the kernel restricts user namespaces. The copy is made from the distribution's bubblewrap, root-owned, rwxr-xr-x, in a root-owned directory; the profile text is the staged file. A profile file at our path that holds
    // anything else is never written over (the stage fails and names it). Running it again gives the same result: install replaces the copy, the same profile is reloaded. The staged copy is removed afterwards in every case.
    "s_bwrapcopy_run() {",
    '  [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || return 0',
    `  [ -f ${BWRAP_COPY_PROFILE_STAGING_FILE} ] || { echo "the staged profile ${BWRAP_COPY_PROFILE_STAGING_FILE} is missing (it is removed after a run); there is nothing to install or compare"; return 1; }`,
    `  [ -f ${BWRAP_COPY_SOURCE} ] && [ ! -L ${BWRAP_COPY_SOURCE} ] || { echo "no regular ${BWRAP_COPY_SOURCE} to copy"; return 1; }`,
    `  if [ -e ${BWRAP_COPY_PROFILE_PATH} ] || [ -L ${BWRAP_COPY_PROFILE_PATH} ]; then`,
    `    cmp -s ${BWRAP_COPY_PROFILE_PATH} ${BWRAP_COPY_PROFILE_STAGING_FILE} || { echo "${BWRAP_COPY_PROFILE_PATH} already exists with other content; not replacing it"; return 1; }`,
    "  fi",
    `  install -d -m 0755 -o root -g root ${BWRAP_COPY_PARENT_DIR} ${BWRAP_COPY_DIR} || return 1`,
    `  install -m 0755 -o root -g root ${BWRAP_COPY_SOURCE} ${BWRAP_COPY_PATH} || return 1`,
    `  install -m 0644 -o root -g root ${BWRAP_COPY_PROFILE_STAGING_FILE} ${BWRAP_COPY_PROFILE_PATH} && apparmor_parser -r ${BWRAP_COPY_PROFILE_PATH} || return 1`,
    `  ${BWRAP_COPY_PROBE} || { echo "the runner's bubblewrap copy cannot create nested user namespaces after loading ${BWRAP_COPY_PROFILE_PATH}"; return 1; }`,
    "}",
    `s_bwrapcopy() { s_bwrapcopy_run; rc=$?; rm -f ${BWRAP_COPY_PROFILE_STAGING_FILE}; return $rc; }`,
  ];
}

export const NFT_STAGING_FILE = "/root/.fx-nft-rules";
/**
 * The Scaleway host firewall. Scaleway Elastic Metal has no cloud firewall: the box answers on its public address from the first second, so this is the first stage. INPUT: default drop,
 * with established and related replies (so the runner's outbound traffic and cloud-init's own calls home keep working), loopback, SSH (22) from anywhere, and the few things a box on a real
 * network cannot do without: DHCP and DHCPv6 replies (a lease renewal is a reply from the server's port, and would be dropped after the first lease runs out), IPv6 neighbour and router
 * discovery (IPv6 stops working without them), and rate-limited ping.
 *
 * OUTPUT: default accept, so nothing the runner or a project does is filtered, except two rules that keep every user but root away from Scaleway's metadata addresses (IPv4 and IPv6; the
 * server's user_data, with the provisioning token and the report secret in it, is served there). FORWARD: default accept as well, with the same two addresses dropped for every sender: a microVM's
 * traffic is routed through the host, never sent from a process of the host, so the output rule cannot see it. Nothing else is routed or filtered.
 *
 * The table is its own (`fx_host`), declared, deleted and declared again so loading the file twice gives the same state, and it never flushes anyone else's rules.
 */
export function hostFirewallRules(): string {
  return sh([
    "#!/usr/sbin/nft -f",
    "# Written by cloud-init for a Scaleway Elastic Metal server, which has no cloud firewall. Inbound is dropped except what is listed; only the two metadata addresses are dropped on the way out.",
    `add table inet ${NFT_TABLE}`,
    `delete table inet ${NFT_TABLE}`,
    `table inet ${NFT_TABLE} {`,
    "  chain input {",
    "    type filter hook input priority 0; policy drop",
    "    ct state invalid drop",
    "    ct state established,related accept",
    '    iifname "lo" accept',
    "    tcp dport 22 accept",
    "    udp sport 67 udp dport 68 accept",
    "    udp sport 547 udp dport 546 accept",
    "    icmpv6 type { nd-router-solicit, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept",
    "    icmp type echo-request limit rate 10/second accept",
    "    icmpv6 type echo-request limit rate 10/second accept",
    "  }",
    "  chain output {",
    "    type filter hook output priority 0; policy accept",
    `    ip daddr ${SCALEWAY_METADATA_ADDRESS} meta skuid != 0 drop`,
    `    ip6 daddr ${SCALEWAY_METADATA_ADDRESS_V6} meta skuid != 0 drop`,
    "  }",
    "  chain forward {",
    "    type filter hook forward priority 0; policy accept",
    `    ip daddr ${SCALEWAY_METADATA_ADDRESS} drop`,
    `    ip6 daddr ${SCALEWAY_METADATA_ADDRESS_V6} drop`,
    "  }",
    "}",
  ]);
}

/**
 * Stage 11 (Scaleway only): install the microVM isolation when the box can run it. It runs only where the KVM device exists and the machine is x86_64, and it can NEVER fail the boot:
 * the body runs in a subshell, a failure is logged, reported as a failed `11-microvm` and leaves a `11-microvm.failed` file (not the `failed` file that marks a failed boot), and the function
 * returns 0 whatever happened. The runner then stays on the standard tier and says so.
 *
 * `fx-runner vm install --yes` asks for no password and no answer, but its ONE root call is `sudo -- <the runner program> vm root-apply`, and the `fx` user has no sudo rights. For the length of
 * this stage a sudoers file lets `fx` run exactly that command. That is a root grant for `fx` (`vm root-apply` takes its request, unit text and helper binary included, on stdin), so it is bounded
 * three ways:
 *  - WHEN: the stage runs after `07-register` and BEFORE `08-service`. Nothing but this script runs as `fx` then (no linger, no user manager, no runner), so nothing of the project's can use it.
 *  - WHAT: the program named in the sudoers file is a ROOT-OWNED COPY of the runner (`/usr/local/libexec/fx-vm-install/fx-runner`, root:root 0755, in a root:root 0755 directory) which the install is run
 *    from. The runner `fx` installed lives under its own home, where `fx` can overwrite it, so naming that one would hand `fx` root by replacing a file. A copy is simpler than a check-and-skip (the
 *    installed program is always `fx`'s) and just as safe; the stage still refuses, with a logged reason, a program that is not a single ELF executable (a script could not be copied this way), and
 *    a copy that is not root-owned afterwards.
 *  - FOR HOW LONG: the sudoers file is removed at the top of this script, by the subshell's EXIT trap, again by the caller, at every boot by a tmpfiles `r` line (so a SIGKILL or a power cut mid-stage
 *    cannot leave it), and `s_service` refuses to start the runner while it exists. The file is checked with `visudo -cf` before it is installed.
 * `fx` is put in the `kvm` group here too, before the runner has ever started, so the runner's first start already has its groups (the install adds the helper's group the same way).
 */
function microvmStage(env: string, report: boolean): string[] {
  const fx = "/home/fx/.local/bin/fx-runner";
  const say = (stage: string, status: string, cls?: string): string => (report ? `report ${stage} ${status}${cls ? ` ${cls}` : ""}` : ":");
  return [
    "KVM_DEV=/dev/kvm",
    `VM_COPY_DIR=${MICROVM_COPY_DIR}`,
    "s_microvm_run() {",
    '  real=$(readlink -f "' + fx + '") && [ -x "$real" ] || { echo "the runner program is not where the install put it"; return 1; }',
    `  [ "$(head -c4 "$real")" = "$(printf '\\177ELF')" ] || { echo "the runner program is not a single executable, so it cannot be copied to a root-owned place; skipping the microVM install"; return 1; }`,
    // A minimal Debian image may have no sudo (and so no visudo), which the install's one root call needs.
    '  command -v visudo >/dev/null 2>&1 || apt-get install -y sudo || return 1',
    '  install -d -m 0755 -o root -g root "$VM_COPY_DIR" && install -m 0755 -o root -g root "$real" "$VM_COPY_DIR/fx-runner" || { echo "could not make the root-owned copy of the runner program"; return 1; }',
    '  [ "$(stat -c "%u %a" "$VM_COPY_DIR")" = "0 755" ] && [ "$(stat -c "%u %a" "$VM_COPY_DIR/fx-runner")" = "0 755" ] || { echo "the copy of the runner program is not root-owned and closed to the fx user"; return 1; }',
    '  t=$(mktemp) || return 1',
    '  printf "fx ALL=(root) NOPASSWD: %s vm root-apply\\n" "$VM_COPY_DIR/fx-runner" >"$t" && visudo -cf "$t" >/dev/null && install -m 0440 -o root -g root "$t" "$SUDOERS_FILE"; rc=$?; rm -f "$t"',
    '  [ "$rc" = 0 ] || { echo "could not install the sudoers entry for the install"; return 1; }',
    "  if getent group kvm >/dev/null; then usermod -aG kvm fx || return 1; fi",
    `  timeout ${MICROVM_INSTALL_TIMEOUT_SECONDS} runuser -l fx -c "${env}$VM_COPY_DIR/fx-runner vm install --yes" </dev/null || { echo "fx-runner vm install failed"; return 1; }`,
    // The doctor's lines go to the log; they are not what decides the outcome (the install's own exit status does).
    `  runuser -l fx -c '${env}${fx} doctor' </dev/null || true`,
    "}",
    "microvm_stage() {",
    '  [ -e "$STAGE/' + MICROVM_STAGE + '" ] && return 0',
    '  if [ ! -e "$KVM_DEV" ] || [ "$(uname -m)" != x86_64 ]; then echo "' + MICROVM_STAGE + ': skipped (no KVM device, or not x86_64); the runner stays on the standard tier"; : >"$STAGE/' + MICROVM_STAGE + '"; return 0; fi',
    `  ${say(MICROVM_STAGE, "started")}`,
    '  if ( trap \'rm -f "$SUDOERS_FILE"; rm -rf "$VM_COPY_DIR"\' EXIT; s_microvm_run ); then : >"$STAGE/' + MICROVM_STAGE + '"; else',
    '    echo "' + MICROVM_STAGE + ' failed; the server carries on without the microVM tier"; echo "' + MICROVM_STAGE + '" >"$STAGE/' + MICROVM_STAGE + '.failed"',
    `    ${say(MICROVM_STAGE, "failed", BOOT_ERROR_CLASS)}`,
    "  fi",
    '  rm -f "$SUDOERS_FILE"; rm -rf "$VM_COPY_DIR"',
    "  return 0",
    "}",
  ];
}

function bootstrapScript(origin: string, credentialMode: string, bypass: boolean, report: boolean, copyConsent: boolean, scaleway = false): string {
  const fx = "/home/fx/.local/bin/fx-runner";
  // Every runner command that calls the cloud gets the bypass file's PATH (never its content) as an assignment; absent, it is empty and the lines are the old ones.
  const env = bypass ? `${BYPASS_ENV_NAME}=${BYPASS_FILE} ` : "";
  return sh([
    "#!/bin/bash",
    "# Written by cloud-init. Each stage leaves a marker in the stage directory and is skipped when it is already there. The token file is removed on every exit.",
    "set -u -o pipefail",
    "umask 022",
    "exec >>/var/log/fx-bootstrap.log 2>&1",
    `STAGE=${STAGE_DIR}`,
    `TOKEN_FILE=${TOKEN_FILE}`,
    `ORIGIN=${origin}`,
    `NODESOURCE_FPR=${NODESOURCE_KEY_FINGERPRINT}`,
    `GH_FPR=${GH_KEY_FINGERPRINT}`,
    ...(bypass ? [`BYPASS_SRC=${BYPASS_STAGING_FILE}`] : []),
    ...(report ? [`REPORT_FILE=${BOOT_REPORT_FILE}`] : []),
    'mkdir -p "$STAGE"',
    `trap 'rm -f "$TOKEN_FILE"${report ? ' "$REPORT_FILE"' : ""}${bypass ? ' "$BYPASS_SRC"' : ""}' EXIT`,
    ...(report ? reportHelper(origin, bypass) : []),
    report
      ? `stage() { local name=$1; shift; [ -e "$STAGE/$name" ] && return 0; [ "$name" = done ] || report "$name" started; if "$@"; then : >"$STAGE/$name"; else echo "$name" >"$STAGE/failed"; echo "stage failed: $name"; report "$name" failed ${BOOT_ERROR_CLASS}; exit 1; fi; }`
      : 'stage() { local name=$1; shift; [ -e "$STAGE/$name" ] && return 0; if "$@"; then : >"$STAGE/$name"; else echo "$name" >"$STAGE/failed"; echo "stage failed: $name"; exit 1; fi; }',
    "export DEBIAN_FRONTEND=noninteractive",
    ...(scaleway
      ? [
          // The microVM stage's sudoers file is gone before anything else runs, whatever a killed earlier run left (a tmpfiles line removes it at every boot as well).
          `SUDOERS_FILE=${MICROVM_SUDOERS_FILE}`,
          'rm -f "$SUDOERS_FILE"',
          // The rules were staged by cloud-init (not written to the final path) so the package's own default file can never be what is loaded; the check runs before the load, the load before the enable.
          `s_firewall() { apt-get update -y && apt-get install -y nftables && install -m 0755 -o root -g root ${NFT_STAGING_FILE} ${NFT_RULES_FILE} && rm -f ${NFT_STAGING_FILE} && nft -c -f ${NFT_RULES_FILE} && nft -f ${NFT_RULES_FILE} && systemctl enable nftables.service && fw="$(nft list chain inet ${NFT_TABLE} input)" && grep -q 'policy drop' <<<"$fw"; }`,
          ...microvmStage(env, report),
        ]
      : []),
    "",
    `s_metadata_drop() { apt-get update -y && apt-get install -y iptables curl ca-certificates gnupg && systemctl daemon-reload && systemctl enable --now fx-metadata-drop.service; }`,
    bypass
      ? `s_user() { { id fx >/dev/null 2>&1 || useradd --create-home --shell /bin/bash fx; } && install -d -m u=rwx,go= -o fx -g fx ${BYPASS_DIR} && install -m u=rw,go= -o fx -g fx "$BYPASS_SRC" ${BYPASS_FILE} && rm -f "$BYPASS_SRC"; }`
      : "s_user() { id fx >/dev/null 2>&1 || useradd --create-home --shell /bin/bash fx; }",
    // dbus-user-session pulls in libpam-systemd, which gives `fx` a user manager (user@UID.service and its runtime directory) that the service stage needs; a minimal Debian image may lack it.
    "s_upgrades() { apt-get install -y unattended-upgrades dbus-user-session; }",
    // Only when it is needed: the kernel restricts user namespaces AND bubblewrap does not already work as the runtime user. A bwrap profile already on the host (Ubuntu 26.04 ships its own,
    // tighter one) is never replaced: with one present and the probe still failing, the stage fails and names it. Otherwise our profile is installed, loaded and probed again.
    // The staged copy is removed afterwards in every case.
    "s_apparmor_run() {",
    '  [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || return 0',
    `  ${BWRAP_PROBE} && return 0`,
    "  existing=",
    `  [ -e ${BWRAP_APPARMOR_UBUNTU_FILE} ] && existing=${BWRAP_APPARMOR_UBUNTU_FILE}`,
    // A profile named bwrap that the kernel has loaded counts, wherever it came from (readable only as root).
    `  [ -z "$existing" ] && [ -r ${BWRAP_APPARMOR_LOADED} ] && grep -q '^bwrap ' ${BWRAP_APPARMOR_LOADED} && existing="the loaded AppArmor profile named bwrap"`,
    '  if [ -z "$existing" ]; then',
    // Any file that defines one counts: profile bwrap {, profile "bwrap" {, profile bwrap{. Our own path is skipped only when it is byte-for-byte our staged profile; a different file there is someone else's.
    `    for f in ${BWRAP_APPARMOR_DIR}/*; do`,
    `      [ -f "$f" ] || continue`,
    `      [ "$f" = ${BWRAP_APPARMOR_PATH} ] && cmp -s "$f" ${BWRAP_APPARMOR_STAGING_FILE} && continue`,
    `      if [ "$f" = ${BWRAP_APPARMOR_PATH} ] || grep -Eq '^[[:space:]]*profile[[:space:]]+"?bwrap"?([[:space:]{]|$)' "$f"; then existing=$f; break; fi`,
    "    done",
    "  fi",
    '  if [ -n "$existing" ]; then echo "bubblewrap cannot create a user namespace and a bwrap AppArmor profile already exists ($existing); not replacing it"; return 1; fi',
    `  install -m u=rw,go=r ${BWRAP_APPARMOR_STAGING_FILE} ${BWRAP_APPARMOR_PATH} && apparmor_parser -r ${BWRAP_APPARMOR_PATH} || return 1`,
    `  ${BWRAP_PROBE} || { echo "bubblewrap still cannot create a user namespace after loading ${BWRAP_APPARMOR_PATH}"; return 1; }`,
    "}",
    `s_apparmor() { s_apparmor_run; rc=$?; rm -f ${BWRAP_APPARMOR_STAGING_FILE}; return $rc; }`,
    // Debian (the managed server's image) has no AppArmor restriction to relax, but the boot must fail honestly when user namespaces are off or bubblewrap cannot make one as fx.
    "s_userns() {",
    `  v=$(cat ${USERNS_CLONE_FILE} 2>/dev/null); if [ -n "$v" ] && [ "$v" != 1 ]; then echo "kernel.unprivileged_userns_clone is $v: unprivileged user namespaces are off, so bubblewrap cannot run"; return 1; fi`,
    `  m=$(cat ${USERNS_MAX_FILE} 2>/dev/null); if [ "$m" = 0 ]; then echo "user.max_user_namespaces is 0: user namespaces are off, so bubblewrap cannot run"; return 1; fi`,
    `  ${BWRAP_PROBE} || { echo "bubblewrap cannot create a user namespace as the fx user"; return 1; }`,
    `  ${BWRAP_NESTED_PROBE} || { echo "bubblewrap cannot start a second sandbox level inside the first as the fx user, which the standard tier needs"; return 1; }`,
    "}",
    // The NodeSource key is fetched to a file and checked BEFORE it is trusted: exactly one primary key, and its fingerprint is the pinned one. Only then does it become apt's keyring.
    // The GitHub CLI's key is checked exactly like NodeSource's, before it is trusted. It is served as a binary keyring (what apt reads as is), so once checked it is installed as it is; the sources entry is signed-by that file only.
    ...(copyConsent ? bwrapCopyStep() : []),
    's_ghrepo() { d=$(mktemp -d) && { mkdir -m 700 "$d/h" && curl --proto =https --tlsv1.2 -fsSL -o "$d/in" https://cli.github.com/packages/githubcli-archive-keyring.gpg && gpg --homedir "$d/h" --batch --quiet --import "$d/in" && [ "$(gpg --homedir "$d/h" --with-colons --list-keys "$GH_FPR" | awk -F: -v want="$GH_FPR" \'$1=="pub"{v=$2} $1=="fpr"&&!s{s=1;f=$(NF-1)} END{if(f==want&&v!=""&&v!~/^[edri]$/)print "ok";else print "no"}\')" = ok ] && gpg --homedir "$d/h" --batch --export "$GH_FPR" >"$d/out" && [ "$(gpg --homedir "$d/h" --show-keys --with-colons "$d/out" | grep -c \'^pub:\')" = 1 ] && [ "$(gpg --homedir "$d/h" --show-keys --with-colons "$d/out" | awk -F: \'$1=="fpr"&&!s{print $(NF-1); s=1}\')" = "$GH_FPR" ] && install -d -m u=rwx,go=rx /etc/apt/keyrings && install -m u=rw,go=r "$d/out" /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" >/etc/apt/sources.list.d/github-cli.list; }; r=$?; rm -rf "$d"; return $r; }',
    's_packages() { s_ghrepo && k=$(mktemp) && curl --proto =https --tlsv1.2 -fsSL -o "$k" https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key && [ "$(gpg --show-keys --with-colons "$k" | grep -c \'^pub:\')" = 1 ] && [ "$(gpg --show-keys --with-colons "$k" | awk -F: \'$1=="fpr" && !s{print $(NF-1); s=1}\')" = "$NODESOURCE_FPR" ] && install -d -m u=rwx,go=rx /etc/apt/keyrings && gpg --batch --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg "$k" && rm -f "$k" && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" >/etc/apt/sources.list.d/nodesource.list && apt-get update -y && apt-get install -y ' +
      [...SERVER_PACKAGES, GH_PACKAGE, "nodejs"].join(" ") +
      (copyConsent ? " && s_bwrapcopy" : "") + " && s_apparmor && s_userns; }",
    "s_claude() { runuser -l fx -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'; }",
    // Download to a file, then run it: a refusing install script answers 200 and exits 1, and a pipe would hide that exit. Any non-zero exit fails the stage.
    bypass
      // The header line is made by printf (a builtin: the value is in no process's argv) into a private temp file that curl reads with -H @file; the file is removed on every exit of the stage.
      ? `s_runner() { runuser -l fx -c 'f=$(mktemp) && h=$(mktemp) && printf "${BYPASS_HEADER}: %s\\n" "$(cat ${BYPASS_FILE})" >"$h" && curl --proto =https --tlsv1.2 -fsSL -H @"$h" ${origin}/install.sh -o "$f" && sh "$f" --yes --non-interactive; rc=$?; rm -f "$f" "$h"; exit $rc'; }`
      : `s_runner() { runuser -l fx -c 'f=$(mktemp) && curl --proto =https --tlsv1.2 -fsSL ${origin}/install.sh -o "$f" && sh "$f" --yes --non-interactive; rc=$?; rm -f "$f"; exit $rc'; }`,
    `s_register() { runuser -l fx -c '${env}${fx} register --code-stdin --credential-mode ${credentialMode} --cloud-url ${origin}' <"$TOKEN_FILE" && rm -f "$TOKEN_FILE"; }`,
    `s_service() { ${scaleway ? '[ ! -e "$SUDOERS_FILE" ] || { echo "refusing to start the runner while $SUDOERS_FILE exists"; false; } && ' : ""}loginctl enable-linger fx && systemctl start "user@$(id -u fx).service" && runuser -l fx -c "XDG_RUNTIME_DIR=/run/user/$(id -u fx) ${env}${fx} service install" && runuser -l fx -c "XDG_RUNTIME_DIR=/run/user/$(id -u fx) systemctl --user daemon-reload" && runuser -l fx -c "XDG_RUNTIME_DIR=/run/user/$(id -u fx) systemctl --user enable --now ${RUNNER_UNIT}"; }`,
    // `service install` only writes the unit and prints the start commands (the same two userServiceStartArgv gives), so they are run here. `ssh-keygen -A` creates only the missing SSH host keys (harmless when they exist, and it covers a first boot where cloud-init has not made them yet). The sshd and passwd output is captured and then grepped, never piped into `grep -q`: under `set -o pipefail`, grep exits on the first match, sshd dies of SIGPIPE (141) and the stage would fail.
    "s_ssh() { passwd -l root && ssh-keygen -A && systemctl try-reload-or-restart ssh.service && install -d -m u=rwx,go=rx /run/sshd && cfg=\"$(sshd -T)\" && grep -qi '^passwordauthentication no' <<<\"$cfg\"; }",
    `s_verify() { ! runuser -u fx -- curl -s -m 3 -o /dev/null http://${METADATA_ADDRESS}/ &&${scaleway ? ` ! runuser -u fx -- curl -s -m 3 -o /dev/null http://${SCALEWAY_METADATA_ADDRESS}/ && ! runuser -u fx -- curl -s -g -m 3 -o /dev/null "http://[${SCALEWAY_METADATA_ADDRESS_V6}]/" &&` : ""} st="$(passwd -S root)" && grep -q ' L ' <<<"$st" && { runuser -l fx -c 'command -v gh >/dev/null' || { echo "verify failed: gh (the GitHub CLI) is not installed for the fx user"; false; }; } && runuser -l fx -c "XDG_RUNTIME_DIR=/run/user/$(id -u fx) systemctl --user is-active --quiet ${RUNNER_UNIT}"; }`,
    "",
    ...(scaleway ? [`stage ${HOST_FIREWALL_STAGE} s_firewall`] : []),
    "stage 01-metadata-drop s_metadata_drop",
    "stage 02-user s_user",
    "stage 03-upgrades s_upgrades",
    "stage 04-packages s_packages",
    "stage 05-claude s_claude",
    "stage 06-runner s_runner",
    "stage 07-register s_register",
    // After the register and BEFORE the service: nothing but this script runs as the runner user yet, so nothing of the project's can use the sudoers entry the stage holds.
    ...(scaleway ? ["microvm_stage || true"] : []),
    "stage 08-service s_service",
    "stage 09-ssh s_ssh",
    "stage 10-verify s_verify",
    "stage done true",
  ]);
}

/** Builds the `#cloud-config`. Throws on anything the caller must not pass: a token issued for longer than half an hour or with repositories, a malformed token or origin, an output over the limit. */
export function renderUserData(input: UserDataInput): string {
  if (!ORIGIN.test(input.origin)) throw new Error("renderUserData: the origin must be https://host[:port]");
  if (!TOKEN.test(input.token.secret)) throw new Error("renderUserData: the token is not a provisioning token");
  if (input.target !== undefined && input.target !== "hetzner_cloud" && input.target !== "scaleway_elastic_metal") throw new Error("renderUserData: unknown target");
  const scaleway = input.target === "scaleway_elastic_metal";
  if (input.token.ttlSeconds !== serverTokenTtlSeconds(input.target) || input.token.repoCount !== SERVER_TOKEN_REPO_COUNT) {
    throw new Error(scaleway ? "renderUserData: a Scaleway server's token lives 90 minutes and carries no repositories" : "renderUserData: a server's token lives 30 minutes and carries no repositories");
  }
  if (input.credentialMode !== "subscription" && input.credentialMode !== "api_key") throw new Error("renderUserData: unknown credential mode");
  // The refusal never names the value.
  if (input.protectionBypass !== undefined && !BYPASS_SECRET.test(input.protectionBypass)) throw new Error("renderUserData: the protection bypass secret is not in the expected form");
  const bypass = input.protectionBypass !== undefined;
  // The refusal never names the value.
  if (input.bootReportSecret !== undefined && !BOOT_REPORT_SECRET.test(input.bootReportSecret)) throw new Error("renderUserData: the boot report secret is not in the expected form");
  const report = input.bootReportSecret !== undefined;
  const copyConsent = input.bwrapCopyConsent === true;

  const config = {
    ssh_pwauth: false,
    write_files: [
      { path: TOKEN_FILE, owner: "root:root", permissions: "0600", content: input.token.secret },
      ...(scaleway ? [{ path: MICROVM_TMPFILES_FILE, owner: "root:root", permissions: "0644", content: sh([`r ${MICROVM_SUDOERS_FILE}`]) }] : []),
      ...(scaleway ? [{ path: NFT_STAGING_FILE, owner: "root:root", permissions: "0644", content: hostFirewallRules() }] : []),
      { path: "/etc/systemd/system/fx-metadata-drop.service", owner: "root:root", permissions: "0644", content: metadataDropUnit(scaleway ? [METADATA_ADDRESS, SCALEWAY_METADATA_ADDRESS] : [METADATA_ADDRESS]) },
      { path: "/etc/apt/apt.conf.d/20auto-upgrades", owner: "root:root", permissions: "0644", content: sh(['APT::Periodic::Update-Package-Lists "1";', 'APT::Periodic::Unattended-Upgrade "1";']) },
      { path: "/etc/ssh/sshd_config.d/00-fx.conf", owner: "root:root", permissions: "0644", content: sh(["PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitRootLogin prohibit-password"]) },
      { path: BWRAP_APPARMOR_STAGING_FILE, owner: "root:root", permissions: "0644", content: sh(BWRAP_APPARMOR_PROFILE) },
      ...(copyConsent ? [{ path: BWRAP_COPY_PROFILE_STAGING_FILE, owner: "root:root", permissions: "0644", content: sh(BWRAP_COPY_PROFILE) }] : []),
      { path: BOOTSTRAP_SCRIPT, owner: "root:root", permissions: "0700", content: bootstrapScript(input.origin, input.credentialMode, bypass, report, copyConsent, scaleway) },
      ...(input.bootReportSecret !== undefined ? [{ path: BOOT_REPORT_FILE, owner: "root:root", permissions: "0600", content: input.bootReportSecret }] : []),
      ...(input.protectionBypass !== undefined ? [{ path: BYPASS_STAGING_FILE, owner: "root:root", permissions: "0600", content: input.protectionBypass }] : []),
    ],
    // Defence in depth: the root password is locked first of all, before any stage can fail (stage 09 locks it again). sshd already refuses passwords and root-with-password (file above).
    runcmd: [["passwd", "-l", "root"], [BOOTSTRAP_SCRIPT]],
  };
  const text = `#cloud-config\n${JSON.stringify(config, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > USER_DATA_MAX_BYTES) throw new Error("renderUserData: the output is over 32 KiB");
  return text;
}
