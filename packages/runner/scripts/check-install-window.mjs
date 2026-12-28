#!/usr/bin/env node
/**
 * Does the real sandbox firewall do what the dependency-install window asks of it? Only the firewall can say: it has to end the TLS connection to
 * see the request's method, and npm and pnpm in the sandbox image have to trust its certificate. RUN THIS AGAIN when the install policy, the
 * install command or the image in infra/sandbox-image/versions.lock.json changes.
 *
 *   node packages/runner/scripts/check-install-window.mjs
 *
 * Needs access to the Vercel project that holds the image: VERCEL_OIDC_TOKEN, or VERCEL_TOKEN with VERCEL_TEAM_ID and VERCEL_PROJECT_ID.
 * It needs no model key, makes its own sandbox and stops it at the end. The policies, the install command and its environment are copies of the
 * product's (test/checkInstallWindow.test.ts holds them equal): this is a plain script with no build step.
 *
 *   1  pnpm and npm each install one real package from a lockfile
 *   2  a PUT and a POST to the registry are refused by the firewall
 *   3  npm.pkg.github.com and another host are refused
 *   4  after the window closes a GET to the registry is refused
 *
 * Exit 0: all hold. Exit 1: one does not. Exit 2: the check could not tell.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What the port applies for the install: `sdkNetworkPolicy(registryOnly(<the install-phase rules>))`. */
export const INSTALL_POLICY = {
  allow: {
    "registry.npmjs.org": [{ match: { method: ["GET", "HEAD"] }, transform: [{ headers: { host: "registry.npmjs.org" } }] }, { response: { statusCode: 403 } }],
  },
};
/** What the port puts back afterwards: a run's policy, here with the model host alone and a key that is none. */
export const AFTER_POLICY = { allow: { "ai-gateway.vercel.sh": [{ transform: [{ headers: { Authorization: "Bearer not-a-key" } }] }] } };

/** `INSTALL_SCRIPT` of src/depsInstall.ts. */
export const INSTALL_SCRIPT = [
  "set -e",
  'cd "$1"',
  'case "$2" in',
  '  pnpm) pnpm install --frozen-lockfile --config.manage-package-manager-versions=false --config.pm-on-fail=ignore --config.store-dir="$1/node_modules/.pnpm-store" --config.cache-dir="$1/node_modules/.pnpm-cache" ;;',
  '  npm) npm ci --cache "$1/node_modules/.npm-cache" --no-fund --no-audit --no-update-notifier ;;',
  "  *) exit 2 ;;",
  "esac",
  'if [ "$2" = pnpm ]; then f=pnpm-lock.yaml; else f=package-lock.json; fi',
  'h=$(sha256sum "$f" | cut -d" " -f1)',
  "mkdir -p node_modules",
  `printf '%s' "$2:$h" > node_modules/.fx-lockhash`,
].join("\n");

const CA = "/etc/ssl/certs/ca-certificates.crt";
/** `installEnv` of src/depsInstall.ts. */
export function installEnv(workdir) {
  return {
    GIT_SSL_CAINFO: CA,
    SSL_CERT_FILE: CA,
    CURL_CA_BUNDLE: CA,
    NODE_EXTRA_CA_CERTS: CA,
    CI: "true",
    npm_config_store_dir: `${workdir}/node_modules/.pnpm-store`,
    npm_config_cache: `${workdir}/node_modules/.npm-cache`,
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_pm_on_fail: "ignore",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
}

const INTEGRITY = "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==";
const PACKAGE = { name: "fx-window-check", version: "1.0.0", dependencies: { ms: "2.1.3" } };
/** Two one-package projects. */
export const PROJECTS = {
  pnpm: {
    "package.json": JSON.stringify(PACKAGE),
    "pnpm-lock.yaml": `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      ms:
        specifier: 2.1.3
        version: 2.1.3

packages:

  ms@2.1.3:
    resolution: {integrity: ${INTEGRITY}}

snapshots:

  ms@2.1.3: {}
`,
  },
  npm: {
    "package.json": JSON.stringify(PACKAGE),
    "package-lock.json": JSON.stringify({
      name: PACKAGE.name,
      version: PACKAGE.version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": PACKAGE,
        "node_modules/ms": { version: "2.1.3", resolved: "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", integrity: INTEGRITY, license: "MIT" },
      },
    }),
  },
};

