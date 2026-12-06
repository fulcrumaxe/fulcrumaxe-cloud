# Onboarding journeys (J1 here; J3, J4, J5 and J-TW stack on it)

Spec: `apps/workspace/e2e/journey-onboarding-j1.spec.ts`. Shared code, the mock and the gate: `apps/workspace/e2e/helpers/onboarding-journey.ts` (the staging
origin rules are `helpers/journey.ts`'s). Config: `apps/workspace/playwright.onboarding-journeys.config.ts`, one project per journey family (`j1`). Every journey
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
- **Neither:** J1b, J2, J11 and J12 (ON-17b).
