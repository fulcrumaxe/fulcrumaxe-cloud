/**
 * The `fx-runner` command line. `runCli` takes everything it needs as arguments (the arguments, the two values read from
 * the shell by name, the streams, the clock and the network) and returns the exit code, so nothing here touches the
 * host environment; `bin/fx-runner.mjs` is the one place that reads it.
 */
import { CliError } from "./cliError.js";
import { GITHUB_PAT_ADVICE } from "./credentials/githubPat.js";
import { CODE_ARGV_REFUSED } from "./codeSource.js";
import { stateDirFor } from "./config.js";
import type { CommandContext, DeviceTerminal, Flags } from "./context.js";
import { assistantCommand } from "./commands/assistant.js";
import { attachCommand } from "./commands/attach.js";
import { drainCommand } from "./commands/drain.js";
import { claimingCommand, runnerResetFootprintsCommand, runnerSettingCommand, runnerUnsetCommand } from "./commands/claiming.js";
import { SETTING_KEYS } from "./runnerSettings.js";
import { registerCommand } from "./commands/register.js";
import { bwrapCopyCommand } from "./commands/bwrapCopyCommand.js";
import { setupCommand, type SetupHost } from "./commands/setup.js";
import type { BwrapCopyHost } from "./setup/bwrapCopyApply.js";
import { loadBypass, requireUsable } from "./protectionBypass.js";
import { credentialsCommand } from "./commands/credentials.js";
import type { BuildHost } from "./vm/buildImage.js";
import { vmCommand, type VmInstallHosts } from "./vm/command.js";
import { revokeCommand } from "./commands/revoke.js";
import { doctorCommand, type DoctorHost } from "./commands/doctor.js";
import { versionLine } from "./version.js";
import { logsCommand } from "./commands/logs.js";
import { runCommand, type RunHost } from "./commands/run.js";
import { serviceCommand, type ServiceHost } from "./commands/service.js";
import { statusCommand } from "./commands/status.js";
import { engineBridgeCommand } from "./commands/engineBridge.js";
import { verifyBrowserServerCommand, type VerifyServerHost } from "./commands/verifyBrowserServer.js";
import { verifyLoginCommand, type VerifyLoginHost } from "./commands/verifyLogin.js";
import { takeoverPaneCommand, watchCommand } from "./commands/watchPane.js";
import { purgeChildCommand } from "./commands/purgeChild.js";
import { pruneCommand } from "./commands/prune.js";
import { egressServeCommand, egressWaitCommand } from "./setup/egressServe.js";
import { configCommand, updateCommand } from "./commands/update.js";
import { engineHostCommand, type EngineHostRuntime } from "./commands/engineHost.js";
import type { DiscoveryOps } from "./engineBridge/discover.js";
import type { HaltDeps } from "./engineBridge/halt.js";
import type { UpdateHost } from "./update/updater.js";

