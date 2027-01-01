import {
  BOOT_REPORT_FILE,
  BOOT_REPORT_HEADER,
  BOOT_REPORT_PATH,
  BOOT_REPORT_SECRET,
  BOOTSTRAP_SCRIPT,
  BYPASS_FILE,
  BYPASS_HEADER,
  BYPASS_SECRET,
  STAGE_DIR,
  USER_DATA_MAX_BYTES,
  metadataDropUnit,
  reportHelper,
} from "./userData.js";

/**
 * The first-start script of a server that gets Workspaces (not a runner): cloud-init `user_data` for Debian 13. It fetches the kit from one configured address and checks it against a pinned SHA-256,
 * installs Node (pinned the same way) and one of two networks, writes the kit's answers file (root only), runs `setup --answers` and `check`, and reports each step to the cloud with the closed stage
 * names below. Nothing the server writes is sent: a report is a stage name and `started` or `failed`.
 *
 * The network is either `tailscale` (private only: the server joins the person's tailnet with their one-off key) or `tunnel` (cloudflared connects out to our Cloudflare account, which answers the
 * three public names made for this server; no port is opened).
 *
 * Secrets in it: the person's Tailscale key (a 0600 root file the script removes on every exit) or this server's tunnel run token (a 0600 root file that stays, for the next start), and the
 * boot-report secret. The text also stays in the server's cloud-init data, readable by root and from Hetzner's side: that is why the Tailscale key must be one-off, and why the run token is good for this
 * server's own tunnel only and dies with it. The first-owner code is never here: only its SHA-256, made in the person's browser.
 *
 * FOR THE KIT BUILDER, the answers file of a `tunnel` server: {"origin", "filesOrigin", "previewOrigin" (https://<n>.<domain>, https://files.<n>.<domain>, https://preview.<n>.<domain>), "people", "proxy": "public", "agree": "yes",
 * "ownerCodeFingerprint"}, as a kit from release 45 on reads it. The three lead to 127.0.0.1:4300, 4301 and 4303. A kit that takes `proxy: "public"` must require a second sign-in step; only such a kit is ever listed for public
 * addresses (PUBLIC_ADDRESS_KITS).
 *
 * Every value written into the shell is checked first and sits in single quotes. No value may hold a single quote.
 */

/** The stages, in order. The last is reported when Workspaces answers over https and the kit's `check` is clean. */
export const WORKSPACES_STAGE_NAMES = ["ws-kit", "ws-tools", "ws-network", "ws-address", "ws-setup", "ws-check", "ws-done"] as const;
/** How long a server with a public address looks for its certificate before the step fails. */
const ADDRESS_WAIT_SECONDS = 72 * 60 * 60;
export const TAILSCALE_KEY_FILE = "/root/.fx-tailscale-key";
export const WORKSPACES_ANSWERS_FILE = "/root/workspaces-answers.json";
/** Where the fetched kit is unpacked; setup moves it to WORKSPACES_KIT_PLACE. */
export const WORKSPACES_KIT_DIR = "/root/workspaces-kit";
export const WORKSPACES_KIT_PLACE = "/srv/workspaces";
export const WORKSPACES_PROGRESS_FILE = "/root/workspaces-setup-progress";
/** The Tailscale apt repository for Debian 13, at the addresses Tailscale's install guide gives. UNVERIFIED against the live site. */
export const TAILSCALE_APT = "https://pkgs.tailscale.com/stable/debian/trixie";
export const NODE_DIST = "https://nodejs.org/dist";
/** Cloudflare's apt repository, at the addresses its install guide gives. UNVERIFIED against the live site. */
export const CLOUDFLARED_APT = "https://pkg.cloudflare.com";
export const TUNNEL_ENV_FILE = "/root/.fx-tunnel.env";

/** The pinned Node download. Both are empty until someone takes them from a release they have checked; while either is empty no server is made. */
export const NODE_PIN: { version: string; sha256: string } = { version: "", sha256: "" };

