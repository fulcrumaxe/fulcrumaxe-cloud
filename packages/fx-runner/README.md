# @fulcrumaxe/fx-runner

The local runner: the program that runs an agent on a customer's own machine for the fulcrumaxe cloud. This first
slice holds the parts that decide what an agent run may start with. The engine that starts the agent, the sandbox and
the daemon come in later changes.

- `src/job/verifyHashes.ts`: checks a job's task prompt, role card and tool list against the digests the cloud signed.
  A mismatch refuses the job before a workspace or process exists.
- `src/job/roleTools.ts`: the tool table, one entry per runner-eligible role. It never grants web fetch, web search or
  a platform MCP tool, and an unknown role is an error, never a default.
- `src/job/prompt.ts`: builds the text written to the agent's standard input. The task prompt is marked untrusted and
  is the last thing in it. Nothing in this package runs a string that came from a job.
- `src/job/cleanEnv.ts`: builds the agent's environment from a fixed list of names. The host environment is never
  copied as a whole, so an API key, a cloud token or a git token in your shell cannot reach the agent.
- `src/engines/claude/`: the engine that starts the agent CLI you have installed. It does not pin or hash the binary:
  it uses the absolute path stored when you ran setup. Before each job it checks that the binary at that path is at least
  the minimum supported version, that its `--help` lists every flag the engine passes, and (by asking the binary) that a
  login of the right kind exists. It then spawns the binary itself (no shell, an explicit argument list, the clean
  environment as its whole environment, its own process group so that a stop ends everything the agent started) with the
  prompt on standard input. It refuses a run id that is not a uuid and a sandbox block that is not switched on, checks
  where the binary says its credential came from before it processes any output, keeps the raw stream only in
  `~/.fx-runner/logs/<run>.jsonl` (0600, credential values removed) and reports metadata-only events.

## What leaves your machine

While a run is held, the events route carries these and nothing else (the schema in `@fulcrumaxe/runner-protocol` has no field for
anything more, and rejects an unknown key):

- a tool's name, and for a tool use its coarse kind (read, list, search, test or command) with at most a repo-relative path, a
  search term of up to 40 characters, or a shell command's first line (up to 200 characters). The command is sent only when it
  holds nothing that looks like a credential: it is checked for credential shapes and then against this run's own API key and
  subscription token, and one that fails is not shortened, the line is dropped and only the kind is sent;
- the repo-relative path of a file the agent changed;
- three stage marks, each once per run: the workspace is ready, the repository is checked out, the agent has started writing its result;
- token counts and the cost the agent reported, the agent build's version, and the closed codes for a run that ended early;
- the session id and the agent's result envelope, with `done`.

At most 400 tool uses per run carry an activity, and a burst inside 250 ms keeps its newest. Model text, tool output, file contents and
the rest of a command never leave: they stay in `~/.fx-runner/logs/<run>.jsonl`.

When an agent fails to start, the runner's own journal line also carries a cause, the exit code or signal, and the last 2 KB of the agent's standard error. That
line never leaves the machine, and the journal may be readable by the `adm` or `systemd-journal` groups. The tail is redacted (credential shapes, known secrets, home paths), but the redaction is best-effort.

## The daemon's parts

`src/daemon/` is what a runner does between claiming a run and reporting it done. `fx-runner run` (below) wires it together.
It only calls out (no listening socket).

- `client.ts`: signed `claim`, `heartbeat`, `events` and `done` calls. Requests are built with the protocol's message
  schemas and replies read with its reply schemas; anything else is an error with a closed code.
- `verifyJob.ts`: the one gate for a claimed job. A job that is not private, not signed by a pinned key, expired, tampered,
  or whose prompt, role card or tool list does not match its digest is refused before anything exists on this machine.
- `runEnded.ts`: how a run the daemon refused or could not finish is reported, with one closed-code `run_ended` event on the
  events route: `job_refused` (with the refusal as its detail, `duplicate_job` for a repeat), `repo_not_private`,
  `agent_failed`, `wall_clock`, `runner_setup` (with the setup failure as its detail, `other` for a code it does not know)
  and `runner_shutdown`. It is tried up to three times while the lease holds; a stop from the cloud, a lost lease, a crash or
  a `done` that was never confirmed send nothing, and the lease running out stays the fallback. A credential mismatch is
  never reported this way. The daemon's shutdown report is one attempt of five seconds at most.
- `ledger.ts`: a 0600 file of the job ids this machine has started, each kept until its own job's expiry; a job id seen
  before is not run again, also after a restart. A file that is damaged (anything but missing) is moved aside and the
  ledger refuses every job until a valid file is back at the path; a restart does not reopen it. One process holds the
  ledger at a time (a second one fails to start with `LedgerLockedError`); `close()` releases it.
- `lease.ts`: a heartbeat every 30 seconds and the run's metadata events in batches. A stop from the cloud, or a lease that
  could not be kept for 90 seconds, aborts the run. A batch the cloud has part of is trimmed and resent.
