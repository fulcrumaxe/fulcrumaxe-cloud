import { shownPackageHost, type DepsCause } from "@fx/core/src/runActions/depsCause.js";
import { SANDBOX_CA_ENV } from "./sandboxEnv.js";
import type { NetworkPolicyRule } from "./networkPolicy.js";

/**
 * The install-phase firewall is the registries and nothing else. The policy builders return the run policy plus the registries
 * (model host with the key injected, GitHub proxy); the install keeps only the registry rules, so a lifecycle script cannot reach
 * the model host or the proxy during the install window.
 */
export function registryOnly(rules: readonly NetworkPolicyRule[]): NetworkPolicyRule[] {
  return rules.filter((r) => r.purpose === "package_registry");
}

/**
 * D#6 C44-6b: the dependency install a cloud run does after the clone and before the agent starts.
 *
 * Same behaviour as the local runner's install note: a regular, non-empty `pnpm-lock.yaml` means
 * `pnpm install --frozen-lockfile`, otherwise a regular, non-empty `package-lock.json` means `npm ci`, otherwise
 * nothing happens at all (no network change, no command). A project that declares dependencies this cannot install (no usable lockfile, another
 * manager's lockfile, a lockfile that is a link, or lockfiles only in subfolders) is a failed install with a fixed cause, not "nothing to install".
 * The install is its own sandbox command, run under the
 * install-phase firewall; the port puts the run-phase firewall back before the agent command exists.
 *
 * Both scripts are fixed text. The only value that reaches them is the manager name, as a positional argument.
 */

/** How long the install command may run before it is killed and counted as failed. */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** The end of the install output the port holds while it runs; the redacted tail kept on a failure is cut from it. */
export const INSTALL_OUTPUT_BUFFER_CHARS = 4096;
export const INSTALL_TAIL_MAX_CHARS = 500;

/** Exit codes of the detect script. */
export const DETECT_NONE = 10;
export const DETECT_PNPM = 11;
export const DETECT_SKIP = 12;
export const DETECT_NPM = 13;
/** The answers that are the same on every try (see `DETECT_SCRIPT`): not installed; reported as a failed install with its cause. */
export const DETECT_TOO_BIG = 14;
export const DETECT_YARN = 15;
export const DETECT_BUN = 16;
export const DETECT_SHRINKWRAP = 17;
export const DETECT_SUBFOLDER = 18;
export const DETECT_LINKED = 19;
export const DETECT_NO_LOCK = 20;
/** The search for a `package.json` could not finish: nothing is known about the project's dependencies. */
export const DETECT_UNCHECKED = 21;
/** The search script's own exit for "a package.json declares dependencies"; any other failure means it could not finish. */
const SEARCH_DECLARES = 5;
export const DETECT_CAUSES: Readonly<Record<number, DepsCause>> = {
  [DETECT_TOO_BIG]: "deps_lockfile_oversized",
  [DETECT_YARN]: "deps_yarn",
  [DETECT_BUN]: "deps_bun",
  [DETECT_SHRINKWRAP]: "deps_shrinkwrap",
  [DETECT_SUBFOLDER]: "deps_lockfile_subfolder",
  [DETECT_LINKED]: "deps_lockfile_linked",
  [DETECT_NO_LOCK]: "deps_lockfile_missing",
  [DETECT_UNCHECKED]: "deps_project_unchecked",
};
const OTHER_LOCKFILES: ReadonlyArray<readonly [string, number]> = [["yarn.lock", DETECT_YARN], ["bun.lock", DETECT_BUN], ["bun.lockb", DETECT_BUN], ["npm-shrinkwrap.json", DETECT_SHRINKWRAP]];
const LOCKFILE_NAMES = ["pnpm-lock.yaml", "package-lock.json", ...OTHER_LOCKFILES.map(([name]) => name)];
/** How far the search for a `package.json` goes. A project larger than this is not called one with nothing to install. */
export const MAX_SEARCH_DEPTH = 16;
export const MAX_SEARCH_ENTRIES = 100_000;
/**
 * Exits 0 only when every `package.json` in the workspace (not under `node_modules` or `.git`) can be read and declares nothing to install, and the
 * whole tree was looked at; `SEARCH_DECLARES` when one declares something; anything else when the search could not finish (too deep or too large, or a
 * `package.json` that is a link, not a file, too big, unreadable or not JSON). Read as JSON, so no spelling of a key hides it. A folder's own
 * `package.json` is read before its subfolders, so what the root declares is found whatever lies below. Links are not followed. File names stay
 * inside node: none is part of the script text.
 */