/** A one-off Tailscale auth key as Tailscale's admin page shows it. We cannot see from the text whether it is one-off. */
export const TAILSCALE_AUTH_KEY = /^tskey-auth-[A-Za-z0-9_-]{8,200}$/;
/** The SHA-256 of the empty text: a fingerprint of no code. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const OWNER_CODE_SHA256 = /^[0-9a-f]{64}$/;
export const TUNNEL_RUN_TOKEN = /^[A-Za-z0-9+/=_-]{10,2000}$/;
export const KIT_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/[A-Za-z0-9._~\/%+?=&-]*$/;
const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NODE_VERSION = /^24\.[0-9]{1,3}\.[0-9]{1,3}$/;
const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export interface WorkspacesUserDataInput {
  /** The cloud's origin, for the reports. */
  origin: string;
  bootReportSecret: string;
  protectionBypass?: string;
  kit: { url: string; sha256: string };
  node: { version: string; sha256: string };
  network:
    | { kind: "tailscale"; authKey: string }
    | { kind: "tunnel"; runToken: string; names: { app: string; files: string; preview: string } };
  /** The server's name, and its name in the tailnet. */
  hostname: string;
  ownerCodeSha256: string;
  /** How many get a place (the kit's `people`). */
  people: number;
}

const sh = (lines: string[]): string => lines.join("\n") + "\n";

/** cloudflared connects out and reads its token from the environment systemd loads for it, so the token is on no command line. */
const tunnelUnit = (): string =>
  sh([
    "[Unit]",
    "Description=Public address (tunnel)",
    "After=network-online.target",
    "Wants=network-online.target",
    "[Service]",
    "DynamicUser=yes",
    `EnvironmentFile=${TUNNEL_ENV_FILE}`,
    "ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate run",
    "Restart=always",
    "RestartSec=5",
    "[Install]",
    "WantedBy=multi-user.target",
  ]);

/** The refusal never names the value. */
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`renderWorkspacesUserData: ${what}`);
}