- `jobHandler.ts`: verify, hold the lease, run, then send `done` (retried a bounded number of times when the cloud cannot
  reach GitHub) with the engine's session id, and write the local session index.
- `pollLoop.ts`: the claim loop: waits the `retry_after` the cloud gives, backs off on errors, stops on SIGTERM or SIGINT.

## The model credential, and what keeps it from the tools the agent runs

The agent CLI holds the runner's model token in its environment. Two things keep that token away from the Bash tool, and they do different jobs:

- **The deny list.** The job's sandbox settings name every model credential variable in `credentials.envVars` with mode `deny`, which makes the CLI leave it out of
  the shell's environment. This is what stops the token reaching a shell command by ordinary inheritance (a child gets its parent's environment).
- **`--unshare-pid`.** In the OS sandbox, the CLI starts its Bash tool under bubblewrap in a PID namespace of its own, so the tool cannot see the CLI's process and
  cannot read its `/proc/<pid>/environ`. That is all it does for the token. It does **not** stop inheritance (the deny list does), it does not hide a copy that a
  program writes to a file or the network on purpose, and it protects nothing if bubblewrap cannot start, in which case the run ends instead of running the tool
  unconfined.

The deny list covers the shell tool only. The other programs the runner has the CLI start get the credential names removed where they are started: the verify
browser's server has them emptied in the job's MCP file, and the read-guard hook unsets them before its script.

The runner starts the CLI with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`. With the CLI's scrub on, each shell command on Linux runs inside a second, outer sandbox
that can write far outside the job's working copy and temp directory, whatever the job's settings say, so the scrub stays off on your machine.

Reading is limited by the deny list in the settings (the shared temp directories, your home directory, the Windows drives on WSL2). In the Linux check another
folder under `/home` was not visible to a shell command either; do not count on other places outside the list being unreadable.

The runner checks the working copy before the CLI starts in it (a new session, a resume, a repair or handoff turn, a take-over), and does not start it when the
check refuses. A take-over of a run made by an older runner is refused as well, since its stored settings have no deny list.

In a microVM the guest changes this in three ways. The token is not in the CLI's environment when the VM starts: it is sent over the vsock to a private memory-only
directory in the guest after the VM is up, and it reaches exactly one program, the CLI, started as the ordinary user (never root) in its own cgroup. After the
job, and after a failed job, the runner removes the file and kills every process in the token's cgroups, and the VM is stopped or snapshotted only after the guest
confirms that none is left; a wipe that is not confirmed ends the job as `vm_teardown_incomplete` and the VM is ended without a snapshot. The scrub stays on in
the guest (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`), and there it is what keeps the token from the tools. Inside the guest a shell command can therefore write more
widely than on your machine; the VM is a disposable machine of its own, holding only the job's copy. The runner never
writes the token to the job's files, its command lines, its logs or its events.

## Command line

The `engine-bridge` and `engine-host` commands belong to a stopped product line (running the engine on your own machine). The local runner does not need them.

