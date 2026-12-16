/**
 * Whole test files that cannot run under the runner's check sandbox because its seccomp filter (`src/sandbox/checkSeccomp.ts`) refuses every socket family but
 * AF_INET and AF_INET6 (and a connected AF_UNIX pair). They fall in three groups, all found by running the suite under the real filter (bwrap `--seccomp`, `FX_RUNNER_JOB=1`)
 * and keeping the files that fail with the filter and pass without it:
 *  - they `listen` or `connect` on a Unix-domain socket themselves (`listen EPERM`): the egress and relay proxies, the engine bridge and session channels, the host-guest setup;
 *  - they start `fx-sandboxd` or its Python helper, which serve on Unix-domain and vsock sockets (`helper_failed`, `unreachable`, or a 30 s timeout waiting on a socket that was
 *    never made): everything under `test/vm/sandboxd/` and the files that drive it;
 *  - they use a refused family indirectly: netlink (`os.networkInterfaces()` in `vm/egress/address`), the Nix daemon socket (`vm/nixModule`), the single-executable build.
 * `realTierRunner.ts` skips these files (or, for `SANDBOX_SOCKET_TESTS`, only the named tests), with the reason printed, only where `unixSocketsRefused()` says sockets cannot be made (a check or job marker AND a probe that gets EPERM),
 * so a developer host and CI run every one of them. A new test file that needs sockets goes here, or uses `itUnixSockets` in the file.
 */
/** Files skipped whole. */
export const SANDBOX_SOCKET_FILES: readonly string[] = [
  "test/appRelayForwarder.test.ts",
  "test/engineBridge/appPublishSocket.test.ts",
  "test/engineBridge/decideSocket.test.ts",
  "test/engineSession/standardChannel.test.ts",
  "test/sandbox/engineContract.test.ts",
  "test/vm/egress/proxy.test.ts",
  "test/vm/egress/reverse.test.ts",
  "test/vm/egress/serviceProxy.test.ts",
  "test/vm/sandboxd/command.test.ts",
  "test/vm/sandboxd/files.test.ts",
  "test/vm/sandboxd/helperClient.test.ts",
  "test/vm/sandboxd/jobToken.test.ts",
  "test/vm/sandboxd/microvmSandbox.test.ts",
  "test/vm/sandboxd/sdkAdapter.test.ts",
  "test/vm/sandboxd/setupDeadline.test.ts",
  "test/vm/sandboxd/silentGuest.test.ts",
  "test/vm/sandboxd/snapshots.test.ts",
  "test/vm/sandboxd/snapshotsRaces.test.ts",
  "test/vm/sandboxd/teardown.test.ts",
  "test/vm/sandboxd/token.test.ts",
  "test/vm/sandboxd/vsockFd.test.ts",
  "test/vm/surveyHostile.test.ts",
  "test/vm/uninstallGuard.test.ts",
];

/**
 * Files of which only the named tests cannot run; the rest of the file runs. A name is the suite names and the test name joined with " > ", or the test name alone (for a
 * test that fails by an uncaught error from a server it started, which vitest reports against the file and not the test: those were found from the error's stack).
 */