function script(input: WorkspacesUserDataInput, bypass: boolean): string {
  const nodeFile = `node-v${input.node.version}-linux-x64.tar.xz`;
  const net = input.network;
  const tail = `"people":${input.people},"proxy":"${net.kind === "tunnel" ? "public" : "tailscale"}","agree":"yes","ownerCodeFingerprint":"${input.ownerCodeSha256}"}\\n`;
  const runSetup = `cd "$KIT" && node host/server-setup/cli.mjs setup --answers ${WORKSPACES_ANSWERS_FILE} && grep -qx 'setup done' ${WORKSPACES_PROGRESS_FILE}`;
  // Ready is both: the kit's own check finds nothing missing, and the address people open answers with a certificate that holds.
  const runCheck = (origin: string) => `cd ${WORKSPACES_KIT_PLACE} && node host/server-setup/cli.mjs check --origin "${origin}" --people ${input.people} && curl -fsS --retry 20 --retry-delay 15 --retry-all-errors -o /dev/null "${origin}/"`;
  const steps = net.kind === "tailscale"
    ? [
        `s_network() { fetch '${TAILSCALE_APT}.noarmor.gpg' /usr/share/keyrings/tailscale-archive-keyring.gpg && fetch '${TAILSCALE_APT}.tailscale-keyring.list' /etc/apt/sources.list.d/tailscale.list && apt-get update -y && apt-get install -y tailscale && tailscale up --auth-key="file:$KEY_FILE" --hostname='${input.hostname}' --timeout=120s && rm -f "$KEY_FILE"; }`,
        // The name the tailnet gave this server. It is read again by each stage that needs it, so a second run of the script has it too.
        `tailnet_name() { tailscale status --json | node -e 'let t="";process.stdin.on("data",(d)=>t+=d).on("end",()=>{const n=String(JSON.parse(t).Self?.DNSName??"").replace(/[.]$/,"");if(!/^[a-z0-9-]+([.][a-z0-9-]+)*[.]ts[.]net$/.test(n))process.exit(1);process.stdout.write(n)})'; }`,
        `s_setup() { local name; name=$(tailnet_name) && ( umask 077 && printf '{"origin":"https://%s",${tail}' "$name" >${WORKSPACES_ANSWERS_FILE} ) && ${runSetup}; }`,
        `s_check() { local name; name=$(tailnet_name) && ${runCheck("https://$name")}; }`,
      ]
    : [
        `s_network() { fetch '${CLOUDFLARED_APT}/cloudflare-main.gpg' /usr/share/keyrings/cloudflare-main.gpg && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] ${CLOUDFLARED_APT}/cloudflared any main' >/etc/apt/sources.list.d/cloudflared.list && apt-get update -y && apt-get install -y cloudflared; }`,
        `s_setup() { ( umask 077 && printf '{"origin":"https://${net.names.app}","filesOrigin":"https://${net.names.files}","previewOrigin":"https://${net.names.preview}",${tail}' >${WORKSPACES_ANSWERS_FILE} ) && ${runSetup}; }`,
        // The tunnel is opened only after setup, so nothing is reachable before the sign-in stands in front of it.
        // Before setup, so that the sign-in code's time does not run out while we wait: the certificate is ordered once the server exists, and all three names are looked for together. Any answer over
        // TLS counts, so nothing has to listen yet; the tunnel stays closed until setup is done.
        `names_answer() { local h p ok=0 pids=(); for h in ${[net.names.app, net.names.files, net.names.preview].map((n) => `'${n}'`).join(" ")}; do curl -sS -m 10 -o /dev/null "https://$h/" & pids+=($!); done; for p in "\${pids[@]}"; do wait "$p" || ok=1; done; return $ok; }`,
        `s_address() { local end=$((SECONDS + ${ADDRESS_WAIT_SECONDS})); until names_answer; do [ $SECONDS -lt $end ] || return 1; sleep 30; done; }`,
        `s_check() { systemctl daemon-reload && systemctl enable --now fx-tunnel.service && ${runCheck(`https://${net.names.app}`)}; }`,
      ];
  const bypassLine = bypass ? ` [ -r ${BYPASS_FILE} ] && printf "${BYPASS_HEADER}: %s\\n" "$(cat ${BYPASS_FILE})";` : "";
  return sh([
    "#!/bin/bash",
    "# Written by cloud-init. Each stage leaves a marker and is skipped when it is there. The Tailscale key file is removed on every exit.",
    "set -u -o pipefail",
    "umask 022",
    "exec >>/var/log/fx-bootstrap.log 2>&1",
    "export HOME=/root DEBIAN_FRONTEND=noninteractive",
    `STAGE=${STAGE_DIR}`,
    `KEY_FILE=${TAILSCALE_KEY_FILE}`,
    `REPORT_FILE=${BOOT_REPORT_FILE}`,
    `KIT=${WORKSPACES_KIT_DIR}`,
    `trap 'rm -f "$KEY_FILE"' EXIT`,
    'mkdir -p "$STAGE"',
    "",
    ...reportHelper(input.origin, bypass),
    'stage() { local name=$1; shift; [ -e "$STAGE/$name" ] && return 0; report "$name" started; if "$@"; then : >"$STAGE/$name"; else echo "$name" >"$STAGE/failed"; echo "stage failed: $name"; report "$name" failed stage_failed; exit 1; fi; }',
    "fetch() { curl --proto =https --tlsv1.2 -fsSL --retry 5 --retry-delay 10 --retry-all-errors -o \"$2\" \"$1\"; }",
    "",
    `s_kit() { apt-get update -y && apt-get install -y iptables curl ca-certificates xz-utils && systemctl daemon-reload && systemctl enable --now fx-metadata-drop.service && fetch '${input.kit.url}' /root/workspaces-kit.tar.gz && echo '${input.kit.sha256}  /root/workspaces-kit.tar.gz' | sha256sum -c - && rm -rf "$KIT" && install -d -m 0755 "$KIT" && tar --no-same-owner --strip-components=1 -xzf /root/workspaces-kit.tar.gz -C "$KIT"; }`,
    `s_tools() { fetch '${NODE_DIST}/v${input.node.version}/${nodeFile}' /root/${nodeFile} && echo '${input.node.sha256}  /root/${nodeFile}' | sha256sum -c - && tar -C /usr/local --strip-components=1 --no-same-owner -xJf /root/${nodeFile} && node --version | grep -q '^v24[.]'; }`,
    ...steps,
    // The one report that must arrive: without it a working server reads as silent. So it is tried again for half an hour.
    "report_done() {",
    "  local i h",
    "  h=$(mktemp) || return 0",
    `  { printf "${BOOT_REPORT_HEADER}: %s\\n" "$(cat "$REPORT_FILE")";${bypassLine} } >"$h"`,
    `  for i in $(seq 1 30); do curl -m 20 --proto =https --tlsv1.2 -fsS -o /dev/null -H @"$h" -H 'content-type: application/json' --data '{"stage":"ws-done","status":"started"}' ${input.origin}${BOOT_REPORT_PATH} && break; sleep 60; done`,
    '  rm -f "$h"',
    "}",
    "",
    "stage ws-kit s_kit",
    "stage ws-tools s_tools",
    "stage ws-network s_network",
    ...(net.kind === "tunnel" ? ["stage ws-address s_address"] : []),
    "stage ws-setup s_setup",
    "stage ws-check s_check",
    ': >"$STAGE/ws-done"',
    "report_done",
    'rm -f "$REPORT_FILE"',
  ]);
}

