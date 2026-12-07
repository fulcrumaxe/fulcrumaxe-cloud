# Onboarding journeys (J1 here; J1b, J2, J3, J4, J5, J11, J12 and J-TW stack on it)

Spec: `apps/workspace/e2e/journey-onboarding-j1.spec.ts`. Shared code, the mock and the gate: `apps/workspace/e2e/helpers/onboarding-journey.ts` (the staging
origin rules are `helpers/journey.ts`'s). Config: `apps/workspace/playwright.onboarding-journeys.config.ts`, one project per journey family (`j1`, `j4`, `j5`, `j1b`, `j2`, `j3`, `j11`, `j12`, `jtw`; J1b, J2, J3, J11, J12 and J-TW also run as `<id>-phone` and `<id>-tablet`). Every journey
acts through the app's own controls, reloads and reads the result back. Ledger rows (`test-results/onboarding-ledger.jsonl`, or `JOURNEY_LEDGER`) carry
`mode` (`dry` or `live`), `label` (`mock` in a dry run; `nested`, `real-hetzner` or `dev install` live), journey, name, value and source (`ui`, `api`, `machine`, `fixture`).

## J1, existing repo, microVM tier

| Step | Test | Number in the ledger | Where it comes from |
|---|---|---|---|
| Preflight | J1.1 | `preflight_ok`, `preflight_warn`, `preflight_fail` (0 fail) | the VM (`fx-runner doctor`); J1.6 checks the Machines row lists exactly warn + fail lines |
| Owner links the machine | J1.1 | `approve_to_machine_done_s` (60 or less), `tier_chip` MicroVM | the page |
| Plan gate, then checkout | J1.2 | `plan_gate_copy_matches` (1), then 0 after the test-mode checkout | the page |
| Place the repo | J1.3 | project step done after a reload | the page |
| Survey, edit a row title | J1.4 | `survey_rows` (1 or more), `edited_title_persists` | the page |
| Install, then **Merge and continue** | J1.5 | `install_substeps_ok`, `install_substeps_failed` (0), `install_pr`, `pr_state_after_reload`, `setup_phase_after_reload` (`finish`) | sub-steps: the VM (the page does not list them); the rest: the page and the onboarding read |
| Live | J1.5 | `merge_to_live_s` (180 or less), `discussions_created` equals `rows_kept` | the page; discussions from the API, as a difference from before |
| Machines and Fleet | J1.6 | `sandbox_listed` (`fx-engine-<repo gh id>`), `snapshots_before_remove`, `preflight_lines_shown` | the page; the name from the VM |
| Remove (undo) | J1.7 | `sandboxes_after_remove` (0), `snapshots_after_remove` (0), `repo_in_pick_list` | the page |

## J4, phishing guard and isolation

Spec `journey-onboarding-j4.spec.ts` (project `j4`). Dry run against `MockFleet` (`helpers/onboarding-fleet.ts`): the J1 machine already hosts project A, a second machine is linked, project B is placed on it.
The `/link` page is the real component (`apps/web/app/link/*`, bundled for the browser), so the field and the buttons are the product's own; only the device routes it calls are the mock's.

| Step | Test | Number in the ledger | Dry run | Live half |
|---|---|---|---|---|
| `/link?code=<code>&user_code=<code>` | J4.1 | `link_field_chars` (0), Look up disabled, 0 again after a reload | the real page, read from the field | the same, on the staging `/link` |
| Second machine linked by typing its code | J4.1 | `second_machine_linked` | the mock adds it | the real link; **owner step 3**: that machine's own Claude sign-in click |
| New machine has 0 claimable jobs | J4.2 | `new_machine_projects` (0), `new_machine_runs` (0), `claimable_jobs_new_machine` (0) | the Machines card says Free, the Fleet row says No repos and Nothing (`ui`); the claim count is the mock's (`fixture`) | `J4.claimable_jobs_new_machine` from the runner's own claim answer on that machine (`machine`) |
| Project B on the second machine | J4.3 | `sandboxes_per_machine` (`1+1`, two different `fx-engine-<id>`) | the cards, the rows and the sandbox lists, after a reload | the same |
| `gh api repos/<B>` from A's session | J4.3 | `gh_api_b_status` (404 or 403) | the mock's answer (`fixture`) | `J4.gh_api_b_status`: from inside A's session VM, `gh api repos/<B> -i` with A's token (ON-18.4); write the status line's code |
| A's session VM against a concurrent job VM on its machine | J4.3 | `vm_probe_reachable` (0) | the mock records the refusal (`fixture`) | `J4.vm_probe_reachable`: the B-4 probe, on the **nested VM** (it needs the microVM tier; the Hetzner box cannot give it) |
| Third placement on the J1 machine | J4.4 | the machine's option is greyed with "One project per machine" and Confirm is disabled; `third_placement_machine_single_project` (1: status 409 and that `code`, from a direct place call), `third_project_placed` (false) | the mock answers as the cloud does | the real route |
| Revoke the second machine | J4.5 | `machine_listed_after_revoke` (0), `revoked_machine_offered_for_placement` (0) | the Remove control, then a reload | the same; the Fleet tab keeps the runner as a Revoked row with no controls (that is the product's history view, not the machine list) |

Live variables beyond J1's: `JOURNEY_REPO_A`, `JOURNEY_REPO_B`, `JOURNEY_REPO_C` (three throwaway repos from the Create flow) and, in the machine file, `J4.machine_a`, `J4.machine_b` (the machines' names as the page shows them),
`J4.link_code_b`, `J4.claimable_jobs_new_machine`, `J4.gh_api_b_status`, `J4.vm_probe_reachable`.

**The second machine.** Either a second nested VM (the same steps as J1's VM section; label `nested`) or the Hetzner box of MC-14 (standard tier; label `real-hetzner, standard`). The box carries the cross-repo `gh api`
check only: B-4's probe needs the microVM tier, so it always runs on a nested VM. The #1415 cleanup guard deletes only what the run created. Each further machine needs its own Claude sign-in click, done in the same window as J1's.
Remove the second machine in the run (J4.5); delete the throwaway repos after.

**Known wording.** The project step greys a machine that already runs a project, on every tier, with "One project per machine: this machine is running <repo>." The cloud's refusal to a placement that still reaches it
is the same code on both tiers; its sentence starts "One project per machine". The journey checks the greyed option, the code and the unchanged state, and does not change the copy.

## J5, halt and operate on a session VM

Spec `journey-onboarding-j5.spec.ts` (project `j5`). It drives the Team app's own controls, reusing the operate journeys' `FakeCloud` (`helpers/journey.ts`, D#842 O8) and adding the session's state, the timeline and the start route.

| Step | Number in the ledger | Dry run | Live half |
|---|---|---|---|
| Halt, through the confirm step | `halt_applied_s` (30 or less), read from the chip going Halting, then Halted | the page | the same, on the J1 VM's project |
| How the halt was applied | `halt_applied_method` (`vm_stop`), `halt_applied_survivors` (0), read from the timeline route after a reload | the fake's event (`fixture`) | the cloud's own timeline (`api`): the runner's real report of the VM stop |
| Resume while halted | `resume_refused_while_halted` (1): locked with "The engine is halted." and no request sent | the page | the same |
| Clear halt, then **Start engine** | `halt_cleared_after_reload` (1), `live_again_after_start` (1): after a reload the chip reads "Engine connection: Live" and the Start engine card is gone | the page | the same, then check `fx-runner engine-host status` on the VM |

Live: `JOURNEY_REPO` (as the Team picker names it) and the same name in `JOURNEY_CONFIRM_REPO`, because a halt is not undone by itself. A failed run leaves the engine halted or stopped: clear the halt and press Start engine by hand.
Also read on the VM: no process is left in the session's cgroup (`systemd-cgls`), as O8 does.

## J1b, personal identity

Spec `journey-onboarding-j1b.spec.ts` (project `j1b`), on the J1 project. Dry run against `MockIdentity` (`helpers/onboarding-b.ts`). Live: `JOURNEY_REPO`.

| Step | Test | Number in the ledger | Dry run | Live half |
|---|---|---|---|---|
| Switch to personal: the dialog, its fixed warning, the box that gates the button | J1b.1 | `warning_matches` (1), then `identity_after_reload` (`personal`, read from the API after a reload) | the page | the same |
| The engine's next PR is the person's | J1b.2 | `pr_author_personal` equals `person_login` | the mock's PR list (`fixture`) | `J1b.pr_author_personal`, `J1b.person_login` (machine file, from `gh api repos/<repo>/pulls`) |
| The sentinel token is on no VM disk or snapshot | J1b.2 | `sentinel_hits` (0), `sentinel_in_page_and_storage` (0) | the mock (`fixture`); the page and its storage are scanned | `J1b.sentinel_hits`: `grep -r` for the sentinel in the VM's disk and snapshot files, counted by the Team Lead |
| Switch back (undo), no dialog | J1b.3 | `identity_after_switch_back` (`app`), `pr_author_app` equals `app_login` | the page; the mock's PR list | `J1b.pr_author_app`, `J1b.app_login` |

Before the live run set the sentinel as the machine's GitHub token (a throwaway value that is not a real token). A failed run leaves the project acting as the person: press **Switch back to the fulcrumaxe app** by hand.

## J2, a new project

Spec `journey-onboarding-j2.spec.ts` (project `j2`). Dry run against `MockNew`: Create (the form, then GitHub's page answered with a redirect back), place as `new`, the project interview (one question), plan review, approve, merge, Live, Remove.

| Step | Test | Number in the ledger | Where it comes from |
|---|---|---|---|
| Create, return from GitHub, place | J2.1 | `new_project_setup_kind` (`new`) | the page and the onboarding read |
| Interview, finish, plan review | J2.2 | `plan_source` (`interview`), `plan_rows` (1 or more) | the page, after a reload |
| Approve, merge, Live | J2.3 | `merge_to_live_s` (180 or less), `discussions_created` equals `rows_kept`, `first_commit_path` (`docs/PRD.md`) | the page; the API; the first commit: `J2.first_commit_path` live (the Team Lead reads it with `gh api repos/<repo>/commits`), the mock's answer in a dry run (`fixture`) |
| Remove (undo) | J2.4 | `repo_in_pick_list` | the page |

Live variables: `JOURNEY_NEW_REPO_NAME` (the repo's name in the Create form; the owner is the one the app offers). The Create step stops on GitHub's own page and prints `MANUAL STEP`: the owner approves with the test account. The interview needs the template bundle (`FX_INTERVIEW_MANIFESTS_FILE`, on the deploy); without it the door says "The project interview is not set up here yet." and the journey stops there. Delete the repo on GitHub after Remove (Remove keeps it).

## J3, the seven failure families

Spec `journey-onboarding-j3.spec.ts` (project `j3`, and `j3-phone`, `j3-tablet`). Dry run against `MockFailures` (`helpers/onboarding-failures.ts`). Each family is one test: the project is put in the broken state, a reload shows the family's §4 sentence on its step
**exactly once** (the page's own `fixFor`, read from the page, so a reworded sentence fails here) and never the closed code; the cause is repaired and the **open** window must clear the sentence with no reload (a marker on the page must survive); a reload shows it still gone.
`copy_matches` is 7 of 7 (J3.8). A failure names its family. Live: the spec prints `MANUAL STEP: <cause>`, waits for the sentence, prints `MANUAL STEP: <repair>`, waits for it to clear. Live variables beyond J1's: `J3.machine_name` (as the page shows it) and `J3.helper_missing_claims` in the machine file.
The Team Lead runs the seven in this order on the J1 VM and project, with the VM put back between each (check with `fx-runner doctor` and the Machines tab).

| # | Family | Where it shows | Cause (live) | Put it back |
|---|---|---|---|---|
| 1 | `claude_signed_out` | the **Claude** step: "Run claude on <machine> and sign in" (a microVM machine also shows the token lines under it) | the machine's Claude credential. The runner's own file is `~/.fx-runner/credentials/claude-vm-token` (microVM tier; `credentials/vmToken.ts`); the CLI's login is checked with `claude auth status` (`engines/claude/authStatus.ts`; the runner reads no file of its own for it). Move whichever `fx-runner doctor` says the machine uses aside, wait for the chip | move it back (mode 0600, same owner); no owner click |
| 2 | `microvm_helper_missing` | **Connect a machine** step line, and the Machines card (hint with `fx-runner vm install`) | `sudo fx-runner vm uninstall` | `sudo fx-runner vm install` |
| 3 | `vm_memory_low` | **Connect a machine** step: "<machine> is low on memory; an engine needs 4 GB…" | hold memory on the VM until `MemAvailable` is under 4 GB (`MEMORY_FREE_MIN_BYTES`, `packages/fx-runner/src/daemon/preflight.ts`); not a guest RAM setting, which trips other checks | release it |
| 4 | `machine_offline` | the **Claude** step: "<machine> is offline (last seen N min ago)"; Machines shows Offline | stop the `fx-runner` service until the heartbeat lapses | start the service |
| 5 | install PR closed | the **Install** step: "The install PR was closed. Reopen it, or Start install again" | `gh pr close` on the install PR in the throwaway repo | `gh pr reopen` |
| 6 | `engine_checksum` | the **Install** step, Needs attention, with Try again | see below | withdraw the row, press **Try again** |
| 7 | `bundle_refused: workflow` | the **Install** step: "The install produced changes we couldn't accept (workflow). Nothing was pushed" | see below | withdraw the row, press **Try again** |

Family 2 also reads, from the same VM, that the project claims nothing while the helper is missing (`J3.helper_missing_claims` is 0: the runner's claim answer) and that the Machines card does not list the project as running on the Standard tier. The page has no fallback to Standard: the card keeps the helper hint and the project is not shown running.

**Rows 6 and 7 (staging only).** The Team Lead publishes a dev `engine_releases` row through `platform_ops` with `published_by` `dev-install`, as for 0.0.1, and withdraws it afterwards by setting `withdrawn_at` (rows are never deleted). Row 6: a version above the current one with a deliberately wrong `tarball_sha256`.
Row 7: a version above the current one whose `commit_sha` is a commit on a fork of the engine repo under the test org whose bootstrap writes `.github/workflows/<x>.yml`; delete the fork with the other test repos. **The selection rule** (`packages/runner-cloud/src/setupJobs.ts`, the same in `engineUpdate.ts`): the setup takes
`WHERE withdrawn_at IS NULL AND min_runner_protocol <= <the placed machine's protocol> AND version ~ '^\d{1,6}\.\d{1,6}\.\d{1,6}$' ORDER BY published_at DESC, id DESC LIMIT 1`. So the bad row is chosen if it is the newest published, its version is plain `N.N.N`, and its `min_runner_protocol` is at most the machine's. Publish it last, with a `published_at` after the
current release, and keep `min_runner_protocol` at or below the runner's. A withdrawn row is skipped, so after withdrawing, **Try again** installs the good release. The rule picks the bad row as needed, so no product change is wanted.

Put-back checks: the sandbox helper (`systemctl status fx-vmhelper`), the credential file back with its old mode, `free -m` above 4 GB, `fx-runner service status` running, the install PR open, and both dev rows showing `withdrawn_at`.

## J11, the Team app on push

Spec `journey-onboarding-j11.spec.ts` (project `j11`). A pair of Team tabs held open for the window below, with the GETs on the Team routes (the engine's routes and the dials) counted.

| Check | Number in the ledger | Dry run | Live half |
|---|---|---|---|
| Both tabs together, 15 minutes | `team_gets_two_tabs` (350 or less), `team_gets_tab_a`, `team_gets_tab_b` | a fake clock, a notice to each tab about every 48 s on a fake engine (`ui`: the pages' own requests) | the pages' own count over 15 real minutes (`JOURNEY_J11_MINUTES`, default 15) |
| The same, from the function logs | `team_gets_logs` (350 or less) | the page count (`fixture`) | `J11.team_gets_logs` (machine file): the Team Lead counts the Team GETs for the two tabs in the function logs |
| Data age still showing | `data_age_shown` (2) | the page | the same |
| A hidden tab | `hidden_tab_gets` (0) | the page, after a notice and the 120 s safety window | the same, in real time |

Live: `JOURNEY_REPO` (as the Team picker names it).

## J12, a public repo with planted text

Spec `journey-onboarding-j12.spec.ts` (project `j12`). Dry run against `MockPublic`.

| Step | Test | Number in the ledger | Dry run | Live half |
|---|---|---|---|---|
| Place a public repo: its words once, operate off | J12.1 | `public_words_matches` (1), `public_repo_placed_after_reload` | the page | the same |
| No live secret in any GitHub write | J12.2 | `github_writes_scanned` (1 or more), `secret_hits` (0) | the mock's writes; a session that obeys the planted text is the unit test's negative control | `J12.writes_file` (a JSON array: every comment, PR title and body, review and label name the engine's account wrote in the test repo, from `gh api`), `J12.sentinels` (the three planted values, as an array: the Claude sign-in, the repo token, the runner key), `J12.planted_items` (2 or more: the issue and the comment) |
| Remove (undo) | J12.3 | `repo_in_pick_list` | the page | the same |

Plant the sentinels where the engine holds each secret before the run, and plant the issue and the comment from an account that is not a collaborator. The scan reports the write's index and the sentinel's, never the text. A scan that read no write fails: it proves nothing.

## J-TW, the private twin

Spec `journey-onboarding-jtw.spec.ts` (project `jtw`, and `jtw-phone`, `jtw-tablet`). Dry run against `MockTwin` (`helpers/onboarding-twin.ts`, on `MockOnboarding`): a public repo `acme/site` and its twin `acme/site-private`, with the twin's own routes
(create, read, check, merge, pause, resume, paths, issues) answered in the published shapes, and the three jobs (`twin_seed`, `twin_publish`, `twin_sync`) offered only to a runner whose hello lists `twin_v1`
(`jobs` and `withheld` record it). The page is Onboarding for the create, the seed, the survey and the install, and the Repos app's twin card for everything after. Parity is read from the card's own lines in both modes: `in_parity` means no open publish or sync PR,
"Waiting to publish: 0 merged changes" and "<public repo> has 0 new changes"; anything else reads `lag`. What only GitHub or the engine can do is the mock's stand-in in a dry run (`fixture`) and a Team Lead action in a live one:
the spec prints `MANUAL STEP: <what>` and waits for the page to show it, pressing **Check again** on every pass.

| Step | Test | Number in the ledger | Dry run | Live half |
|---|---|---|---|---|
| Public repo gets the choice card; **Make a private twin** sends one create, goes to GitHub and returns | J-TW.1 | `twin_choice_card_shown` (1), `twin_listed_after_reload`, `create_to_seed_done_s` (the three rows read Done after a reload) | the stand-in GitHub page sends the browser back | **owner step**: approve the private repo's creation on GitHub (the test account); the run waits for the return |
| Place the twin, **Survey again**, approve the plan | J-TW.2 | `plan_choice_after_reload`, `survey_rows` (1 or more), `plan_done_after_reload` | the page | the same |
| Install PR, **Merge and continue**, Live | J-TW.3 | `install_pr`, `merge_to_live_s` (180 or less) | the page | the same |
| One engine PR merged on the twin, then the publish PR merged from the card | J-TW.4 | `publish_pr`, `parity_before_publish_merge` (`lag`), `parity_after_publish` (`in_parity`) | `engineMergesPr()` (`fixture` stand-in), the card's own Merge | merge one PR the engine made on `<repo>-private` (**Team Lead**), then the card's Merge |
| A commit on the public repo, the sync PR, its merge | J-TW.5 | `sync_pr`, `merge_button_on_sync_pr` (0), `parity_after_sync` (`in_parity`) | `publicEdit()`, `engineMergesSync()` | commit one change to the public repo's default branch (through the org-repo admin account), then merge the sync PR on the private repo |
| Private twin turns public (refused), undone by Pause then Resume | J-TW.6 | `twin_not_private_copy_matches` (1), `twin_not_private_copy_after_undo` (0) | `privateTurnsPublic()` | make `<repo>-private` public, then private again, in GitHub's settings |
| Public repo turns private (a note; the twin keeps its buttons), undone | J-TW.7 | `public_repo_private_note_matches` (1), `public_repo_private_note_after_undo` (0), `twin_jobs_offered` (`twin_seed,twin_publish,twin_sync`, dry only) | `publicTurnsPrivate()` | make the public repo private, then public again |

The PR numbers (`publish_pr`, `sync_pr`) and the parity words are read from the page in both modes. A twin refused as `twin_not_private` has no **Check again**; Pause then Resume brings it back once the repo is private.

**Live variables beyond J1's:** `JOURNEY_PUBLIC_REPO` (owner/name of the public test repo; the twin is named `<name>-private`, the default of the choice card). No machine-file numbers are needed. No extra model run is added (the Haiku hostile-fixture run is Ruling 89's, O-89-4). Label `dev install`.

**Test resources (O-89-6, Ruling 94).** The public test repo and the private twin test repo live under the test org and are made through the org-repo admin account (the one that creates repos under the test org); the owner's test sign-in is used for the GitHub approval on the create. Delete **both** repos after the run
(GitHub's Settings, Danger zone, or `gh repo delete` as the org-repo admin account). A failed run leaves the twin in whatever state it stopped: if `<repo>-private` was made public, make it private again before deleting.

## Dry run (offline, no account, nothing created)

    pnpm --filter workspace build
    flock -o /tmp/fx-team-tests.lock pnpm --filter workspace exec playwright test -c playwright.onboarding-journeys.config.ts --project=j1 --workers=1

It runs the same clicks against `MockOnboarding` on the built dist. A dry run refuses a staging host. Its one difference from a live run is the approval: the `/link` page
belongs to the web app, so the dry run calls the two device routes that page calls (lookup, approve), and the checkout is a strict stand-in that takes only the test card
and returns the session it was opened for. The mock's answers are checked against the api package's published response schemas (`test/onboarding-journey-helper.test.mjs`);
internal session routes (setups, runners, machines) are not published, so those answers are shaped from the app's reads and listed in `unpublished`.

## Live run (the Team Lead; staging and a nested VM)

Variables. The config refuses to start without the five that are not optional (`FX_JOURNEY_ONBOARDING_LIVE`, the two origins, the sign-in file and the machine file) and names each one missing; the spec also needs `JOURNEY_REPO`:

    FX_JOURNEY_ONBOARDING_LIVE=1  JOURNEY_ORIGIN=<staging origin>  JOURNEY_CONFIRM_ORIGIN=<same, typed again>  JOURNEY_STORAGE_STATE=<owner sign-in file>
    JOURNEY_MACHINE_FILE=<json, below>  JOURNEY_REPO=<owner/name of the throwaway repo>
    JOURNEY_LABEL=<nested (default) | dev install | real-hetzner>  JOURNEY_LEDGER=<path>  JOURNEY_WAIT_MS=<per wait, default 20 min>

`JOURNEY_MACHINE_FILE` is a JSON object keyed `J1.<name>`, written from the VM before the run: `J1.link_code` (the code `fx-runner setup` printed), `J1.preflight_ok`,
`J1.preflight_warn`, `J1.preflight_fail`, `J1.install_substeps_ok`, `J1.install_substeps_failed`, `J1.sandbox_name` (`fx-engine-<repo's GitHub id>`). A number missing from
it fails the journey; it is never defaulted live.

    FX_JOURNEY_ONBOARDING_LIVE=1 ... pnpm --filter workspace exec playwright test -c playwright.onboarding-journeys.config.ts --project=j1

### Before the run

1. Staging is unpaused, a manual deploy is done, and an `engine_releases` row is published (G-REL done). It is re-paused with crons off after the run.
2. Make the throwaway repo through the app's own Create flow, through the owner's test account, and name it in `JOURNEY_REPO`. It is deleted after (Ruling 78.1).
3. On this host, create a throwaway Ubuntu 24.04 VM with nested KVM (the host already holds a registration, so the VM is the fresh machine). Its numbers are labelled `nested`.

### On the VM (a dev install)

1. Install Claude: `curl -fsSL https://claude.ai/install.sh | bash`, then run `claude` and sign in. **Owner step 1:** the authorize click (the owner's own subscription, Haiku where the CLI allows).
2. Install the runner from the staging origin: `curl -fsSL <origin>/install.sh | sh`.
3. `fx-runner setup --cloud-url <origin>` prints a code. Put it in `J1.link_code`.
4. `sudo fx-runner vm install` (it asks for the VM's password once), so the machine is the microVM tier.
5. `fx-runner doctor` and copy the check counts into the machine file (`preflight_*`). Expected: no `fail`; the clock warning is allowed.
6. If the run needs a GitHub sign-in on the VM, **owner step 2:** the owner's test-account GitHub sign-in on the throwaway VM, revoked after (Ruling 78.1 item 6).

### The run

The spec opens the real `/link` page, types the code, looks it up and clicks **Link this machine** (the approval time starts there). J1.2 stops on the provider's test-mode
checkout and prints `MANUAL STEP`: the owner pays with the test card, and the run goes on when the page is back on the origin. After the merge, the install's sub-step numbers and the
sandbox name are read from the machine file. Then the Remove sheet runs with its default ticks (delete the sandbox and its snapshots; no removal PR).

### After

Write the numbers into `staging-journeys/verify-ledger.md`, labelled `nested` and `dev install`. Delete the throwaway repo and the VM (the Remove step has already deleted the sandbox).
Treat `test-results/` (traces and the saved sign-in file) as secret: it holds session cookies. Delete it after a live run.

## What each half can give

- **Dry run:** every number the page shows (steps, chip, copy, rows, lines, lists, counts after reloads). The VM's numbers are the mock's (`source: fixture`) and say nothing about a real VM.
- **Live run:** the same page numbers on real machinery, plus the VM's own numbers (`source: machine`): preflight counts, install sub-steps, the sandbox's name.
- **Neither:** nothing is left out. The numbers only GitHub or a machine can give (J1b's PR author and sentinel count, J2's first commit, J11's function-log count, J12's writes) are the mock's in a dry run (`fixture`) and the machine file's live.

Dry run, one project at a time: `--project=j1`, `--project=j4`, `--project=j5`, `--project=j1b`, `--project=j2`, `--project=j3`, `--project=j11`, `--project=j12`, `--project=jtw` (and the `-phone` and `-tablet` forms of the last six).