`bin/fx-runner.mjs` is the entry point; it looks up `HOME`, `FX_RUNNER_HOME`, `FX_RUNNER_PROTECTION_BYPASS_FILE`, `FX_RUNNER_SEARCH_ROOTS` (extra colon-separated, absolute roots that `engine-bridge enable` searches for the engine's checkout; the current directory is looked up too) and `XDG_CACHE_HOME` by name and hands everything else to
`runCli` in `src/cli.ts`. It runs from a build of `src/`, not from the TypeScript directly: see "Build from source".

- `fx-runner register --code-stdin --credential-mode subscription|api_key --cloud-url <url>` (the code is read from standard input; see
  `--code-file` and `--name` below): makes an Ed25519 key on
  this machine and registers it. The code comes from the workspace, works once and expires after 10 minutes. The request
  carries the code and the public key only. The private key is saved at mode 0600 in `~/.fx-runner` (mode 0700), next to
  `registration.json`, which holds no secret. A machine holds one registration; a second one is refused until the first
  is revoked (`fx-runner revoke`, or `fx-runner revoke --local` when the cloud no longer accepts the key), so one Claude
  login is never shared between accounts. A lock file (`register.lock`) keeps two `register` runs from both registering.
  The cloud's reply carries the account and the credential mode it stored for the code; `register` saves nothing unless that
  mode equals `--credential-mode`. On a mismatch it revokes the runner it just made (signed with the key it still holds in
  memory), writes nothing and exits non-zero.
- `fx-runner status`: shows the saved registration and the key's age. It makes no network call.
- `fx-runner revoke [--reason <text>] [--local]`: revokes this runner in the cloud with its own signature, then deletes
  the key and the registration. `--local` only deletes the local files, for a machine the cloud no longer accepts.

- `fx-runner credentials set-api-key | clear-api-key | status`: the key of an `api_key` runner lives in
  `<state dir>/credentials/anthropic-api-key`, a plain file at mode 0600 in a directory at mode 0700, owned by the user the runner
  runs as and never a link (a file or directory that is group- or world-accessible, a hard-linked file or one of another owner is
  refused when it is written and when it is read). `set-api-key` reads the key from standard input only (no echo on a terminal), never
  from an argument; it refuses an empty value, one over 256 bytes, one with a non-printable byte or one that does not start with
  `sk-ant-` (`api_key_format`), and writes through a temporary file and a rename. `clear-api-key` removes the file; `status` prints
  `stored` or `not stored`. The key reaches the agent only as `ANTHROPIC_API_KEY` in its clean environment (the CLI scrubs it from the
  environment of the tools it starts); it is in no argument, log line, tmux call, ledger entry or message to the cloud, and the cloud
  never learns that the file exists. `doctor` shows whether it is stored and safe (never the value); `revoke` leaves the file in place
  (clear it with `clear-api-key`), and a subscription-mode runner ignores it.

- `fx-runner run`: claims and runs jobs until you stop it (Ctrl-C or SIGTERM, which stops the job in hand within seconds and
  reports `runner_shutdown`). It checks, before its first claim, that this machine is registered, that this build pins
  job-signing keys for the cloud it registered with (`src/keyring.ts`; the keys are committed in the build, and no file,
  variable or option adds or replaces one, so an address with none, such as production before its key exists, is refused as
  `job_keyring_missing`), that the sandbox tools and the agent CLI are found (the CLI is looked up once, here), that the repo
  mirrors directory (`~/.cache/fx-runner/mirrors`) does not overlap the state directory or the other runner directories, and
  that the job ledger (`jobs.ledger` in the state directory) is not damaged. One `run` holds the state directory at a time.
  At start it removes the temporary files a crash left next to the ledger, but only exact-name regular files older than ten
  minutes. A registration for `api_key` mode is refused (`api_key_not_configured`, or `api_key_unsafe` / `api_key_format` for a key file that is not usable) until its key file is stored; the file is read again at the start of each job, and one that has gone missing ends that job `runner_setup` / `api_key_not_configured` before anything starts. Residual risk, accepted: if three
  runs start at once on a lock a crash left behind, two may both take it; there is no `flock`, and `service install` runs one
  instance per user.
- `fx-runner attach [<run | short id> | --latest] [--take-over]`: watch a job running on this machine, or take it over. With tmux
  installed, `run` makes one tmux session per job (`fx-<short id>`) on a private socket (`<state dir>/tmux/`, directory 0700,
  socket 0600, inside the sandbox's deny lists). The agent is never started by tmux: the pane only renders the job's local
  transcript, so a tmux crash cannot touch the job, and the tmux server starts with an environment of four names (no credential).
  With no argument `attach` lists the running jobs; with a job it attaches read-only (`tmux attach-session -r`). `--take-over`
  asks you to type the job's short id, then the daemon sends the agent SIGINT, tells the cloud once that the run was taken over
  (a `taken_over` event, then `done` with no result, so the cloud ends it `failed` with reason `taken_over` and a review run
  never counts toward a merge gate), pushes nothing, and swaps the pane to the agent's own interactive resume (the job's
  settings and sandbox, `--permission-mode default`, so you approve each action). Commit and push with your own git. Only this
  OS user can attach, and no message in the runner protocol starts, attaches to or types into a session. Without tmux, jobs run
  unwatched.

- `fx-runner doctor`: one PASS, WARN or FAIL line per check, and a non-zero exit if any FAIL. It checks the registration and its
  key, that the cloud answers, that the Claude Code CLI is found (the same lookup `run` makes), that its version is at least the
  minimum the runner supports and that its `--help` lists every flag the runner passes, and whether a login of the right kind
  exists (yes, no or unknown, with the method label). It also runs a sandbox probe: one fixed test command inside the sandbox rules
  a job gets (bubblewrap on Linux, Seatbelt on macOS; no network, no model request). A failure carries one of five reason
  codes (`bwrap_missing`, `socat_missing`, `userns_disabled`, `apparmor_userns_restricted`, `probe_failed_other`) and the exact fix
  for your distro: Debian and Ubuntu, Fedora, Arch, NixOS (the configuration line, never `nix-env`), or a generic line. On Ubuntu
  with the AppArmor restriction on user namespaces it prints a profile that allows them for `bwrap` only, and the weaker
  machine-wide setting second. There is no unsandboxed fallback. In subscription mode it warns when `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN` is set in your shell, because it would outrank your Claude login; the runner removes it from jobs. It
  makes no model request and prints no secret: the shell variables are shown by name only, and of the CLI's answers only the
  version, the flag names and a short method label are kept.
- `fx-runner logs <run id>`: prints the local transcript of a run on this machine from `~/.fx-runner/logs/<run id>.jsonl`, the
  runner's own capture (never Claude Code's project logs). Agent text, the tools used (as the cloud sees them, without their
  input), results, and stderr notes are shown; credential values are removed when the file is written and the output is
  redacted again and stripped of control characters.