export interface CliIo {
  /** The arguments after the program name. */
  argv: readonly string[];
  /** The user's home directory, looked up by name by the caller. */
  home: string | undefined;
  /** `FX_RUNNER_HOME`, looked up by name by the caller: a state directory other than `~/.fx-runner`. */
  stateDirOverride?: string | undefined;
  /** `FX_RUNNER_PROTECTION_BYPASS_FILE`, looked up by name by the caller: a file holding the Vercel protection bypass secret (staging only). */
  protectionBypassFile?: string | undefined;
  /** `AUTONOMOUS_TEAM_STATE_DIR`, looked up by name by the caller: the engine's state directory, where `engine-bridge enable` binds a repo when `--state-dir` is not given and `engine-host stop` writes the halt file. */
  engineStateDirOverride?: string | undefined;
  /** What `engine-bridge enable` discovery needs from the machine, looked up by the caller: the current directory, `FX_RUNNER_SEARCH_ROOTS`, and (tests only) a directory lister. */
  engineDiscovery?: { cwd: string | undefined; searchRoots: string | undefined; ops?: DiscoveryOps | undefined } | undefined;
  /** What the engine kill path needs from the machine; the real one when left out. Tests set it. */
  engineHaltDeps?: HaltDeps | undefined;
  /** What `engine-host start` needs from the machine (the supervised headless Team Lead). Only `bin/fx-runner.mjs` supplies it. */
  engineHostRuntime?: EngineHostRuntime | undefined;
  /** The user id the process runs as, for the owner check on that file. */
  uid?: number | undefined;
  /** The machine's host name, looked up by the caller (`os.hostname()`); tests set it. */
  hostname?: string | undefined;
  /** The platform and `XDG_CACHE_HOME`, looked up by name by the caller: where the runner's cache directories are, which that file must stay out of. */
  platform?: NodeJS.Platform | undefined;
  xdgCacheHome?: string | undefined;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now?: () => Date;
  fetchFn?: typeof fetch;
  /** Waits `ms` milliseconds (`assistant link` polls with it); real timers when left out. */
  sleep?: (ms: number) => Promise<void>;
  /** What `run` needs from the machine. Only `bin/fx-runner.mjs` supplies it. */
  host?: RunHost;
  /** What `doctor` needs from the machine. Only `bin/fx-runner.mjs` supplies it. */
  doctorHost?: DoctorHost;
  /** What `service` needs from the machine. Only `bin/fx-runner.mjs` supplies it. */
  serviceHost?: ServiceHost;
  /** D#587: the machine side of the runner-owned bubblewrap copy (Linux only), filled in by `bin/fx-runner.mjs`. */
  bwrapCopyHost?: BwrapCopyHost;
  /** What `setup` needs beyond the doctor and service hosts: the terminal (Ctrl-C, the Enter after an expired code) and a runner for the service start. Only `bin/fx-runner.mjs` supplies it. */
  setupHost?: { terminal: DeviceTerminal; run: SetupHost["run"] };
  /** What `vm build-image` needs from the machine (crane, tar and mke2fs, started by name). Only `bin/fx-runner.mjs` supplies it. */
  vmHost?: BuildHost;
  /** What `vm install` and its root side need from the machine (host facts, the one root call). Only `bin/fx-runner.mjs` supplies it. */
  vmInstallHosts?: VmInstallHosts;
  /** What `update`, `config` and the daemon's self-update need from the machine. Only `bin/fx-runner.mjs` supplies it. */
  updateHost?: UpdateHost;
  /** What `verify-browser-server` needs (the process's own streams and a short allowlist of its environment). Only `bin/fx-runner.mjs` supplies it. */
  verifyServerHost?: VerifyServerHost;
  /** What `verify-login` needs (a headed browser and the terminal). Only `bin/fx-runner.mjs` supplies it. */
  verifyLoginHost?: VerifyLoginHost;
  /** Reads the API key from standard input (no echo on a terminal). Only `bin/fx-runner.mjs` supplies it. */
  readSecret?: () => Promise<string>;
  /** Reads the microVM Claude token from standard input (no echo on a terminal). Only `bin/fx-runner.mjs` supplies it. */
  readVmToken?: () => Promise<string>;
  /** Reads the fine-grained GitHub token from standard input (no echo on a terminal). Only `bin/fx-runner.mjs` supplies it. */
  readGithubPat?: () => Promise<string>;
  /** Reads the registration code or token from standard input (no echo on a terminal). Only `bin/fx-runner.mjs` supplies it. */
  readCode?: () => Promise<string>;
  /** What the hidden `__engine-supervise` runs (the engine session's supervisor, D#845 ON-13b1). Only `bin/fx-runner.mjs` supplies it. */
  engineSupervise?: () => Promise<number>;
}

