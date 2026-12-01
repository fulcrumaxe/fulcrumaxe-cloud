# Machines journeys on real Hetzner

Spec: `apps/workspace/e2e/journey-machines-real.spec.ts`. Shared code, the offline mock and the spend guard: `apps/workspace/e2e/helpers/real-hetzner.ts`.
Real config: `apps/workspace/playwright.machines-real.config.ts`. Every journey acts through the Servers tab's buttons (real clicks), reloads and reads the
result back. Ledger rows (`test-results/machines-ledger.jsonl`, or `JOURNEY_LEDGER`) say `real` or `dry`.

## Journeys

| Journey | What it does | Real run |
|---|---|---|
| J6 | Hetzner shows `Connected (token …xxxx)` with a 4-character hint, before and after a reload; no token-shaped text on the page | runs. Remove, then reconnect, and the read-only-token step are manual or skipped (below) |
| J7 | Create dialog on the cheapest available x86 size: the standard-tier sentence once and before the price, the price line and the button equal the live quote, Create, then wait to `Ready` or `Needs a Claude sign-in` through the real boot | runs; creates server 1 |
| JP-1 | Stop on server 1: the sheet (4 lines), one POST, step counter (`step N of 7`, `powering the server off` noted), a reload during Stopping, then `Stopped. Your engine is saved.`, no id on the card, `parked` from the API | runs |
| JP-2 | Start on server 1: the sheet, a reload during Starting, running again on a new address | runs. Needs a free engine; it never adds one |
| JP-3 | A stop that fails keeps the server and offers Retry | dry run only (a real run cannot make Hetzner fail a snapshot); a skip is recorded |
| JP-4 | A reload mid-stop finds the same job and ends with one stopped server | dry run only (the cloud worker cannot be killed in a real run) |
| J9 | Delete server on the card (type the name), reload, gone from the page and the API | runs; deletes server 1 and its snapshot |
| J10 | Create server 2, the owner deletes it in the Hetzner console, the sweep runs, the card disappears. Then, if an orphan name is given, Keep it | needs the owner (below) and `FX_JOURNEY_J10=1` |

## Spend safety

- A server is registered for cleanup the moment its create answers, before anything else is asserted. `afterAll` always runs: it deletes only the servers
  registered by this run, retrying while one is mid-step, and fails the run loudly, naming what is left, if any remains. The one other thing it deletes is an
  unknown new row created inside the time window of a create whose answer was lost (never an `orphaned` row). Any other new server (a concurrent create, a row the
  sweep made) is named and left alone, and the run fails so someone looks. If the list of servers from before the run could not be read, it deletes nothing and
  says so. Servers that were there before the run are never touched.
- Each create prints `EXPECTED COST` first (the quoted hourly price plus the IPv4 share). The journeys pick the smallest x86 size the live catalog offers in the
  dialog's location.
- Expected total: server 1 lives about 1 to 2 hours (boot, stop, start, delete) and server 2 about half an hour. At a CX22 price of about EUR 0.0048 an hour with
  its IPv4 that is under EUR 0.02, plus a snapshot of a few GB for an hour or two (well under EUR 0.01). Budget EUR 0.10 for everything; a leaked server costs about
  EUR 3.50 a month, which is what the leak check is for.

## Dry run (offline, no account, nothing created)

    pnpm --filter workspace build
    flock -o /tmp/fx-team-tests.lock pnpm --filter workspace exec playwright test e2e/journey-machines-real.spec.ts --project=desktop

It runs the same clicks against `MockHz` on the built dist. A dry run refuses a staging host. JP-3 and JP-4 run only here.

## Real run (staging, owner's token already connected; the TL runs it)

The fake is not used. Variables (the config refuses to start without the first four):

    FX_JOURNEY_REAL_HETZNER=1  JOURNEY_ORIGIN=<staging origin>  JOURNEY_CONFIRM_ORIGIN=<same, typed again>  JOURNEY_STORAGE_STATE=<owner sign-in file>
    JOURNEY_WAIT_MS=<per wait, default 25 min>  JOURNEY_LEDGER=<path>
    J10 only: FX_JOURNEY_J10=1  JOURNEY_J10_DONE_FILE=<path, default test-results/j10-console-deleted>
              JOURNEY_CRON_SECRET=<the CRON_SECRET, from the environment, never typed on a command line that is logged>
              JOURNEY_ORPHAN_NAME=<name of a hand-made labelled server>

    pnpm --filter workspace exec playwright test -c playwright.machines-real.config.ts

Run the journeys 1 to 7 first (leave out J10 by not setting `FX_JOURNEY_J10`), read the ledger, then run J10 with the owner present (`-g J10` needs the earlier
servers deleted, which J9 does).

## Manual steps for the owner

1. **J6, remove then reconnect, and the read-only token.** Not run. The page offers Connect only when no token is connected, so trying a Read only token means
   removing the working one and pasting tokens back. If wanted: Remove, connect a Read only token (expect "This token is Read only. Nothing was saved..."),
   then connect the Read & Write token again, and check `Connected (token …xxxx)`.
2. **J10, delete a server in the Hetzner console.** The journey creates server 2 and prints `MANUAL STEP: delete the server named fx-... in the Hetzner console now`.
   The owner deletes it in the Hetzner Cloud Console (the project of the connected token), then the TL runs `touch <JOURNEY_J10_DONE_FILE>`.
3. **J10, the orphan (optional).** Before the run, make one server by hand in the same project and give it the label the cloud puts on its own servers (copy the
   label keys and values from a server the cloud made). Pass its name as `JOURNEY_ORPHAN_NAME`. The journey presses Keep it and never Delete it in Hetzner; the
   owner deletes that server by hand afterwards.

## Triggering the sweep (J10)

The orphan sweep is the `machine_server_sweep` job of the reconcile cron, due every 6 hours. Two ways, both for staging only:

- With `JOURNEY_CRON_SECRET` set, the journey calls `GET <origin>/api/cron/reconcile` with `Authorization: Bearer <secret>` itself. The tick runs only jobs that are
  due, so first make the job due: `UPDATE reconcile_jobs SET next_due_at = now() WHERE name = 'machine_server_sweep'` on the staging platform database.
- Without it, the journey prints `MANUAL STEP: run the sweep` and keeps reading the card, so the TL (or the next scheduled tick, within 6 hours at most) can
  trigger it. The journey waits up to `JOURNEY_WAIT_MS`.

## Secrets in the results

`test-results/` (traces, and the saved sign-in file) holds session cookies. Treat it as secret and delete it after a real run.

## If the run is killed

The cleanup in `afterAll` does not run if the process is killed. List `GET /api/v1/machine-servers` as the owner and delete any server made today by the Servers tab
(Delete server), or in the Hetzner console. Check the project for a leftover snapshot too.