export const SANDBOX_SOCKET_TESTS: Readonly<Record<string, readonly string[]>> = {
  "test/appBackendDisk.test.ts": [
    "the health reply (FU-638) > asks for the health path with no credential and takes a 2xx as healthy",
    "the health reply (FU-638) > is not healthy for a non-2xx answer, a reply that is not HTTP, or an app that closes without answering",
    "the health reply (FU-638) > is not healthy for a socket that accepts the connection and never answers, and gives up at the timeout",
    "the health reply (FU-638) > reads at most 4 KiB of a reply that never ends its first line",
  ],
  "test/commands/run.test.ts": [
    "D#845 ON-13b2: a runner with the live microVM stack says engine_session_v1 on its FIRST hello, last of its build list; an os_sandbox runner, with or without the stack, never does",
    "WSL2 on mirrored networking with a microVM run that really is microvm starts (the exemption holds) and claims as microvm",
    "WSL2 on mirrored networking, set to microvm, a wired build, but the machine facts fail the second time they are read (no KVM answer): the run is os_sandbox and refuses to start, with the code and the copy",
    "a VM that cannot be ended holds claiming (a paused claim and a line saying so), and claiming opens once a later pass ends it",
    "a microvm runner WITHOUT snapshot deps but WITH user scopes never lists the pair either: the microVM rule (ON-13b2) is unchanged",
    "a microvm runner on a build that lacks a part claims nothing: paused, no reason sent, os_sandbox reported, its queued job never run, and it says so",
    "a runner on an API key claims nothing in microvm mode and says why",
    "a runner started on os_sandbox whose setting is changed to microvm while it runs stops claiming at the next claim: no job runs in the OS sandbox",
    "an os_sandbox runner with a complete live stack still reports os_sandbox and sends no sandboxes block: its claim is the one it always sent",
    "an os_sandbox runner with a complete stack refuses a stop, a delete and a reap as unsupported and touches no VM or helper",
    "control: the same commands on a microvm runner do reach the daemon (a reap of nothing is applied), so the refusal above is the engine's doing",
    "facts that throw once at start (so the run chose os_sandbox) while the setting is microvm: a wired build claims nothing, runs no job, and says it needs a restart",
    "microvm limits missing or a missing machine fact still win over the unwired block: the claim names the microvm_* reason, as before",
    "the VMs the helper still holds from an earlier process are ended BEFORE the first claim",
    "D#587 B-5b-3a: the microVM engine in the composed daemon > a VM that cannot be started ends the job with a closed code and never starts it in the OS sandbox",
    "D#587 B-5b-3a: the microVM engine in the composed daemon > a wired microvm runner reports microvm, and its claim lists the daemon's rows: a VM started through the port is there under sb-, this runner's marker and 22 hex, and gone after it is deleted",
    "D#587 B-5b-3a: the microVM engine in the composed daemon > control: a microvm run whose facts read fine at start is not blocked by the engine check, and says nothing about a restart",
    "D#587 B-5b-3a: the microVM engine in the composed daemon > what the claim loop does for a microvm run (3c-iii) > a guest's usage_limit_reached, sent through the sinks `run` attached for a run, blocks every claim at the usage gate",
  ],
  "test/engineBridge/daemon.test.ts": [
    "the cloud's list: its identity, its age, and the hello > stops every running repo when a later hello drops engine_bridge_v1, and starts them again on one that keeps it",
    "the decide socket > never forwards a decision while operate is unknown: before the first pull answers, and when the pull holds no control for the repo",
    "the decide socket > serves only repos that run, and forwards a decision only while the last pull said operate is on",
  ],
  "test/engineBridge/realEntry.test.ts": [
    "fx-runner run, started from the built and moved entry > starts the bridge for the enabled repo: it is running, and its decide socket is a socket of this user at mode 0600",
  ],
  "test/engineSession/modelRelay.test.ts": [
    "on the real reverse relay > a job's VM on the same policy gets no credential from the runner: the guest's own authorization goes through, as before",
    "on the real reverse relay > an enrolled session's call to the model host carries the credential, in place of whatever the guest sent",
    "on the real reverse relay > never writes the credential into a decision the relay reports",
    "on the real reverse relay > the same session's call to github.com never carries it, and neither does a call that names the model host another way",
    "on the real reverse relay > through the real relay, an enrolled session's call to another path of the model host gets no credential, and the one to count_tokens does",
  ],
  "test/engineSession/sessionPolicy.test.ts": [
    "the policy on the real egress proxy and reverse relay > lets CONNECT through to api.github.com:443 and registry.npmjs.org:443, and to the other four",
    "the policy on the real egress proxy and reverse relay > refuses github.com:22 as port_refused, and every host outside the six as not_allowed, resolving and connecting to none",
    "the policy on the real egress proxy and reverse relay > the reverse relay refuses a Host outside the policy",
  ],
  "test/engineSession/standardRelay.test.ts": [
    "on the real reverse relay, bound to the model host > a request that names only the loopback address reaches the model host with the token on a model path, and with the placeholder (never the token) on any other",
    "on the real reverse relay, bound to the model host > is bound to the model host: a Host header naming another host changes nothing, and a request line naming another host is refused",
    "on the real reverse relay, bound to the model host > refuses every host but the model host when the policy does not list it",
  ],
  "test/release/seaReal.test.ts": [
    "the Linux x64 single-executable build > code planted outside the sidecar (a parent node_modules, NODE_PATH, ~/.node_modules) never runs in the real program, which still opens a real page",
    "the Linux x64 single-executable build > the real program finds its sidecar and opens a real page; with the folder missing, edited or extended it answers playwright_missing",
  ],
  "test/sandboxPortContract.test.ts": [
    "SandboxPort contract: microvmSandbox > a failed outcome rejects hookFired with the engine's reason as `code`, for an adapter that reports outcomes",
    "SandboxPort contract: microvmSandbox > deleteSandbox is idempotent",
    "SandboxPort contract: microvmSandbox > extendTimeout resolves, and moves the limit for an adapter that reports one",
    "SandboxPort contract: microvmSandbox > hookFired rejects, and does not hang, when onEvent aborts the run by throwing",
    "SandboxPort contract: microvmSandbox > hookFired resolves with the run's terminal event, after every event reached onEvent in order",
    "SandboxPort contract: microvmSandbox > hookFired stays pending while the run is going and settles when it ends",
    "SandboxPort contract: microvmSandbox > resume on a deleted sandbox throws SandboxNotFoundError",
    "SandboxPort contract: microvmSandbox > resume on a live sandbox runs and settles",
    "SandboxPort contract: microvmSandbox > startDetached returns synchronously, with a hookFired promise",
    "SandboxPort contract: microvmSandbox > stop ends a running run, and is idempotent: twice, before any start, and after delete",
  ],
  "test/setup/hostGuest.test.ts": [
    "a link swapped in for the socket's name after the bind > the default listener refuses, and the file the link points to keeps its mode",
    "a link swapped in for the socket's name after the bind > the standard tier's listener refuses, and the file the link points to keeps its mode",
    "the egress policy > starts no proxy before a policy is given, refuses one it cannot read (the guest keeps no way out), and replaces the proxy when a new one is given",
  ],
  "test/unixSocketPath.test.ts": [
    "a socket name over sun_path > closing a server bound through a long name never unlinks a same-named entry in another directory that reuses the descriptor number",
    "a socket name over sun_path > listens at the real name, owner-only, and a runner dial and a connector reach it; close removes the entry",
    "a socket name over sun_path > releases the directory descriptor when the listen fails",
    "a socket name over sun_path > the app relay's request reaches a backend socket at a long name",
    "a socket name over sun_path > the egress proxy's listener (owner-only) binds at the long name and keeps the owner's mode",
  ],
  "test/vm/bootFacts.test.ts": [
    "Sandboxd.create ends before any helper call, for both, and for an empty install record",
    "a facts refusal reaches the caller as itself, not wrapped, and the helper is never called",
    "Sandboxd (criterion 9) > awaits an async facts source, and a sync one still works",
    "with the real client and no signed release (criterion 5) > the manifest is the exact text stageBundle writes, and a real signed release made from those files boots",
  ],
  "test/vm/egress/address.test.ts": [
    "isBlockedDestination > lists this host's own interface addresses, lower-cased and without a zone",
  ],
  "test/vm/install.test.ts": [
    "applying the root actions > probes the helper over a real Unix socket: any protocol reply counts, silence and a missing socket do not",
  ],
  "test/vm/microvmGate.test.ts": [
    "askHelperState: the helper's own answer, over a real socket > not ready: a refusal, a reply that is not a frame, no protocol number, no listener, a silent socket",
    "askHelperState: the helper's own answer, over a real socket > out of date: another protocol number, older or newer",
    "askHelperState: the helper's own answer, over a real socket > ready: this build's protocol number and ok",
  ],
  "test/vm/nixModule.test.ts": [
    "the NixOS module services.fx-vmhelper > a snapshot directory inside the jail root, or holding it, or equal to it, fails the system evaluation",
    "the NixOS module services.fx-vmhelper > an empty runner group fails an assertion with a clear message, not an evaluation error",
    "the NixOS module services.fx-vmhelper > evaluates inside a real NixOS system: the unit equals the golden, the config has the 15 keys, the runner joins the group",
  ],
  "test/vm/sandboxd/live.test.ts": [
    "a daemon that refuses to be built (run as root, no euid) leaves the build unwired, not half-built",
    "a part that is present but unusable is the same as absent: an empty template, a zero or fractional RAM, a root or non-integer uid",
    "doctor and run agree for a root process: liveMicrovmComplete is false exactly when createLiveMicrovm refuses the euid",
    "every VM id the stack makes carries the runner's marker, and a different home gets a different one (FU-177)",
    "every part present composes the port and the SDK it uses",
    "no parts at all, and each part left out in turn (including the guest runtime and the boot facts), is undefined",
    "with no sinks attached no VM is made: the refusal comes before the VM exists, so nothing is left to end and nothing is bound",
    "createLiveMicrovm: the whole stack or nothing > a fake VM started through the port shows in the inventory under the daemon's id (sb-, the runner's marker and 22 hex), never the run's own name, and leaves the next list when deleted",
    "createLiveMicrovm: the whole stack or nothing > the VM factory over the real daemon, adapter and port (fake helper and guest): egress and the guest are up after create, and release, stop, destroy and delete each leave nothing behind",
    "createLiveMicrovm: the whole stack or nothing > the check is closed on the VM port with a fixed word and an interrupt is a no-op, until the fresh-VM check exists",
    "the run's usage and relay sinks, and what startup reaping works over (D#587 3c-iii) > a VM made for a run is bound with that run's own sinks, found by the run id; the runtime's binding carries them and another run's VM gets its own",
    "the run's usage and relay sinks, and what startup reaping works over (D#587 3c-iii) > the reap source is the HELPER's list, so a VM an earlier process left is seen by a new stack, and ending it by id leaves nothing; an id the helper never knew is done",
  ],
  "test/vm/sandboxd/portWiring.test.ts": [
    "inventory and lifecycle on the daemon > a reap never deletes a sandbox that a queued wake has just brought up",
    "inventory and lifecycle on the daemon > a sandbox that is still being created is in use, and a helper that fails is a fixed failure",
    "inventory and lifecycle on the daemon > lists each sandbox by its daemon id, with the protocol's fields, newest first, and nothing it did not measure as a figure",
    "inventory and lifecycle on the daemon > reap deletes the stopped sandboxes and never a running one",
    "inventory and lifecycle on the daemon > stop and delete are done for a name that is not there, and act on one that is",
    "the policy is in force before any command runs > a policy the listeners cannot start leaves no sandbox and no listener",
    "the policy is in force before any command runs > the listeners are up before the guest sees an exec; stop and delete close them; a wake closes them again then opens a closed policy",
    "the policy is in force before any command runs > while the listeners are still starting, commands and files are refused, and none reaches the guest",
  ],
  "test/vm/sandboxd/production.test.ts": [
    "inspection finds nothing, even for a directory that is there and ours",
    "the daemon is not built at all where the euid is unknown",
    "the foreign-listener check answers true, even for a directory with no listener names",
    "production wiring where there are no descriptor operations > a sandbox create answers vsock_dir_refused on darwin with a non-root euid",
    "production wiring where there are no descriptor operations > a sandbox create answers vsock_dir_refused on win32 with a non-root euid",
    "production wiring where there are no descriptor operations > darwin with a non-root euid > a connect is refused and never dials the socket that is there",
    "production wiring where there are no descriptor operations > linux with no euid > a connect is refused and never dials the socket that is there",
    "production wiring where there are no descriptor operations > the refusing operations open nothing, inspect nothing and dial nothing",
    "production wiring where there are no descriptor operations > win32 with a non-root euid > a connect is refused and never dials the socket that is there",
  ],
  "test/vm/sandboxd/sandboxd.test.ts": [
    "a template the helper does not know comes back as a fixed helper_failed",
    "an unlisted digest, an unverified listing: the helper receives no frame at all",
    "get of an unknown name is 404 not_found",
    "this process runs with euid != 0, and the daemon refuses a root or unknown euid",
    "create, get, stop, resume, delete > a destroy the helper refuses leaves the id registered, so the teardown still sees it",
    "create, get, stop, resume, delete > a start that fails destroys the half-made VM and gives the name back",
    "create, get, stop, resume, delete > a taken name answers the overlay's 400 bad_request, and a bad name never reaches the helper",
    "create, get, stop, resume, delete > creates a named sandbox through prepare then start, and get finds it again",
    "create, get, stop, resume, delete > stop destroys the VM and keeps the name; resume boots it again; delete frees the name",
    "create, get, stop, resume, delete > two creates of one name in the same turn: one wins, the other is the 400",
    "list never waits on prepare > while a prepare is held open, list answers at once with the sandbox as creating",
    "stop leaves no timer pending > the start-wait and settle timers that race the commands are cleared once the race is decided",
    "the vsock directory the helper names is checked again > create refuses a directory the helper swapped for a symlink, a wrong mode or a wrong name, and destroys the VM",
  ],
  "test/vm/sandboxd/sessionChannelDial.test.ts": [
    "the daemon's connect > dials the running VM's checked vsock directory at the port asked for, and for nothing else",
    "the daemon's connect > refuses a sandbox that is not running, an unknown one, and a daemon built with no dial",
    "the production snapshot wiring > a daemon built with it holds a persistent sandbox's snapshot at stop; one built without refuses to make a sandbox persistent",
  ],
  "test/vm/workspace/guestCheck.test.ts": [
    "the check against the real microVM port (the daemon's real-contract fakes) > a name another sandbox already holds is refused by the port (`sandbox_exists`): the check ends closed, deletes nothing, and the other sandbox is untouched",
  ],
};