const USAGE = `Usage: fx-runner <command> [options]

Commands:
  register (--code-stdin | --code-file <path>) [--name <name>] --credential-mode <subscription|api_key> --cloud-url <url>
                     Register this machine as a runner. The code (fxrr_) or provisioning token (fxrp_) comes from the workspace; read it from standard input or
                     from a file at mode 0600 that you own. --name sets the runner's name. --code <value> is refused because it would show in the process list.
  setup --cloud-url <url>
                     Set this machine up from nothing: check it (every failed check is printed with its fix), show a short code to type at <url>/link while signed in, then install and start the runner service.
                     "register --cloud-url <url>" with no code does the code step alone. Press Ctrl-C to cancel; nothing is stored until you approve the machine.
  status             Show this machine's registration. Makes no network call.
  run                Claim and run jobs from the cloud on this machine until stopped (Ctrl-C).
  attach [<run|short id>|--latest] [--take-over]
                     List this machine's running jobs, or watch one read-only. --take-over stops the agent and hands the session to you.
  revoke [--reason <text>] [--local]
                     Revoke this runner and delete its key. --local only deletes the local files.
  prune [--dry-run]  Remove the workspaces of finished runs that have not changed for 7 days (1 day when the disk is under 10% free; config set workspace-retention-days). The running runner does this hourly by itself. --dry-run lists and deletes nothing.
  doctor [--sandbox-only]
                     Check this machine: registration, cloud, the Claude CLI (version, flags, login) and shell variables. Makes no model request. --sandbox-only runs only the sandbox test.
  --version          Print the version.
  logs <run id>      Print the local transcript of a run on this machine.
  vm install [--yes] [--dry-run]
                     Install the VM helper: shows every file, user, group and limit it makes, asks once, then runs one sudo call that applies them and undoes them all if any step fails. --dry-run shows the root steps and makes no root call.
  vm build-image --template fx-agent --image <repository@sha256:...> --out <dir> [--arch amd64|arm64] [--mke2fs <path>]
                     Make the read-only root disk of the microVM guest from a digest-pinned image, for amd64 and arm64, and print the sha256 of each. Needs crane, tar and mke2fs 1.47.1 or newer built with libarchive; no root.
                     mke2fs is found once on PATH, or given with --mke2fs; that one binary is version-checked, probed for tar support, and used for the build.
  credentials set-api-key | clear-api-key | status
                     Store (from standard input only), remove or check the API key of an api_key runner. status prints "stored" or "not stored".
  credentials set-github-pat <owner/name> | clear-github-pat <repository id> | github-pat-status
                     Store (from a hidden prompt or standard input, never an argument), remove or list the fine-grained GitHub token that a session acting as you hands its tools. It must reach only that one repository; classic tokens are refused, and so is a token that grants Webhooks, Secrets or Administration. ${GITHUB_PAT_ADVICE}
  credentials set-vm-token | clear-vm-token | vm-token-status
                     Store (from a hidden prompt or standard input, never an argument), remove or check the Claude token that microVM jobs are handed. vm-token-status prints present, missing or unsafe.
  service install | uninstall [--system --user <account>]
                     Write (or remove) the per-user service file that keeps "fx-runner run" going: a systemd user unit on Linux, a launchd agent on macOS.
                     --system writes a system service instead (a systemd system unit, a LaunchDaemon) that runs as the dedicated non-root account --user names and starts at boot. Needs root.
  sandbox-copy install | uninstall
                     On Ubuntu 24.04 and later, where AppArmor's profile for bubblewrap stops the standard tier's nested sandbox: install (or refresh) the runner's own root-owned copy of bubblewrap and an AppArmor profile for that copy
                     only, with sudo, or remove them again. setup does the install itself when it is needed. Ubuntu's profile for the system bubblewrap is not changed.
  update --check | --pin <version> | --unpin | --rollback
                     --check shows the current and the available version. --pin holds a version (installing it now, older ones included). --rollback returns to the kept previous version, after checking the signed release list still names it; --offline-rollback skips that check when the list cannot be fetched.
  config set auto-update on|off
                     Turn automatic updates, which happen between jobs only, on or off.
  config set concurrency.total <1-8> | concurrency.heavy <1-4> | reserve-gb <1-256|auto> | cpu-reserve <0-256 cores|auto> | workspace-retention-days <1-365>
  config set budget.light.memory <1-8 GB> | budget.heavy.memory <2-32 GB> | budget.light.tasks | budget.heavy.tasks <64-65536>
  verify-login --base-url <address> | --forget
                     Sign in once as the TEST account for the deploy check's own browser: a window opens on the app, you sign in and press Enter. Only the app's own session is saved, at mode 0600
                     in ~/.config/fx-runner/verify/ (never printed). The address is https, or http on localhost. --forget deletes the saved session.
  config set verify.browser.executable <absolute path> | verify.browser.storage_state <absolute path> | verify.browser.base_url <address>
                     The deploy check's own browser: the Chrome or Chromium to run, the saved session (default ~/.config/fx-runner/verify/storage-state.json) and the app's address.
  config set verify.deploy_argv '["program", "script", ...]' | verify.deploy_dir <absolute path> | verify.test_account <label>
                     The post-merge deploy check's local half: the command (a JSON array of words, never a shell string) and the checkout on this machine it runs in (its script is looked
                     up below that folder, link-free), and the account label the machine's Chrome must be signed in as. All stay off until you set them; nothing the cloud sends can set or change them.
  config unset concurrency.total | concurrency.heavy | reserve-gb | cpu-reserve | budget.<class>.memory | budget.<class>.tasks | verify.deploy_argv | verify.deploy_dir | verify.test_account | verify.browser.executable | verify.browser.storage_state | verify.browser.base_url
                     Return a setting to its automatic default.
                     Lower the most jobs held at once, or set the memory kept free for your own work. A change applies from the next claim; running jobs are never stopped.
                     The budget is the hard limit one job runs under (memory and processes); a job past it is stopped on its own, others go on.
  config reset footprints
                     Forget the memory each kind of job was learned to need; the estimates start from the defaults again.
  assistant unlink   Revoke the assistant token on the cloud and remove it from this machine.
  assistant link     Connect this machine's assistant to a workspace: prints a code a signed-in person approves, then stores the short-lived token (mode 0600) here.
  drain [--no-wait]  The upgrade path. The running runner finishes the jobs it holds, claims nothing more and exits 0; this returns once it has, so replacing the program
                     loses no run (a plain restart can kill a job claimed a second earlier). With a service manager it stays down until you start it again. --no-wait only asks.
  engine-bridge enable --repo <owner/name> [--repo-root <dir>] [--state-dir <dir>] | disable [--repo <owner/name>] | status
                     Bridge an engine repo to the workspace's team app. With only --repo, enable finds the one clone of it under your home, code, src, projects, work, dev or current directory (and FX_RUNNER_SEARCH_ROOTS)
                     and takes the engine's state directory from its .autonomous-team/project.json; several clones are listed and --repo-root picks one. enable asks the cloud whether this runner is paired with the repo and refuses one that is not; the engine's state
                     directory belongs to that one repo. status shows what the running daemon last said, per repo, with no event content. A running fx-runner picks changes up within seconds.
  engine-host start | stop | status | resume [--repo <owner/name>]
                     start: run the engine's Team Lead headless under supervision until stopped. Refuses unless the bridge and operate are on, nothing is halted and a systemd user scope works.
                     status: show what is recorded. stop: end the engine host on this machine now (its process group and, on Linux, its systemd scope) and write a halt file the workspace cannot clear. Makes no cloud call.
                     resume: lift that local stop (nothing is started). The engine's state directory is AUTONOMOUS_TEAM_STATE_DIR when set, else the one bridged repo's; --repo picks one of several bridged repos.
  pause | resume     Stop claiming new jobs (running ones finish), or start again. The runner stays registered and keeps its place.
`;