export function renderWorkspacesUserData(input: WorkspacesUserDataInput): string {
  check(ORIGIN.test(input.origin), "the origin must be https://host[:port]");
  check(BOOT_REPORT_SECRET.test(input.bootReportSecret), "the boot report secret is not in the expected form");
  check(input.protectionBypass === undefined || BYPASS_SECRET.test(input.protectionBypass), "the protection bypass secret is not in the expected form");
  check(KIT_URL.test(input.kit.url) && SHA256.test(input.kit.sha256), "the kit needs an https address and a SHA-256");
  check(NODE_VERSION.test(input.node.version) && SHA256.test(input.node.sha256), "Node needs a pinned 24 version and its SHA-256");
  const net = input.network;
  if (net.kind === "tailscale") check(TAILSCALE_AUTH_KEY.test(net.authKey), "the Tailscale key is not an auth key");
  else {
    check(TUNNEL_RUN_TOKEN.test(net.runToken), "the tunnel token is not in the expected form");
    check(Object.values(net.names).every((h) => ORIGIN.test(`https://${h}`)), "a public name is not a host name");
  }
  check(HOSTNAME.test(input.hostname), "the server name is not a host name");
  check(OWNER_CODE_SHA256.test(input.ownerCodeSha256) && input.ownerCodeSha256 !== EMPTY_SHA256, "the owner code fingerprint is not a SHA-256");
  check(Number.isInteger(input.people) && input.people >= 1 && input.people <= 100, "people must be 1 to 100");

  const bypass = input.protectionBypass !== undefined;
  const root0600 = (path: string, content: string) => ({ path, owner: "root:root", permissions: "0600", content });
  const config = {
    ssh_pwauth: false,
    write_files: [
      ...(net.kind === "tailscale"
        ? [root0600(TAILSCALE_KEY_FILE, net.authKey)]
        : [
            root0600(TUNNEL_ENV_FILE, `TUNNEL_TOKEN=${net.runToken}\n`),
            { path: "/etc/systemd/system/fx-tunnel.service", owner: "root:root", permissions: "0644", content: tunnelUnit() },
          ]),
      root0600(BOOT_REPORT_FILE, input.bootReportSecret),
      ...(input.protectionBypass !== undefined ? [root0600(BYPASS_FILE, input.protectionBypass)] : []),
      { path: "/etc/systemd/system/fx-metadata-drop.service", owner: "root:root", permissions: "0644", content: metadataDropUnit() },
      { path: "/etc/apt/apt.conf.d/20auto-upgrades", owner: "root:root", permissions: "0644", content: sh(['APT::Periodic::Update-Package-Lists "1";', 'APT::Periodic::Unattended-Upgrade "1";']) },
      { path: "/etc/ssh/sshd_config.d/00-fx.conf", owner: "root:root", permissions: "0644", content: sh(["PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitRootLogin prohibit-password"]) },
      { path: BOOTSTRAP_SCRIPT, owner: "root:root", permissions: "0700", content: script(input, bypass) },
    ],
    runcmd: [["passwd", "-l", "root"], [BOOTSTRAP_SCRIPT]],
  };
  const text = `#cloud-config\n${JSON.stringify(config, null, 2)}\n`;
  check(Buffer.byteLength(text, "utf8") <= USER_DATA_MAX_BYTES, "the output is over 32 KiB");
  return text;
}
