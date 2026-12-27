# apps/workspace

`fulcrumaxe workspace`: an imported, pinned copy of a separate frontend
project's desktop-shell UI, filtered down to a single deployment profile
(cloud) and built to a static bundle this repo serves.

Sources:
- `apps/workspace/BUILD-INFO.json`
- `apps/workspace/import/IMPORT.md`
- `apps/workspace/import/allowlist.txt`
- `apps/workspace/build/build.mjs`
- `apps/workspace/build/profile.mjs`
- `apps/workspace/build/first-party.mjs`
- `apps/workspace/build/strip-comments.mjs`
- `apps/workspace/build/budget.mjs`
- `apps/workspace/e2e/boot-budget.spec.ts`
- `apps/workspace/shell/core/theme-manager.js`
- `apps/workspace/apps/README.md`
- `apps/workspace/profiles/cloud.json`
- `apps/workspace/shell/core/window-manager.js`
- `apps/workspace/apps/_lib/api.js`
- `apps/workspace/apps/runners/runners-fleet.js`
- `apps/workspace/apps/repos/repos-runners.js`
- `apps/workspace/apps/needs-you/needs-you-model.js`
- `apps/workspace/playwright.journeys.config.ts`
- `apps/workspace/shell/core/features.js`
- `apps/workspace/package.json`
- `apps/workspace/apps/custom-apps/`
- `apps/workspace/shell/core/apps-window-host.js`
- `apps/workspace/shell/core/apps-window-source.js`
- `apps/workspace/shell/core/wallpaper-gen.js`
- `apps/workspace/shell/core/desktop.js`
- `.gitignore`

## What it does

`apps/workspace/shell/` is the imported shell tree — the full frontend, not
yet filtered to any one deployment's feature set. `apps/workspace/import/IMPORT.md`
documents the import procedure: it runs against a separate `jpos` checkout
that this repo never modifies and never opens a PR against, restricted to one
designated operator role rather than every contributor; the import narrows a
`git archive` to one anchor path, then an allowlist
(`apps/workspace/import/allowlist.txt`) controls what actually gets extracted
from that archive into `apps/workspace/shell/`.

## Its pin

`apps/workspace/BUILD-INFO.json` records exactly which `jpos` commit was
imported (`jpos_sha`), the origin repo it came from (`origin_url`), who
verified that commit was really on `jpos`'s main history and when
(`ancestor_of_main_checked_by`, `imported_at`), the tar's checksum
(`tar_sha256`), and a per-file sha256 for every file the import wrote
(`files`), plus an `added` list (`core/features.js`) for a file this repo
added on top of the imported tree rather than pulling from `jpos`.

## The profile-filtered build

`apps/workspace/build/` is listed under this repo's root `.gitignore`'s
general `build/` exclusion, but `.gitignore` explicitly un-ignores it
(`!apps/workspace/build/`, `!apps/workspace/build/*.mjs`) with a comment
stating it is a source directory — `build.mjs` and `profile.mjs`, the build
tool itself — not build output, despite the directory name.

`apps/workspace/build/profile.mjs`'s `loadProfile` reads a profile JSON file
requiring `app_modules` (an array of `data-app` ids that ship),
`drop_core` (exact `src`/`href` values to drop unconditionally, independent of
`data-app`), and a `features` object. `filterIndexHtml` classifies every
`<script>`/`<link>` line of `apps/workspace/shell/index.html`: a line in
`drop_core` is dropped; a line carrying a `data-app="X"` attribute is kept only
if `X` is in `app_modules`; a line with no `data-app` but an `apps/<id>/` path
prefix is treated the same way; anything else (a core tag not in `drop_core`)
is kept.

`apps/workspace/build/build.mjs` (`pnpm --filter workspace build`, invoked as
`node build/build.mjs`) runs the import-time checks against `shell/` again,
filters `index.html` per the chosen profile (default
`apps/workspace/profiles/cloud.json`), computes every file actually reachable
from the filtered `index.html` (kept tags, their import graph, plus the
runtime-fetched `core/themes/*.json` and `fonts/**` directories), fails the
build if any kept reference resolves to a file that does not exist, copies the
reachable set into `dist/`, and re-runs the ship-time checks against `dist/`.