- `fx-runner service install | uninstall`: writes (or removes) the per-user file that keeps `fx-runner run` going: a systemd
  user unit (`~/.config/systemd/user/fx-runner.service`) on Linux, a launchd agent
  (`~/Library/LaunchAgents/dev.fulcrumaxe.fx-runner.plist`) on macOS. It only writes the file and prints the command that starts
  it; it starts nothing. There is one unit per user, so a second `install` rewrites the same file, and `run` itself refuses a
  second copy on the same state directory. A file at that path that `service` did not write is never overwritten or removed.
  The unit carries your shell's `PATH` (so it finds Claude Code) and, if you use `FX_RUNNER_HOME`, that too; a path with a
  space or another unusual character is refused.
- `fx-runner service install --system --user <account>` (and `uninstall --system`): the same, as a system service that starts at
  boot with nobody logged in: `/etc/systemd/system/fx-runner.service` on Linux, `/Library/LaunchDaemons/dev.fulcrumaxe.fx-runner.plist`
  on macOS. It needs root, starts nothing and prints the steps. `--user` is required: a dedicated, existing, non-root account (never
  root, never a default). The Linux unit has `User=`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`,
  `PrivateTmp=yes` and one writable place, `StateDirectory=fx-runner` (`/var/lib/fx-runner`, mode 0700, also the service's `HOME` and
  `FX_RUNNER_HOME`); the LaunchDaemon has `UserName` and `/usr/local/var/fx-runner`. A system service cannot see `/home` or `/root`,
  so a program installed there is refused (install it under `/opt/fx-runner`), and so is a protection bypass file there. The unit runs
  the program as given, not through the installing user's `~/.fx-runner/bin` path, so it does not follow that user's self-update.
  A system service never inherits the installing shell's `PATH`: it gets a fixed one (`/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`,
  `/usr/bin`, `/sbin`, `/bin`, `/opt/fx-runner/bin`), so Claude Code has to be installed in one of those. The program, and every
  directory above it, must not be a link or writable by a group or by everyone, or the install is refused. On macOS the account must
  exist with a user id other than 0 (looked up with `dscl`, and a failed lookup refuses), and the LaunchDaemon writes its output to
  `/Library/Logs/fx-runner/service.log`, a directory the install prints the command to create as root, not into the account's own
  state directory. Known limit: the hardening above (`ProtectSystem=strict`, `NoNewPrivileges=yes`) most likely means the per-job
  systemd scopes that enforce a job's resource limits cannot be created under a system service, so job limits probably cannot be
  enforced there; this has not been measured on a real machine yet.
  Register as the account with `sudo -u <account> env FX_RUNNER_HOME=/var/lib/fx-runner fx-runner register --code-stdin ...`.
- `fx-runner register` reads the code or token from standard input (`--code-stdin`) or from a file (`--code-file <path>`, which must
  be a regular file owned by you with no access for group or others, opened without following a link), so the secret is never in the
  process list. `--code <value>` is refused with a message naming those two options, and the value is never echoed. `--name <name>` sets
  the runner's name (1 to 64 printable characters; it needs a cloud that accepts names). `doctor` warns when a per-user unit is
  installed and the account does not linger (`loginctl show-user` says `Linger=no`): the service would stop at logout.

## What a job can read

A job's shell cannot read the home directory, any top-level folder that is not a system one (`/srv`, `/opt`, `/var`, `/mnt`, `/media`
and the like), external disks under `/run/media`, or the unpacked secrets under `/run`. Its own work folder, its tools and the folders the repository's settings name stay
readable. **If a build breaks because of this**, a command in the job or in its check step reports "No such file or directory" for a
file that is there on the machine. A folder under `/srv`, `/opt` or `/var` is opened by a `read` entry in
`.fulcrumaxe/runner-sandbox.json`, approved under Sandbox allowances in Repos. A folder under a home directory, `/mnt` or `/media`
cannot be named: move the data to `/srv`, `/opt` or `/var`, or into the repository. `fx-runner doctor` lists what is blocked.

Two limits. `/run/media` is closed only if it exists when the job starts, so the first external disk plugged in during a job stays
readable to it. On a computer without a `head` program in a system path, the edit tools are not held to the project by the runner's
guard; the agent CLI's own rules still apply.

## Build from source

`scripts/build-sea.mjs` builds the release program: one executable with Node inside it, for the platform it runs on.

    SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) node scripts/build-sea.mjs [--out-dir dist/sea]

It bundles `bin/fx-runner.mjs` and `src/**` into one CommonJS file with esbuild, downloads the pinned Node release
(`NODE_VERSION` in the script) and checks it against nodejs.org's `SHASUMS256.txt` and against the SHA-256 pinned in the
script, makes the single-executable blob with that Node, and injects it with postject (on macOS it removes the signature,
injects, signs ad hoc and verifies). It writes `fx-runner-<platform>` and `release-manifest.json` (version, platform,
SHA-256, size) to `--out-dir`, and writes nothing if any step fails. A target is built on a machine of the same platform.
Two builds of one commit with the same `SOURCE_DATE_EPOCH` are byte-identical. The release file names are the
`ARTIFACT_NAMES` constant in `scripts/release-manifest.mjs` (`node scripts/release-manifest.mjs --names` prints them).

The Playwright library is not in the executable. The build (`scripts/sidecar.mjs`) lays the exact pinned `playwright-core` down as
`<out-dir>/fx-runner-playwright/node_modules/playwright-core` (runtime files and licence files, no types, no browser), bakes the digest
of that whole folder into the executable, and writes `fx-runner-playwright.fxsc`, the packed archive of it, which the manifest lists and
the release signs as `v<version>/fx-runner-playwright.fxsc`. The release job must upload that archive with the binaries (the build job
of one platform is enough: the bytes are the same everywhere) so that `release-manifest.mjs --dir files` lists it. A binary built or
copied some other way gets the folder with `node scripts/sidecar-cli.mjs install --binary-dir <dir> [--digest <hex>]` (with the digest the binary carries, a different library fails the install and nothing is laid down; atomic; the old folder is put back if
the swap fails); `verify --binary-dir <dir> [--digest <hex>]` checks one. Without a verified folder the runner never advertises
`browser_playwright_v1` (probe reason `playwright_missing`).

A single executable built BEFORE this change has no digest baked in, so it never trusts any sidecar folder: it must be rebuilt once with this `build-sea.mjs` (or replaced by a release built with it) before a sidecar works. `sidecar-cli.mjs install --binary-dir` is for a binary built by this `build-sea.mjs` and kept somewhere else, not a way to make an older binary use a sidecar.

## Supported platforms

| Platform | v1 |
|---|---|
| macOS arm64 and x64 | supported as a **preview, not yet verified** (see below) |
| Linux x64 and arm64 | supported |
| Native Windows | not supported |
| WSL2 | supported, OS sandbox only, NAT networking (see below) |
| WSL1 | not supported |

macOS support is a preview, not yet verified: jobs run in Claude Code's own sandbox, which has not been proven on macOS yet.
`fx-runner doctor` repeats this on macOS. Native Windows and WSL1 are not accepted, so the runner refuses to start there (`windows_unsupported`, `wsl1_unsupported`). WSL2 starts only when every check and live probe below passes, and is refused by name (`wsl2_unsupported`) until then. `install.sh` refuses native Windows and WSL1, and installs on WSL2 when systemd is PID 1 (otherwise it says how to turn systemd on). On native Windows the installer prints: "fx-runner does not support native Windows. Install it inside WSL2, or on Linux or macOS."

WSL1 cannot run the sandbox. The runner prints: "fx-runner does not support WSL1. Convert the distribution with: wsl --set-version <distro> 2 (WSL2 is supported and runs only when its safety checks pass). Linux and macOS are supported."

WSL2 is detected by its kernel (`/proc/sys/kernel/osrelease` naming `microsoft-standard`) or by the `WSLInterop` entry in `binfmt_misc`, never by the `WSL_DISTRO_NAME` variable alone. It is supported on NAT networking, and jobs run in the OS sandbox only: `fx-runner doctor` prints `WSL2: VM mode not supported`. At every `run` start (before any claim) and in `fx-runner doctor`, the runner checks, and names each failure with a closed code:

- `wsl_interop_enabled`: Windows interop is on, so a job could start Windows programs.
- `wsl_drvfs_exposed`: a 9p, drvfs or virtiofs mount reaches the Windows side and is not denied to jobs.
- `wsl_mnt_path`: the state, workspace or mirrors directory is under the Windows drives' mount root (`/mnt`), as written or through a symlink.
- `wsl_append_windows_path`: the Windows `PATH` is added to the Linux one, by the setting or because the `PATH` the runner started with still holds a `/mnt` entry (the setting has not taken effect yet).

Jobs are also denied `/mnt`, every Windows mount and `/run/WSL` for reads and writes. Then the runner runs live probes, each with a control, and refuses to start if any cannot run:

- `wsl_no_windows_drive`: there is no Windows drive to test with (`/mnt/c/Users` cannot be read outside the sandbox, or `cmd.exe` is not at its real path), so a denial would prove nothing. Turn `[automount] enabled=true` on.
- `wsl_canary_readable`: a job in the sandbox could read `/mnt/c/Users`.
- `wsl_exe_launchable`: a job in the sandbox could start `cmd.exe`. The sandbox hides `/mnt`, so this probe cannot see live interop by itself: it only shows that `cmd.exe` is out of a job's reach. What covers a live interop state that differs from `wsl.conf` (no `wsl --shutdown` since the change) is the `binfmt_misc` entry check behind `wsl_interop_enabled`, which looks at the running kernel's entry (`WSLInterop` or `WSLInterop-late`) at every start and again at every job.
- `wsl_probe_unrun`: a probe or its control could not run (the sandbox tool, the mount table or the home directory), or `ls` gave no usable answer (a canary read counts as denied only when `ls` itself answered "cannot access", status 2).

Mirrored networking shares loopback and the host address with Windows, and the allowed names are resolved by Claude Code's own proxy, not by the runner, so an allowed name that resolves to loopback or to the shared host address could not be refused. The gap is closed by refusal: the runner asks `wslinfo --networking-mode` (by its absolute path, `/usr/bin/wslinfo`, never through the search path; a machine that has it elsewhere gets no answer, which counts as mirrored), and unless it answers `nat` a host-sandbox (`os_sandbox`) runner does not start and `fx-runner doctor` shows a failure:

- `wsl_mirrored_networking`: "This machine uses WSL mirrored networking. Switch WSL to NAT networking (the default), then try again." An answer that cannot be had (no `wslinfo`, an error, any other word) counts as mirrored. NAT stays allowed, and a runner set to `microvm` is not refused for this (the microVM has its own egress proxy). The clearance records whether the mode was NAT, and every host-sandbox job and every host-guest machine job (project setup, engine update, session) re-checks it, so a runner whose engine setting is switched from `microvm` to `os_sandbox` while it runs cannot start host-sandbox work on a mirrored machine. At start the gate judges the engine the run really uses (a `microvm` setting without a live microVM stack or KVM is an `os_sandbox` run).

The `.wslconfig` file is on the Windows side and is not read: `wslinfo` is the only source, and an answer that cannot be had counts as mirrored.

The settings doctor looks for, in `/etc/wsl.conf` (then run `wsl --shutdown` from Windows):

```
[boot]
command = "sh -c 'echo -1 > /proc/sys/fs/binfmt_misc/WSLInterop'"

[interop]
enabled=false
appendWindowsPath=false
```

The `[boot]` command is there because on current WSL `enabled=false` alone leaves the `WSLInterop` entry registered, and the runner's gate refuses a machine where that entry exists.

The cost of the interop setting: no `.exe` launches from WSL2 while the runner is installed.

The proof: `.github/workflows/wsl2-proof.yml` (started by hand, never by a push or a pull request) installs Ubuntu 24.04 under WSL2 on a free hosted `windows-2022` runner with the settings above, restarts WSL, and runs `scripts/wsl2-proof.sh` inside it as an ordinary user. The script asserts the `microsoft-standard-WSL2` kernel first, records `/dev/kvm` for information only, runs the real gate (`test/wslGate.real.test.ts` with `FX_REAL_WSL=1`: the `/mnt/c/Users` canary and the `cmd.exe` launch under the job's sandbox, each with its unsandboxed control) and the read-deny canary matrix under bubblewrap against a scripted loopback model API with a dummy key, and answers YES only when every step passed; a skipped test is a failure, except for the two matrix files that cannot apply on a Linux host (one real model turn with the operator's own login, and the macOS Keychain check), which must be skipped whole and are named in the row; and a step that could not run is "not tested". The script also writes `machine.txt` (the distribution's `wsl.conf`, its `binfmt_misc` entries and PID 1) before the gate, so a red gate row can be read against the machine's real state. The same script runs unchanged on any other WSL2 host. A run answered YES on 2026-11-20, which is what the supported label rests on; it says nothing about mirrored networking, which is refused (above). The hosted runners are Windows Server, so the run says nothing about Windows 11.

There is one install path per OS: the installer script, which arrives with the release change, installs the macOS build on
macOS and the Linux build on Linux. Claude Code itself must already be installed and signed in.

`FX_RUNNER_HOME` moves the state directory. A key over 90 days old is refused by the cloud: revoke and register again.

### Reaching a protected staging cloud

For staging or a protected preview only; production needs no bypass. A cloud behind Vercel Deployment Protection answers every
runner call with Vercel's own 401 "Protected deployment". Put the project's "Protection Bypass for Automation" secret in a file and
name the file in `FX_RUNNER_PROTECTION_BYPASS_FILE`:

    mkdir -p -m 700 ~/.fx-runner && install -m 600 /dev/null ~/.fx-runner/bypass && printf '%s\n' '<the secret>' > ~/.fx-runner/bypass
    FX_RUNNER_PROTECTION_BYPASS_FILE=~/.fx-runner/bypass fx-runner run

- **Where the file must live.** Under your home directory; the state directory (`~/.fx-runner/`) is the place we recommend. A job's
  agent runs as your user, so file mode and owner do not hide the file from it. What does is the job sandbox, which denies reads of
  the home directory and of the state directory. So the file's real path (every link followed) must be inside your home directory
  and not inside a directory the sandbox re-allows for reads: the cache directory's `workspaces`, `tmp` and `mirrors`
  (`~/.cache/fx-runner/` on Linux, `~/Library/Caches/fx-runner/` on macOS, or under `XDG_CACHE_HOME` when that is set). A file
  anywhere else, for example in a system temp directory or a service directory outside home, is refused with `bypass_file_location`.
- The file must be a plain file (not a link), owned by you, mode 0600 or stricter, holding one value of printable characters
  without spaces. Anything else stops `register`, `revoke` and `run` before a request, with a closed code
  (`bypass_file_unreadable`, `bypass_file_not_regular`, `bypass_file_not_owned`, `bypass_file_mode`, `bypass_file_invalid`, and `bypass_file_location` for the rule above).
- The value is sent as the `x-vercel-protection-bypass` header on every runner call to the registered cloud address (same scheme,
  host and port), and nowhere else: not to GitHub, not to the git proxy, not to any other host. A redirect from the cloud is
  not followed. It is never printed, logged, put in an argument list or written into `registration.json`.
- `fx-runner doctor` prints `Protection bypass: set (file ok)` or `not set`, never the value. If the cloud answers with Vercel's
  protected-deployment 401, doctor says so and names the variable.
- `fx-runner service install` carries the variable into the systemd or launchd unit the same way it carries `FX_RUNNER_HOME`: the
  unit holds the path of the file, never the secret. The path must be absolute and plain (letters, digits and `_ . / @ + = -`), and
  install does not open the file. Run `service install` again after you change the variable; with it unset, the rewritten unit
  has no such line.
- Vercel's protection answer is recognised by a 401 whose JSON body says `protection.vercel_auth_enabled` is true or whose
  `error.message` is "Protected deployment". The cloud's own refusals (for example `runner_revoked`) are never taken for it.

## Install

Each release has `install.sh` with the SHA-256 of every executable written into it, the four executables, `release-manifest.json`,
`SHA256SUMS` and a Homebrew formula (`fx-runner.rb`). `sh install.sh` downloads the executable for your machine over HTTPS from
the release page, checks it against the hash in the script, installs it under `~/.fx-runner` (or `FX_RUNNER_HOME` if you set it) and runs `doctor --sandbox-only`.
Later updates are verified through the signed update metadata, not by the script. The formula is rendered from the same manifest
(`packaging/homebrew/fx-runner.rb.tmpl`); putting it in a tap is the owner's step.

The program is a Node single-executable, so it honours `NODE_OPTIONS` and `NODE_PATH` like any Node program. `install.sh` clears both
for the binary it has just downloaded and not yet verified; set them yourself only on purpose.

### Releasing

`.github/workflows/runner-release.yml` (started by hand, hosted runners only) builds each platform twice into fresh directories and
fails on any difference, runs the built program, requires `test/release/seaReal.test.ts` to have run on Linux x64, uploads a draft
release, and signs in the `release` environment (the owner approves each release). `.github/workflows/tuf-timestamp.yml` re-signs the
timestamp weekly. With no secrets set, signing fails with "release signing not configured" and the release stays a draft. The
logic is in `scripts/release-*.{mjs,sh}`; the keys are in `docs/release-keys.md`.

## Updates (the TUF client)

`src/update/tuf.ts` is the client that checks a release before anything installs it. It uses `tuf-js` (exact version in the
lockfile) and writes no cryptography of its own. It verifies root rotation, the signature threshold of every role, expiry,
that no metadata version goes back, the snapshot's hashes, and each release file's length and SHA-256. Any failure is a
refusal that names its class, never an exception, and a failed download leaves no file. It stages nothing: a verified file is
handed back in a private directory under `<state dir>/tuf/`.

- The first root, the metadata location and the target location are build constants (`src/update/buildConfig.ts`). Nothing
  read at run time can replace them. No root ships yet, so a build says "updates are not configured in this build",
  `fx-runner doctor` says so on its `Updates` line, and the updater makes no network call.
- The only network code is `src/update/pinnedFetcher.ts`: `https:` only, only under the two configured locations, and a
  release redirect to another origin (GitHub's real behaviour) is followed by hand, up to 5 hops, refusing any hop that is not
  `https:` before it connects.
- Expired release metadata pauses updates ("updates paused: release metadata expired on YYYY-MM-DD"). Jobs are never
  affected.
- Tests use the real client against metadata built with the reference model classes and signed with throwaway keys, served
  from a local HTTPS server (`test/fixtures/`). No real key or root is committed.

### Applying updates (`fx-runner update`, `fx-runner config`)

`src/update/updater.ts` is the only code that installs what the TUF client verified. The layout is the one `install.sh` makes:
`<state dir>/versions/<v>/fx-runner` and a relative link `<state dir>/bin/fx-runner` to the version in use. The service unit
runs the link, so a switch takes effect at the next start.

- `update --check` shows the current and the available version. `--pin <v>` holds a version and installs it now (an explicit
  pin may go down). `--unpin`. `--rollback` returns to the one kept previous version. `config set auto-update on|off`.
- The daemon checks at most every 6 hours, only at the top of the claim loop (no job in hand), and never when automatic updates
  are off, a version is pinned, the build has no root or the install is Homebrew's. It never goes to an older version by itself.
- An update is staged in a private directory, hashed again, moved to `versions/<v>/`, asked to start (`--version`, then
  `doctor --sandbox-only`), and only then does the link change, by renaming a new link over the old one. If the program fails
  the same check through the link, the link goes back and that version is skipped from then on. Any error leaves the current
  version in use. Nothing is overwritten in place, so a running job keeps the file it started from.
- Under the service unit (`FX_RUNNER_SERVICE=1`) `run` exits with 75 after a switch so systemd or launchd starts it on the new
  version; in the foreground it prints "Updated to {v}. Restart `fx-runner run` to use it." and goes on.
- A crash between staging and switching leaves the old version in use; the next `run` removes the partial directory.
- The Playwright sidecar (`fx-runner-playwright.fxsc`, a signed target of the same release) is fetched after the binary, unpacked and
  checked in the same staging directory, and lands beside the binary in the same rename. A listed sidecar that fails a check refuses the
  update (`sidecar_refused`, or the release client's own refusal); a release that lists none installs as before. For the version in use,
  an update check lays a missing or mismatching sidecar down first (staged, then swapped in; the old folder is put back if that fails).
- A Homebrew install (or a program that does not start out of `versions/`) never self-replaces: `--check` prints
  "A newer version is available: run brew upgrade fx-runner".
- `doctor` has an `Updates` line: the version, pinned or not, automatic updates on or off, the last check, and "updates paused:
  {reason}" when they are.

### Upgrading by hand: `fx-runner drain`

There is no safe moment to restart a busy runner: it claims the next job within about a second of finishing one, so a restart
"between jobs" can kill a run that was only just handed over. To replace the program yourself (for example `brew upgrade`), run
`fx-runner drain` first. The running runner finishes the jobs it holds, claims nothing more (no orders either) and exits 0, and the
command returns when it has; then upgrade and start the runner again. Under a service unit the exit 0 leaves it stopped
(`Restart=on-failure`; launchd restarts on failure only), so start it again after the upgrade. `drain --no-wait` only asks and returns
at once. With no runner running, `drain` does nothing and says so. Ctrl-C while waiting stops the waiting, not the drain.
A plain stop (SIGTERM or Ctrl-C) while a run is held reports it as ended by the runner shutting down; a kill gives the cloud nothing to go on. The drain exists so neither happens.

## Third-party components

Claude Code is not part of this release. You install it yourself from Anthropic, under Anthropic's terms, and the runner only
checks that it is there. The executable embeds the Node runtime (an official nodejs.org release, checked against its published
SHA-256) and bundles this package's own dependencies. The licence notices for third-party code are in `THIRD-PARTY-NOTICES` at the root of the source repository; they are not among the release files, and the build strips legal comments from the bundle.

## Browsers and other sandboxed tools inside a check

The approved check runs inside the runner's own check sandbox: a read-only view of the workspace, no network, its own process table, and a seccomp filter that refuses creating new user namespaces. That sandbox is the outer security boundary. A browser started inside it must therefore not turn on its own sandbox (Chromium's sandbox needs user namespaces, so it fails with "sandboxing failed"). Launch it with its sandbox disabled, for example Playwright's `chromiumSandbox: false`, only when the marker below says you are inside the check.

The runner sets two marker variables that a tool can read to tell where it is running:

- `FX_RUNNER_CHECK=1` is set for the approved check. The runner sets it last, so nothing in the job environment can change or unset it. It only informs tools; it does not change what the sandbox allows.
- `FX_RUNNER_JOB=1` is set for the agent's own job (the model's turns), not for the check.

Do not disable a browser sandbox unconditionally. Outside a check (on your own machine or in other CI) keep the browser's sandbox on, and switch it off only when `FX_RUNNER_CHECK` is `1`.

## Boundaries

No `@anthropic-ai/*` package is a dependency or an import. `test/` checks that, that no host-side tool is defined, that
no code spreads or loops over the process environment, and that no file names the places a Claude login is stored.

## Node

The supported minimum is Node 22.22.2 (`engines.node`). The repository builds and tests on Node 24, and CI also runs
this package's tests under Node 22.

## Licence

Source-visible and proprietary, the same licence as the rest of this repository: copyright Formal Hosting LLC, all
rights reserved, with no grant beyond what GitHub's Terms of Service give for viewing and forking on github.com. The
`LICENSE` file in this directory is identical to the one at the repository root.