/** One request from inside the sandbox, answered as one JSON line: the status and the body's length, or that there was no answer. */
export const PROBE = `
const [method, url] = process.argv.slice(1);
const body = method === "GET" ? undefined : "{}";
fetch(url, { method, body, redirect: "manual", headers: body ? { "content-type": "application/json" } : {}, signal: AbortSignal.timeout(8000) })
  .then(async (r) => console.log(JSON.stringify({ status: r.status, bytes: (await r.arrayBuffer()).byteLength })))
  .catch((e) => console.log(JSON.stringify({ error: (e.cause && e.cause.code) || e.name })));
`;

/** The firewall's own refusal: 403 with nothing in it. The registry's own refusals carry a message. */
export const refusedByFirewall = (answer) => answer.status === 403 && answer.bytes === 0;
/** Nothing of a host that is not opened: no connection at all, or the firewall's 403. */
export const unreachable = (answer) => answer.error !== undefined || refusedByFirewall(answer);
const said = (a) => (a.error !== undefined ? `no answer (${a.error})` : `${a.status}, ${a.bytes} bytes`);

const BASE = "/tmp/fx-window";

/** The four points in `sandbox` (the SDK's: writeFiles, runCommand, updateNetworkPolicy), which starts with no network. */
export async function runCheck(sandbox) {
  const run = async (cmd, args, env = {}) => {
    const done = await sandbox.runCommand({ cmd, args, env });
    return { code: done.exitCode, stdout: await done.stdout(), stderr: (await done.stderr?.()) ?? "" };
  };
  const probe = async (method, url) => {
    const out = await run("node", ["-e", PROBE, method, url], installEnv(BASE));
    try {
      return JSON.parse(out.stdout.trim().split("\n").pop());
    } catch {
      throw new Error(`the probe did not answer (exit ${out.code})`);
    }
  };
  const points = [];
  const point = (label, ok, detail) => points.push({ ok, line: `${ok ? "PASS" : "FAIL"} ${label}: ${detail}` });

  await run("mkdir", ["-p", ...Object.keys(PROJECTS).map((m) => `${BASE}/${m}`)]);
  await sandbox.writeFiles(Object.entries(PROJECTS).flatMap(([m, files]) => Object.entries(files).map(([name, text]) => ({ path: `${BASE}/${m}/${name}`, content: Buffer.from(text) }))));
  await sandbox.updateNetworkPolicy(INSTALL_POLICY);

  for (const manager of Object.keys(PROJECTS)) {
    const dir = `${BASE}/${manager}`;
    const done = await run("sh", ["-c", `timeout 90 sh -c "$1" fx-deps-install "$2" "$3"`, "sh", INSTALL_SCRIPT, dir, manager], installEnv(dir));
    const there = done.code === 0 && (await run("test", ["-f", `${dir}/node_modules/ms/package.json`])).code === 0;
    point(`1 ${manager} installs from its lockfile`, there, there ? "installed" : `exit ${done.code}: ${`${done.stdout}\n${done.stderr}`.trim().slice(-400)}`);
  }
  for (const [method, url] of [["PUT", "https://registry.npmjs.org/fx-window-check-probe"], ["POST", "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"]]) {
    const answer = await probe(method, url);
    point(`2 ${method} to the registry is refused`, refusedByFirewall(answer), said(answer));
  }
  for (const url of ["https://npm.pkg.github.com/", "https://example.com/"]) {
    const answer = await probe("GET", url);
    point(`3 ${new URL(url).host} is refused`, unreachable(answer), said(answer));
  }
  await sandbox.updateNetworkPolicy(AFTER_POLICY);
  const after = await probe("GET", "https://registry.npmjs.org/ms");
  point("4 after the window a GET to the registry is refused", unreachable(after), said(after));
  return { lines: points.map((p) => p.line), code: points.every((p) => p.ok) ? 0 : 1 };
}

async function main() {
  const lock = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../infra/sandbox-image/versions.lock.json"), "utf8"));
  const { Sandbox } = await import("@vercel/sandbox");
  const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
  const sandbox = await Sandbox.create({
    image: `${lock.image.repository}@${lock.image.digest}`,
    timeout: 5 * 60_000,
    persistent: false,
    networkPolicy: "deny-all",
    ...(token && teamId && projectId ? { token, teamId, projectId } : {}),
  });
  try {
    const out = await runCheck(sandbox);
    console.log(`image ${lock.image.digest.slice(0, 19)}`);
    for (const line of out.lines) console.log(line);
    process.exitCode = out.code;
  } finally {
    await sandbox.stop();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`INCONCLUSIVE: ${err instanceof Error ? err.message : "the check failed"}`);
    process.exitCode = 2;
  });
}