The import graph is read by a small tokenizer (`apps/workspace/build/module-imports.mjs`, #1603), so a literal `import("./x.js")` is followed wherever it sits in a line, and the target ships. A dynamic import whose argument is not a literal cannot be followed; the build fails on it unless its file is on the build's short allowlist of known cases, rather than guessing the target.

## The cloud profile

`apps/workspace/profiles/cloud.json` is the one profile shipped at this HEAD:
`app_modules` lists 19 apps: the imported `themes` and `heritage` (the
Cupertino+/Fluent+ adapter set, renamed Orchard/Crystal — `#172`, `#176`), and
seventeen first-party apps (below, with `custom-apps` the newest, #1643). `activation` was dropped
(`#162`, D#37 WS-L1 owner ruling: a subscription unlocks the workspace
instead of a licence-activation flow; see [`../security.md`](../security.md)'s
"Workspace subscription gate" section). `dock_order` in the same file sets the
dock's order, with `onboarding` first.
`excluded_themes` (`#163`) lists `windows-aero` and `ubuntu-gnome`, dropped
per an owner ruling against themes that too closely mimic a real OS/vendor's
branding; `default_theme` (`#172`) is `classic-crt`, read by
`apps/workspace/shell/core/theme-manager.js` at boot instead of a hardcoded
default, and a build-time check refuses to ship any theme whose id or name
matches a real OS/vendor's branding. `drop_core` lists eight files,
including `core/crdt-sync-client.js`, `core/crdt-sync.css`,
`core/storage-key-migration.js`, `vendor/xterm/xterm.css`, `editor.css`, and
`editor.js`; and every entry in `features` (`presence`, `liveEntitlements`,
`crdt`, `messages`, `updates`) is `false`. `apps/workspace/shell/core/features.js`
fetches this flag set at runtime from `apps/web`'s `/api/mode` endpoint (see
[apps/web](web.md)) rather than reading the profile file directly — the
profile is a build-time declaration of what the server is expected to answer,
not something shipped to the browser — and fails closed (every gated flag
reads `false`) if that fetch fails.

## First-party apps

`apps/workspace/apps/<id>/` holds the first-party apps, each a `manifest.json` (`id`, `entry`, `styles`) plus plain JS, TS or TSX and CSS; `apps/workspace/apps/README.md` has the rules, and `apps/workspace/build/first-party.mjs` loads them. They are not a framework: an app registers itself through the shell's `FULC` global, builds its DOM with the shared `h()` helper so server text stays text, and TS/TSX is compiled per file with no bundler. An app ships only if its id is in the profile's `app_modules`, and a literal import that is not relative, or that names a dropped module, fails the build. A directory starting with `_` (`apps/workspace/apps/_lib`) is a shared library with no manifest. At HEAD the apps are:

- `onboarding`: the six setup steps, with progress read from the server. The app also still carries a second track for the stopped engine product line (`apps/workspace/apps/onboarding/onboarding-engine.js`), which an account with the pipeline surface off is shown directly.
- `pipeline`: the board of work items by stage, with the approve, cancel, retry and verify-again controls the server offers. A closed item's card chip and its detail meta line both carry the closing time (#1004).
- `needs-you`: the list of setup requests people must act on, plus decision asks, stalled items and pull requests waiting for a merge.
- `team`: watches and operates an engine running on a customer's machine (`apps/workspace/apps/team/`). It belongs to a stopped product line, is still in the build, and is not described here.
- The desktop's wallpaper dialog (`apps/workspace/shell/core/wallpaper-gen.js`, loaded by `desktop.js` on first use, so it is not in the boot files; D#955, #1738): a person types a description (1 to 500 characters) or presses Surprise me, previews the picture, applies it, and can undo back to the previous wallpaper. It needs a session and an AI Gateway key in the Model Key app; without one it says so. Generated pictures live in a private per-account library of 10 that the person can also delete from, with a confirm step inside the row (Delete first asks "Delete for good?" with Delete for good and Keep, and sends nothing until Delete for good is pressed); which one is active is kept per browser, next to the built-in wallpapers, with the one before it kept for undo. A picture that has gone from the library falls back to the previous wallpaper. Every sentence shown is picked from a closed set by the server's error code, including which kind of gateway failure it was (busy, error, rejected, unreachable, unreadable, #1746), and the prompt only travels in the request body. A reply the gateway served but did not confirm as zero data retention is said as "The image was made but not kept", with a note that the gateway key was charged for the attempt (#1760, #1766). The server side is in `apps/web.md`.
- `runs`: the account's runs and one run's events. An account without the pipeline or hosted plans sees fewer fields across apps, decided by `surfaceOn(key)` in `apps/workspace/apps/_lib/dom.js` (anything but a clear yes is a no): Budget & billing hides the plan, the model and compute budgets and the public-figures switch, Repos hides the auto-merge rows, and a run's detail shows no assistant panel without the assistant surface (#1570).
- `memory`: the memory review queue and all memory by scope.
- `repos`: installed repositories and their auto-merge settings. The open repo's settings also hold a GitHub identity control (the fulcrumaxe app, or acting as the person; the switch to personal asks for a ticked confirmation that names the machine, and a public repo or one whose visibility GitHub does not say is refused; owners and admins only, over `/api/v1/repos/{id}/github-identity`, #1332). For a repo that is half of a private twin it shows the twin card: its state in plain words, Pause, Resume, Stop publishing and Remove everything, Check again with the counts of merged and new changes, Merge for the open publish pull request, the public repo's open issues with Bring into private repo, and the Private paths editor (owners and admins; a member reads the card without it). A twin whose publish was refused because a rule file changed shows each file's path and its git sha before and now (never the file), a link to the change on the private repo, and an owner or admin can Approve the rule change (`POST /api/v1/twins/{id}/approve-rules`, by the shas shown; if the file moved again the card is read again first). The card also says that an open publish pull request is public as soon as it is pushed, and that Stop publishing deletes an open publish branch from the public repo. With twins off the routes answer 503 and the card is empty (`apps/workspace/apps/repos/repos-runners.js`, #1297, #1323, #1325, FU-413).
- `runners`: the Machines app (same app id; D#845 MC-10a). Machines tab: each machine with its isolation tier, liveness, Claude yes or no and what it runs, and an "Add a machine" sheet; Servers tab (the person's Hetzner servers, and from #1507 an "SSH keys" section: add a pasted public key, or generate an Ed25519 pair in the browser with WebCrypto and download the private key once, `apps/workspace/apps/runners/runners-sshkeys.js`, loaded with `import()` only when that view is used); Fleet tab: the runner fleet page and the "Add a runner" sheet. A server whose runner last reported a working GitHub sign-in shows "Signed in to GitHub as <login>" (`gh_signed_in_login` on the server read, #1741), and the Claude sign-in code box is a password-type field with spell-check and password-manager prompts off, so a pasted code is not shown or offered for saving (#1739). `GET /api/machines` and `POST /api/runners/repos/:id/move` serve it. One project per machine, on every isolation tier (#1602): a machine that already runs a project is greyed in the project step's machine list and a place or move onto it is refused `machine_single_project` ("One project per machine: that machine is already running a project"), and the line names the project it runs; the isolation label reads just "Standard isolation". A machine that runs one project has "Use this machine for another project" for owners and admins: pick another installed repository and the old project stops there with its plan and queued work kept (`POST /api/runners/repos/:id/switch`, `apps/workspace/apps/runners/runners-fleet.js`, FU-427). A server that is still starting offers "Cancel and delete", and the delete box accepts the server's name in any case. While a server is being set up its card names the step its boot script last reported ("Preparing the server", "Installing Claude", "Installing the runner", "Registering", "Finishing setup"); after 20 minutes without a report it says "Setup stalled", and if a step failed it says "Setup failed while ..." and offers only "Cancel and delete". Only a stage name the page knows is read; nothing the server wrote is shown. Creating a server needs one of the person's SSH keys (the dialog picks the newest first, or offers to generate one in place), each server card shows its key and IPv4 address, and a stopped server that was made without one of the person's keys says it cannot be started again and offers only Delete. The "Your server is being created" notice ends as soon as a read of the list shows a server that was not in it when the create was accepted. The Fleet list drops the three virtualization hints (`kvm_absent`, `kvm_no_vt`, `kvm_no_access`) for a server the cloud rents, since the provider cannot offer them (`packages/runner-cloud/src/fleetList.ts`, #1545). A machine approved at the link page without a typed name takes the hostname it reported (when it is a plain host name), and one that still has no name reads "Unnamed machine (<first 8 characters of its id>)" so two of them can be told apart (`packages/runner-cloud/src/deviceFlow.ts`, `packages/runner-cloud/src/placement.ts`). A GitHub sign-in that failed is shown as the newest outcome only while its request could still be the live one: once it has expired and this page did not watch it, a later sign-in made at the machine's own terminal is not hidden behind it (`readGhLogin` in `apps/workspace/apps/runners/runners-fleet.js`, #1687).
- `roles`: per-repository role modes, models and expected spend.
- `site-review`: a site version's review report, with attest and approve for owners and admins.
- `model-key`: the account's model connection.
- `vercel`: the Vercel connection screen.
- `budget-billing`: the plan, the three monthly budgets and billing standing.
- `account`: "Download my data" (the account export) and "Disconnect everything" (removes the stored model, Vercel and Hetzner keys after a typed confirmation and lists the GitHub installations with links to uninstall them on GitHub), and "Delete this account" (an owner types the confirmation text; a 14-day window starts, shown to every member as a banner with "Cancel deletion"; once the window ends the daily account purge job deletes the account's data, see [the data model](../data-model.md)). The export also carries the account's apps, their versions (manifest and file list, never a secret value) and installs (#1596).
- Installed apps run in a sandboxed iframe, and the shell's apps bridge (`apps/workspace/shell/core/apps-bridge.js`, FA-05b) is the only `message` listener on the shell window. Each iframe gets one private `MessageChannel`, and the shell turns its calls into `POST /api/v1/app-installs/{id}/calls` with its own cookies; the install and the bundle hash come from the record the shell made the window with, never from a message, and the app only ever sees the closed answer. Each window is capped at 120 calls a minute. A preview window gets a bridge that answers from bundled fixtures and cannot reach the server (#1590).
- `custom-apps`: the Apps window (`apps/workspace/apps/custom-apps/`, listed in `app_modules` and `dock_order` of `apps/workspace/profiles/cloud.json`): one card per custom app, what each is allowed to do, and where the owner installs, approves an update, revokes a permission, uninstalls and deletes; every consent screen is drawn here in a shell window, never inside an app's window. Opening an app loads `apps/workspace/shell/core/apps-window-host.js`, which draws the "Third-party app" badge and the app's name outside the iframe, and `apps/workspace/shell/core/apps-window-source.js`, both listed in `apps/workspace/BUILD-INFO.json` (#1643). A copy of a window made for a hover preview or an Alt+Tab thumbnail never copies an app's frame: `apps/workspace/shell/core/window-manager.js` swaps it for the badge and the name. `apps/workspace/package.json` now depends on `@fx/app-manifest`.
- `developer`: API tokens, webhooks and the API reference.

Two shell and shared-helper behaviors worth knowing: a press anywhere inside a window raises it (`pointerdown` in the capture phase of `apps/workspace/shell/core/window-manager.js`, so an app that stops the event still raises its window), and a dock tap on a focused window that something covers brings it forward instead of minimizing it. Billing redirects (the plan checkout and the billing portal) are followed only when the link is https on `checkout.stripe.com` or `billing.stripe.com`, or on the app's own origin for a success path (`isBillingRedirect` in `apps/workspace/apps/_lib/api.js`); a lookalike host, another scheme, or a link with credentials or a port is refused.

The build also strips comments from the shipped JS and CSS (`apps/workspace/build/strip-comments.mjs`, #118); source files on disk keep theirs, and `node build/build.mjs --keep-comments` turns it off. `apps/workspace/build/budget.mjs` holds the boot budget (a cap on static requests, 140 since #1643, and on total brotli bytes at boot, 488 KB since 11-30) that a unit test and a Playwright spec both import. The static-request cap counts anything the shell fetches by itself at boot as well as the files the build can see (`apps/workspace/build/budget.mjs`), and the cold-start request count test in `apps/workspace/e2e/boot-budget.spec.ts` counts it live in `pnpm --filter workspace e2e` (the rest of that file is opt-in and skipped unless `BOOT_BUDGET_BASE_URL` is set) (#955). To stay under it, the build embeds the profile's default theme JSON into the shipped `apps/workspace/shell/core/theme-manager.js` (`substituteDefaultThemeData` in `apps/workspace/build/profile.mjs`, called from `apps/workspace/build/build.mjs`), and that file now fetches only the theme in use, not all of them, at boot. The one request added since is `apps/workspace/apps/onboarding/onboarding-engine.js` (#1152), the Onboarding app's engine track, which `onboarding-app.js` loads with `import()` only when that track is on screen and which, since #1524, ships as a lazy file that counts toward neither cap. The next one is `apps/workspace/apps/runners/runners-sshkeys.js` (#1507), the SSH keys view, loaded the same way. The product name the shell shows comes from `/api/branding` (a different name while any product surface is off), with one default in `script.js` and the neutral word "fulcrumaxe" as the menubar fallback; the shell files no longer hard-code "fulcrumaxe cloud" (#1474). Which apps an account sees follows the `surfaces` map and the `app.<id>` denials from `/api/entitlements/me` (#1494), and the plan list is empty while the hosted plans surface is off. Each answer from `/api/entitlements/me` fully replaces the one before it (`_applyAnswer` in `apps/workspace/shell/core/entitlements.js`): a denial or default the new answer no longer carries, after an upgrade or an account switch, does not linger, and the listeners are told once per answer. An answer with no usable `surfaces` map, a 5xx or other error answer, or a network error or non-JSON body reads the surfaces as unknown (nothing but the engine shown) rather than keeping the earlier answer; a 401 is a sign-out and is left to the sign-in handling (#1536, #1539). Live patches over the socket stay incremental.

The build splits what it ships into boot files and lazy files (`apps/workspace/build/build.mjs`, #1524). It walks the import graph and marks each edge static or dynamic: a first-party app's string-literal `import()` is told apart from an `import ... from` by the TypeScript syntax tree (`dynamicOnly` in `apps/workspace/build/first-party.mjs`), and a shell file's line is dynamic when it has an `import("...")` and no `from`. The boot set is what the seeds reach through static edges only. A module reached only through `import()` is still shipped and hashed, but it counts toward neither the boot request cap nor the boot bytes and gets no `modulepreload` hint, so a preload cannot fetch it at boot. The build result lists the two sets as `bootFiles` and `lazyFiles`.

## Product surfaces in the shell

The shell shows only the product areas an account has. `/api/entitlements/me` returns a `surfaces` map and an `app.<id>` denial (reason `surface_off`) for each app of an off surface; `apps/workspace/shell/core/entitlements.js` narrows the one-way app scope with `FULCApps.restrictTo` before the desktop shows them, so the dock, desktop icons, launcher search and window opening all follow (#1494, #1512). A missing, failed or unusable answer reads as "only the engine", never "everything" (#1536, #1539). The server side is on [the apps/web page](web.md#product-surfaces).

Two more changes are merged:

- #1567: `GET /api/v1/onboarding` adds an `offered` flag to each track; a track the account is not offered is not chosen or drawn.
- #1570: inside the engine apps the hosted-only parts are not drawn when their surface is off: the Machines Fleet tab, the Repos auto-merge controls, the hosted plan and budget parts of Budget & Billing, and the assistant panel on a run. `GET /api/v1/usage` leaves out its model and compute fields for an account without hosted plans.

Two shell behaviours worth knowing:

- **The deletion banner (#1598, #1615, `shell/core/deletion-banner.js`).** While an account deletion is pending, every member sees "This account will be deleted on <date>." on every screen of the desktop, not only in the Account window; an owner or admin also gets "Cancel deletion". It is loaded lazily after the desktop is ready, reads `GET /api/v1/account` (`deletion_due_at`, `your_role`) on ready, on tab focus and when the Account window announces a change, and shows only its own sentences. A Cancel answer that arrives after the banner was cleared or replaced is dropped, so it never brings the banner back.
- **An app that registers late (#1609, `shell/core/app-registry.js`).** When an app module registers after the desktop is already up, the registry fires one `fulc:apps-changed` event per frame and the dock and the desktop icons rebuild, so the app's icon appears without a reload.

## Tests

`apps/workspace/test/profile.test.mjs` unit-tests `loadProfile` and
`filterIndexHtml`'s line classification without running a full build.
`apps/workspace/test/checks.test.mjs`, `apps/workspace/test/import.test.mjs`,
and `apps/workspace/test/tar.test.mjs` cover the import-time checks, the
importer, and its tar handling. `apps/workspace/test/features-fail-closed.test.mjs`
covers `core/features.js`'s fail-closed behavior. Most first-party apps have a unit test under `apps/workspace/test/` (for example `pipeline-*.test.mjs`, `memory-app.test.mjs`, `needs-you.test.mjs`) and a Playwright spec under `apps/workspace/e2e/`; `developer`, `model-key` and `vercel` have Playwright specs only. Run with
`pnpm --filter workspace test` (`vitest run`, config at
`apps/workspace/vitest.config.mjs`). `apps/workspace/e2e/idle-network.spec.ts`
is a Playwright spec (`apps/workspace/playwright.config.ts`), run via
`pnpm --filter workspace e2e` (`node build/build.mjs && playwright test`). The config picks free ports itself
(`apps/workspace/e2e/e2e-ports.mjs`); `E2E_PORT` and `E2E_FIRST_PARTY_PORT` pin them, and a pinned port that already has a listener is refused. A running server is reused only when `E2E_REUSE_SERVER=1` is set.

The onboarding journeys (J1, J1b, J3, J4, J5, J12, #1592, #1595, #1599, #1606) have their own config, `apps/workspace/playwright.onboarding-journeys.config.ts`, one project per journey family, and a runbook in `apps/workspace/e2e/journeys/onboarding.md`; J3 shows and clears each of the seven failure families. Two journey files drive the Team app by real clicks, with a dry run against the fixture server by default and a live mode on a deployed staging host: `apps/workspace/e2e/engine-watch-journeys.spec.ts` (watching an engine team, #1014, with its steps in `apps/workspace/e2e/journeys/engine-watch.md`) and `apps/workspace/e2e/journey-engine-operate.spec.ts` (the operate controls, #1015, run live through `apps/workspace/playwright.journeys.config.ts`). A live run refuses to start unless the origin is named twice and is a staging host and a saved sign-in file exists; the operate run's steps that nothing takes back (a halt, a stop, operate off) also need the repository's name confirmed. The saved sign-in holds a real session, so keep it outside the repository: `.gitignore` ignores `*.storage-state.json` and `storage-state*.json` as a second line of defence. The watch journeys' reload waits 200 ms after the desktop is up, so the shell's restore of the saved windows has run before the journey opens the Team app and cannot hide it (`apps/workspace/e2e/engine-watch-journeys.spec.ts`, #1039). The restore itself no longer takes a window back from a person who got there first: `open()` and `focus()` in `apps/workspace/shell/core/window-manager.js` note the window a person opens or focuses while the saved layout is still waiting (only a trusted event counts, not boot code or a script), and when the late restore has put the other saved windows back it gives focus, and on a phone the one visible slot, back to that window (`apps/workspace/e2e/shell-restore-keeps-user-window.spec.ts`, #1052). The journey's W10 step (a gap banner, then 10,000 log events never drawing more than 400 rows) counts events and not scroll steps: it takes the id of the oldest row on screen at each step and requires that it reached 0 (the first event logged), and no longer requires more than 50 steps, because a loaded host can fold several 100-line pages into one scroll (`apps/workspace/e2e/engine-watch-journeys.spec.ts`, #1281). The onboarding journeys J1 (an existing repo on a microVM machine), J4 (the link-page phishing guard, a second machine, two projects kept apart, a third placement refused, revoking the second machine) and J5 (halt, a refused resume, clear halt, Start engine on a session VM) share `apps/workspace/e2e/helpers/onboarding-journey.ts` and run from `apps/workspace/playwright.onboarding-journeys.config.ts`, one Playwright project each (`j1`, `j4`, `j5`; `apps/workspace/e2e/journey-onboarding-j1.spec.ts` and its siblings, #1592, #1595). A dry run drives the page against a mock fleet (`helpers/onboarding-fleet.ts`); a live run uses a deployed staging host. Every step writes a row to a ledger (`test-results/onboarding-ledger.jsonl`) with its mode, source and number; the steps and the live variables are in `apps/workspace/e2e/journeys/onboarding.md`.

## Known gaps

None found in this app's own scope at this HEAD.