/** Which flags each command takes, and which of them are switches. */
const COMMANDS: Readonly<Record<string, { flags: readonly string[]; switches: readonly string[]; positionals?: number }>> = {
  register: { flags: ["code-file", "name", "credential-mode", "cloud-url"], switches: ["code-stdin"] },
  setup: { flags: ["cloud-url"], switches: [] },
  status: { flags: [], switches: [] },
  run: { flags: [], switches: [] },
  revoke: { flags: ["reason"], switches: ["local"] },
  attach: { flags: [], switches: ["take-over", "latest"], positionals: 1 },
  // The two commands a tmux pane runs; not in --help.
  __watch: { flags: [], switches: [], positionals: 1 },
  __takeover: { flags: [], switches: [], positionals: 1 },
  // The macOS resumed-workspace purge child (daemon/resumePurgeSandbox.ts); not in --help.
  __purge: { flags: [], switches: [], positionals: 2 },
  // The forwarder inside a standard-tier setup sandbox (setup/hostGuest.ts); not in --help.
  "__egress-serve": { flags: [], switches: [], positionals: 2 },
  "__egress-wait": { flags: [], switches: [], positionals: 1 },
  // The engine session's supervisor, held in the session's unit on the standard tier (engineSession/standardTier.ts); not in --help.
  "__engine-supervise": { flags: [], switches: [], positionals: 0 },
  doctor: { flags: [], switches: ["sandbox-only"] },
  prune: { flags: [], switches: ["dry-run"] },
  logs: { flags: [], switches: [], positionals: 1 },
  service: { flags: ["user"], switches: ["system"], positionals: 1 },
  "sandbox-copy": { flags: [], switches: [], positionals: 1 },
  update: { flags: ["pin"], switches: ["check", "unpin", "rollback", "offline-rollback"] },
  config: { flags: [], switches: [], positionals: 3 },
  pause: { flags: [], switches: [] },
  drain: { flags: [], switches: ["no-wait"] },
  "engine-host": { flags: ["repo"], switches: [], positionals: 1 },
  resume: { flags: [], switches: [] },
  "engine-bridge": { flags: ["repo", "repo-root", "state-dir"], switches: [], positionals: 1 },
  credentials: { flags: [], switches: [] },
  assistant: { flags: [], switches: [], positionals: 1 },
  "verify-login": { flags: ["base-url"], switches: ["forget"] },
  // The MCP server the Claude CLI starts for a playwright deploy check; not in --help. Its flags are exactly the ones `mcpConfigFor` (settingsFile.ts) writes, the protection bypass pair
  // included: a flag missing here makes the server exit before it speaks, and the CLI then runs the job with no browser tools (the server flags test starts the written entry, the bypass pair included).
  "verify-browser-server": { flags: ["job-dir", "base-url", "executable", "storage-state", "bypass-file", "cloud-origin"], switches: [] },
  // Its own words, parsed in src/vm/command.ts.
  vm: { flags: [], switches: [] },
};