const NO_DEPENDENCIES = [
  'const fs=require("fs"),path=require("path");let seen=0;',
  'const keys=["dependencies","devDependencies","optionalDependencies","peerDependencies","workspaces"];',
  'const own=(e)=>e.name==="package.json"?0:1;',
  "const walk=(d,depth)=>{for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>own(a)-own(b))){",
  'if(e.name==="node_modules"||e.name===".git")continue;',
  `if(++seen>${MAX_SEARCH_ENTRIES})process.exit(1);`,
  "const p=path.join(d,e.name);",
  'if(e.name==="package.json"){',
  "if(!e.isFile()||fs.statSync(p).size>1048576)process.exit(1);",
  'const j=JSON.parse(fs.readFileSync(p,"utf8").replace(/^\\uFEFF/,""));',
  `if(keys.some(k=>j[k]&&Object.keys(j[k]).length>0))process.exit(${SEARCH_DECLARES});`,
  `}else if(e.isDirectory()){if(depth>=${MAX_SEARCH_DEPTH})process.exit(1);walk(p,depth+1);}}};`,
  'walk(".",0);',
].join("");
export const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024;

/** The marker the install leaves inside `node_modules` once it succeeded: `<manager>:<sha256 of the lockfile>`. */
export const LOCK_MARKER = "node_modules/.fx-lockhash";

/**
 * Runs in the workspace (`$1`; `$2` is `resume` or `fresh`; a workspace that does not exist has no lockfile). A lockfile counts only as a regular, non-empty file that is not a link. A workspace whose
 * `node_modules` carries the marker for the same manager and lockfile hash is skipped (a resumed run).
 */
export const DETECT_SCRIPT = [
  'cd "$1" 2>/dev/null || exit ' + DETECT_NONE,
  'if [ -f pnpm-lock.yaml ] && [ ! -L pnpm-lock.yaml ] && [ -s pnpm-lock.yaml ]; then m=pnpm; f=pnpm-lock.yaml',
  'elif [ -f package-lock.json ] && [ ! -L package-lock.json ] && [ -s package-lock.json ]; then m=npm; f=package-lock.json',
  'else',
  `  for l in pnpm-lock.yaml package-lock.json; do if [ -L "$l" ]; then exit ${DETECT_LINKED}; fi; done`,
  `  for l in pnpm-lock.yaml package-lock.json; do if [ -e "$l" ]; then exit ${DETECT_NO_LOCK}; fi; done`,
  ...OTHER_LOCKFILES.map(([name, code]) => `  if [ -e ${name} ] || [ -L ${name} ]; then exit ${code}; fi`),
  // A search that fails says nothing about the project: it is asked again, and then counts as a check that did not answer.
  `  sub=$(find . \\( -name node_modules -o -name .git \\) -prune -o -path './*/*' \\( ${LOCKFILE_NAMES.map((n) => `-name ${n}`).join(" -o ")} \\) -print) || exit 2`,
  `  if [ -n "$sub" ]; then exit ${DETECT_SUBFOLDER}; fi`,
  // No lockfile anywhere: a project that declares dependencies is not one with nothing to install.
  `  if [ -e pnpm-workspace.yaml ] || [ -L pnpm-workspace.yaml ]; then exit ${DETECT_NO_LOCK}; fi`,
  `  node -e '${NO_DEPENDENCIES}' 2>/dev/null`,
  `  case $? in 0) ;; ${SEARCH_DECLARES}) exit ${DETECT_NO_LOCK} ;; *) exit ${DETECT_UNCHECKED} ;; esac`,
  `  exit ${DETECT_NONE}; fi`,
  `if [ "$(wc -c < "$f")" -gt ${MAX_LOCKFILE_BYTES} ]; then exit ${DETECT_TOO_BIG}; fi`,
  'h=$(sha256sum "$f" | cut -d" " -f1) || exit 1',
  // The marker counts only on a resumed workspace ($2 = resume): on a fresh run the repo could ship its own.
  `if [ "$2" = resume ] && [ -f ${LOCK_MARKER} ] && [ ! -L ${LOCK_MARKER} ] && [ "$(cat ${LOCK_MARKER})" = "$m:$h" ]; then exit ${DETECT_SKIP}; fi`,
  `if [ "$m" = pnpm ]; then exit ${DETECT_PNPM}; fi`,
  `exit ${DETECT_NPM}`,
].join("\n");