/*
 * The second group: tests that fail in the check's sandbox because bubblewrap runs there without root, in a user namespace where root-owned files read as uid 65534
 * (`rootOwnedFilesHidden` in needsHostSockets.ts). They fail in bubblewrap with the marker set and pass with the marker alone and with no sandbox, so the namespace is
 * the cause, not the socket filter. The root-ownership reads they hit are in `src/sandbox/userOwnedTools.ts` (a tool must be owned by root or the user) and
 * `src/engineBridge/discover.ts` (a checkout's parents may be root's); `engineHost/continuity` is listed with them because it fails in the same place and passes without the
 * namespace, but its own read was not traced.
 */
/** Files skipped whole where root-owned files read as another uid (`rootOwnedFilesHidden`). */
export const SANDBOX_NOROOT_FILES: readonly string[] = [
  "test/commands/engineBridgeDiscovery.test.ts",
  "test/engineBridge/bridgeCommands.test.ts",
  "test/engineBridge/bridgeCommandsDaemon.test.ts",
  "test/engineBridge/discover.test.ts",
  "test/sandboxAllowances.engine.test.ts",
];

/** Files of which only the named tests cannot run where root-owned files read as another uid. */
export const SANDBOX_NOROOT_TESTS: Readonly<Record<string, readonly string[]>> = {
  "test/daemon/lockfileSync.test.ts": [
    "the daemon's wiring (lockfileSyncFor, as run.ts builds the handler's dependencies) > with both captures it yields an update that really runs pnpm on the workspace and brings the lockfile along",
  ],
  "test/engineHost/continuity.test.ts": [
    "EB-12c fx-runner engine-host start: every feed is wired to a real source > runs the loop at the runner's minutes, a configured check-in, a re-orient after a compaction, writes the spool and the session file, and settles a spawn command on the engine's own agent event",
    "EB-12c hardening round > S1 when the bridge state cannot be read, a command that needs the host up is refused operate_off, and none of answer_ask, pause_loop or stop_agent is applied as if halted",
    "EB-12c hardening round > the real command writes the claimer into engine-host.json",
    "EB-12c.6 the tick label follows the init line through the real command > labels every tick api_key when the host's init line says apiKeyHelper, with no key variable in the environment",
    "host turn usage reaches the spool as usage_tick events > sends no usage_tick for a turn whose result carries no usage (not recorded, never zero)",
    "host turn usage reaches the spool as usage_tick events > sends one usage_tick for the turn, with the raw counts of its result line, the model and the window since the host came up",
  ],
  "test/engines/claude/jobInterpreter.test.ts": [
    "the job's whole PATH is filtered, not only the interpreter's directory (CWE-426) > the job's own log carries one path-free line saying folders were left off; with nothing dropped it carries none",
  ],
  "test/engines/claude/sandboxUnusable.test.ts": [
    "sandbox_unusable: the probe before the agent starts > the kit hands its seam to every engine it makes, and without one the engine uses the real probe",
  ],
  "test/sandbox/pathEntryFilter.test.ts": [
    "filterProcessPath: the process's own PATH, once at entry > the real default on this machine keeps a PATH that still finds the interpreter and the standard tools (nothing in the process's own working PATH that is root's is lost)",
  ],
};

