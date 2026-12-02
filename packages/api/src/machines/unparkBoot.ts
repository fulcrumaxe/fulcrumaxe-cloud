/**
 * D#845 MC-6b2: what a machine started from a parked snapshot does at its first boot. The snapshot already holds the runner, its service, the repo checkouts, the engine's
 * state and the Claude sign-in, so this adds no install stage. It is a pure function of the paths it works on (a test runs it against a throwaway tree with stand-in programs):
 * it checks the link code's file, takes the cloud's origin and the credential mode from the saved registration (the cloud revoked that registration at park, so it only says
 * where to register), drops the revoked registration and key, registers with the code on standard input, deletes the code file and starts the service again. Nothing else
 * under the runner's home is touched: the checkout, the engine state and the sign-in come back as the snapshot kept them.
 */
export interface UnparkPaths {
  tokenFile: string;
  /** The runner's state directory (registration and key), under the service account's home. */
  stateDir: string;
  fxRunner: string;
  log: string;
  script: string;
}

export const UNPARK_PATHS: UnparkPaths = {
  tokenFile: "/root/.fx-unpark-token",
  stateDir: "/home/fx/.fx-runner",
  fxRunner: "/home/fx/.local/bin/fx-runner",
  log: "/var/log/fx-unpark.log",
  script: "/usr/local/sbin/fx-unpark",
};

const TOKEN = /^fxrp_[A-Za-z0-9]{40}$/;

export function renderUnparkUserData(token: string): string {
  if (!TOKEN.test(token)) throw new Error("renderUnparkUserData: not a provisioning token");
  const p = UNPARK_PATHS;
  const files = [
    { path: p.tokenFile, owner: "root:root", permissions: "0600", content: token },
    { path: p.script, owner: "root:root", permissions: "0700", content: unparkScript(p) },
  ];
  return `#cloud-config\n${JSON.stringify({ write_files: files, runcmd: [["passwd", "-l", "root"], [p.script]] }, null, 2)}\n`;
}

const ORIGIN_ERE = "^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$";
const sh = (lines: string[]): string => lines.join("\n") + "\n";
const q = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export function unparkScript(p: UnparkPaths): string {
  return sh([
    "#!/bin/bash",
    "# Written by cloud-init for a machine that booted from a parked snapshot. The code file is removed on every exit; the code is never printed, put in a command line or kept.",
    "set -u -o pipefail",
    "umask 077",
    `exec >>${q(p.log)} 2>&1`,
    `TOKEN_FILE=${q(p.tokenFile)}`,
    `STATE=${q(p.stateDir)}`,
    `FX=${q(p.fxRunner)}`,
    `trap 'rm -f -- "$TOKEN_FILE"' EXIT`,
    'die() { echo "unpark failed: $1"; exit 1; }',
    // The file the cloud wrote: a plain file (never a link), owned by the user running this, mode 0600. A link is refused before anything reads it.
    '[ -L "$TOKEN_FILE" ] && die "the code file is a link"',
    '[ -f "$TOKEN_FILE" ] || die "there is no code file"',
    '[ "$(stat -c %u:%a -- "$TOKEN_FILE")" = "$(id -u):600" ] || die "the code file is not owned by this user at mode 0600"',
    // Where to register and in which mode come from the saved registration, read as the service account (never as root) and checked against the same rules the cloud applies.
    'FX_UID=$(id -u fx) || die "no service account"',
    'REG=$(runuser -u fx -- head -c 4096 -- "$STATE/registration.json") || die "no saved registration"',
    'ORIGIN=$(printf "%s\\n" "$REG" | sed -n \'s/^.*"cloud_origin": *"\\([^"]*\\)".*$/\\1/p\' | head -n 1)',
    'MODE=$(printf "%s\\n" "$REG" | sed -n \'s/^.*"credential_mode": *"\\([^"]*\\)".*$/\\1/p\' | head -n 1)',
    `ORIGIN_RE=${q(ORIGIN_ERE)}`,
    '[[ "$ORIGIN" =~ $ORIGIN_RE ]] || die "the saved registration names no usable cloud"',
    '[[ "$MODE" == subscription || "$MODE" == api_key ]] || die "the saved registration names no credential mode"',
    "",
    'systemctl start "user@$FX_UID.service" || die "the service account session did not start"',
    'SVC="env XDG_RUNTIME_DIR=/run/user/$FX_UID systemctl --user"',
    // Stopped while its key is replaced; a failure to stop is not fatal because the restart below replaces whatever is running.
    'runuser -u fx -- $SVC stop fx-runner.service || echo "the service was not running"',
    'runuser -u fx -- rm -f -- "$STATE/registration.json" "$STATE/runner-key.pem" "$STATE/register.lock" || die "the old registration could not be removed"',
    'runuser -u fx -- "$FX" register --code-stdin --credential-mode "$MODE" --cloud-url "$ORIGIN" <"$TOKEN_FILE" || die "register did not succeed"',
    'rm -f -- "$TOKEN_FILE"',
    '[ ! -e "$TOKEN_FILE" ] || die "the code file could not be removed"',
    'runuser -u fx -- $SVC restart fx-runner.service || die "the service did not start"',
    'echo "unpark: registered"',
  ]);
}