/** `$1` is the workspace, `$2` is `pnpm` or `npm`; the lockfile is never rewritten (frozen install, `npm ci`). */
export const INSTALL_SCRIPT = [
  "set -e",
  'cd "$1"',
  'case "$2" in',
  // The settings are flags as well as env: a repo's own workspace settings cannot outrank a command-line flag.
  '  pnpm) pnpm install --frozen-lockfile --config.manage-package-manager-versions=false --config.pm-on-fail=ignore --config.store-dir="$1/node_modules/.pnpm-store" --config.cache-dir="$1/node_modules/.pnpm-cache" ;;',
  '  npm) npm ci --cache "$1/node_modules/.npm-cache" --no-fund --no-audit --no-update-notifier ;;',
  "  *) exit 2 ;;",
  "esac",
  'if [ "$2" = pnpm ]; then f=pnpm-lock.yaml; else f=package-lock.json; fi',
  'h=$(sha256sum "$f" | cut -d" " -f1)',
  "mkdir -p node_modules",
  `printf '%s' "$2:$h" > ${LOCK_MARKER}`,
].join("\n");

/** The fixed prompt lines. Runner text; nothing from the job or the install output is in them. */
export const DEPS_INSTALLED_LINE = "Dependencies were installed from the lockfile before this run started.";
/** A review: the install ran on the default branch, before the checkout moved to the commit under review. */
export const DEPS_INSTALLED_REVIEW_LINE = "Dependencies were installed from the default branch's lockfile before this commit was checked out: what this commit adds or changes in them is not installed.";
export const DEPS_FAILED_LINE =
  "Dependencies were not installed (deps_install_failed). Report what you could not verify because of it, with the error; do not try to get around the network rules.";

/** The most of a settings file or lockfile line that is looked at, and the longest address read from one. */
const MAX_NPMRC_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 4096;
const MAX_ADDRESS_CHARS = 2048;
/** The most servers the settings lines can put forward. */
const MAX_SETTINGS_HOSTS = 10;

/**
 * Asked only after an install has failed: the first package server the project's own files name that is not one of the open ones (given as arguments).
 * The files are a customer's and may be hostile. Only a regular file within its size bound is read; a line's length is checked before anything looks at it;
 * only an http(s) address of bounded length is parsed, and only its host name is ever printed, never a user, password, token, port or path. Of an `.npmrc`
 * only the registry lines are looked at. Nothing else read here is printed.
 *
 * A server the lockfile records a package's address on is printed as `lock <host>`. Failing that, the ones the settings lines name are printed as `conf <host>`:
 * a settings line may be unused (and `npm ci` swaps the public addresses of a lockfile for the configured registry), so the files alone do not settle it.
 */
const OTHER_SERVER = [
  'const fs=require("fs");const open=new Set(process.argv.slice(1));',
  'const read=(f,max)=>{try{const s=fs.lstatSync(f);return s.isFile()&&s.size<=max?fs.readFileSync(f,"utf8"):""}catch{return ""}};',
  `const say=(v,setting)=>{if(typeof v!=="string"||v.length>${MAX_ADDRESS_CHARS})return;const a=v.slice(0,8).toLowerCase();if(!a.startsWith("https://")&&!a.startsWith("http://"))return;`,
  // A raw slash in a password moves the rest of it, and the real server, into the path: the user's name would be read as the host.
  'const r=v.slice(v.indexOf("//")+2);const c=r.search(/[\\/?#\\\\]/);const u=c<0?r:r.slice(0,c);const t=c<0?"":r.slice(c);',
  // In a package's address a scope (`/@name/`) is ordinary; `@host.example` after an authority with a `:` and no `@` is the password's end.
  'if(setting?t.includes("@"):t.split(/[\\/\\\\]/).some((s)=>s.indexOf("@")>0||(s[0]==="@"&&s.includes(".")&&u.includes(":")&&!u.includes("@"))))return;',
  'let h;try{h=new URL(v).hostname}catch{return}if(h.length<=100&&/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h)&&!open.has(h))return h};',
  // One from the lockfile settles it; one from the settings is only a candidate, printed for the runner to hold against what the install said.
  'const lock=(v)=>{const h=say(v);if(h){process.stdout.write("lock "+h);process.exit(0)}};',
  `const lines=(f,max)=>read(f,max).split("\\n").filter((l)=>l.length<=${MAX_LINE_CHARS});`,
  // The lockfile first: it says what is fetched.
  `if(fs.existsSync("pnpm-lock.yaml")){for(const l of lines("pnpm-lock.yaml",${MAX_LOCKFILE_BYTES})){const i=l.indexOf("tarball:");if(i<0)continue;`,
  'let v=l.slice(i+8).trim();if(v[0]==="\\x22"||v[0]==="\\x27")v=v.slice(1);const e=v.search(/[\\s,}\\x22\\x27]/);lock(e<0?v:v.slice(0,e))}}',
  `else{let j;try{j=JSON.parse(read("package-lock.json",${MAX_LOCKFILE_BYTES}))}catch{}`,
  'for(const p of Object.values((j&&j.packages)||{}))lock(p&&p.resolved);',
  'const stack=[(j&&j.dependencies)||{}];while(stack.length){for(const d of Object.values(stack.pop())){if(!d)continue;lock(d.resolved);if(d.dependencies)stack.push(d.dependencies)}}}',
  `const conf=new Set();for(const l of lines(".npmrc",${MAX_NPMRC_BYTES})){const i=l.indexOf("=");if(i<0)continue;const k=l.slice(0,i).trim();if(k!=="registry"&&!(k.startsWith("@")&&k.endsWith(":registry")))continue;`,
  `let v=l.slice(i+1).trim();if(v[0]==="\\x22"||v[0]==="\\x27")v=v.slice(1,-1);const h=say(v,true);if(h)conf.add(h);if(conf.size>=${MAX_SETTINGS_HOSTS})break}`,
  'for(const h of conf)process.stdout.write("conf "+h+"\\n");',
].join("");