/*
 * The third group: tests that need a second process group told apart from the first, which the check's process-id namespace does not give (`ownGroupIsInit` in
 * needsHostSockets.ts): every process there is in group 1, and `engineBridge/halt.ts` takes a group id of 1 for "none".
 */
export const SANDBOX_PIDNS_TESTS: Readonly<Record<string, readonly string[]>> = {
  "test/engineBridge/halt.test.ts": [
    "killEngineHost, group only (the macOS path, and Linux without a scope) > a pid that is not the leader of its own group (pgid !== pid) is not signalled, and the outcome is none with 1 survivor",
  ],
};

/*
 * The fourth group: tests that run `nix-instantiate` or `nix eval`, which cannot lock the Nix store in the check's sandbox (`nixStoreUnusable` in needsHostSockets.ts). Found by running
 * the file through the production `checkLaunch` (the real check's view): the three nix-instantiate cases fail there with "opening lock file ... big-lock: Permission denied". The three
 * `nix eval` cases of the same file are listed with the socket group, whose probe also fires in the check.
 */
export const SANDBOX_NIXSTORE_TESTS: Readonly<Record<string, readonly string[]>> = {
  "test/vm/nixModule.test.ts": [
    "the NixOS module services.fx-vmhelper > generates, through nix-instantiate, the Go golden unit for every case",
    "the NixOS module services.fx-vmhelper > follows the pinned file, not constants: a changed file gives the same text as the TypeScript renderer",
    "the NixOS module services.fx-vmhelper > refuses a parameter that could add a directive",
  ],
};