/** The first positional of a parsed command line, if any. */
const positionals0 = (parsed: { positionals: string[] } | undefined): string | undefined => parsed?.positionals[0];

function parseFlags(command: string, rest: readonly string[]): { flags: Flags; positionals: string[] } {
  const spec = COMMANDS[command]!;
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) {
      if (positionals.length >= (spec.positionals ?? 0)) throw new CliError(`unexpected argument for ${command}`, 2);
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const isSwitch = spec.switches.includes(name);
    if (command === "register" && name === "code") throw new CliError(CODE_ARGV_REFUSED, 2);
    if (!isSwitch && !spec.flags.includes(name)) throw new CliError(`unknown option --${name} for ${command}`, 2);
    if (flags.has(name)) throw new CliError(`--${name} was given twice`, 2);
    if (isSwitch) {
      if (eq !== -1) throw new CliError(`--${name} takes no value`, 2);
      flags.set(name, true);
    } else if (eq !== -1) {
      flags.set(name, arg.slice(eq + 1));
    } else {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) throw new CliError(`--${name} needs a value`, 2);
      flags.set(name, value);
      i++;
    }
  }
  return { flags, positionals };
}

export async function runCli(io: CliIo): Promise<number> {
  const [command, ...rest] = io.argv;
  try {
    if (command === "--version" || command === "-V") {
      io.stdout(`${versionLine()}\n`);
      return 0;
    }
    if (command === undefined || command === "--help" || command === "-h" || command === "help") {
      io.stdout(USAGE);
      return command === undefined ? 2 : 0;
    }
    if (!Object.hasOwn(COMMANDS, command)) throw new CliError(`unknown command ${command.slice(0, 40)}; run fx-runner --help`, 2);
    const parsed = command === "credentials" || command === "vm" ? undefined : parseFlags(command, rest);
    // The MCP server the Claude CLI starts: it needs no state directory, home directory or cloud, and the environment it is given by the CLI may hold none of them.
    if (command === "verify-browser-server") {
      if (io.verifyServerHost === undefined) throw new CliError("verify-browser-server is only available from the fx-runner program");
      // The bypass file is judged by the same facts the other commands use (uid, home, platform, cache home), taken from the program's own io rather than read again from the environment.
      return await verifyBrowserServerCommand(parsed!.flags, { ...io.verifyServerHost, uid: io.uid, home: io.home, platform: io.platform, xdgCacheHome: io.xdgCacheHome, log: (line) => io.stderr(`${line}\n`) });
    }
    const ctx: CommandContext = {
      stateDir: stateDirFor(io.home, io.stateDirOverride),
      out: (line) => io.stdout(`${line}\n`),
      err: (line) => io.stderr(`${line}\n`),
      now: io.now ?? (() => new Date()),
      fetchFn: io.fetchFn ?? fetch,
      readCode: io.readCode,
      bypass: loadBypass(io.protectionBypassFile, io.uid, { home: io.home, platform: io.platform ?? "linux", xdgCacheHome: io.xdgCacheHome }),
      bypassFile: io.protectionBypassFile,
      uid: io.uid,
      hostname: io.hostname,
      sleep: io.sleep,
      terminal: io.setupHost?.terminal,
    };
    // A bypass file that cannot be used stops a command that calls the cloud before any request; `doctor` reports it instead.
    if (command === "register" || command === "setup" || command === "revoke" || command === "run" || command === "assistant" || (command === "engine-bridge" && positionals0(parsed) === "enable")) requireUsable(ctx.bypass);
    // Its words are never echoed or parsed as options: one of them could be a key typed in the wrong place.
    if (command === "credentials") return await credentialsCommand(rest, ctx, io.readSecret, io.readVmToken, io.readGithubPat);
    if (command === "vm") {
      if (io.vmHost === undefined) throw new CliError("vm is only available from the fx-runner program");
      return await vmCommand(rest, io.vmHost, ctx.out, io.vmInstallHosts);
    }
    const { flags, positionals } = parsed!;
    if (command === "register") return await registerCommand(flags, ctx);
    if (command === "setup") {
      if (io.setupHost === undefined || io.doctorHost === undefined || io.serviceHost === undefined) throw new CliError("setup is only available from the fx-runner program");
      return await setupCommand(flags, ctx, { doctor: io.doctorHost, service: io.serviceHost, run: io.setupHost.run, ...(io.bwrapCopyHost === undefined ? {} : { bwrapCopy: io.bwrapCopyHost }) });
    }
    if (command === "sandbox-copy") return await bwrapCopyCommand(positionals[0], ctx, io.bwrapCopyHost);
    if (command === "revoke") return await revokeCommand(flags, ctx);
    if (command === "run") {
      if (io.host === undefined) throw new CliError("run is only available from the fx-runner program");
      return await runCommand(ctx, { ...io.host, engineBridgeOptions: { home: io.home, engineStateDirOverride: io.engineStateDirOverride, discovery: io.engineDiscovery } }, {}, io.updateHost);
    }
    if (command === "attach" || command === "__takeover" || command === "__watch") {
      if (io.host === undefined) throw new CliError(`${command} is only available from the fx-runner program`);
      // The run named on the command line travels with the flags, under the name the three commands read it by.
      const named: Flags = positionals[0] === undefined ? flags : new Map([...flags, ["run", positionals[0]]]);
      if (command === "attach") return await attachCommand(named, ctx, io.host);
      return command === "__watch" ? await watchCommand(named, ctx) : await takeoverPaneCommand(named, ctx, io.host);
    }
    if (command === "verify-login") {
      if (io.verifyLoginHost === undefined) throw new CliError("verify-login is only available from the fx-runner program");
      return await verifyLoginCommand(flags, ctx, io.verifyLoginHost);
    }
    if (command === "__purge") return purgeChildCommand(positionals[0], positionals[1], ctx);
    if (command === "__egress-serve") return await egressServeCommand(positionals[0], positionals[1], ctx);
    if (command === "__egress-wait") return await egressWaitCommand(positionals[0]);
    if (command === "__engine-supervise") {
      if (io.engineSupervise === undefined) throw new CliError("__engine-supervise is only available from the fx-runner program");
      return await io.engineSupervise();
    }
    if (command === "doctor") {
      if (io.doctorHost === undefined) throw new CliError("doctor is only available from the fx-runner program");
      return await doctorCommand(ctx, io.doctorHost, { sandboxOnly: flags.has("sandbox-only") });
    }
    if (command === "prune") {
      if (io.host === undefined) throw new CliError("prune is only available from the fx-runner program");
      return await pruneCommand(ctx, flags, { home: io.home, platform: io.platform ?? "linux", xdgCacheHome: io.xdgCacheHome, kill: io.host.kill, pid: io.host.pid });
    }
    if (command === "assistant") return await assistantCommand(positionals, ctx);
    if (command === "engine-bridge") return await engineBridgeCommand(positionals, flags, ctx, { home: io.home, engineStateDirOverride: io.engineStateDirOverride, discovery: io.engineDiscovery });
    if (command === "engine-host") return await engineHostCommand(positionals, ctx, { repo: typeof flags.get("repo") === "string" ? (flags.get("repo") as string) : undefined, engineStateDirOverride: io.engineStateDirOverride, home: io.home, deps: io.engineHaltDeps, runtime: io.engineHostRuntime });
    if (command === "pause" || command === "resume") return claimingCommand(command, ctx);
    if (command === "drain") {
      if (io.host === undefined) throw new CliError("drain is only available from the fx-runner program");
      return await drainCommand(ctx, io.host.kill, { wait: !flags.has("no-wait") });
    }
    if (command === "config" && positionals[0] === "reset" && positionals[1] === "footprints") return runnerResetFootprintsCommand(ctx);
    if (command === "config" && positionals[0] === "unset" && positionals[1] !== undefined && SETTING_KEYS.includes(positionals[1])) return runnerUnsetCommand(positionals[1], ctx);
    if (command === "config" && positionals[0] === "set" && positionals[1] !== undefined && SETTING_KEYS.includes(positionals[1])) return runnerSettingCommand(positionals[1], positionals[2], ctx);
    if (command === "update" || command === "config") {
      if (io.updateHost === undefined) throw new CliError(`${command} is only available from the fx-runner program`);
      return command === "update" ? await updateCommand(flags, ctx, io.updateHost) : configCommand(positionals, ctx, io.updateHost);
    }
    if (command === "logs") return logsCommand(positionals[0], ctx);
    if (command === "service") {
      if (io.serviceHost === undefined) throw new CliError("service is only available from the fx-runner program");
      const user = flags.get("user");
      if (user !== undefined && (typeof user !== "string" || !flags.has("system"))) throw new CliError("--user names the service account and goes with --system", 2);
      return serviceCommand(positionals[0], ctx, io.serviceHost, { system: flags.has("system"), user: typeof user === "string" ? user : undefined });
    }
    return await statusCommand(ctx);
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(`fx-runner: ${error.message}\n`);
      return error.exitCode;
    }
    // fx-swallow-ok: reported on stderr by class name and exit code 1; the message may carry a path or a value, so it is not shown
    // Anything else is a bug here.
    io.stderr(`fx-runner: unexpected ${error instanceof Error ? error.name : "failure"}\n`);
    return 1;
  }
}