/** `$1` is the workspace, the rest are the open hosts. Prints one host name or nothing. */
export const OTHER_SERVER_SCRIPT = ['cd "$1" || exit 1', "shift", `node -e '${OTHER_SERVER}' "$@" 2>/dev/null`].join("\n");

/**
 * Whether the output names exactly this host, and not a longer name that holds it. The output is only compared with the name; nothing is taken from it.
 * Only its end is looked at, which is all the port keeps: npm and pnpm name the server that failed them within the last 500 characters.
 */
function namesHost(output: string, host: string): boolean {
  const text = output.slice(-INSTALL_OUTPUT_BUFFER_CHARS).toLowerCase();
  const label = /[a-z0-9-]/;
  for (let i = text.indexOf(host); i >= 0; i = text.indexOf(host, i + 1)) {
    const before = text.charAt(i - 1);
    const end = i + host.length;
    if (!label.test(before) && before !== "." && !label.test(text.charAt(end)) && !(text.charAt(end) === "." && label.test(text.charAt(end + 1)))) return true;
  }
  return false;
}

/**
 * The server to name, from what `OTHER_SERVER_SCRIPT` answered (checked again here: only a plain host name that is not an open one): the lockfile's, or else the
 * first one of the settings that the failed install's output names. Null for none.
 */
export function otherServerFrom(answer: string, output: string, open: readonly string[]): string | null {
  for (const line of answer.slice(0, 4096).split("\n", MAX_SETTINGS_HOSTS + 1)) {
    const at = line.indexOf(" ");
    const kind = line.slice(0, at);
    const host = shownPackageHost(line.slice(at + 1));
    if (host === null || open.includes(host)) continue;
    if (kind === "lock" || (kind === "conf" && namesHost(output, host))) return host;
  }
  return null;
}

/** What npm and pnpm print when a server does not answer or answers 5xx. */
const SERVER_DOWN_RE = /\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ERR_SOCKET_TIMEOUT|E50[0234]|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_50[0234])\b/;

/** Whether a failed install's output says an open package server did not answer. The output must name that server: a package's own script downloading from elsewhere is not it. */
export const openServerDown = (output: string, open: readonly string[]): boolean => open.some((host) => output.includes(host)) && SERVER_DOWN_RE.test(output);

export type DepsOutcome = "none" | "skipped" | "installed" | "failed";

/** The prompt line for an outcome, or undefined when the repo has no lockfile and nothing is said. */
export function depsPromptLine(outcome: DepsOutcome): string | undefined {
  if (outcome === "installed" || outcome === "skipped") return DEPS_INSTALLED_LINE;
  if (outcome === "failed") return DEPS_FAILED_LINE;
  return undefined;
}

/**
 * The install command's env: the system CA variables, a fixed set of tool settings, and caches under the
 * workspace's own `node_modules`. No variable from the run's env is copied, so no model-key slot, token or
 * customer value can reach it. `pm-on-fail=ignore` (pnpm 11) and `manage-package-manager-versions=false` (pnpm 10) stop pnpm fetching another pnpm into the
 * home directory; the store and cache sit in the workspace so nothing is installed outside it.
 */
export function installEnv(workdir: string): Record<string, string> {
  return {
    ...SANDBOX_CA_ENV,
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
