// D#845 ON-6: the engine track of the Onboarding app. The seven steps and their states come from the server (GET /api/v1/onboarding, tracks[1]);
// this file only words them. Nothing here computes or stores progress.
//
// Two halves. The first has no DOM and is unit-tested: describeStep() turns one step plus a view-model into its fixed copy, its commands and the apps
// it hands off to. The view-model's detail fields are all optional (a later row fills each one; the PR lists which): with a field absent the step
// shows only its generic state, never a guess. The second half draws what describeStep() returns, with h() only, so no server text is read as markup.
//
// Commands are fixed templates filled with the page's own origin. A Copy button copies exactly the text drawn beside it.
// onboarding-app.js loads this file with import() when the engine track is on screen, so it is not a boot request (the boot budget is full).
import { h, timeNode, usd, confirmAction, ADOPT_COPY, TWIN_COST, TWIN_CREATE_LABELS, TWIN_CREATE_STATE_WORDS, adoptWords, defaultTwinMachine, readTwin, readTwinCreate, twinCanAdopt, twinChoice, twinCreateFailureWords, twinCreateRows, twinCreateTarget, twinDetail, twinRecordWords, twinRefusal, twinRepoExistsWords } from "../_lib/dom.js";
import { api, retryWords } from "../_lib/api.js";
import { MAX_MARKDOWN_BYTES, renderMarkdown } from "../_lib/markdown.js";

export const LABELS = {
  machine: "Connect a machine", claude: "Sign in to Claude on the machine", github_app: "Install the GitHub App (write)", project: "Choose a project",
  plan: "Approve the plan", install: "Install the engine", live: "Go live",
};
// B-6-VMTOKEN: the words for a machine in virtual machine mode with no Claude token. The Machines app says the same (runners-fleet.js); a test pins that they match.
export const VM_TOKEN_COMMAND = "fx-runner credentials set-vm-token";
export const VM_TOKEN_LINE = "Virtual machine mode needs a Claude token on this machine. On that machine run " + VM_TOKEN_COMMAND + ".";
export const VM_TOKEN_STAYS = "The token stays on that machine and is never sent to us.";
/** The claude step reads differently for a machine in virtual machine mode: it gets a token, not a sign-in. The machine step carries the tier. */
const vmMode = (steps) => (steps.find((s) => s.step === "machine") || {}).tier === "microvm";
export const VM_CLAUDE_LABEL = "Give the machine a Claude token";
const labelOf = (steps, key) => (key === "claude" && vmMode(steps) ? VM_CLAUDE_LABEL : LABELS[key]);
export const STATE_WORDS = { done: "Done", active: "Up next", pending: "Waiting", failed: "Needs attention" };
export const TIME_TO_LIVE = "usually 15–30 minutes"; // until J1 measures it
export const NO_KVM = "This machine has no KVM, so jobs run in the OS sandbox. That's fine for one project.";
export const OPERATE_OFF = "The engine runs only while operate is on. Operate lets the cloud send commands to the engine, and your dials decide what it may do by itself.";
export const ASK_OWNER = "Ask an owner or admin to turn on operate";
export const ASK_PICK = "Ask an owner or admin to pick the project";
const ASK_RETRY = "Ask an owner or admin to try again";
export const FINISH_STILL = "Still finishing. If it cannot finish, this step will say why.";
const FINISHING ="Finishing: creating your project's Discussions and team log";
const FINISH_OUT = "Or remove the project in Repos.";
const ENGINE_MEMORY_GB = 4; // the runner's own floor (its preflight line says "an engine needs 4 GB")
// The closed words a failure can carry beside its code: the four a refused bundle names (the Spec's §4 `bundle_refused` row) and the install codes' own (the server's `INSTALL_FAILURE_REASONS`). Any other word is left out.
const FAILURE_REASON = /^(?:size|symlink|path|workflow|apparmor_userns_restricted|apparmor_bwrap_profile|missing_venv|missing_ensurepip|engine_deps_failed|plan_path_exists|timeout|no_commit)$/;
const GENERIC_FAIL = "This step stopped. Try again.";
const CLAUDE_INSTALL = "curl -fsSL https://claude.ai/install.sh | bash";
const SUB_STEPS = {
  archive: "Archive", boot: "Boot the sandbox", populate: "Populate", provision: "Provision", bundle: "Bundle", push: "Push", open_pr: "Open the pull request",
  // D#845 ON-8a: the sub-steps a setup job reports (the protocol's SETUP_SUB_STEPS).
  engine_fetch: "Download the engine", plan_fetch: "Fetch the plan", sandbox_boot: "Boot the sandbox", workspace_in: "Copy the project in", bootstrap: "Set up the engine", preflight: "Check the machine", interview: "Record the answers",
  wiring: "Wire the project", deps: "Install dependencies", labels: "Labels", sandbox_hook: "Sandbox hook", done: "Finish coldstart", finalize: "Finish the install", bundle_out: "Bundle the changes", pr_open: "Open the pull request", gh_labels: "Create the labels",
};
const SUB_WORDS = { pending: "Pending", running: "Running", ok: "Done", failed: "Failed" };

/** The origin a command may carry: a plain http(s) origin, or "" (the commands that need it are then left out). */
const ORIGIN_RE = /^https?:\/\/(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;
export const cleanOrigin = (o) => (typeof o === "string" && ORIGIN_RE.test(o) ? o : "");

/** The commands of the open `machine` step, in order, for this origin. */
export function machineCommands(origin) {
  const o = cleanOrigin(origin);
  return [
    { label: "Install the Claude command-line app", text: CLAUDE_INSTALL },
    { label: "Sign in to Claude", text: "claude" },
    ...(o ? [{ label: "Install the runner", text: "curl -fsSL " + o + "/install.sh | sh" }, { label: "Connect this machine", text: "fx-runner setup --cloud-url " + o }] : []),
  ];
}

/** What the person needs before the first command (the price is plan data, never a literal here). */
export function prerequisites(priceUsd) {
  return [
    "A Claude subscription",
    "A GitHub account",
    "A computer running Linux, macOS or Windows with WSL2, or a Hetzner Cloud account",
    typeof priceUsd === "number" && Number.isFinite(priceUsd) ? "Price: " + usd(priceUsd) + " a month per engine" : "Price: shown when you choose a plan",
    "Time to Live: " + TIME_TO_LIVE,
  ];
}

/** A price that may be shown: a finite number above 0, else null. A zero price is not shown. */
const priceNumber = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);
/** The Engine plan's monthly price from a GET /api/plans body (`engine_plan`, beside the hosted plans), or null. */
export function enginePrice(body) {
  const p = body && body.engine_plan;
  return p ? priceNumber(p.price_usd_month) : null;
}

// §4: each closed failure code's sentence, with its command when it has one. d is the optional detail ({ repo, free_gb, need_gb, reason, sub_step }).
const gb = (n) => (Number.isFinite(n) ? n + " GB" : "");
const par = (s) => (s ? " (" + s + ")" : "");
const FIXES = {
  runner_too_old: (nm) => [nm + " runs an old runner. Update the runner:", "fx-runner update"],
  claude_missing: (nm) => ["Claude isn't installed on " + nm + ". Install it:", CLAUDE_INSTALL],
  claude_signed_out: (nm) => ["Run claude on " + nm + " and sign in", "claude"],
  claude_too_old: (nm) => ["Claude on " + nm + " is too old. Update it:", "claude update"],
  microvm_no_kvm: (nm) => ["No KVM on " + nm + ". It will use Standard isolation"],
  microvm_helper_missing: (nm) => [nm + " can run microVMs. Run fx-runner vm install on it. It asks for your password once.", "fx-runner vm install"],
  microvm_helper_not_ready: (nm) => ["The microVM helper on " + nm + " isn't ready. Restart it:", "sudo systemctl restart fx-vmhelper"],
  microvm_helper_out_of_date: (nm) => ["The microVM helper on " + nm + " is out of date. Update it:", "fx-runner vm install"],
  vm_memory_low: (nm, d) => [nm + (Number.isFinite(d.free_gb) ? " has " + gb(d.free_gb) + " free" : " is low on memory") + "; an engine needs " + (Number.isFinite(d.need_gb) ? gb(d.need_gb) : "more") + ". Stop another engine or add memory"],
  snapshot_quota: (nm) => [nm + "'s snapshot space is full. Remove an old project or raise the quota:", "fx-runner config set snapshot_quota_bytes <bytes>"],
  image_missing: (nm) => ["The sandbox image isn't on " + nm + " yet. It downloads on first use; check the network"],
  disk_low: (nm, d) => [nm + (Number.isFinite(d.free_gb) ? " has " + gb(d.free_gb) + " free" : " is low on disk") + "; a project needs 10 GB"],
  mirror_denied: (nm, d) => ["The GitHub App can't read " + (d.repo || "the repository") + ". Open Repos"],
  mirror_failed: (nm, d) => ["Couldn't fetch " + (d.repo || "the repository") + " to " + nm + " (mirror_failed). If the repository is private, sign " + nm + " in to GitHub first. Try again"],
  // 12-08 live install: the install's own stops, each with its code and, when the runner recorded one, the reason in plain words.
  vm_boot_failed: (nm, d) => [d.reason === "apparmor_userns_restricted"
    ? "The install's sandbox couldn't start on " + nm + " (vm_boot_failed: apparmor_userns_restricted). AppArmor on this server blocks the user namespaces it needs. Nothing was changed"
    : "The install's sandbox didn't start on " + nm + " (vm_boot_failed). Try again"],
  // D#587: the host's bubblewrap profile refuses the second sandbox level (the runner's `apparmor_bwrap_profile`); the sentence is the one the engine start says, with the runner's own remedy.
  vm_workspace_failed: (nm, d) => d.reason === "apparmor_bwrap_profile"
    ? ["Ubuntu's AppArmor profile for bubblewrap blocks the engine's sandbox on " + nm + " (vm_workspace_failed: apparmor_bwrap_profile). Run this on it, then try again:", "fx-runner sandbox-copy install"]
    : [GENERIC_FAIL],
  engine_release_unset: () => ["Setup isn't available right now."],
  engine_checksum: () => ["The engine download didn't match its checksum. Nothing was installed"],
  populate_failed: (nm, d) => ["Engine install stopped" + (d.sub_step ? " at " + d.sub_step : "") + ". Try again (it picks up where it stopped)"],
  provision_failed: (nm, d) => FIXES.populate_failed(nm, d),
  deps_failed: (nm) => ["The engine's Python packages couldn't be installed on " + nm + " (deps_failed). Try again"],
  bootstrap_failed: (nm, d) => [d.reason === "missing_venv" ? nm + " has no Python venv module, which the engine's setup needs (bootstrap_failed: missing_venv). Install python3-venv and python3-pip on it, then try again"
    : d.reason === "missing_ensurepip" ? nm + " has no pip for Python, which the engine's setup needs (bootstrap_failed: missing_ensurepip). Install python3-pip on it, then try again"
    : d.reason === "engine_deps_failed" ? "The engine's Python packages couldn't be installed while setting up " + nm + " (bootstrap_failed: engine_deps_failed). Check that " + nm + " can reach pypi.org, then try again"
    : d.reason === "timeout" ? "The engine's setup took too long on " + nm + " (bootstrap_failed: timeout). Try again"
    : "The engine's setup stopped on " + nm + " (bootstrap_failed). Try again"],
  finalize_failed: (nm, d) => {
    const path = layoutPaths([d.path])[0];
    return [d.reason === "plan_path_exists" ? "The install would overwrite " + (path ? path : "a file") + ", which the repo already has (finalize_failed: plan_path_exists). Move or rename it, then try again"
      : d.reason === "timeout" ? "Writing the install commit took too long on " + nm + " (finalize_failed: timeout). Try again"
      : "Writing the install commit stopped on " + nm + " (finalize_failed). Try again"];
  },
  // D#845 C-A1: the cloud's own refusals before an install starts (the answers of Approve and Retry say it with the paths; this is the line for a stored one).
  layout_collision: (nm, d) => [layoutWords(d.paths !== undefined ? d.paths : d.path !== undefined ? [d.path] : [])],
  repo_tree_unknown: () => [INSTALL_BY_ERROR.repo_tree_unknown],
  engine_fetch_failed: (nm) => ["The engine files couldn't be fetched on " + nm + ". Try again"],
  plan_fetch_failed: (nm) => FIXES.engine_fetch_failed(nm),
  job_silent: (nm) => [(nm === "your machine" ? "Your machine" : nm) + " stopped answering during the install. Try again"],
  job_expired: (nm) => FIXES.job_silent(nm),
  job_overran: (nm) => FIXES.job_silent(nm),
  push_failed: () => ["Couldn't push the install branch. Try again"],
  direct_raced: () => ["The repo changed while the install ran. Try again"],
  pr_open_failed: () => FIXES.pr_failed(),
  install_head_changed: () => ["The install branch changed on GitHub, so its pull request was closed. Try again"],
  bundle_refused: (nm, d) => ["The install produced changes we couldn't accept" + par(d.reason) + ". Nothing was pushed"],
  push_denied: (nm, d) => ["The GitHub App can't push to " + (d.repo || "the repository") + ". Check its write access in Repos"],
  pr_failed: () => ["Couldn't open the install PR. Try again"],
  // D#845 ON-17a2p: the install PR was closed unmerged (the stored code the install step's pull request state is read from).
  pr_closed: () => ["The install PR was closed. Reopen it, or Start install again"],
  seed_failed: (nm, d) => ["The first Discussions couldn't be created. Turn on Discussions in " + (d.repo || "the repository") + "'s settings, then try again"],
  // FU-392: the finish step's own codes. The first says what to check; the second says it gave up and that Retry starts it again.
  token_unavailable: (nm, d) => ["The GitHub App can't write Discussions and issues on " + (d.repo || "this repository") + ". Check the App's permissions for " + (d.repo || "this repository") + ", then Retry"],
  retries_exhausted: () => ["Finishing kept failing or took too long, so it stopped. Retry to start it again"],
  session_boot_failed: (nm, d) => ["The engine didn't start on " + nm + par(d.reason) + ". Start the engine to retry"],
  session_crash_loop: () => ["The engine stopped 6 times in an hour. It stays stopped until you start it"],
  token_refresh_failed: (nm) => ["The engine lost GitHub access on " + nm + ". It's paused until access returns"],
  survey_failed: (nm, d) => ["The survey stopped" + par(d.reason) + ". Try again, or write your own plan"],
  survey_timeout: (nm, d) => FIXES.survey_failed(nm, d),
  subscription_limit: () => ["Your Claude plan's usage limit was reached. Work resumes after it resets"],
  machine_offline: (nm, d) => [nm + " is offline" + (Number.isInteger(d.last_seen_min) ? " (last seen " + d.last_seen_min + " min ago)" : "")],
};
/** D#845 FU-484: what the live step's stored failure is (its code and time), or "" when the step is not failed. A finish pass that has run changes it or clears it. */
export const liveFailureKey = (steps) => {
  const l = (Array.isArray(steps) ? steps : []).find((x) => x && x.step === "live");
  return l && l.state === "failed" && l.failure && typeof l.failure.code === "string" ? l.failure.code + "@" + String(l.failure.at) : "";
};
/** D#845 FU-484: after "Retry finishing", whether the live step still shows the very failure it showed before the click, so the pass has not reported yet and the page reads again. */
export const finishNotReported = (steps, before) => before !== "" && liveFailureKey(steps) === before;
/** D#845 FU-485: the repository's full name from `GET /api/v1/repos/{id}`, or "" when the read did not give one. Only a plain "owner/name" string counts; it is shown as text, never as markup. */
export const repoFullName = (body) => (body && typeof body.full_name === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(body.full_name) ? body.full_name : "");
/** The distinct fixed lines of a machine's reported preflight codes, in the order the cloud sent them; nothing but a { code, fix } pair of strings counts. */
export const preflightTexts = (list) => [...new Set((Array.isArray(list) ? list : []).filter((p) => p && typeof p.code === "string" && typeof p.fix === "string" && p.fix !== "").map((p) => p.fix))];
/** The sentence and optional command for a failure code (a code with no entry reads as a generic stop). */
export function fixFor(code, nm, detail) {
  const f = Object.prototype.hasOwnProperty.call(FIXES, code) ? FIXES[code] : null;
  const [text, cmd] = f ? f(nm, detail || {}) : [GENERIC_FAIL];
  return { text, cmd: cmd || "" };
}

/**
 * The machine the engine track speaks of, from a GET /api/runners body: the most recently heard runner that is not revoked (the one the server's `machine`
 * step picks; a tie goes to the lower id). Returns { name, offline, last_seen_min }, or {} when there is none (the copy then says "your machine").
 */
export function machineContext(body, nowMs) {
  const heard = (r) => (r && typeof r.id === "string" && r.state !== "revoked" && typeof r.last_seen_at === "string" ? Date.parse(r.last_seen_at) : NaN);
  const list = (body && Array.isArray(body.runners) ? body.runners : []).filter((r) => Number.isFinite(heard(r)));
  list.sort((a, b) => heard(b) - heard(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const r = list[0];
  if (!r) return {};
  return { name: typeof r.name === "string" && r.has_name !== false ? r.name.trim() : "", offline: r.state === "offline" || r.state === "not_responding", last_seen_min: Math.max(0, Math.floor((nowMs - heard(r)) / 60000)) };
}

/** The copy of the project step's machine list for a machine that cannot take another project, or "". One engine per machine on every tier, so the isolation tier plays no part; `repo` names the project it runs when known. */
export const machineChoiceLine = (m) => (m && m.hasProject === true ? "One project per machine: this machine is running " + (typeof m.repo === "string" && m.repo.trim() !== "" ? m.repo.trim() : "a project") + "." : "");
/** "Public" or "Private" for a repo in the picker; "" when GitHub has not said. */
export const visibilityLabel = (v) => (v === "public" ? "Public" : v === "private" ? "Private" : "");

/**
 * D#845 ON-22c: what a refused plan purchase says, by the server's closed `code` first and then by status. `link` marks the two lines that point at Budget & billing; the pointer is a link only
 * while that app can be opened, otherwise the same sentence shows without it. Nothing the server wrote is shown.
 */
export const PLAN_BY_CODE = {
  already_subscribed: { text: "This account already has that plan. Change the number of engines in Budget & billing.", link: true },
  no_subscription: { text: "This account has no paying plan yet. Choose the Engine plan first.", link: false },
  engine_quantity_in_use: { text: "More engines are running than that number. Park or stop an engine first.", link: false },
  subscription_not_paying: { text: "The subscription isn't being paid right now. Settle the payment in Budget & billing, then try again.", link: true },
  payment_pending: { text: "The charge wasn't collected, so nothing changed. Update your payment method and try again.", link: false },
  plan_price_updating: { text: "This plan's price is being updated; try again shortly.", link: false },
};
export const PLAN_BY_STATUS = { 403: "Only the account owner can change the Engine plan.", 422: "That quantity isn't accepted." };
export const PLAN_FAILED = "The Engine plan couldn't be changed. Try again.";
/** Codes after which the step reads again, so it shows its current buttons (Choose plan again, or the payment line). */
export const PLAN_REREAD = ["no_subscription", "subscription_not_paying"];
export const BUDGET_APP = "budget-billing";
export const BUDGET_PHRASE = "Budget & billing";
/** `e` is anything thrown by the API call; returns { text, link, code } with text never empty. */
export function planRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (Object.hasOwn(PLAN_BY_CODE, code)) return { ...PLAN_BY_CODE[code], code };
  const status = e && typeof e.status === "number" ? e.status : 0;
  if (Object.hasOwn(PLAN_BY_STATUS, status)) return { text: PLAN_BY_STATUS[status], link: false, code };
  return { text: PLAN_FAILED, link: false, code };
}

/** FU-371: said when the per-engine price can't be read. Nothing is bought; "Budget & billing" opens as a link (planLink). */
export const ENGINE_NO_PRICE = "The price of an engine isn't shown here right now. Add an engine in Budget & billing.";
/** FU-372: said when the paid count kept changing while the person was deciding. Nothing is bought. */
export const ENGINE_CHANGED = "The engine count changed. Try again.";
/** FU-371: the confirm shown before an engine is added. The price is plan data, never a literal here. */
export const engineConfirmText = (price) => "Add one engine for " + usd(price) + " a month? The charge is prorated, so you pay part of a month now, then " + usd(price) + " every month until you lower it in Budget & billing.";
/** A failed read is "unknown" (null); an abort is rethrown. */
const softCall = (call, method, path, signal) => call(method, path, undefined, signal).catch((e) => { if (e && e.name === "AbortError") throw e; return null; });
const countNumber = (n) => (typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null);
/** One fresh read of the engine billing: { price, paid }. price is price_usd_month, else GET /api/plans engine_plan.price_usd_month; paid is the engine billing read's paid_quantity only. Either is null when unknown. */
export async function readEngineBilling({ call, signal }) {
  const now = await softCall(call, "GET", "/api/v1/billing/engine", signal);
  const paid = countNumber(now && now.paid_quantity);
  const first = priceNumber(now && now.price_usd_month);
  if (first !== null) return { price: first, paid };
  return { price: priceNumber(enginePrice(await softCall(call, "GET", "/api/plans", signal))), paid };
}
/**
 * FU-371: the one way an engine is added. Reads the price and the paid count, asks the person, reads again, and only then posts paid + 1
 * (the route sets an absolute total, so the count is never taken from an older read). If the count moved during the question, it asks again with the fresh figures.
 * Resolves to "no_price" (no price or no paid count known: nothing asked, nothing posted), "declined" (nothing posted), "changed" (the count moved on every one of the 3 asks; nothing posted) or "added". A failed post throws to the caller.
 */
export async function addEngineConfirmed({ call, signal, confirm }) {
  let seen = await readEngineBilling({ call, signal });
  for (let ask = 0; ask < 3; ask += 1) {
    if (seen.price === null || seen.paid === null) return "no_price";
    if ((await confirm(engineConfirmText(seen.price))) !== true) return "declined";
    const fresh = await readEngineBilling({ call, signal });
    if (fresh.paid === null || fresh.price === null) return "no_price";
    if (fresh.paid === seen.paid && fresh.price === seen.price) {
      await call("POST", "/api/v1/billing/engine-quantity", { quantity: fresh.paid + 1 }, signal);
      return "added";
    }
    seen = fresh;
  }
  return "changed";
}

/** A refusal's sentence with "Budget & billing" as a link that opens that app (text only, never markup). */
function budgetLinked(text, env) {
  const [pre, post] = text.split(BUDGET_PHRASE);
  return [pre, h("button", { type: "button", class: "ob-link", "data-testid": "ob-open-budget-billing", onClick: () => env.openApp(BUDGET_APP) }, BUDGET_PHRASE), post];
}

const act = (id, label, app) => ({ id, label, app });
/** An action the app runs itself (a purchase), not a hand-off to another app. */
const run = (id, label) => ({ id, label, run: true });
/** The sentence to show instead of anything that starts something new in the engine, or "" (shell/core/entitlements.js). */
const engineClosed = () => (typeof window !== "undefined" && window.FULCSurfaces?.engineClosed?.()) || "";
/**
 * D#845 ON-22: the project step's plan gate. The price is plan data (`ctx.price`, from GET /api/plans), never a literal here; without it the line says only what to do.
 * `plan_ended` shows even on a placed project (its engine is stopped); the others only while the project is still to be placed.
 */
function planGate(v, gate, ctx) {
  const price = typeof ctx.price === "number" && Number.isFinite(ctx.price) ? " (" + usd(ctx.price) + " a month per engine)" : "";
  // An engine was just added and the step has not caught up with the provider yet: say so instead of offering the purchase again.
  if (ctx.planAdded && ctx.planNote && (gate === "plan_required" || gate === "engine_quantity")) { v.lines.push(ctx.planNote); return; }
  // Nothing can be bought: say so, and offer the way to remove the project instead of waiting for a plan that cannot come.
  const closed = engineClosed();
  if (closed && (gate === "plan_required" || gate === "engine_quantity" || gate === "plan_ended")) {
    v.lines.push(gate === "plan_ended" ? "Plan ended: the engine is stopped" : gate === "engine_quantity" ? "Every engine on your plan is in use." : "This project has no Engine plan to run on.");
    v.lines.push(closed);
    v.actions.push(act("open_repos", "Open Repos", "repos"));
  } else if (gate === "plan_required") { v.lines.push("Pick the Engine plan to run the engine" + price); v.actions.push(run("choose_plan", "Choose plan")); }
  else if (gate === "engine_quantity") { v.lines.push("Every engine on your plan is in use. Add an engine to place another project."); v.actions.push(run("add_engine", "Add an engine")); }
  else if (gate === "plan_ended") { v.lines.push("Plan ended: the engine is stopped"); v.actions.push(run("renew", "Renew")); }
  else if (gate === "account_held") v.lines.push("This account is on hold, so an engine can't be placed right now");
  else if (gate === "unavailable") v.lines.push("The Engine plan isn't available right now");
  if (ctx.planNote) v.lines.push(ctx.planNote);
}

/** D#845 ON-8a: the install step's detail from a setup row ({ phase, sub_step, state }): the sub-step the running job last reported, `skipped` counting as done. Empty outside the install phase or for a name it does not know. */
export function installDetail(row) {
  if (!row || row.phase !== "install" || !Object.hasOwn(SUB_STEPS, row.sub_step)) return {};
  const state = row.state === "started" ? "running" : row.state === "skipped" ? "ok" : row.state;
  return { install: { sub_steps: [{ id: row.sub_step, state }] } };
}
/** D#845 ON-10b2: the closed reasons a failed survey records, in plain words (Ruling 88 item 10). The sentence they sit in is `FIXES.survey_failed`: "The survey stopped (<these words>)". */
const SURVEY_REASONS = {
  output_invalid: "its answer wasn't a usable plan",
  output_too_large: "its answer was too long",
  no_output: "it gave no answer",
  workspace_written: "it tried to change your files",
  run_failed: "the run failed",
  runner_lost: "your machine stopped answering",
  refused_at_admit: "your machine couldn't take it",
  cancelled: "it was cancelled",
  deadline: "it ran past 20 minutes",
};
/**
 * D#845 ON-10b2 (ON-6's fields): the plan step's detail from a setup row ({ phase, state, survey_run_id, failure_code, failure_reason }). A survey that started and has a run is "surveying" (with the run to open); one that started with
 * no run is "not_started". A failed survey (code `survey_failed` or `survey_timeout`) carries its reason in plain words for the existing failure line. Anything else, an unknown reason included, is empty.
 */
export function surveyDetail(row) {
  if (!row || row.phase !== "survey") return {};
  if (row.state === "started") return typeof row.survey_run_id === "string" && row.survey_run_id !== "" ? { plan: { stage: "surveying", run_id: row.survey_run_id } } : { plan: { stage: "not_started" } };
  if (row.state === "failed" && (row.failure_code == null || row.failure_code === "survey_failed" || row.failure_code === "survey_timeout") && typeof row.failure_reason === "string" && Object.hasOwn(SURVEY_REASONS, row.failure_reason)) return { detail: { reason: SURVEY_REASONS[row.failure_reason] } };
  return {};
}
/** D#845 ON-12: the project interview is offered for a NEW project's setup waiting at the survey with no run, and for one at the plan step whose draft read found no draft (`noDraft`, a real new project's state). A survey belongs to an existing repo. */
export const interviewOffered = (setup, noDraft) => !!setup && setup.kind === "new" && ((surveyDetail(setup).plan || {}).stage === "not_started" || (setup.phase === "plan" && noDraft === true));
export const INTERVIEW_APP = "project-interview";
/** D#845 ON-11a1: the plan step's stage from the engine track's `setup` ({ id, phase, state }): a survey that is running, or a plan waiting for review. Anything else is empty. */
const stageOf = (setup) => (setup && setup.phase === "survey" && setup.state === "started" ? { stage: "surveying" } : setup && setup.phase === "plan" ? { stage: "draft" } : {});
// D#845 ON-27a/ON-27e: the twin's words and view-model are shared with the Repos app, so they live in ../_lib/dom.js.
export { twinDetail };
/**
 * One engine step's copy. `steps` is the engine track, `i` the step, `ctx` the view-model (every field optional):
 *   name, origin, isAdmin, offline, last_seen_min, price (the Engine plan's monthly price), planNote (a refused purchase's sentence, or the "Engine added" notice), planBusy
 *   machine { linked_silent, helper_missing, kvm: "present"|"absent", preflight: [{ code, fix }], doctor_reason, doctor: [{ code, ...detail }] }
 *   project { no_eligible_machine }   plan { stage: "surveying"|"not_started"|"draft", run_id }
 *   install { sub_steps: [{ id, state }], pr: { number, state: "open"|"closed" } }   live { operate: "on"|"off", silent_min, starting, startFailed: { text, time } }
 * Returns { label, state, word, failed, lines, list, commands, actions }; an action with `app` is a hand-off to that app.
 */
export function describeStep(steps, i, ctx = {}) {
  const step = steps[i];
  const nm = ctx.name || "your machine";
  const v = { label: labelOf(steps, step.step), state: step.state, word: STATE_WORDS[step.state], failed: step.state === "failed", lines: [], list: [], commands: [], actions: [] };
  const fix = (code, d) => {
    const f = fixFor(code, nm, d);
    v.lines.push(f.text);
    if (f.cmd) v.commands.push({ label: "", text: f.cmd });
  };
  if (step.state === "failed") {
    // A closed one-word reason the runner recorded beside the code (`bundle_refused` with `size`, `symlink`, `path`) is said in the copy; anything else is left out.
    const why = typeof step.failure.reason === "string" && FAILURE_REASON.test(step.failure.reason) ? { reason: step.failure.reason } : {};
    // A repo path the failure names (a clash the install would overwrite) is shown as text only, and only in a shape layoutPaths accepts.
    const where = typeof step.failure.path === "string" ? { path: step.failure.path } : Array.isArray(step.failure.paths) ? { paths: step.failure.paths } : {};
    // D#845 bug 6: a failed survey names its reason from the setup read's closed `failure_reason` (words from SURVEY_REASONS; absent or unknown reads as "The survey stopped.").
    const surveyWhy = step.step === "plan" && ctx.setup ? surveyDetail(ctx.setup).detail || {} : {};
    fix(step.failure.code, { ...ctx.detail, ...surveyWhy, ...why, ...where });
    // FU-313: a failed install is retried in place (the cloud takes the retry only while the setup sits at the install step; a member reads the reason and is told who can retry).
    if (step.step === "install" && ctx.setup && ctx.setup.phase === "install") {
      if (ctx.isAdmin === false) v.lines.push(ASK_RETRY); else v.actions.push(run("retry_install", "Try again"));
      if (ctx.installNote) v.lines.push(ctx.installNote);
    }
    // D#845 live bug 6: a failed survey is retried in place (the same start the survey's own card uses; the cloud takes it only at the survey step). A member reads the reason and is told who can retry. A public repo's retry needs the consent again: the card's fixed copy and "Start the survey".
    if (step.step === "plan" && ctx.setup && ctx.setup.phase === "survey") {
      if (ctx.isAdmin === false) v.lines.push(ASK_RETRY);
      else if (ctx.surveyConsent) { v.lines.push(surveyConsentCopy(ctx.surveyConsent.sha7, ctx.surveyConsent.machine)); v.actions.push(run("retry_survey_consent", "Start the survey")); }
      else v.actions.push(run("retry_survey", "Try again"));
      // D#845 bug 6: the Spec's second way out. An owner or admin writes the plan by hand (the blank draft, which the cloud takes at the survey step).
      if (ctx.isAdmin !== false) v.actions.push(run("blank_survey", "Write my own plan"));
      if (ctx.surveyNote) v.lines.push(ctx.surveyNote);
    }
    // FU-390: a finish that failed is retried in place (an owner or admin; the server starts the same finish pass).
    if (step.step === "live" && ctx.setup && ctx.setup.phase === "finish") {
      if (ctx.isAdmin === false) v.lines.push(ASK_RETRY); else v.actions.push(run("retry_finish", "Retry finishing"), act("open_repos", "Open Repos", "repos"));
      if (ctx.isAdmin !== false) v.lines.push(FINISH_OUT);
      if (ctx.installNote) v.lines.push(ctx.installNote);
    }
    return v;
  }
  if (step.state === "pending") {
    const before = steps.slice(0, i).find((s) => s.state !== "done");
    if (before) v.lines.push("Finish " + labelOf(steps, before.step) + " first");
    return v;
  }
  const m = ctx.machine || {};
  switch (step.step) {
    case "machine":
      if (step.state === "done") {
        v.lines.push(nm + " connected" + (step.tier === "microvm" ? " · MicroVM isolation" : step.tier === "standard" ? " · Standard isolation" : ""));
        // D#845 ON-6b: the Standard tier follows the configured engine, not the hardware, so "no KVM" is said only when the machine's facts say KVM is absent. With KVM present
        // the machine can run microVMs and lacks the helper; a machine that has not said (no `kvm`) gets neither line, since neither would be known.
        if (step.tier === "standard" && m.kvm === "absent") v.lines.push(NO_KVM);
        else if (step.tier === "standard" && m.kvm === "present" && m.helper_missing) fix("microvm_helper_missing");
      } else if (m.doctor_reason === "microvm_helper_not_ready" || m.doctor_reason === "microvm_helper_out_of_date") fix(m.doctor_reason);
      else if (m.helper_missing) fix("microvm_helper_missing");
      else if (m.linked_silent) { v.lines.push("Not started yet. On " + nm + " run fx-runner service status"); v.commands.push({ label: "", text: "fx-runner service status" }); }
      else {
        v.commands.push(...machineCommands(ctx.origin));
        v.lines.push(cleanOrigin(ctx.origin) ? "It prints a code. Open " + ctx.origin + "/link and type the code there." : "", "Waiting for your machine…");
      }
      if (step.state !== "done") for (const c of Array.isArray(m.doctor) ? m.doctor : []) if (c && Object.hasOwn(FIXES, c.code)) fix(c.code, c);
      // D#845 ON-17a2p: a machine that is out of touch says so in the §4 words, with how long ago it was last heard.
      if (ctx.offline) fix("machine_offline", { last_seen_min: ctx.last_seen_min });
      // D#845 ON-21b: what the machine's own preflight found, each code's one fixed line (the cloud's, never retyped here), the same lines the Machines row shows. The reported `kvm_absent` line says it better than the generic
      // no-KVM sentence, so it takes that one's place; identical lines are said once.
      for (const text of preflightTexts(m.preflight)) {
        // D#845 ON-17a2p: low memory is said in the §4 words, with the machine's name (the engine needs 4 GB, as the check says). FU-601: with the machine's reported free memory the line reads "has N GB free"; without it, "is low on memory".
        if (m.preflight.some((p) => p.code === "vm_memory_low" && p.fix === text)) { fix("vm_memory_low", { need_gb: ENGINE_MEMORY_GB, ...(Number.isFinite(m.mem_free_gb) ? { free_gb: m.mem_free_gb } : {}) }); continue; }
        if (m.preflight.some((p) => p.code === "kvm_absent" && p.fix === text)) {
          const at = v.lines.indexOf(NO_KVM);
          if (at >= 0) v.lines.splice(at, 1);
        }
        v.lines.push(text);
      }
      break;
    case "claude":
      if (step.state === "done") v.lines.push(vmMode(steps) ? "A Claude token is set on " + nm : "Claude is signed in on " + nm);
      else if (ctx.offline) fix("machine_offline", { last_seen_min: ctx.last_seen_min });
      else if (vmMode(steps)) {
        // D#845 ON-17a2p: the headline is the same §4 line as everywhere; on a machine in virtual machine mode the token is what it needs, so that explanation stays under it.
        fix("claude_signed_out");
        v.lines.push(VM_TOKEN_LINE, VM_TOKEN_STAYS);
        v.commands.push({ label: "", text: VM_TOKEN_COMMAND });
      }
      else fix("claude_signed_out");
      break;
    case "github_app":
      v.lines.push(step.state === "done" ? "The GitHub App is installed with write access" : "Install the GitHub App with write access");
      if (step.state !== "done") v.actions.push(act("open_repos", "Open Repos", "repos"));
      break;
    case "project":
      if (step.plan_gate && (step.plan_gate === "plan_ended" || step.state !== "done")) {
        if (step.state === "done") v.lines.push("Your project is placed");
        planGate(v, step.plan_gate, ctx);
      } else if (step.state === "done") v.lines.push("Your project is placed");
      else if ((ctx.project || {}).no_eligible_machine) { v.lines.push("Every machine is full or offline"); v.actions.push(act("add_machine", "Add a machine", "runners")); }
      break;
    case "plan": {
      const p = ctx.plan || stageOf(ctx.setup);
      if (step.state === "done") v.lines.push("Your plan is approved");
      else if (p.stage === "surveying") { v.lines.push("Reading your code and docs…"); if (p.run_id) v.actions.push(act("open_run", "Open the run", "runs")); }
      else if (p.stage === "not_started") v.lines.push(ctx.setup && ctx.setup.kind === "new" ? "Answer a few questions and your plan is drafted from them." : "The survey didn't start. Try again, or write your own plan.");
      else if (p.stage === "draft") v.lines.push("Your plan is ready to review");
      break;
    }
    case "install": {
      const n = ctx.install || {};
      // bug 7: the person kept the engine that was already there: no pull request, and the approved plan was not written
      if (step.adopted === true) { v.lines.push(KEPT_ENGINE, PLAN_NOT_WRITTEN); break; }
      if (n.pr && Number.isInteger(n.pr.number) && n.pr.state === "open") v.lines.push("Review and merge the install PR #" + n.pr.number);
      else if (n.pr && n.pr.state === "closed") fix("pr_closed");
      else if (step.state === "active" && ctx.setup && ctx.setup.phase === "install" && ctx.setup.state === "started") v.lines.push("The install is running on " + nm + ".");
      else if (Array.isArray(n.sub_steps)) for (const s of n.sub_steps) if (s && SUB_STEPS[s.id] && SUB_WORDS[s.state]) v.list.push({ label: SUB_STEPS[s.id], word: SUB_WORDS[s.state] });
      if (step.state === "done") v.lines.push("The engine is installed");
      break;
    }
    case "live": {
      const l = ctx.live || {};
      if (step.state === "done") v.actions.push(act("open_team", "Open Team", "team"));
      else if (ctx.setup && ctx.setup.phase === "finish") {
        // FU-390: the setup is still at its finish step, so the project is not live yet, whatever an earlier engine did.
        v.lines.push(FINISHING);
        if (ctx.isAdmin !== false) v.lines.push(FINISH_OUT);
        if (ctx.isAdmin !== false) v.actions.push(run("retry_finish", "Retry finishing"), act("open_repos", "Open Repos", "repos"));
        if (ctx.installNote) v.lines.push(ctx.installNote);
        if (ctx.finishStill === true && step.state !== "failed") v.lines.push(FINISH_STILL); // FU-394: never beside the failure copy
      }
      else if (l.operate === "off") {
        v.lines.push(OPERATE_OFF);
        if (ctx.isAdmin === false) v.lines.push(ASK_OWNER); else v.actions.push(act("operate", "Turn on operate and start the engine", "team"));
      } else if (Number.isFinite(l.silent_min) && l.silent_min > 5) v.lines.push("No heartbeat from the engine on " + nm + ". Open Machines → " + nm + " → sandboxes");
      else if (l.starting) v.lines.push("Starting the engine on " + nm + "…");
      // A start that expired or failed is said whatever else the step shows: it is the newest news about the engine on this project.
      if (l.startFailed && step.state !== "done") v.lines.push(l.startFailed.text, l.startFailed.time);
      break;
    }
  }
  v.lines = v.lines.filter((x) => x !== "");
  return v;
}

/**
 * A start that did not come up, from GET /api/v1/engine/repos (the repo's `start_failed`: {code, reason, at} or null). Closed words only: the sentence is chosen here, an unknown code reads as the
 * plain sentence, and a missing time reads "no figure". Returns { text, time } or null when the repo's newest start did not fail (or the list has no such repo).
 */
export const START_FAILED_WORDS = {
  head: "The engine didn't start", time: "Time: ", noFigure: "no figure",
  why: {
    job_expired: "the machine didn't pick up the start in time", job_silent: "the machine went quiet", job_overran: "the start took too long",
    snapshot_failed: "the engine's state couldn't be restored", vm_admission_refused: "the machine had no room for a sandbox", vm_boot_failed: "the sandbox didn't start", apparmor_bwrap_profile: "Ubuntu's AppArmor profile for bubblewrap blocks the engine's sandbox on this machine; run fx-runner doctor there for the fix",
    vm_egress_unavailable: "the sandbox couldn't reach the network", vm_token_delivery_failed: "the sandbox couldn't be given access", vm_workspace_failed: "the project couldn't be copied into the sandbox",
  },
};
export function startFailedFor(body, repoId) {
  const items = body && Array.isArray(body.items) ? body.items : [];
  const repo = items.find((r) => r && typeof r === "object" && r.repo_id === repoId);
  const sf = repo ? repo.start_failed : null;
  if (!sf || typeof sf !== "object" || Array.isArray(sf)) return null;
  const word = (v) => (typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : "");
  const code = word(sf.code), reason = word(sf.reason);
  const key = Object.hasOwn(START_FAILED_WORDS.why, reason) ? reason : Object.hasOwn(START_FAILED_WORDS.why, code) ? code : "";
  const t = typeof sf.at === "string" ? Date.parse(sf.at) : NaN;
  const d = new Date(t), p = (n) => String(n).padStart(2, "0");
  return { text: START_FAILED_WORDS.head + (key ? " (" + START_FAILED_WORDS.why[key] + ")" : "") + ".", time: START_FAILED_WORDS.time + (Number.isFinite(t) ? p(d.getHours()) + ":" + p(d.getMinutes()) : START_FAILED_WORDS.noFigure) };
}

/** Copies exactly `text`. Says so in the live region, or says it could not. */
export async function copyText(text, announce) {
  try {
    await navigator.clipboard.writeText(text);
    announce("Copied");
  } catch {
    announce("Couldn't copy. Select the command and copy it yourself.");
  }
}

function commandBox(c, env) {
  return h("div", { class: "ob-cmd" },
    c.label ? h("span", { class: "ob-cmd-label" }, c.label) : null,
    h("code", { class: "ob-code", "data-testid": "ob-cmd" }, c.text),
    h("button", { type: "button", class: "ob-btn", "data-testid": "ob-copy", "aria-label": "Copy: " + c.text, onClick: () => copyText(c.text, env.announce) }, "Copy"));
}

/** A line of copy as DOM children: the machine's own name goes in <bdi> (text, never HTML), so a right-to-left name cannot reorder the sentence. */
function lineNodes(text, name) {
  if (!name || !text.includes(name)) return [text];
  return text.split(name).flatMap((part, i) => (i === 0 ? [part] : [h("bdi", null, name), part])).filter((x) => x !== "");
}

/** The engine track's section. `env`: { ctx (view-model), price, announce, canOpen(id), openApp(id) }. */
export function engineSection(steps, env) {
  const first = env.ctx.secondary === true ? -1 : steps.findIndex((s) => s.state !== "done");
  const firstOpen = steps.findIndex((s) => s.state !== "done");
  const items = steps.map((s, i) => {
    // The GitHub App (write) step is the pipeline list's too; on the pipeline path that list shows it and this one does not repeat it.
    if (env.ctx.secondary === true && s.step === "github_app") return null;
    const v = describeStep(steps, i, env.ctx);
    // One step is "Up next": the first that is not done, on the person's own path. Any other step the server calls active reads Waiting.
    if (s.state === "active" && i !== first) v.word = STATE_WORDS.pending;
    const buttons = v.actions.filter((a) => a.run || env.canOpen(a.app)).map((a) => h("button", { type: "button", class: "ob-btn ob-btn-primary", "data-testid": "ob-engine-" + a.id, disabled: a.run && env.ctx.planBusy === true, onClick: () => (a.run ? env.runAction(a.id) : env.openApp(a.app)) }, a.label));
    return h("li", { class: "ob-step ob-engine-step" + (s.state === "done" ? " ob-done" : "") + (i === first ? " ob-current" : "") + (v.failed ? " ob-failed" : ""), "data-testid": "ob-engine-" + s.step, "data-state": s.state, "aria-current": i === first ? "step" : null, tabindex: -1 },
      h("div", { class: "ob-step-head" }, h("strong", null, v.label),
        h("span", { class: "ob-state", "data-testid": "ob-engine-state" }, v.word, s.completed_at ? [" ", timeNode(s.completed_at, true)] : null)),
      v.lines.map((t) => h("p", { class: "ob-muted", "data-testid": "ob-engine-line" }, env.ctx.planLink && t === env.ctx.planNote && env.canOpen(BUDGET_APP) && t.includes(BUDGET_PHRASE) ? budgetLinked(t, env) : lineNodes(t, env.ctx.name))),
      v.list.length ? h("ul", { class: "ob-issues", "aria-label": "Install progress" }, v.list.map((x) => h("li", { "data-testid": "ob-engine-sub" }, x.label + ": " + x.word))) : null,
      v.commands.map((c) => commandBox(c, env)), buttons,
      // D#845 ON-7b: the picker lives in a host the app keeps across redraws; a member is told who can pick.
      s.step === "project" && s.state === "active" && !s.plan_gate ? (env.ctx.isAdmin === false ? h("p", { class: "ob-muted", "data-testid": "ob-engine-line" }, ASK_PICK) : env.projectHost || null) : null,
      // D#845 ON-20b: the install step's summary and merge, in a host the app keeps across redraws; it is there only while the pull request is open.
      s.step === "install" && s.state === "active" && s.pr_state === "open" && s.setup_id ? env.installHost || null : null,
      // D#845 ON-11b: the plan review lives in a host the app keeps across redraws, while the setup waits at the plan.
      s.step === "plan" && (s.state === "active" || s.state === "done") && env.ctx.setup && env.ctx.setup.phase === "plan" ? env.planHost || null : null,
      // D#845 ON-10e2b: the survey's start card, while the setup waits at the survey with no run (the app mounts it; a public repo's consent is asked there).
      s.step === "plan" && s.state !== "done" && env.ctx.setup && env.ctx.setup.phase === "survey" && env.ctx.setup.state === "started" && env.ctx.setup.survey_run_id === null && env.ctx.setup.kind !== "new" ? env.surveyHost || null : null,
      // FU-479: a public repo's install is refused for want of a private repo; the twin offer sits in the install step, in a host the app keeps across redraws.
      s.step === "install" && env.ctx.publicTwin === true ? env.publicTwinHost || null : null,
      // D#845 ON-12: a new project has no survey; its door into the project interview takes that place.
      s.step === "plan" && s.state !== "done" && interviewOffered(env.ctx.setup, env.ctx.planNoDraft) ? env.interviewHost || null : null,
      // D#845 ON-27e (FU-297): the twin's plan choice, in a host the app keeps across redraws, while the setup still waits at the survey with no run.
      s.step === "plan" && s.state !== "done" && env.ctx.setup && env.ctx.setup.phase === "survey" && env.ctx.setup.state === "started" && env.ctx.setup.survey_run_id === null && env.ctx.setup.repo_id ? env.twinHost || null : null);
  });
  return h("section", { class: "ob-track", "data-testid": "ob-track-engine", "aria-label": "Engine setup" },
    firstOpen === 0 && first === 0 ? h("div", { class: "ob-prereq", "data-testid": "ob-prereq" }, h("h3", { class: "ob-sub" }, "Before you start"),
      h("ul", { class: "ob-issues" }, prerequisites(env.price).map((t) => h("li", { "data-testid": "ob-prereq-line" }, t)))) : null,
    h("ol", { class: "ob-steps", "aria-label": "Engine setup steps" }, items.filter(Boolean)));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D#845 ON-7b: the project step's picker and confirm. The first half is pure (parsing the three reads, the machine list, the operate box, every refusal's sentence) and is unit-tested;
// the second draws it with h() only. Nothing is stored in the browser: the state lives in this closure, and what the server decides (the placement, the setup) is read again after.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
/**
 * The create-intent body for a repo made from this picker. The picker's "Create new" is the new-project flow, so the repo is made EMPTY (`auto_init: false`):
 * with no GitHub-made first commit the install runs in direct mode and the rendered `docs/PRD.md` is the first commit on the default branch. The route's own
 * default (`auto_init` true) stays for every other caller.
 */
export const createIntentBody = (ownerGhId, name, visibility) => ({ owner_gh_id: ownerGhId, name, visibility, auto_init: false });
export const PUBLIC_COPY = "Anyone can open issues on a public repo, and the engine reads them. The engine starts work only from collaborators' items.";
export const COULDNT_CHECK = "Couldn't check";
export const NO_OWNERS = "Install the GitHub app first";
export const OWNERS_UNKNOWN = "Couldn't load your GitHub accounts";
export const NO_MACHINE = "Every machine is full or offline";
export const NEW_PRESET = "Balanced (the starting setting)";
export const PUBLIC_OPERATE = "Operate isn't available for public repos yet. The engine can watch this repo, but won't act on it.";
export const pickVisibility = (v) => visibilityLabel(v) || COULDNT_CHECK;
const PRESET_NAMES = { cautious: "Cautious", balanced: "Balanced", autonomous: "Autonomous" };
export const presetName = (p) => (typeof p === "string" && Object.hasOwn(PRESET_NAMES, p) ? PRESET_NAMES[p] : "Custom");
/** The confirm's dials line: the repo's own preset (a hand-moved dial is "Custom"), or the runtime's starting setting for a repo that has no dials yet. */
export const dialsLine = (repo, isNew) => "Dials: " + (isNew ? NEW_PRESET : presetName(repo && repo.active_preset));

/** GET /api/runners/repos/picker, or null when it is not that shape. A repo's visibility is "public", "private" or "unknown". */
export function readPicker(body) {
  if (!body || !Array.isArray(body.repos)) return null;
  const repos = body.repos.filter((r) => r && typeof r.id === "string" && UUID_RE.test(r.id) && typeof r.name === "string" && r.name !== "")
    .map((r) => ({ id: r.id.toLowerCase(), name: r.name, visibility: r.visibility === "public" || r.visibility === "private" ? r.visibility : "unknown", active_preset: typeof r.active_preset === "string" ? r.active_preset : null }));
  const owners = (Array.isArray(body.owners) ? body.owners : []).filter((o) => o && Number.isSafeInteger(o.gh_id) && o.gh_id > 0 && typeof o.login === "string" && o.login !== "").map((o) => ({ gh_id: o.gh_id, login: o.login }));
  // The server's word on whether the repo the address named is new (PH-4.9-F3): the address itself never decides it.
  const nc = body.new_check;
  const newCheck = nc && typeof nc.id === "string" && UUID_RE.test(nc.id) && (nc.newness === "new" || nc.newness === "existing" || nc.newness === "unknown") ? { id: nc.id.toLowerCase(), newness: nc.newness } : null;
  return { repos, owners, ownersUnknown: body.owners_unknown === true, newCheck };
}

/** D#845 ON-28a: which machine each placed repo runs on, from GET /api/machines: a Map of repo id to { id, name }. */
export const placedWhere = (machines) => new Map((machines && Array.isArray(machines.machines) ? machines.machines : []).filter((m) => m && typeof m.id === "string" && m.running && typeof m.running.repo_id === "string")
  .map((m) => [m.running.repo_id.toLowerCase(), { id: m.id, name: typeof m.name === "string" && m.name.trim() !== "" ? m.name.trim() : "another machine" }]));

/** "Linked 2026-11-20 from 203.0.113.9". No country: nothing here looks an address up. "" when the machine has no link facts (a member's read, an older machine). */
export function linkedLine(at, ip) {
  const d = typeof at === "string" ? new Date(at) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  return "Linked " + d.toISOString().slice(0, 10) + (typeof ip === "string" && ip !== "" ? " from " + ip : "");
}

/**
 * The machines the confirm offers, from GET /api/runners (names, state, link facts) and, when it answered, GET /api/machines (isolation tier and the project a machine hosts).
 * `ok` is whether it can take this project now; otherwise `note` says why. A machine that hosts a project is greyed, never hidden.
 */
export function machineChoices(runners, machines) {
  const extra = new Map((machines && Array.isArray(machines.machines) ? machines.machines : []).filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
  return (runners && Array.isArray(runners.runners) ? runners.runners : []).filter((r) => r && typeof r.id === "string" && UUID_RE.test(r.id) && r.state !== "revoked").map((r) => {
    const m = extra.get(r.id) || {};
    const engine = r.facts && r.facts.engine;
    const tier = m.tier === "microvm" || m.tier === "standard" ? m.tier : engine === "microvm" ? "microvm" : engine === "os_sandbox" ? "standard" : null;
    const live = m.live === true || (m.live === undefined && (r.state === "online_idle" || r.state === "busy"));
    const full = machineChoiceLine({ tier, hasProject: !!m.running, repo: m.running && m.running.name });
    return { id: r.id, name: typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : "Unnamed machine (" + r.id.slice(0, 8) + ")", tier, linked: linkedLine(r.linked_at, r.linked_from_ip), ok: live && !full, note: !live ? "Offline" : full };
  });
}

/**
 * The operate box from GET /api/v1/engine/settings: `operate_others` are the enabled repos other than the chosen one. With operate already on there is nothing to consent to; with it off the box
 * says what ticking it also operates. A public repo cannot be operated yet, so its box is off. `null` settings (the read failed) show no box, and the placement leaves operate as it is.
 */
export function operateBox(settings, repoId, visibility) {
  if (!settings || typeof settings.operate_enabled !== "boolean") return null;
  const others = (Array.isArray(settings.repos) ? settings.repos : []).filter((r) => r && r.enabled === true && r.repo_id !== repoId && typeof r.repo_id === "string").map((r) => ({ id: r.repo_id, name: typeof r.full_name === "string" && r.full_name !== "" ? r.full_name : "a repo" }));
  if (settings.operate_enabled) return { on: true, others, text: "Operate is already on for this account, so the engine may act on this repo too." };
  const text = "Turn on operate for this account." + (others.length ? " This also operates " + others.length + " other " + (others.length === 1 ? "repo" : "repos") + ": " + others.map((o) => o.name).join(", ") : "");
  return { on: false, others, text, blocked: visibility === "public" ? PUBLIC_OPERATE : "" };
}

// Every refusal of the place route: by its closed code, then by status. `link` marks the one that points at the setup that already exists.
const PLACE_BY_CODE = {
  setup_exists: ["This repo is already being set up.", "setup"],
  account_not_active: ["This account isn't active, so a project can't be placed right now."],
  project_already_placed: ["This project is already placed on a machine."],
  machine_single_project: ["One project per machine, and that machine already has one. Pick another machine."],
  machine_not_eligible: ["That machine can't take a project right now. Pick another machine."],
  no_eligible_machine: [NO_MACHINE + ". Add a machine, or free one up.", "machine"],
  operate_consent_stale: ["The repos operate would also run have changed. Read the list again and confirm again."],
  operate_public_pending: [PUBLIC_OPERATE],
  placement_busy: ["The machine was busy with another change. Try again."],
  // The confirm route's 402: the plan has no free engine. The step's own gate says the same sentence and offers the same "add_engine" action.
  engine_quantity: ["Every engine on your plan is in use. Add an engine to place another project.", "engine"],
  // D#845 ON-28a: the Machines sheet shows the plan gate's own words (planGate, below) when a place or a move is refused for the plan.
  plan_required: ["Pick the Engine plan to run the engine.", "plan"],
  plan_ended: ["Plan ended: the engine is stopped.", "renew"],
};
// A 409 machine_not_eligible names why, beside its code, as a word from the server's closed list. Each has its own sentence; a word this build does not know falls back to the plain one above.
// The thresholds are the placement rule's (4 GB of free memory, 10 GB of free disk).
const NOT_ELIGIBLE_BY_REASON = {
  not_live: "That machine is offline. Start it, or pick another machine.",
  paused: "That machine is paused, so it takes no new project. Resume it in Runners, or pick another machine.",
  draining: "That machine is finishing its work and takes nothing new. Pick another machine.",
  claude_not_ready: "Claude isn't signed in on that machine yet. Sign in there, or pick another machine.",
  load_unknown: "That machine hasn't reported its free memory and disk yet. Make sure it is running, give it a minute, and try again.",
  low_memory: "That machine has less than 4 GB of free memory, which a project needs. Close something on it, or pick another machine.",
  low_disk: "That machine has less than 10 GB of free disk, which a project needs. Free some space on it, or pick another machine.",
  server_deleting: "That server is being deleted. Pick another machine.",
};
export const CHECKING_MACHINE = "Checking the machine…";
export const MOVE_NO_ENGINE = "Moving it here doesn't need another engine.";
/** An idle machine reports its load when the cloud wakes it, a few seconds after a refusal; so a refusal for an unknown load is asked again, this many times, this far apart. */
export const CHECK_TRIES = 4;
export const CHECK_WAIT_MS = 8000;
/** True for the one refusal that is waited out: the machine is fine, the cloud has only not heard its load lately. */
export const isLoadPending = (e) => !!e && e.code === "machine_not_eligible" && e.reason === "load_unknown";
const PLACE_BY_STATUS = { 400: "That request wasn't accepted. Reload the list and try again.", 403: "Only an owner or admin can place a project.", 404: "That repo wasn't found. Reload the list and pick again." };
/** `e` is anything the call threw; the text is never empty and never the server's own words. */
export function placeRefusal(e, name) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (code === "repo_visibility_unknown") return { code, text: "GitHub didn't say whether " + (name || "this repo") + " is public or private. Try again in a minute." };
  if (code === "repo_not_new") return { code, text: (name || "This repo") + " already has code, so it can't be set up as a new project. Confirm it as an existing project instead." };
  if (code === "repo_new_unknown") return { code, text: "GitHub didn't say whether " + (name || "this repo") + " is empty. Try again in a minute." };
  if (code === "machine_not_eligible" && typeof e.reason === "string" && Object.hasOwn(NOT_ELIGIBLE_BY_REASON, e.reason)) return { code, text: NOT_ELIGIBLE_BY_REASON[e.reason], reason: e.reason };
  if (code === "forge_closed") return { code, text: engineClosed() || "That isn't offered.", also: "" };
  if (Object.hasOwn(PLACE_BY_CODE, code) && engineClosed() && ["engine", "plan", "renew"].includes(PLACE_BY_CODE[code][1])) return { code, text: PLACE_BY_CODE[code][0].split(/(?<=\.) (?=Add|Pick)/)[0].replace("Pick the Engine plan to run the engine.", "This project has no Engine plan to run on.") + " " + engineClosed(), also: "" };
  if (Object.hasOwn(PLACE_BY_CODE, code)) return { code, text: PLACE_BY_CODE[code][0], also: PLACE_BY_CODE[code][1] || "", ...(code === "setup_exists" && e && typeof e.setupId === "string" ? { setupId: e.setupId } : {}) };
  const status = e && typeof e.status === "number" ? e.status : 0;
  return { code, text: Object.hasOwn(PLACE_BY_STATUS, status) ? PLACE_BY_STATUS[status] : "The project couldn't be placed. Try again." };
}
const CREATE_BY_CODE = { install_first: NO_OWNERS, account_not_active: "This account isn't active, so a repo can't be created right now.", rate_limited: "You've created a lot of repos lately. Try again later.", github_app_not_configured: "Creating a repo isn't available right now.", validation_failed: "That name isn't a valid repo name. Use letters, numbers, dots, dashes and underscores." };
export const createRefusal = (e) => (e && Object.hasOwn(CREATE_BY_CODE, e.code) ? CREATE_BY_CODE[e.code] : e && e.status === 403 ? "Only an owner or admin can create a repo." : "The repo couldn't be created. Try again.");
// The words for where GitHub's authorization sent the browser back (`?create=<outcome>`). Only `ok` carries a repo id.
export const CREATE_OUTCOMES = {
  created_not_connected: "The repo was created, but the GitHub App can't see it yet. Add it to the App's repos on GitHub, then reload.",
  name_taken: "A repo with that name already exists there. Pick another name.", visibility_not_allowed: "That owner doesn't allow that visibility. Pick the other one.",
  refused: "GitHub refused to create the repo.", github_busy: "GitHub was busy. Try again in a minute.", rate_limited: CREATE_BY_CODE.rate_limited, install_first: NO_OWNERS, failed: "The repo couldn't be created. Try again.",
};
// Why GitHub refused (`?reason=`), in words the person can act on. The names are the server's closed set; anything else leaves the plain refusal.
export const REFUSED_REASON_TEXT = {
  app_permission: "GitHub refused: the Fulcrumaxe GitHub App isn't allowed to create repos for that owner. An owner of that GitHub organization needs to approve the App's repository permissions, then try again.",
  org_policy: "GitHub refused: that owner's settings don't let you create a repo like this. Ask an owner of that organization, or pick another owner.",
  not_visible: "GitHub couldn't find that owner for your sign-in. Check that you belong to it and that the GitHub App is installed there, then try again.",
  forbidden: "GitHub refused to create the repo, and said you aren't allowed to there. Ask an owner of that GitHub account.",
};
/** The words for a create's return: the outcome's own, or for a refusal the reason's when the server named one. */
export const createReturnText = (back) => (back && back.outcome === "refused" && Object.hasOwn(REFUSED_REASON_TEXT, back.reason || "") ? REFUSED_REASON_TEXT[back.reason] : back ? CREATE_OUTCOMES[back.outcome] : "");
/** What the page's query string says about a create that just returned: { outcome, repo } or null. The repo id is used only when the picker read lists it. */
export function parseReturn(search) {
  const p = new URLSearchParams(typeof search === "string" ? search : "");
  const outcome = p.get("create");
  if (outcome === "ok") return { outcome, repo: UUID_RE.test(p.get("repo") || "") ? p.get("repo").toLowerCase() : "" };
  const reason = outcome === "refused" && Object.hasOwn(REFUSED_REASON_TEXT, p.get("reason") || "") ? { reason: p.get("reason") } : {};
  return Object.hasOwn(CREATE_OUTCOMES, outcome || "") ? { outcome, repo: "", ...reason } : null;
}

/**
 * Draws the project step's picker into `host`. `env`: { announce, openApp, canOpen(id), onPlaced(), search, clearReturn(), signal }. Stages: loading, pick, create, confirm, placed.
 * Nothing is sent until Confirm (or "Continue to GitHub"), and every stage has a way back.
 */
export function mountProjectPicker(host, env) {
  // D#845 ON-28a: the Machines app passes `env.machine` ({ id, name }): the sheet is for that one machine, so there is no machine list, `runner_id` is fixed, and a repo that runs on another machine is
  // moved here (`env.moveHere(repoId, carry)` resolves { said, code }: said is "" when it was done). The extra callbacks: openTeam(repoId), machineRefused(text). Onboarding passes none of these.
  const fixed = env.machine && typeof env.machine.id === "string" ? env.machine : null;
  const S = { stage: "loading", err: null, note: "", data: null, machines: [], where: new Map(), carry: false, moved: false, settings: null, repo: null, isNew: false, runner: fixed ? fixed.id : "", operate: false, owner: 0, name: "", vis: "private", busy: false, checking: false, loadFailed: false };
  let dead = false, offer = null, shownStage = ""; // shownStage: the stage last drawn, so a move between stages (not the first draw, not the loading flicker) can move focus
  const twinHost = h("div", { class: "ob-twin-host", "data-testid": "ob-twin-host" }); // D#845 ON-27e: the private twin's card; it keeps its own state across the picker's redraws
  const bdi = (t) => h("bdi", null, t);
  const p = (t, id) => h("p", { class: "ob-muted", "data-testid": id }, t);
  const btn = (id, label, fn, o = {}) => h("button", { type: "button", class: "ob-btn" + (o.primary ? " ob-btn-primary" : ""), "data-testid": "ob-pick-" + id, "data-focus": id, disabled: o.disabled || S.busy, onClick: fn }, label);
  const go = (stage) => { S.stage = stage; S.err = null; S.note = ""; draw(); };
  function draw(focus) {
    // A redraw of the SAME stage (a background machine refresh, the twin card) replaces every node, so a focused heading or control is remembered by a selector and given back to its new twin.
    const act = typeof document !== "undefined" ? document.activeElement : null;
    let held = "";
    if (act && act !== document.body && typeof host.contains === "function" && host.contains(act) && typeof act.getAttribute === "function") {
      const fk = act.getAttribute("data-focus"), tk = act.getAttribute("data-testid");
      held = act.getAttribute("data-stage-heading") !== null ? "[data-stage-heading]" : fk ? '[data-focus="' + fk + '"]' : tk ? '[data-testid="' + tk + '"]' : "";
    }
    if (dead) return;
    host.replaceChildren(h("div", { class: "ob-picker", "data-testid": "ob-picker", "data-stage": S.stage }, S.err ? h("p", { class: "ob-error", role: "alert", "data-testid": "ob-pick-error" }, S.err.text) : "", S.err && S.err.also === "setup" ? btn("see-setup", "See that setup", () => (typeof env.openSetup === "function" ? env.openSetup(S.err.setupId || "", S.repo && S.repo.id) : env.onPlaced())) : "", S.err && S.err.also === "machine" && !fixed && env.canOpen("runners") ? btn("add-machine", "Add a machine", () => env.openApp("runners")) : "", S.err && S.err.also === "engine" && typeof env.runAction === "function" ? btn("add-engine", "Add an engine", () => env.runAction("add_engine")) : "", S.err && S.err.also === "engine" && fixed && S.repo && S.where.has(S.repo.id) ? p(MOVE_NO_ENGINE, "ob-pick-move-free") : "", S.err && S.err.also === "plan" && typeof env.runAction === "function" ? btn("choose-plan", "Choose plan", () => env.runAction("choose_plan")) : "", S.err && S.err.also === "renew" && typeof env.runAction === "function" ? btn("renew", "Renew", () => env.runAction("renew")) : "", S.note ? p(S.note, "ob-pick-note") : "", view()));
    const f = focus && host.querySelector('[data-focus="' + focus + '"]');
    // WCAG 2.4.3: when the picker moves to another stage, focus follows to that stage's heading (it takes focus by script only: tabindex -1).
    const moved = shownStage !== "" && shownStage !== S.stage && shownStage !== "loading" && S.stage !== "loading";
    shownStage = S.stage;
    if (f) f.focus();
    else if (moved) { const hd = host.querySelector("[data-stage-heading]"); if (hd) hd.focus(); }
    else if (held && (!document.activeElement || document.activeElement === document.body)) { const again = host.querySelector(held); if (again) again.focus(); } // only when focus fell out: a user who moved elsewhere is left alone
  }
  async function read(newCheck = "") {
    S.loadFailed = false;
    try {
      const [picker, runners, machines, settings] = await Promise.all([api("GET", "/api/runners/repos/picker" + (newCheck ? "?new_check=" + newCheck : ""), undefined, env.signal), api("GET", "/api/runners", undefined, env.signal).catch(soft), api("GET", "/api/machines", undefined, env.signal).catch(soft), api("GET", "/api/v1/engine/settings", undefined, env.signal).catch(soft)]);
      S.data = readPicker(picker);
      if (!S.data) throw new Error("shape");
      S.machines = machineChoices(runners, machines);
      S.where = placedWhere(machines);
      S.settings = settings;
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      S.loadFailed = true;
    }
  }
  const soft = (e) => { if (e && e.name === "AbortError") throw e; return null; };
  async function start() {
    S.stage = "loading"; draw();
    const back = parseReturn(env.search);
    // The address only names a repo to look at; the server's read of GitHub (`new_check`) says whether it is new.
    try { await read(back && back.outcome === "ok" ? back.repo : ""); } catch { return; } // fx-swallow-ok: an aborted read means the picker was closed
    if (back) {
      env.clearReturn();
      const hit = back.outcome === "ok" && S.data && S.data.repos.find((r) => r.id === back.repo);
      // `kind: "new"` is sent only for a repo this very read lists AND the server called new: the address is never trusted on its own.
      if (hit) {
        const verdict = S.data.newCheck && S.data.newCheck.id === hit.id ? S.data.newCheck.newness : "unknown";
        choose(hit, verdict === "new");
        if (verdict !== "new") { S.note = verdict === "existing" ? hit.name + " already has code, so it is set up as an existing project." : "GitHub didn't say whether " + hit.name + " is empty, so it is set up as an existing project."; draw(); }
        return;
      }
      S.note = back.outcome === "ok" ? "The new repo isn't in your list yet. Reload the list to see it." : createReturnText(back);
    }
    if (preselect()) return;
    S.stage = S.loadFailed ? "failed" : "pick";
    draw();
  }
  // The machine list is read again whenever a repo is picked: it was read when the panel opened, and a machine that connected (or dropped) since must not stay as it was shown.
  async function refreshMachines() {
    try {
      const [runners, machines] = await Promise.all([api("GET", "/api/runners", undefined, env.signal).catch(soft), api("GET", "/api/machines", undefined, env.signal).catch(soft)]);
      if (runners) S.machines = machineChoices(runners, machines);
      if (machines) S.where = placedWhere(machines);
      return !!runners;
    } catch { return false; } // fx-swallow-ok: an aborted read means the picker was closed, and a failed one keeps the list already shown
  }
  function choose(repo, isNew) {
    S.repo = repo; S.isNew = isNew; S.operate = false; S.err = null; S.note = ""; S.carry = false;
    const first = S.machines.find((m) => m.ok);
    S.runner = fixed ? fixed.id : first ? first.id : "";
    if (offer) offer.destroy();
    offer = mountTwinOffer(twinHost, { repo, signal: env.signal, announce: say, redraw: () => draw(), pick: (id) => { const r = S.data.repos.find((x) => x.id === id); if (r) choose(r, false); }, install });
    S.stage = "confirm"; draw();
    say("Confirm " + repo.name);
    refreshMachines().then((fresh) => {
      if (!fresh || dead || S.repo !== repo || S.stage !== "confirm" || S.busy) return;
      if (fixed) return draw(); // the repo may have been placed (or moved) elsewhere since the list was read
      if (!S.machines.some((m) => m.id === S.runner && m.ok)) S.runner = (S.machines.find((m) => m.ok) || {}).id || "";
      draw();
    });
  }
  const say = (t) => env.announce(t);
  /** D#845 ON-14c: the Team app opens this step for one repo it listed; the id is used only when this read lists it, and only while the list is showing. */
  function preselect() {
    const want = env.wanted ? env.wanted() : "";
    const hit = want && S.data && S.stage !== "confirm" && S.data.repos.find((r) => r.id === want);
    if (!hit) return false;
    env.wantedDone();
    choose(hit, false);
    return true;
  }
  async function reload() { S.busy = true; draw(); try { await read(); } catch { return; } S.busy = false; if (S.loadFailed) S.stage = "failed"; else if (S.stage === "failed" || S.stage === "loading") S.stage = "pick"; draw(); } // fx-swallow-ok: an aborted read means the picker was closed
  async function install() {
    S.busy = true; draw();
    try {
      const res = await api("GET", "/api/v1/github/install-url?app_kind=team", undefined, env.signal);
      if (res && typeof res.url === "string" && res.url.startsWith("https://github.com/")) { window.location.assign(res.url); return; }
      throw new Error("link");
    } catch (e) {
      if (e && e.name === "AbortError") return;
      S.err = { text: e && e.status === 403 ? "Only an owner or admin can install the GitHub App." : "Installing the GitHub App isn't available right now." };
    }
    S.busy = false; draw();
  }
  async function createIntent() {
    const owner = S.data.owners.length === 1 ? S.data.owners[0] : S.data.owners.find((o) => o.gh_id === S.owner);
    if (!owner || !REPO_NAME_RE.test(S.name)) { S.err = { text: !owner ? "Choose who will own the repo." : createRefusal({ code: "validation_failed" }) }; draw(); return; }
    S.busy = true; S.err = null; draw();
    try {
      const res = await api("POST", "/api/v1/repos/create-intent", createIntentBody(owner.gh_id, S.name, S.vis), env.signal);
      if (res && typeof res.authorize_url === "string" && res.authorize_url.startsWith("https://github.com/")) { window.location.assign(res.authorize_url); return; } // GitHub's own page; it returns here with ?create=<outcome>
      throw new Error("link");
    } catch (e) {
      if (e && e.name === "AbortError") return;
      S.err = { text: createRefusal(e), code: e && e.code };
    }
    S.busy = false; draw();
  }
  const sleep = (ms) => (env.wait ? env.wait(ms) : new Promise((resolve) => setTimeout(resolve, ms)));
  async function place(attempt = 0) {
    const box = operateBox(S.settings, S.repo.id, S.repo.visibility);
    const ticked = !!box && !box.on && !box.blocked && S.operate;
    S.busy = true; S.err = null; draw();
    let res;
    try {
      res = await api("POST", "/api/runners/repos/" + S.repo.id + "/place", { kind: S.isNew ? "new" : "existing", ...(S.runner ? { runner_id: S.runner } : {}), ...(ticked ? { turn_on_operate: true, operate_others: box.others.map((o) => o.id) } : {}) }, env.signal);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (isLoadPending(e) && attempt < CHECK_TRIES) {
        // The refusal woke the machine; its load arrives with its next claim. Say so and ask again, instead of sending the person back to pick.
        S.err = null; S.note = CHECKING_MACHINE; S.checking = true; draw(); say(CHECKING_MACHINE);
        await sleep(CHECK_WAIT_MS);
        S.checking = false;
        if (dead || (env.signal && env.signal.aborted)) return;
        return place(attempt + 1);
      }
      S.note = ""; S.checking = false;
      S.err = placeRefusal(e, S.repo.name);
      if (S.err.code === "repo_not_new") S.isNew = false; // the server's verdict replaces the label: the repo is shown, and confirmed, as an existing project
      S.busy = false;
      if (fixed && ["machine_single_project", "machine_not_eligible"].includes(S.err.code) && typeof env.machineRefused === "function") return env.machineRefused(S.err.text); // the card says it; the sheet closes
      if (["operate_consent_stale", "machine_single_project", "machine_not_eligible", "no_eligible_machine"].includes(S.err.code)) { S.operate = false; try { await read(); } catch { return; } } // fx-swallow-ok: an aborted read means the picker was closed
      if (S.loadFailed) S.stage = "failed";
      else if (!fixed && S.runner && !(S.machines.find((m) => m.id === S.runner) || {}).ok) S.runner = (S.machines.find((m) => m.ok) || {}).id || "";
      draw();
      say(S.err.text);
      return;
    }
    S.busy = false; S.note = ""; S.stage = "placed"; draw();
    if (offer) offer.placed(res && res.setup_id);
    say("Placed " + S.repo.name);
    env.onPlaced();
  }

  /** ON-28a: "Move here": the repo runs on another machine, so it is moved to this one (never placed a second time). */
  async function moveHere() {
    S.busy = true; S.err = null; draw();
    const r = await env.moveHere(S.repo.id, S.carry);
    if (dead) return;
    S.busy = false;
    if (r.said === "") { S.moved = true; S.stage = "placed"; draw(); say("Moved " + S.repo.name + " here"); env.onPlaced(); return; }
    S.err = { code: r.code, text: r.said, also: Object.hasOwn(PLACE_BY_CODE, r.code) ? PLACE_BY_CODE[r.code][1] || "" : "" };
    draw(); say(r.said);
  }
  function createView() {
    const { owners, ownersUnknown } = S.data;
    const back = btn("back", "Back", () => go("pick"));
    const heading = h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-heading" }, "Create a new project");
    if (ownersUnknown) return [heading, p(OWNERS_UNKNOWN, "ob-pick-owners-unknown"), btn("retry-owners", "Try again", reload, { primary: true }), back];
    if (!owners.length) return [heading, p(NO_OWNERS, "ob-pick-no-owner"), btn("install", "Install the GitHub App", install, { primary: true }), back];
    const field = (label, node) => h("label", { class: "ob-label" }, label, node);
    return [
      heading,
      owners.length === 1 ? p(["Owner: ", bdi(owners[0].login)], "ob-pick-owner")
        : field("Owner", h("select", { class: "ob-input", "data-testid": "ob-pick-owner", onChange: (ev) => { S.owner = Number(ev.target.value); } }, h("option", { value: "0" }, "Choose an owner"), owners.map((o) => h("option", { value: String(o.gh_id), selected: S.owner === o.gh_id }, o.login)))),
      field("Name", h("input", { class: "ob-input", type: "text", value: S.name, maxLength: 100, autocomplete: "off", "data-testid": "ob-pick-name", onInput: (ev) => { S.name = ev.target.value.trim(); } })),
      field("Visibility", h("select", { class: "ob-input", "data-testid": "ob-pick-vis", onChange: (ev) => { S.vis = ev.target.value; } }, h("option", { value: "private", selected: S.vis === "private" }, "Private"), h("option", { value: "public", selected: S.vis === "public" }, "Public"))),
      p("GitHub asks you to approve this. The repo is created under your own GitHub authority and stays on GitHub if you stop here.", "ob-pick-create-note"),
      btn("continue", "Continue to GitHub", createIntent, { primary: true }), back,
    ];
  }
  function confirmView() {
    const r = S.repo;
    const box = operateBox(S.settings, r.id, r.visibility);
    const choices = S.machines;
    const eligible = choices.some((m) => m.ok);
    const there = fixed ? S.where.get(r.id) : null;
    if (there && there.id !== fixed.id) {
      return [
        h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-heading" }, ["Move ", bdi(r.name)]),
        p([bdi(r.name), " runs on ", bdi(there.name), ". Move it here?"], "ob-pick-elsewhere"),
        h("label", { class: "ob-preset" }, h("input", { type: "checkbox", checked: S.carry, disabled: S.busy, "data-testid": "ob-pick-carry", onChange: (ev) => { S.carry = ev.target.checked; } }), h("span", { class: "ob-preset-text" }, "Bring the team's memory along")),
        btn("move", S.busy ? "Moving…" : "Move here", moveHere, { primary: true }), btn("change", "Change repo", () => go("pick")),
      ];
    }
    return [
      h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-heading" }, ["Set up ", bdi(r.name)]),
      p(pickVisibility(r.visibility) + (S.isNew ? " · new repo" : ""), "ob-pick-vis-line"),
      r.visibility === "public" ? p(PUBLIC_COPY, "ob-pick-public") : "",
      twinHost, // dom-insert-ok: an element built above with h(); the offer fills it
      p(dialsLine(r, S.isNew), "ob-pick-dials"),
      fixed ? "" : h("fieldset", { class: "ob-fieldset" }, h("legend", null, "Machine"),
        choices.length ? choices.map((m) => h("label", { class: "ob-preset", "data-testid": "ob-pick-machine" },
          h("input", { type: "radio", name: "ob-machine", value: m.id, checked: S.runner === m.id, disabled: !m.ok || S.busy, onChange: () => { S.runner = m.id; draw("machine-" + m.id); }, "data-focus": "machine-" + m.id }),
          h("span", { class: "ob-preset-text" }, h("strong", null, bdi(m.name)), m.linked ? h("span", { class: "ob-preset-role", "data-testid": "ob-pick-linked" }, m.linked) : "", m.note ? h("span", { class: "ob-preset-role" }, m.note) : "")))
          : p("No machine is connected yet.", "ob-pick-no-machine"),
        eligible ? "" : [p(NO_MACHINE, "ob-pick-no-eligible"), env.canOpen("runners") ? btn("add-machine", "Add a machine", () => env.openApp("runners")) : ""]),
      box ? h("div", { class: "ob-operate", "data-testid": "ob-pick-operate" },
        box.on ? p(box.text, "ob-pick-operate-on")
          : h("label", { class: "ob-preset" }, h("input", { type: "checkbox", checked: S.operate && !box.blocked, disabled: !!box.blocked || S.busy, "data-focus": "operate", onChange: (ev) => { S.operate = ev.target.checked; draw("operate"); } }), h("span", { class: "ob-preset-text" }, box.text, box.blocked ? h("span", { class: "ob-preset-role" }, box.blocked) : ""))) : "",
      btn("confirm", S.checking ? CHECKING_MACHINE : S.busy ? "Placing…" : "Confirm", () => place(), { primary: true, disabled: !S.runner || (!fixed && !choices.some((m) => m.id === S.runner && m.ok)) || !!(offer && offer.holdsPlace()) }),
      btn("change", "Change repo", () => go("pick")),
    ];
  }
  function view() {
    if (S.stage === "loading") return [p("Loading your repos…", "ob-pick-loading")];
    if (S.stage === "failed") return [h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-load-failed" }, "Your repos couldn't be loaded."), btn("retry", "Try again", reload, { primary: true })];
    if (S.stage === "create") return createView();
    if (S.stage === "confirm") return confirmView();
    if (S.stage === "placed") return [h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-placed" }, [S.moved ? "Moved " : "Placed ", bdi(S.repo.name), S.moved ? " here." : "."]), fixed ? p("Its setup continues in Team.", "ob-pick-continues") : "", fixed && typeof env.openTeam === "function" ? btn("open-team", "Open Team", () => env.openTeam(S.repo.id), { primary: true }) : "", twinHost]; // dom-insert-ok: an element built above with h()
    return [
      h("h3", { class: "ob-sub", tabindex: -1, "data-stage-heading": "", "data-testid": "ob-pick-heading" }, "Choose a project"),
      S.data.repos.length ? h("ul", { class: "ob-issues", "aria-label": "Your repos" }, S.data.repos.map((r) => h("li", null, h("button", { type: "button", class: "ob-btn ob-repo", "data-testid": "ob-pick-repo", "data-repo": r.id, onClick: () => choose(r, false) }, bdi(r.name), " · ", pickVisibility(r.visibility), fixed && S.where.has(r.id) ? [" · runs on ", bdi(S.where.get(r.id).name)] : ""))))
        : p("You have no repos yet. Create a new project.", "ob-pick-empty"),
       engineClosed() ? p(engineClosed(), "ob-pick-closed") : btn("create", "Create a new project", () => go("create")), btn("reload", "Reload the list", reload),
    ];
  }
  start();
  return { preselect() { if (!S.busy && (S.stage === "pick" || S.stage === "failed")) preselect(); }, destroy() { dead = true; if (offer) offer.destroy(); host.replaceChildren(); } };
}

const WATCH_TURNS = 300; // about twenty minutes at the loop's pace: past it the card says it is still waiting and offers Check again (the server ends every create on its own: expired, silent, overran)
/** What the live region says when a create moves on. A failure is not here: it is drawn as an alert. */
const progressWords = (r) => (r.phase === "waiting" ? "Waiting for " + r.machine + " to pick this up."
  : r.phase === "working" ? r.machine + " is working: " + TWIN_CREATE_LABELS[r.step === "done" || r.step === null ? "gh_check" : r.step].toLowerCase() + "."
    : r.phase === "needs_install" ? "The private repo is made. Add it to the GitHub app to go on."
      : r.phase === "done" ? "The private repo is made." : "");
const SAME_NAME = (n) => "A repo called " + n + " already exists on GitHub. Choose a different name.";
const LIST_STALE = ["runner_not_found", "runner_offline", "runner_cannot_create", "github_account_unknown", "github_account_mismatch", "runner_not_yours"];

/**
 * D#845 ON-27e: the private twin's part of the picker, drawn into `host` for one chosen repo. A public repo with no twin gets the choice card (4.1); "Make a private twin" lists the machines of
 * the person that can make it (GET /twin-create), shows which machine and which GitHub account will do it and the repo it will make, and sends one POST /twin-create on Create. The progress follows
 * by asking the same route every few seconds (the placing loop's wait), row by row, until the create ends; a failure is its own sentence, and a repo that was made is never offered the same name again.
 * A repo that is one half of a live twin gets the twin's rows and lines; once a twin's repo is placed and the twin is ready (or paused), "Use my approved plan" or "Survey again". Any answer but a read
 * of the twin (the kill switch's 503 included) draws nothing: with twins off there is no card. `env`: { repo, signal, announce, redraw(), pick(repoId), install(), call?, wait? }. Nothing is sent until a button is pressed.
 */
export function mountTwinOffer(host, env) {
  const call = env.call || api;
  const T = { stage: "loading", row: null, name: "", busy: false, err: "", setup: "", done: "", machines: [], owner: "", pick: "", avoid: "", req: null, watching: 0, stalled: false, focus: "", target: null };
  let dead = false;
  let reg = {};
  const parts = env.repo.name.includes("/") ? env.repo.name.split("/") : null;
  const owner = () => T.owner || (parts ? parts[0] : "");
  const sleep = (ms) => (env.wait ? env.wait(ms) : new Promise((resolve) => setTimeout(resolve, ms)));
  const btn = (id, label, fn, o = {}) => (reg[id] = h("button", { type: "button", class: "ob-btn" + (o.primary ? " ob-btn-primary" : ""), "data-testid": "ob-twin-" + id, disabled: T.busy || o.off === true, onClick: () => fn() }, label));
  const line = (t, id, cls) => h("p", { class: cls || "ob-muted", "data-testid": "ob-twin-" + id }, t);
  const mine = () => !!T.row && T.row.private_repo_id === env.repo.id;
  const chosen = () => T.machines.find((m) => m.runner_id === T.pick) || null;
  /** A stage's heading takes the focus when the person moved to it (tabindex -1: reachable by script only). */
  const heading = (text) => (reg.heading = h("h3", { class: "ob-sub", tabindex: -1, "data-testid": "ob-twin-heading" }, text));
  function goTo(stage, focus) { T.stage = stage; T.err = ""; T.focus = focus || "heading"; draw(); }
  /** Plain steps for a person with no machine that can make the twin: no Create button until one can. */
  function noMachineView() {
    const o = owner();
    return [
      heading("Connect a machine to make the private twin"),
      line("The private repo is made by a machine of yours, with its own GitHub sign-in. None of your machines is online and signed in to GitHub as " + o + " (or able to create repos under it).", "no-machine"),
      h("ol", { class: "ob-steps", "aria-label": "Steps to make the private twin", "data-testid": "ob-twin-no-machine-steps" }, [
        h("li", { class: "ob-step" }, "Connect a machine: run the install and setup commands from the Machines step on the computer you use with GitHub, and leave it running."),
        h("li", { class: "ob-step" }, ["Sign in to GitHub on it as ", h("bdi", null, o), ": run ", h("code", null, "gh auth login"), " there."]),
        h("li", { class: "ob-step" }, "Come back here and press Check again."),
      ]),
      btn("recheck", "Check again", () => machines("setup"), { primary: true }), btn("back", "Back", () => goTo("none", "make")),
      T.err ? h("p", { class: "ob-error", role: "alert", "data-testid": "ob-twin-error" }, T.err) : "",
    ];
  }
  function retarget() { if (T.target) T.target.replaceChildren(h("span", null, twinCreateTarget(chosen(), owner(), T.name))); }
  /** The machine and account picker, the target and Create. */
  function setupView(err) {
    const o = owner();
    const input = h("input", { class: "ob-input", type: "text", value: T.name, maxLength: 100, autocomplete: "off", "data-testid": "ob-twin-name", onInput: (ev) => { T.name = ev.target.value.trim(); retarget(); } });
    T.target = h("p", { class: "ob-muted", "data-testid": "ob-twin-target" }, twinCreateTarget(chosen(), o, T.name));
    const radio = (m) => (reg["machine:" + m.runner_id] = h("input", { type: "radio", name: "ob-twin-machine", value: m.runner_id, checked: m.runner_id === T.pick, "data-testid": "ob-twin-machine", "data-machine": m.runner_id, disabled: T.busy, onChange: () => { T.pick = m.runner_id; T.focus = "machine:" + m.runner_id; draw(); } }));
    return [
      heading("Make a private twin"),
      T.machines.some((m) => m.fits === "login") ? "" : line("None of your machines is signed in to GitHub as " + o + ". Pick one that can create repos under " + o + ".", "owner-note"),
      h("fieldset", { class: "ob-machines", "data-testid": "ob-twin-machines" }, [
        h("legend", { class: "ob-label" }, "Machine that makes the private repo"),
        T.machines.map((m) => h("label", { class: "ob-machine", "data-testid": "ob-twin-machine-row" }, [radio(m), " ", h("strong", null, m.name), " ", h("span", { class: "ob-muted" }, ["GitHub account ", h("bdi", null, m.github_login), m.fits === "login" ? " (the owner)" : " (can create under " + o + ")"])])),
      ]),
      h("label", { class: "ob-label" }, "Name of the private repo", input),
      T.target,
      line("The machine makes the private repo on GitHub with its own GitHub sign-in. It stays on GitHub if you stop here.", "make-note"),
      btn("create", "Create the private repo", create, { primary: true, off: !chosen() }), btn("back", "Back", () => goTo("none", "make")), err,
    ];
  }
  /** The create's progress and its end, row by row. A failure says its own cause; a repo that was made is never offered the same name again. */
  function progressView(err) {
    const r = T.req;
    if (!r) return [heading("Making your private twin"), line("Reading where it stands…", "status")];
    const full = r.full || r.owner + "/" + r.name;
    const rows = h("ol", { class: "ob-steps", "aria-label": "Private twin steps", "data-testid": "ob-twin-steps" }, twinCreateRows(r).map((x) => h("li", { class: "ob-step" + (x.state === "done" ? " ob-done" : ""), "data-testid": "ob-twin-step", "data-step": x.id, "data-state": x.state }, h("strong", null, x.label), h("span", { class: "ob-state" }, TWIN_CREATE_STATE_WORDS[x.state]))));
    const who = line("Running on " + r.machine + ", signed in to GitHub as " + r.login + ".", "account");
    const status = (t, bad) => h("p", { class: bad ? "ob-error" : "ob-muted", role: bad ? "alert" : null, "data-testid": bad ? "ob-twin-failure" : "ob-twin-status" }, t);
    const exists = r.created ? line(twinRepoExistsWords(r), "repo-exists") : "";
    const check = T.stalled ? btn("check", "Check again", () => watch(), { primary: true }) : "";
    if (r.phase === "waiting") return [heading("Making your private twin"), who, rows, status(progressWords(r) + " It has to be online."), check, err];
    if (r.phase === "working") return [heading("Making your private twin"), who, rows, status(progressWords(r).replace(r.machine + " is working: ", r.machine + " is making " + full + ": ")), check, err];
    if (r.phase === "needs_install") return [heading("Your private repo is made"), who, rows, status(full + " was made and recorded as your twin. One step is left: add it to the GitHub app so the engine can use it."), btn("add-to-app", "Add " + r.name + " to the GitHub app", installApp, { primary: true }), btn("continue", "I have added it", () => finish()), err];
    if (r.phase === "not_recorded") return [heading("The private repo couldn't be recorded"), who, rows, status(twinRecordWords(r), true), exists, btn("another-name", "Make it under another name", () => again(true), { primary: true }), err];
    if (r.phase === "failed") {
      const nothing = r.created ? btn("another-name", "Make it under another name", () => again(true), { primary: true })
        : r.code === "name_taken" ? btn("another-name", "Choose another name", () => again(true), { primary: true })
          : r.code === "too_large" ? "" : btn("retry", "Try again", () => again(false), { primary: true });
      return [heading("The private twin wasn't made"), who, rows, status(twinCreateFailureWords(r.code, r), true), exists, nothing, err];
    }
    return [heading("Your private twin is ready"), who, rows, line("Reading the twin…", "status"), err];
  }
  function view() {
    const err = T.err ? h("p", { class: "ob-error", role: "alert", "data-testid": "ob-twin-error" }, T.err) : "";
    if (T.stage === "none" && parts) {
      const c = twinChoice(parts[0], parts[1]);
      return [h("h3", { class: "ob-sub" }, "Run the engine on a private twin"), line(c.makeText, "make-text"), line(TWIN_COST, "cost"), btn("make", c.make, start, { primary: true }), line(c.stayText, "stay-text"), btn("stay", c.stay, () => { T.stage = "stay"; draw(); }), err];
    }
    if (T.stage === "setup") return setupView(err);
    if (T.stage === "no-machine") return noMachineView();
    if (T.stage === "progress") return progressView(err);
    if (T.stage === "row" && T.row) {
      const v = twinDetail(T.row, parts ? parts[0] : "", env.repo.name).twin;
      if (!v) return [];
      const own = mine();
      return [
        h("h3", { class: "ob-sub" }, own ? "Your private twin" : ["This repo has a private twin: ", h("bdi", null, T.row.private_name)]),
        own && v.rows.length ? h("ol", { class: "ob-steps", "aria-label": "Private twin steps" }, v.rows.map((r) => h("li", { class: "ob-step" + (r.state === "done" ? " ob-done" : ""), "data-testid": "ob-twin-row", "data-state": r.state }, h("strong", null, r.label), h("span", { class: "ob-state" }, STATE_WORDS[r.state])))) : "",
        v.lines.map((t) => line(t, "line")),
        v.actions.some((a) => a.id === "add_to_app") ? btn("add-to-app", v.actions.find((a) => a.id === "add_to_app").label, installApp) : "",
        !own && T.row.private_repo_id && env.pick ? btn("setup", "Set up the private twin", () => env.pick(T.row.private_repo_id), { primary: true }) : "",
        T.setup && own && twinCanAdopt(T.row) && !T.done ? [line("Your public repo may have a plan you already approved.", "adopt-note"), btn("adopt", ADOPT_COPY.use, adopt, { primary: true }), btn("again", ADOPT_COPY.again, () => { T.done = "again"; draw(); })] : "",
        T.done && T.done !== "again" ? line(T.done, "adopted") : "", err,
      ];
    }
    return err ? [err] : [];
  }
  function draw() {
    if (dead) return;
    const had = typeof document !== "undefined" && typeof host.contains === "function" && host.contains(document.activeElement);
    reg = {};
    host.replaceChildren(...view().flat(2).filter(Boolean)); // dom-insert-ok: view() builds every entry with h(), and the empty ones are dropped
    env.redraw();
    // The person moved to a new stage: its heading (or the control they used) takes the focus. A stage the clock changed (a poll) only gives focus back when the control that held it was replaced.
    const want = T.focus || (had ? "heading" : "");
    T.focus = "";
    const el = want ? reg[want] || reg.heading : null;
    if (el && typeof el.focus === "function") el.focus();
  }
  async function read() {
    try {
      const body = await call("GET", "/api/v1/repos/" + env.repo.id + "/twin", undefined, env.signal);
      if (!body || typeof body !== "object" || !("twin" in body)) throw new Error("shape");
      T.row = readTwin(body);
      T.stage = T.row ? "row" : env.repo.visibility === "public" ? "none" : "off";
      if (!T.row && T.stage === "none") await resume();
    } catch (e) {
      if (e && e.name === "AbortError") return;
      T.stage = "off"; // twins are off (503), or the read failed: no card
    }
    draw();
  }
  /** The newest create of this public repo and the machines that could make one, for the owner the repo is under. Throws when the read fails or is not what the route answers. */
  async function readCreate() {
    const got = readTwinCreate(await call("GET", "/api/v1/repos/" + env.repo.id + "/twin-create?owner=" + encodeURIComponent(owner()), undefined, env.signal));
    if (!got) throw new Error("shape");
    T.owner = got.owner; T.machines = got.machines;
    return got;
  }
  /** A create already under way, or one that stopped, is shown again on a reload; with none (or a read that fails) the choice card is the page. */
  async function resume() {
    try {
      const r = (await readCreate()).request;
      if (!r || r.phase === "done" || r.phase === "needs_install") return;
      T.req = r; T.stage = "progress";
      if (r.phase === "waiting" || r.phase === "working") watch();
    } catch (e) { if (e && e.name === "AbortError") throw e; } // fx-swallow-ok: a failed read of the create leaves the choice card, whose Make button reads it again and says why when that fails
  }
  /** "Make a private twin": read the machines, then the setup (or the plain steps when none can make it). */
  function start() { T.name = (parts ? parts[1] : "") + "-private"; T.avoid = ""; T.pick = ""; machines("setup"); }
  async function machines(next) {
    T.busy = true; T.err = ""; draw();
    try {
      await readCreate();
      T.busy = false;
      if (!T.machines.some((m) => m.runner_id === T.pick)) T.pick = (defaultTwinMachine(T.machines) || {}).runner_id || "";
      goTo(T.machines.length === 0 ? "no-machine" : next);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      T.busy = false; T.err = twinRefusal(e); draw(); env.announce(T.err);
    }
  }
  /** Retry after a failure: the setup again, with the same name. A repo that exists needs another name, so the page refuses the old one. */
  function again(another) {
    const was = T.req;
    T.watching++; T.req = null; T.stalled = false; T.pick = "";
    T.avoid = another && was ? was.name : "";
    T.name = was ? (another ? was.name + "-2" : was.name) : T.name;
    machines("setup");
  }
  async function create() {
    const m = chosen();
    if (!m) { T.err = "Choose a machine first."; draw(); return; }
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(T.name)) { T.err = twinRefusal({ code: "validation_failed" }); draw(); return; }
    if (T.avoid && T.name.toLowerCase() === T.avoid.toLowerCase()) { T.err = SAME_NAME(T.avoid); draw(); return; }
    const o = owner();
    T.busy = true; T.err = ""; draw();
    try {
      const res = await call("POST", "/api/v1/repos/" + env.repo.id + "/twin-create", { runner_id: m.runner_id, owner: o, name: T.name }, env.signal);
      if (!res || typeof res.request_id !== "string") throw new Error("shape");
      T.busy = false;
      T.req = { id: res.request_id, phase: "waiting", step: null, machine: m.name, login: m.github_login, owner: o, name: T.name, code: null, created: false, full: null, record: null };
      env.announce("Making " + o + "/" + T.name + " on " + m.name + ". " + progressWords(T.req));
      goTo("progress");
      watch();
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      T.busy = false;
      T.err = twinRefusal(e);
      if (e && (e.code === "twin_exists" || e.code === "pairing_exists")) { env.announce(T.err); await read(); return; }
      if (e && e.code === "twin_create_live") { // another create of this repo is running (another window): follow it
        const said = T.err; T.err = "";
        const r = await refresh();
        if (r && (r.phase === "waiting" || r.phase === "working")) { watch(); return; }
        T.err = said;
      }
      if (e && LIST_STALE.includes(e.code)) { // the machine list was stale: read it again, and the person picks from what is true now
        try { await readCreate(); if (!T.machines.some((x) => x.runner_id === T.pick)) T.pick = (defaultTwinMachine(T.machines) || {}).runner_id || ""; } catch { /* fx-swallow-ok: the refusal's own sentence stays on screen; Back and Make read the list again */ }
        if (T.machines.length === 0) { T.stage = "no-machine"; T.err = ""; }
      }
    }
    draw(); env.announce(T.err);
  }
  /** One read of the newest create; a change of phase or step is drawn and said once (an unchanged read draws nothing, so the live region and focus are not disturbed). */
  async function refresh() {
    let got;
    try { got = await readCreate(); } catch { return null; } // fx-swallow-ok: a read that fails keeps what is on screen; the next turn of the loop asks again
    const r = got.request;
    if (!r || dead) return null;
    const changed = !T.req || T.req.phase !== r.phase || T.req.step !== r.step || T.req.id !== r.id || T.stage !== "progress";
    T.req = r; T.stage = "progress";
    if (changed) { draw(); if (r.phase !== "failed" && r.phase !== "not_recorded") env.announce(progressWords(r)); }
    return r;
  }
  /** The loop that follows a create: ask every few seconds while it waits or works (the same wait the placing loop uses), and stop at the phase that ends it. No timer outlives the card. */
  async function watch() {
    const loop = ++T.watching;
    T.stalled = false;
    for (let n = 0; !dead && T.watching === loop; n++) {
      if (n >= WATCH_TURNS) { T.stalled = true; draw(); return; }
      const r = await refresh();
      if (dead || T.watching !== loop) return;
      if (r && r.phase === "done") return finish();
      if (r && r.phase !== "waiting" && r.phase !== "working") return;
      await sleep(n < 20 ? 3000 : 6000);
    }
  }
  /** The twin is recorded: read it, and the card becomes the twin's own. */
  async function finish() {
    T.watching++;
    await read();
    if (T.stage === "row") env.announce("Your private twin is ready.");
  }
  async function installApp() {
    if (typeof env.install === "function") return env.install();
    T.busy = true; T.err = ""; draw();
    try {
      const res = await call("GET", "/api/v1/github/install-url?app_kind=team", undefined, env.signal);
      if (res && typeof res.url === "string" && res.url.startsWith("https://github.com/")) { window.location.assign(res.url); return; }
      throw new Error("link");
    } catch (e) {
      if (e && e.name === "AbortError") return;
      T.err = e && e.status === 403 ? "Only an owner or admin can install the GitHub App." : "Installing the GitHub App isn't available right now.";
    }
    T.busy = false; draw(); env.announce(T.err);
  }
  async function adopt() {
    T.busy = true; T.err = ""; draw();
    try {
      T.done = adoptWords(await call("POST", "/api/v1/twins/" + T.row.id + "/adopt-plan", { setup_id: T.setup }, env.signal));
    } catch (e) {
      if (e && e.name === "AbortError") return;
      T.err = twinRefusal(e);
      if (e && e.code === "twin_not_ready") { T.busy = false; await read(); }
    }
    T.busy = false; draw(); env.announce(T.done || T.err);
  }
  read();
  return {
    destroy() { dead = true; T.watching++; host.replaceChildren(); },
    /** A live twin on this very repo: the twin is where the project is placed, not this repo. */
    holdsPlace: () => T.stage === "row" && !!T.row && !mine() && T.row.state !== "removed",
    /** The repo was placed and its setup is `setupId`: read the twin again, then offer the plan if it is ready. */
    placed(setupId) { T.setup = typeof setupId === "string" && UUID_RE.test(setupId) ? setupId : ""; T.done = ""; read(); },
  };
}

/**
 * FU-479: the install step on a public repo. The install is refused (`public_repo`) because the engine installs into a private twin, so the same offer the picker draws ("Make a private twin") is drawn
 * here, for the setup's repo. The name and visibility come from the picker's own list read; a repo that is not public in that list draws nothing. `env`: { repoId, signal, announce, call? }.
 */
export function mountPublicTwinOffer(host, env) {
  const inner = h("div", { class: "ob-twin-host", "data-testid": "ob-install-twin-host" });
  let offer = null, dead = false;
  (async () => {
    try {
      const picked = readPicker(await (env.call || api)("GET", "/api/runners/repos/picker", undefined, env.signal));
      const repo = picked && picked.repos.find((r) => r.id === String(env.repoId).toLowerCase());
      if (dead || !repo || repo.visibility !== "public") return;
      host.replaceChildren(inner); // dom-insert-ok: an element built above with h()
      offer = mountTwinOffer(inner, { repo, signal: env.signal, announce: env.announce, redraw() {}, call: env.call, wait: env.wait });
    } catch { /* fx-swallow-ok: an aborted or failed read draws no offer; the refusal's own words stay on screen */ }
  })();
  return { destroy() { dead = true; if (offer) offer.destroy(); host.replaceChildren(); } };
}

/**
 * D#845 ON-27e (FU-297): the twin's plan choice for the setup the engine track names (`setup`: { id, repo_id }), so a reload does not lose it. The setup's repository is the one the picker placed;
 * if it is one half of a live twin, the twin's lines are drawn and, once it is ready or paused, "Use my approved plan" or "Survey again". Any repo without a twin draws nothing.
 * `env`: { setup, signal, announce, call? }.
 */
export function mountTwinPlanChoice(host, env) {
  const offer = mountTwinOffer(host, { repo: { id: env.setup.repo_id, name: "", visibility: "private" }, signal: env.signal, announce: env.announce, redraw() {}, call: env.call });
  offer.placed(env.setup.id);
  return { destroy: offer.destroy };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D#845 ON-20b: the install step's inline panel. The first half is pure (reading the summary, every refusal's sentence) and is unit-tested; the second draws it with h() only, so the
// server's labels, paths and sentences are always text. The summary and the merge are ON-20a's two routes; the person's click is the only thing that merges (nothing here merges by itself).
// It lives in this file, not a file of its own: the boot budget's request cap is full (136), and this file already counts as the one extra request.
export const INSTALL_COPY = {
  merge: "Merge and continue", copyLink: "Copy a link for someone who can merge", view: "View on GitHub",
  changes: "What merging changes", undo: "How to undo it", undoText: "Remove the project, or revert the merge on GitHub",
  member: "Only an owner or admin can merge this. Copy the link and send it to someone who can.",
  differ: "The pull request no longer holds the files we prepared, so it was not merged. Open it on GitHub to see what changed, or remove the project and start the install again.",
  blocked: "GitHub will not merge this yet; it may need a passing check or a review first. Finish those on GitHub, then try again.",
  changed: "The pull request changed on GitHub, so the summary was read again. Look it over, then merge.",
  merged: "Merged. This step finishes when GitHub confirms it.",
  alreadyMerged: "This pull request is already merged. This step finishes when GitHub confirms it.",
  loading: "Reading what the pull request changes…", loadFailed: "The summary couldn't be loaded. Try again.", mergeFailed: "The pull request couldn't be merged. Try again.",
  gone: "This setup has no install pull request to look at right now.",
  show: (n) => "Show every file (" + n + ")",
};
const COUNT = (v) => Number.isInteger(v) && v >= 0;
const PATHS_SHOWN = 300;
/** The install step's pull request from the engine track (open or closed; a merged one has nothing left to review), for `ctx.install.pr`. Null when the step does not carry a valid one. */
export function installPr(steps) {
  const s = Array.isArray(steps) ? steps.find((x) => x && x.step === "install") : null;
  return s && Number.isInteger(s.pr_number) && s.pr_number > 0 && (s.pr_state === "open" || s.pr_state === "closed") ? { number: s.pr_number, state: s.pr_state } : null;
}
/** GET /api/v1/setups/:id/install/summary, or null when it is not that shape for this setup. The link is kept only when it is a github.com address. */
export function readInstallSummary(body, setupId) {
  if (!body || typeof body !== "object" || typeof body.setup_id !== "string" || body.setup_id.toLowerCase() !== String(setupId).toLowerCase()) return null;
  const url = typeof body.pr_url === "string" && /^https:\/\/github\.com\/[^\s]+$/.test(body.pr_url) ? body.pr_url : "";
  const cats = body.categories;
  if (!url || !Number.isInteger(body.pr_number) || !Array.isArray(cats) || !Array.isArray(body.paths) || !body.totals || !COUNT(body.totals.files)) return null;
  const categories = [];
  for (const c of cats.slice(0, 12)) {
    if (!c || typeof c.id !== "string" || typeof c.label !== "string" || c.label === "" || c.label.length > 300) return null;
    if (![c.files, c.added_files, c.changed_files, c.additions, c.deletions].every(COUNT)) return null;
    categories.push({ id: c.id, label: c.label, files: c.files, added: c.added_files, changed: c.changed_files, additions: c.additions, deletions: c.deletions });
  }
  const paths = body.paths.filter((x) => typeof x === "string" && x !== "" && x.length <= 300);
  return { number: body.pr_number, url, merged: body.merged === true, total: body.totals.files, categories, paths: paths.slice(0, PATHS_SHOWN), morePaths: Math.max(0, paths.length - PATHS_SHOWN) };
}
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
/** "3 files: 2 added, 1 changed (+40 -2 lines)". */
export const categoryCounts = (c) => plural(c.files, "file", "files") + ": " + c.added + " added, " + c.changed + " changed (+" + c.additions + " -" + c.deletions + " lines)";
/** What a refused call says. `code` is the server's closed code; `rebuild` means read the summary again. A sentence of the server's is shown only for `install_pr_blocked` (Ruling 96). */
export function installRefusal(e, reading) {
  const code = e && typeof e.code === "string" ? e.code : "";
  const status = e && typeof e.status === "number" ? e.status : 0;
  if (code === "install_pr_changed") return { code, text: INSTALL_COPY.changed, rebuild: true };
  if (code === "install_pr_files_differ") return { code, text: INSTALL_COPY.differ };
  if (code === "install_pr_blocked") return { code, text: typeof e.message === "string" && e.message.trim() !== "" && e.message.length <= 300 ? e.message.trim() : INSTALL_COPY.blocked };
  if (status === 403) return { code, text: INSTALL_COPY.member };
  if (status === 404 || code === "setup_phase") return { code, text: INSTALL_COPY.gone, reread: true };
  return { code, text: reading ? INSTALL_COPY.loadFailed : INSTALL_COPY.mergeFailed };
}

/**
 * Draws the install step's summary and the merge into `host`. `env`: { setupId, announce, isAdmin(), onChanged(), signal }. Stages: loading, ready, failed, merged.
 * A member sees Merge disabled with the reason; the summary is open to every member, and so is the link to hand to someone who can merge.
 */
export function mountInstallPanel(host, env) {
  const S = { stage: "loading", sum: null, err: null, note: "", busy: false };
  let dead = false;
  const path = "/api/v1/setups/" + env.setupId + "/install/";
  const btn = (id, label, fn, o = {}) => h("button", { type: "button", class: "ob-btn" + (o.primary ? " ob-btn-primary" : ""), "data-testid": "ob-install-" + id, "data-focus": id, disabled: o.disabled, onClick: fn }, label);
  function draw(focus) {
    if (dead) return;
    host.replaceChildren(h("div", { class: "ob-install", "data-testid": "ob-install", "data-stage": S.stage }, S.err ? h("p", { class: "ob-error", role: "alert", "data-testid": "ob-install-error" }, S.err.text) : "", S.note ? h("p", { class: "ob-muted", "data-testid": "ob-install-note" }, S.note) : "", view()));
    const f = focus && host.querySelector('[data-focus="' + focus + '"]');
    if (f) f.focus();
  }
  async function read(note) {
    S.stage = "loading"; S.err = null; S.note = note || ""; draw();
    try {
      const sum = readInstallSummary(await api("GET", path + "summary", undefined, env.signal), env.setupId);
      if (!sum) throw new Error("shape");
      S.sum = sum; S.stage = sum.merged ? "merged" : "ready";
      if (sum.merged) S.note = INSTALL_COPY.alreadyMerged;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      S.stage = "failed"; S.err = installRefusal(e, true);
      if (S.err.reread) env.onChanged();
    }
    if (S.note) env.announce(S.note);
    draw();
  }
  async function merge() {
    if (S.busy || !env.isAdmin()) return;
    S.busy = true; S.err = null; draw("merge");
    try {
      await api("POST", path + "merge", undefined, env.signal);
      S.busy = false; S.stage = "merged"; S.note = INSTALL_COPY.merged;
      env.announce(S.note); draw(); env.onChanged();
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      const r = installRefusal(e, false);
      S.busy = false;
      if (r.rebuild) { await read(r.text); return; }
      S.err = r;
      if (r.reread) env.onChanged();
    }
    draw("merge");
  }
  const link = () => h("a", { class: "ob-btn", href: S.sum.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "ob-install-view" }, INSTALL_COPY.view);
  function view() {
    if (S.stage === "loading") return [h("p", { class: "ob-muted", "data-testid": "ob-install-loading" }, INSTALL_COPY.loading)];
    if (S.stage === "failed") return [btn("retry", "Try again", () => read(), { primary: true })];
    const sum = S.sum, admin = env.isAdmin(), open = S.stage === "ready";
    return [
      h("h4", { class: "ob-sub" }, INSTALL_COPY.changes),
      h("ul", { class: "ob-issues", "aria-label": INSTALL_COPY.changes }, sum.categories.map((c) => h("li", { "data-testid": "ob-install-cat", "data-cat": c.id }, h("span", { "data-testid": "ob-install-cat-label" }, c.label), " ", h("span", { class: "ob-muted" }, categoryCounts(c))))),
      h("details", { class: "ob-paths", "data-testid": "ob-install-paths" }, h("summary", null, INSTALL_COPY.show(sum.paths.length + sum.morePaths)),
        h("ul", { class: "ob-issues" }, sum.paths.map((x) => h("li", null, h("code", { class: "ob-code" }, x))), sum.morePaths ? h("li", { class: "ob-muted" }, "and " + sum.morePaths + " more") : "")),
      h("h4", { class: "ob-sub" }, INSTALL_COPY.undo), h("p", { class: "ob-muted", "data-testid": "ob-install-undo" }, INSTALL_COPY.undoText),
      open && !admin ? h("p", { class: "ob-muted", "data-testid": "ob-install-member" }, INSTALL_COPY.member) : "",
      h("div", { class: "ob-actions" }, open ? btn("merge", INSTALL_COPY.merge, merge, { primary: true, disabled: S.busy || !admin }) : "",
        open ? btn("copy", INSTALL_COPY.copyLink, () => copyText(S.sum.url, env.announce)) : "", link()),
    ];
  }
  read();
  return { destroy() { dead = true; host.replaceChildren(); } };
}

// D#845 ON-11b: the plan review. The first half is pure (reading the draft, the checks, every refusal's sentence) and is unit-tested; the second draws it with h() only, so the PRD, the row text and the keys are text, never markup.
// The server decides everything (the version lock, the rules for Approve, the review mode); the checks here only say in words what it would refuse. Nothing is stored in the browser, and the ticks live on the page.
export const PRD_LIMIT = 200000;
const ROW_KEY_RE = /^[A-Z][A-Z0-9-]{0,15}$/;
export const PUBLIC_BANNER = "Drafted from a public repo. Anyone can propose changes to its files, so read every item before you approve.";
export const PLAN_MEMBER = "Only owners and admins can edit or approve the plan.";
export const PLAN_CONFLICT = "This plan changed in another window";
export const PLAN_NONE = "There is no plan to review. Write your own.";
export const PLAN_NO_ROWS = "Keep at least one row";
const PRD_RANGE = "The PRD must be between 1 and 200,000 characters.";
const cp = (s) => [...s].length;
const depList = (s) => s.split(/[\s,]+/).filter(Boolean);
/** The draft read (GET /api/v1/setups/:id/draft) as the editor holds it, or null when it does not fit. Anything but a clear "standard" review mode is "public": fail closed. */
export function readDraft(body) {
  const d = body && body.draft, st = body && body.setup;
  if (!d || !st || typeof st.phase !== "string" || !Number.isInteger(d.version) || d.version < 1 || (d.status !== "draft" && d.status !== "approved") || typeof d.prd_md !== "string" || !Array.isArray(d.roadmap)) return null;
  const rows = [];
  for (const r of d.roadmap) {
    if (!r || typeof r.row_key !== "string" || typeof r.title !== "string" || typeof r.summary !== "string" || !["S", "M", "L"].includes(r.size) || !Array.isArray(r.depends_on) || !r.depends_on.every((k) => typeof k === "string") || typeof r.keep !== "boolean") return null;
    rows.push({ key: r.row_key, title: r.title, summary: r.summary, size: r.size, deps: r.depends_on.join(", "), keep: r.keep });
  }
  const at = typeof d.approved_at === "string" && !Number.isNaN(Date.parse(d.approved_at)) ? d.approved_at : null, by = typeof d.approved_by === "string" && d.approved_by !== "" ? d.approved_by : null;
  return { version: d.version, status: d.status, phase: st.phase, source: typeof d.source === "string" ? d.source : "", prd: d.prd_md, rows, approvedAt: at, approvedBy: by, mode: body.review_mode === "standard" ? "standard" : "public" };
}
/** What would stop a save (`save`) or an Approve (`approve`), in words. The server judges again. */
export function planProblems(prd, rows) {
  const save = [], approve = [], keys = new Map(rows.map((r) => [r.key, r])), seen = new Set();
  if (cp(prd) < 1 || cp(prd) > PRD_LIMIT) save.push(PRD_RANGE);
  if (rows.length > 200) save.push("A plan holds at most 200 rows.");
  for (const r of rows) {
    const at = r.key || "A row with no key", deps = depList(r.deps);
    if (!ROW_KEY_RE.test(r.key)) save.push(at + ": a key is capital letters, digits and dashes, starts with a letter and has up to 16 characters.");
    else if (seen.has(r.key)) save.push("Two rows are called " + r.key + ".");
    seen.add(r.key);
    if (cp(r.title) < 1 || cp(r.title) > 120) save.push(at + ": the title needs 1 to 120 characters.");
    if (cp(r.summary) > 500) save.push(at + ": the summary is limited to 500 characters.");
    if (deps.length > 10) save.push(at + ": a row depends on at most 10 others.");
    for (const d of deps) {
      if (d === r.key || !keys.has(d)) save.push(at + " depends on " + d + (d === r.key ? ", which is itself." : ", which isn't a row in this plan."));
      else if (r.keep && !keys.get(d).keep) approve.push(at + " is kept but depends on " + d + ", which you dropped.");
    }
  }
  if (!rows.some((r) => r.keep)) approve.push(PLAN_NO_ROWS);
  return { save, approve };
}
/** The roadmap as the server takes it. */
export const toRoadmap = (rows) => rows.map((r) => ({ row_key: r.key, title: r.title, summary: r.summary, size: r.size, depends_on: depList(r.deps), keep: r.keep }));
const PLAN_INVALID = { no_kept_rows: PLAN_NO_ROWS, prd_length: PRD_RANGE, dependency_dropped: "A kept row depends on a row you dropped. Keep that row too, or take the dependency out." };
const PLAN_BY_ERROR = {
  forbidden: PLAN_MEMBER, invalid_message: "The plan has a value that can't be kept. Check the PRD, the row keys, the titles and the sizes.", not_found: PLAN_NONE,
  setup_phase: "This setup has moved on, so the plan can't be changed here. Reloading.", survey_running: "A survey is running now. Wait for it to finish.",
  public_repo: "This repo is public, so the survey can't run again. Write your own plan instead.",
  repo_visibility_unknown: "We couldn't tell whether this repo is private, so the survey can't run. Try again in a minute, or write your own plan.",
};
export const DRAFT_FAILED = "That didn't go through. Try again.";
/** A refused plan call in words, by the server's closed code (never its message). `conflict` is the version lock; `reload` means the setup moved on and the page should read it again. */
export function draftRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (code === "draft_conflict") return { text: PLAN_CONFLICT, conflict: true, reload: false };
  if (code === "plan_invalid") return { text: Object.hasOwn(PLAN_INVALID, e.reason) ? PLAN_INVALID[e.reason] : "The plan can't be approved as it is.", conflict: false, reload: false };
  if (code === "plan_not_reviewed") return { text: "Read every item before you approve." + (Number.isInteger(e.missing) && e.missing > 0 ? " " + e.missing + (e.missing === 1 ? " item is" : " items are") + " still to mark as read." : ""), conflict: false, reload: false };
  if (Object.hasOwn(PLAN_BY_ERROR, code)) return { text: PLAN_BY_ERROR[code], conflict: false, reload: code === "setup_phase" };
  const own = e && (e.status === 0 || e.kind === "server_error") && typeof e.message === "string" && e.message !== "";
  return { text: own ? e.message : DRAFT_FAILED, conflict: false, reload: false };
}
/** D#845 C-A1: the repo paths a `layout_collision` refusal names: strings only, each a plain repo-relative path (no `..`, no control character, at most 200 characters), at most 50. Anything else is dropped. */
export const layoutPaths = (paths) => (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p.length >= 1 && p.length <= 200 && !p.startsWith("/") && !/[\u0000-\u001f\u007f\\]/.test(p) && !p.split("/").some((x) => x === "" || x === "." || x === "..")).slice(0, 50);
const KEPT_ENGINE = "Kept the existing engine";
const PLAN_NOT_WRITTEN = "Plan approved, not written to the repo";
const LAYOUT_SHOWN = 10;
/** D#845 C-A1: the refusal for a repo that already holds files the install would write, with the paths as plain text (at most ten, then a count). Nothing was written, so it says so. Used where the server named no kinds. */
export function layoutWords(paths) {
  const list = layoutPaths(paths);
  const shown = list.slice(0, LAYOUT_SHOWN).join(", ");
  const more = list.length > LAYOUT_SHOWN ? " and " + (list.length - LAYOUT_SHOWN) + " more" : "";
  return "This repo already has files the install would write" + (list.length ? ": " + shown + more : "") + ". Nothing was changed. Move or rename them first.";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Bug 7: re-placing a project over an existing engine install. What the repository holds is read each time (never stored) and said under the Start button: S1 a clean repo (nothing said), S2 our install with every plan file replaceable
// (a notice), S3 a plan file edited since we wrote it, S4 a file we did not write, S5 more than one of those, S6 an old install that recorded no ids. The copy is fixed text; only repo paths fill the braces, shown as code.
const KIND_KEYS = ["ours_edited", "no_hash", "foreign"];
/** The server's answer (the layout read, or a `layout_collision` refusal) as one checked shape, or null when it is not one: three lists of plain repo paths, the total before the cut, the files that would be replaced, whether the engine's install is there. */
export function readLayout(body) {
  const g = body && typeof body === "object" && body.groups && typeof body.groups === "object" ? body.groups : null;
  if (!g) return null;
  const groups = { ours_edited: layoutPaths(g.ours_edited), no_hash: layoutPaths(g.no_hash), foreign: layoutPaths(g.foreign) };
  const shown = groups.ours_edited.length + groups.no_hash.length + groups.foreign.length;
  return { groups, all: Number.isInteger(body.all) && body.all >= shown && body.all <= 100000 ? body.all : shown, replaced: layoutPaths(body.replaced), engine: body.skip_offered === true || body.engine_present === true };
}
/** `s1` to `s6` from the kinds that clash. No clash is `s2` when our install is there and `s1` when it is not. */
export function layoutState(l) {
  const kinds = KIND_KEYS.filter((k) => l.groups[k].length > 0);
  if (kinds.length === 0) return l.engine ? "s2" : "s1";
  if (kinds.length > 1) return "s5";
  return kinds[0] === "ours_edited" ? "s3" : kinds[0] === "no_hash" ? "s6" : "s4";
}
const pathParts = (paths, more) => {
  if (paths.length === 0) return ["the plan files"];
  const out = [];
  paths.forEach((p, i) => { if (i) out.push(", "); out.push({ code: p }); });
  if (more > 0) out.push(" and " + more + " more");
  return out;
};
/** The text of a notice's parts, for a screen reader's line and for tests. */
export const partsText = (parts) => parts.map((x) => (typeof x === "string" ? x : x.code)).join("");
/**
 * The notice under the Start button, or null for S1. `paragraphs` are lists of parts (a string, or `{ code: path }` drawn as code); `blocked` is whether Start is off (S3 to S6); `skip` whether "Keep the existing engine" is offered (the engine's marker is in the repo).
 * A path is in one paragraph only. When the list was cut, "and N more" ends the last paragraph.
 */
export function layoutNotice(l) {
  const state = layoutState(l);
  if (state === "s1") return null;
  const hidden = Math.max(0, l.all - l.groups.ours_edited.length - l.groups.no_hash.length - l.groups.foreign.length);
  const out = { state, paragraphs: [], blocked: state !== "s2", skip: l.engine };
  if (state === "s2") { out.paragraphs.push(["This project already has our engine. Starting again replaces the plan files we wrote: ", ...pathParts(l.replaced, 0), ". Your other files stay. We check the files when you press Start."]); return out; }
  const texts = [
    ["ours_edited", (paths, more) => ["Someone changed ", ...pathParts(paths, more), " after we wrote it. We will not overwrite your edits. Move or rename the file, or keep the existing engine."]],
    ["foreign", (paths, more) => [...pathParts(paths, more), " already exists and the cloud did not write it. We will not overwrite it. Move or rename it, then start again."]],
    ["no_hash", (paths, more) => ["This project has our engine, but it was installed before we recorded plan files, so we cannot tell if ", ...pathParts(paths, more), " was edited. We will not overwrite it. Move or rename the file, or keep the existing engine."]],
  ].filter(([k]) => l.groups[k].length > 0);
  texts.forEach(([k, say], i) => out.paragraphs.push(say(l.groups[k], i === texts.length - 1 ? hidden : 0)));
  return out;
}
const INSTALL_BY_ERROR = {
  layout_collision: layoutWords([]), repo_tree_unknown: "We couldn't read this repo's files, so the install can't start. Try again in a minute.",
  public_repo: "This repo is public, so the engine installs into its private repo instead. Set that up first, then start the install again.", repo_visibility_unknown: "We couldn't tell whether this repo is private, so the install can't start. Try again in a minute.", setup_phase: PLAN_BY_ERROR.setup_phase, forbidden: "Only owners and admins can start the install again.",
  setup_not_placed: "The project isn't placed on a machine yet.", engine_release_unset: "No engine release is available for this machine yet.",
  boss_login_missing: "Your GitHub login couldn't be read, so the install can't be signed. Reconnect GitHub, then start the install again.",
  github_unavailable: "GitHub couldn't be reached. Start the install again in a minute.", github_refused: "GitHub refused the read. Check the GitHub App's access to this repo, then start the install again.",
  not_configured: "The install can't be issued from here right now.",
  runner_update_required: "The runner on this machine is out of date. Update it, then start the install again.",
};
/** The words of a `layout_collision` refusal: the notice for the kinds the server named, else the older line with the paths. */
export const layoutRefusalText = (e) => {
  const l = readLayout(e);
  const n = l ? layoutNotice(l) : null;
  return n ? n.paragraphs.map(partsText).join(" ") : layoutWords(e ? e.paths : []);
};
/** Bug 7: a refused "Keep the existing engine" in words (the server's closed code, never its message). `reread` means the repo or the setup moved on, so the state is read again. */
export const ADOPT_BY_ERROR = {
  no_engine_install: "The engine's files are no longer in this repo, so there is nothing to keep. Check again.",
  setup_not_ready: "This setup has moved on. Reloading.",
  repo_tree_unknown: "We couldn't read this repo's files. Try again in a minute.",
  forbidden: "Only owners and admins can keep the existing engine.",
  not_found: "This setup no longer exists. Reloading.",
};
export const adoptRefusal = (e) => {
  const code = e && typeof e.code === "string" ? e.code : "";
  return { text: Object.hasOwn(ADOPT_BY_ERROR, code) ? ADOPT_BY_ERROR[code] : "The engine couldn't be kept. Try again.", reread: code === "no_engine_install" || code === "setup_not_ready" || code === "not_found" };
};
/** FU-313: a refused retry in words (the server's closed code, never its message); `reread` means the setup moved on, so the steps are read again. */
export const retryRefusal = (e) => {
  const code = e && typeof e.code === "string" ? e.code : "";
  return { text: code === "layout_collision" ? layoutRefusalText(e) : Object.hasOwn(INSTALL_BY_ERROR, code) ? INSTALL_BY_ERROR[code] : "The install couldn't be started again. Try again.", reread: code === "not_retryable" || code === "setup_phase" || code === "not_found", ...(code === "public_repo" ? { twin: true } : {}) };
};
/** D#845 live bug 6: a refused survey retry in words (the server's closed code, never its message). `reread` means the setup moved on or a survey already runs, so the steps are read again; `consent` opens the public repo's consent copy. A 429 says how long to wait (the Retry-After number only). */
export function surveyRetryRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (e && e.status === 429) return { text: "Just tried. " + retryWords(e.retryAfter), reread: false, consent: false };
  if (code === "not_retryable" || code === "setup_phase" || code === "not_found") return { text: "This setup has moved on. Reloading.", reread: true, consent: false };
  if (code === "survey_running") return { text: PLAN_BY_ERROR.survey_running, reread: true, consent: false };
  const r = surveyStartRefusal(e);
  if (r.consent) return { text: "", reread: false, consent: { sha7: r.sha7, machine: r.machine } };
  return { text: r.text, reread: false, consent: false };
}
/** D#845 bug 6: a refused "Write my own plan" at the failed survey, in fixed words (the server's closed code, never its message). `reread` means the setup moved on or a survey runs, so the steps are read again. */
export function surveyBlankRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (e && e.status === 429) return { text: "Just tried. " + retryWords(e.retryAfter), reread: false };
  if (code === "setup_phase" || code === "not_found") return { text: "This setup has moved on. Reloading.", reread: true };
  if (code === "survey_running") return { text: PLAN_BY_ERROR.survey_running, reread: true };
  if (code === "forbidden") return { text: PLAN_MEMBER, reread: false };
  return { text: "The empty plan couldn't be made. Try again.", reread: false };
}
/** FU-390: a refused Retry finishing in words (the server's closed code). `reread` means the setup moved on, so the steps are read again. */
export const finishRetryRefusal = (e) => {
  const code = e && typeof e.code === "string" ? e.code : "";
  return { text: code === "rate_limited" ? "Just tried. Wait a few seconds, then try again." : code === "finish_retry_limit" ? "Too many retries today. Remove the project or try again tomorrow." : code === "forbidden" ? ASK_RETRY : "Finishing couldn't be started again. Try again.", reread: code === "not_retryable" || code === "not_found" };
};
const GATE_NAMES = { plan_required: "plan_required", engine_quantity: "engine_quantity", account_held: "account_held", engine_plan_unavailable: "unavailable" };
/** What Approve's answer says beside the approval: the install started, or why it did not (the Engine plan's gate, or an install that could not be issued), in words. `lines` and the purchase `actions` are the project step's own. */
export function approveWords(res, ctx = {}) {
  const v = { lines: [], actions: [] };
  if (res && res.install_error && res.install_error.code === "public_repo") v.twin = true; // twin: the install needs a private repo, so the private-twin offer is shown (FU-479)
  if (res && res.install) v.lines.push("Approved. The install has started.");
  else if (res && res.gate) {
    v.lines.push("Approved. The install starts once the Engine plan covers this project.");
    planGate(v, Object.hasOwn(GATE_NAMES, res.gate.code) ? GATE_NAMES[res.gate.code] : "unavailable", ctx);
  } else if (res && res.install_error && res.install_error.code === "layout_collision") {
    // the reason is drawn under the Start button (`v.layout`), not up here
    v.layout = readLayout(res.install_error) || { groups: { ours_edited: [], no_hash: [], foreign: layoutPaths(res.install_error.paths) }, all: layoutPaths(res.install_error.paths).length, replaced: [], engine: false };
    v.lines.push("Approved. The install did not start. Nothing was changed. The reason is under Start the install.");
  } else v.lines.push("Approved. " + (res && res.install_error && Object.hasOwn(INSTALL_BY_ERROR, res.install_error.code) ? INSTALL_BY_ERROR[res.install_error.code] : "The install couldn't be started now.") + " Choose Start the install to try again.");
  return v;
}
/** The PRD drawn through the public hardened renderer and nothing else (script tags, script-scheme links and raw HTML stay text). The renderer stops at 64 KiB, so a longer PRD says so; the whole text is kept. */
export const prdView = (prd) => h("div", { class: "ob-prd", "data-testid": "ob-plan-prd-view" }, renderMarkdown(prd),
  new TextEncoder().encode(prd).length > MAX_MARKDOWN_BYTES ? h("p", { class: "ob-muted", "data-testid": "ob-plan-cut" }, "The preview stops at 64 KiB. The whole text is kept.") : "");
const hhmm = (at) => (at ? new Date(at) : new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** The approved view's line: who approved and when, or (a read with no name or time) the plain read-only line. */
export const approvedLine = (d) => (d.approvedAt && d.approvedBy ? "Approved " + hhmm(d.approvedAt) + " by " + d.approvedBy : "Approved. This plan is read-only.");

/**
 * Draws the plan review into `host`. `env`: { setupId, isAdmin, announce, signal, onChanged(), runAction(id), ctx() }. Stages: loading, failed, none (no draft), ready (a draft to edit, or an approved one to read).
 * A member reads; an owner or admin edits, saves, approves, and throws the plan away or starts over. Ticks and edits live in this closure only.
 */
export function mountPlanReview(host, env) {
  const url = "/api/v1/setups/" + encodeURIComponent(env.setupId) + "/draft";
  const S = { stage: "loading", d: null, prd: "", rows: [], prdRead: false, dirty: false, preview: false, note: "", err: "", conflict: false, busy: "", words: null, footEl: null, prdBox: null, layout: null, layoutErr: false };
  let dead = false, seq = 0, layoutSeq = 0;
  const admin = env.isAdmin();
  const say = (t) => env.announce(t);
  const editable = () => admin && S.d !== null && S.d.status === "draft";
  /** After a discard there is no draft to read but the setup is still at the plan step: Start over is offered then. */
  const planStep = () => { const s = env.ctx().setup; return !!s && s.phase === "plan"; };
  const btn = (id, label, fn, o = {}) => h("button", { type: "button", class: "ob-btn" + (o.primary ? " ob-btn-primary" : ""), "data-testid": "ob-plan-" + id, "data-focus": id, disabled: !!o.disabled || !!S.busy, onClick: fn }, label);
  const p = (t, id) => h("p", { class: "ob-muted", "data-testid": "ob-plan-" + id }, t);
  const tick = (id, label, on, set) => h("label", { class: "ob-preset" }, h("input", { type: "checkbox", checked: on, disabled: !!S.busy, "data-testid": "ob-plan-" + id, onChange: (ev) => { set(ev.target.checked); foot(); } }), h("span", null, label));
  const box = (label) => label.querySelector("input");
  const touch = () => { S.dirty = true; S.note = ""; foot(); };
  const rowEdited = (r) => { r.read = false; if (r.box) r.box.checked = false; touch(); };
  const adopt = (d, mine) => {
    S.d = d;
    if (!mine) { S.prd = d.prd; S.rows = d.rows.map((r) => ({ ...r, read: false, box: null })); S.prdRead = false; S.dirty = false; }
    S.conflict = false; S.err = "";
  };
  /** `quiet` is a re-read for a setup change: it changes nothing on screen unless the draft itself moved, so edits, ticks and notes survive the window being focused again. */
  async function read(keep, quiet) {
    const mark = ++seq;
    let body = null;
    try { body = await api("GET", url, undefined, env.signal); }
    catch (e) {
      if (e && e.name === "AbortError") return;
      if (mark !== seq || dead || (quiet && !(e && e.status === 404))) return;
      if (e && e.status === 404) { S.stage = "none"; S.d = null; } else S.stage = "failed";
      if (env.onDraft) env.onDraft(S.stage === "none");
      draw();
      return;
    }
    if (mark !== seq || dead) return;
    const d = readDraft(body);
    if (env.onDraft) env.onDraft(false);
    if (quiet && d && S.stage === "ready" && S.d && d.version === S.d.version && d.status === S.d.status && d.phase === S.d.phase) return;
    if (!d) S.stage = "failed";
    else {
      const mine = keep && d.status === "draft" && d.phase === "plan";
      S.stage = "ready"; adopt(d, mine);
      if (mine) S.dirty = true;
    }
    draw();
    loadLayout();
  }
  /** One write: busy while it runs, its refusal in words, and the version lock handled in one place. */
  async function act(fn, word) {
    S.busy = word; S.err = ""; S.words = null; draw();
    let out;
    try { out = await fn(); }
    catch (e) {
      if (e && e.name === "AbortError") return undefined;
      const r = draftRefusal(e);
      S.err = r.text; S.conflict = r.conflict;
      if (r.reload) env.onChanged();
      say(r.text);
    }
    S.busy = "";
    if (!dead) draw();
    return out;
  }
  const post = (action, body) => api("POST", url + "/" + action, body, env.signal);
  async function save() {
    const out = await act(() => api("PUT", url, { version: S.d.version, prd_md: S.prd, roadmap: toRoadmap(S.rows) }, env.signal), "Saving…");
    if (!out) return;
    S.d.version = out.version; S.dirty = false; S.note = "Saved " + hhmm(); say(S.note); draw("save");
  }
  async function approve(again) {
    const body = { version: S.d.version, ...(S.d.mode === "public" && !again ? { reviewed_row_keys: S.rows.map((r) => r.key), prd_reviewed: S.prdRead } : {}) };
    const out = await act(() => post("approve", body), "Approving…");
    if (!out) return;
    const words = approveWords(out, env.ctx());
    say(words.lines[0]);
    if (env.onPublicRepo) env.onPublicRepo(words.twin);
    env.onChanged();
    await read(false);
    S.words = words;
    if (words.layout) { S.layout = words.layout; S.layoutErr = false; }
    draw();
  }
  async function discard() {
    if (!(await confirmAction("Discard this plan? Nothing is installed until you write another."))) return;
    if (await act(() => post("discard"), "Working…")) { say("The plan was discarded."); env.onChanged(); await read(false); }
  }
  async function blank() {
    if (S.d && !(await confirmAction("Replace this plan with an empty one that you write yourself?"))) return;
    if (await act(() => post("blank"), "Working…")) { say("An empty plan is ready."); env.onChanged(); await read(false); }
  }
  async function restart() {
    const fromInterview = S.d && S.d.source === "interview" && env.ctx().setup.kind === "new";
    if (!(await confirmAction(fromInterview ? "Throw this plan away and start the project interview again?" : "Throw this plan away and run the survey again?"))) return;
    // FU-396: a twin's (public-rules) survey needs the person's consent again. A draft that reads "public" asks first; with no draft to read, the server's consent refusal opens the same card, and the consent is sent only if it is accepted.
    let body;
    if (!fromInterview && S.d && S.d.mode === "public") {
      if (!(await confirmAction(surveyConsentCopy(null, null) + " Start the survey?"))) return;
      body = { consent: SURVEY_CONSENT_VALUE };
    }
    let ask = null;
    let out = await act(async () => {
      try { return await post("restart", body); } catch (e) {
        if (!body && e && e.code === "public_survey_consent_required") { ask = e; return undefined; }
        throw e;
      }
    }, "Working…");
    if (ask) {
      if (!(await confirmAction(surveyConsentCopy(ask.sha7, ask.machine) + " Start the survey?"))) return;
      out = await act(() => post("restart", { consent: SURVEY_CONSENT_VALUE }), "Working…");
    }
    if (out) { say(fromInterview ? "The plan was thrown away. You can start the interview again." : "The survey started again."); env.onChanged(); if (fromInterview) await read(false); }
  }
  function prdSection() {
    const count = h("span", { "data-testid": "ob-plan-count" });
    const upd = () => { count.textContent = cp(S.prd).toLocaleString("en-US") + " of 200,000 characters"; };
    upd();
    const prdTick = editable() && S.d.mode === "public" ? tick("prd-read", "I've read the PRD", S.prdRead, (v) => { S.prdRead = v; }) : "";
    if (prdTick) S.prdBox = box(prdTick);
    const area = h("textarea", { class: "ob-input ob-prd-edit", rows: 12, value: S.prd, disabled: !!S.busy, "data-testid": "ob-plan-prd", onInput: (ev) => { S.prd = ev.target.value; upd(); S.prdRead = false; if (S.prdBox) S.prdBox.checked = false; touch(); } });
    return h("section", { "aria-label": "Product requirements" }, h("h4", { class: "ob-sub" }, "PRD"),
      editable() && !S.preview ? h("label", { class: "ob-label" }, "Product requirements (markdown)", area) : prdView(S.prd),
      editable() ? h("div", null, count, " ", btn("preview", S.preview ? "Edit the PRD" : "Preview the PRD", () => { S.preview = !S.preview; draw("preview"); })) : "", prdTick);
  }
  function rowView(r, i) {
    if (!editable()) return h("li", { class: "ob-row", "data-testid": "ob-plan-row" }, h("strong", null, r.key + ": " + r.title), " " + r.size + (r.keep ? "" : " · dropped"), r.deps ? h("p", { class: "ob-muted" }, "Depends on " + r.deps) : "", r.summary ? h("p", { class: "ob-muted" }, r.summary) : "");
    const field = (label, name, area) => h("label", { class: "ob-label" }, label, h(area ? "textarea" : "input", { class: "ob-input", type: area ? null : "text", rows: area ? 2 : null, value: r[name], disabled: !!S.busy, "data-testid": "ob-plan-" + name, onInput: (ev) => { r[name] = ev.target.value; rowEdited(r); } }));
    const size = h("label", { class: "ob-label" }, "Size", h("select", { class: "ob-input", disabled: !!S.busy, "data-testid": "ob-plan-size", onChange: (ev) => { r.size = ev.target.value; rowEdited(r); } }, ["S", "M", "L"].map((z) => h("option", { value: z, selected: r.size === z }, z))));
    const keep = h("label", { class: "ob-preset" }, h("input", { type: "checkbox", checked: r.keep, disabled: !!S.busy, "data-testid": "ob-plan-keep", onChange: (ev) => { r.keep = ev.target.checked; rowEdited(r); } }), h("span", null, "Keep this row"));
    const seen = S.d.mode === "public" ? tick("row-read", "Reviewed", r.read, (v) => { r.read = v; }) : "";
    if (seen) r.box = box(seen);
    return h("li", { class: "ob-row", "data-testid": "ob-plan-row" }, h("fieldset", { class: "ob-fieldset" }, h("legend", null, "Row " + (i + 1) + (r.key ? ": " + r.key : "")),
      field("Key", "key"), field("Title", "title"), field("Summary", "summary", true), size, field("Depends on (row keys, separated by commas)", "deps"), keep, seen,
      btn("remove", "Remove this row", () => { S.rows.splice(i, 1); S.dirty = true; S.note = ""; draw("add"); })));
  }
  function addRow() {
    const used = new Set(S.rows.map((r) => r.key));
    let n = 1;
    while (used.has("R" + n)) n++;
    S.rows.push({ key: "R" + n, title: "", summary: "", size: "M", deps: "", keep: true, read: false, box: null });
    S.dirty = true; S.note = "";
    draw("add");
  }
  /** Bug 7: whether Start is on offer now: an approved plan at the plan step, for an owner or admin. */
  const startOffered = () => admin && S.d !== null && S.d.status === "approved" && S.d.phase === "plan";
  /** The repository read, fresh: on load, when the person returns to the tab and on "Check again". A failed read says so and leaves Start as it was: with no notice shown yet Start stays on (the server checks again when it is pressed), and a notice already shown (a clash) is KEPT, so Start stays off while the server would still refuse. */
  async function loadLayout() {
    if (dead || !startOffered()) return;
    const mark = ++layoutSeq;
    let body = null;
    try { body = await api("GET", "/api/v1/setups/" + encodeURIComponent(env.setupId) + "/layout", undefined, env.signal); }
    catch (e) {
      if (e && e.name === "AbortError") return;
      if (mark !== layoutSeq || dead) return;
      S.layoutErr = true; foot(); return;
    }
    if (mark !== layoutSeq || dead) return;
    const read = readLayout(body);
    // an answer that is not the shape is a failed read too: the last known notice stays
    if (read !== null) S.layout = read;
    S.layoutErr = read === null;
    foot();
  }
  const partNodes = (parts) => parts.map((x) => (typeof x === "string" ? x : h("code", null, x.code)));
  /** The notice directly under the Start button, in the same card. */
  function layoutBlock() {
    if (!startOffered()) return "";
    const recheck = h("button", { type: "button", class: "ob-btn ob-btn-text", "data-testid": "ob-plan-recheck", disabled: !!S.busy, onClick: () => loadLayout() }, "Check again");
    if (S.layoutErr && S.layout === null) return h("div", { class: "ob-layout", "data-testid": "ob-layout", "data-state": "unknown", role: "status" }, h("p", { class: "ob-muted", "data-testid": "ob-layout-text" }, "We couldn't read this repo's files to check them. The check runs again when you press Start."), recheck);
    const n = S.layout ? layoutNotice(S.layout) : null;
    if (!n) return "";
    return h("div", { class: "ob-layout", "data-testid": "ob-layout", "data-state": n.state, role: "status" }, ...n.paragraphs.map((parts) => h("p", { class: n.blocked ? "ob-error" : "ob-muted", "data-testid": "ob-layout-text" }, ...partNodes(parts))),
      // the last check is shown; the newest one failed
      ...(S.layoutErr ? [h("p", { class: "ob-muted", "data-testid": "ob-layout-stale" }, "We couldn't refresh this check, so what is shown is from the last time it worked.")] : []), recheck,
      // offered only when the engine's own install is in the repo; never a disabled button or a hint when it is not
      ...(n.skip ? [h("div", { class: "ob-layout-skip" }, btn("skip", "Keep the existing engine", keepEngine), h("p", { class: "ob-muted", "data-testid": "ob-plan-skip-help" }, "Finish setup with the engine already in this project. Nothing is installed or changed."))] : []));
  }
  /** Bug 7: "Keep the existing engine": finishes the setup with the engine already in the repo (no install, nothing written). Single-flight through `act`'s busy flag. */
  async function keepEngine() {
    S.busy = "Working…"; S.err = ""; draw();
    let done = false;
    try { await api("POST", "/api/v1/setups/" + encodeURIComponent(env.setupId) + "/adopt-engine", undefined, env.signal); done = true; }
    catch (e) {
      if (e && e.name === "AbortError") return;
      const r = adoptRefusal(e);
      S.err = r.text; say(r.text);
      S.busy = "";
      if (r.reread) { env.onChanged(); loadLayout(); }
    }
    S.busy = "";
    if (done) { say("Kept the existing engine."); env.onChanged(); }
    if (!dead) draw();
  }
  const layoutBlocked = () => { const n = S.layout && startOffered() ? layoutNotice(S.layout) : null; return n !== null && n.blocked; };
  function foot() {
    if (dead || !S.footEl || !S.d) return;
    const { save: bad, approve: stop } = planProblems(S.prd, S.rows);
    const ticked = S.d.mode !== "public" || (S.prdRead && S.rows.every((r) => r.read));
    const hint = S.dirty ? "Save your changes before you approve." : !ticked ? "Tick every item as read to approve." : "";
    S.footEl.replaceChildren(
      ...(editable() ? [bad.length + stop.length ? h("ul", { class: "ob-issues", "data-testid": "ob-plan-problems", "aria-label": "To fix" }, [...bad, ...stop].map((t) => h("li", null, t))) : "",
        h("p", { class: "ob-muted", "data-testid": "ob-plan-status" }, S.busy || (S.dirty ? "Unsaved changes" : S.note)),
        btn("save", "Save changes", save, { disabled: !S.dirty || bad.length > 0 || S.conflict }),
        btn("approve", "Approve the plan", () => approve(false), { primary: true, disabled: S.dirty || bad.length + stop.length > 0 || !ticked || S.conflict }), hint ? p(hint, "hint") : ""] : []),
      ...(startOffered() ? [btn("install", "Start the install", () => approve(true), { primary: true, disabled: layoutBlocked() }), layoutBlock()] : []));
  }
  function draw(focus) {
    if (dead) return;
    const body = [];
    if (S.err) body.push(h("p", { class: "ob-error", role: "alert", "data-testid": "ob-plan-error" }, S.err));
    if (S.conflict) body.push(btn("theirs", "Load theirs", () => read(false), { primary: true }), btn("mine", "Keep mine", () => read(true)));
    if (S.stage === "loading") body.push(p("Loading the plan…", "loading"));
    else if (S.stage === "failed") body.push(p("The plan couldn't be loaded.", "load-failed"), btn("retry", "Try again", () => { S.stage = "loading"; draw(); read(false); }, { primary: true }));
    else if (S.stage === "none") body.push(p(PLAN_NONE, "none"), ...(admin ? [btn("blank", "Write my own", blank, { primary: true }), ...(planStep() && env.ctx().setup.kind !== "new" ? [btn("restart", "Start over", restart)] : [])] : [p(PLAN_MEMBER, "member")]));
    else {
      S.footEl = h("div", { "data-testid": "ob-plan-foot" });
      if (S.d.mode === "public") body.push(h("p", { class: "ob-error", "data-testid": "ob-plan-banner" }, PUBLIC_BANNER));
      if (!admin) body.push(p(PLAN_MEMBER, "member"));
      if (S.d.source === "interview") body.push(p("Drafted from your project interview.", "from-interview"));
      if (S.d.status === "approved") body.push(p(approvedLine(S.d), "approved"));
      if (S.words) body.push(...S.words.lines.map((t) => p(t, "result")), ...S.words.actions.filter((a) => a.run).map((a) => btn("buy-" + a.id, a.label, () => env.runAction(a.id), { primary: true })));
      body.push(prdSection(), h("h4", { class: "ob-sub" }, "Roadmap"), S.rows.length ? h("ul", { class: "ob-issues", "aria-label": "Roadmap rows" }, S.rows.map(rowView)) : p("There are no rows yet.", "no-rows"),
        editable() ? btn("add", "Add a row", addRow) : "", S.footEl);
      if (editable()) body.push(btn("discard", "Discard this plan", discard), btn("blank", "Write my own", blank), btn("restart", "Start over", restart));
    }
    host.replaceChildren(h("div", { class: "ob-plan", "data-testid": "ob-plan", "data-route": "onboarding/plan-review", "data-stage": S.stage, "data-source": S.d ? S.d.source : "" }, body));
    if (S.stage === "ready") foot();
    const f = focus && host.querySelector('[data-focus="' + focus + '"]');
    if (f) f.focus();
  }
  draw();
  read(false);
  // coming back to the tab reads the repository again: the person may have moved or renamed a file meanwhile
  const onShow = () => { if (typeof document !== "undefined" && document.visibilityState === "visible") loadLayout(); };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", onShow);
  return { refresh() { if (!S.dirty && !S.busy) read(false, true); }, destroy() { dead = true; if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", onShow); host.replaceChildren(); } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D#845 ON-12: the door into the project interview, for a new project's setup. A button opens the interview app with the setup (it fixes the repository and links the session to the setup); when that setup already has
// a live interview, a resume card says so first. The test ids and `data-route` markers are stable: the journey tests drive the door, the card and the plan review by them.
/** The setup's own live interview from the list the interview routes serve (`sessions`), or null. Another setup's, a finished one and a malformed row never count. */
export function liveInterviewFor(body, setupId) {
  const rows = body && Array.isArray(body.sessions) ? body.sessions : [];
  return rows.find((r) => r && r.setup_id === setupId && (r.status === "active" || r.status === "capped")) || null;
}
/** What the door shows. A viewer who cannot open the app sees nothing, and a plain member sees who to ask (the server refuses a member's start too). Until both reads settle it is "checking" (Start stays disabled, so a quick click cannot start a second interview); then "unconfigured" (no template bundle on this deploy: only Write my own), "resume" or "start". A failed read is "start" with a plain note, so the door is never stuck. */
export function interviewDoorView(s) {
  if (!s.canOpen) return { kind: "none", note: "" };
  if (!s.isAdmin) return { kind: "member", note: "" };
  if (!s.settled) return { kind: "checking", note: "" };
  if (s.unconfigured) return { kind: "unconfigured", note: "" };
  if (s.live) return { kind: "resume", note: "" };
  return { kind: "start", note: s.failed ? "Couldn't check for an interview in progress. You can still start one." : "" };
}
/** Draws the door into `host`. `env`: { setupId, isAdmin(), canOpen(id), openApp(id, arg), announce, onChanged(), signal }. Returns { refresh, destroy }. */
export function mountInterviewDoor(host, env) {
  const S = { live: null, settled: false, failed: false, unconfigured: false, busy: false, err: "" };
  let dead = false;
  const open = () => env.openApp(INTERVIEW_APP, { setup_id: env.setupId });
  const btn = (id, label, fn) => h("button", { type: "button", class: "ob-btn ob-btn-primary", "data-testid": "ob-interview-" + id, disabled: S.busy, onClick: fn }, label);
  async function writeOwn() {
    S.busy = true; S.err = ""; draw();
    try { await api("POST", "/api/v1/setups/" + encodeURIComponent(env.setupId) + "/draft/blank", undefined, env.signal); S.busy = false; env.announce("An empty plan is ready."); env.onChanged(); return; }
    catch (e) { if (e && e.name === "AbortError") return; S.busy = false; S.err = "The empty plan couldn't be made. Try again."; env.announce(S.err); }
    draw();
  }
  function draw() {
    if (dead) return;
    const v = interviewDoorView({ canOpen: env.canOpen(INTERVIEW_APP), isAdmin: env.isAdmin(), settled: S.settled, failed: S.failed, unconfigured: S.unconfigured, live: S.live });
    const body = v.kind === "none" ? []
      : v.kind === "member" ? [h("p", { class: "ob-muted", "data-testid": "ob-interview-member" }, "Ask an owner or admin to start the interview.")]
      : v.kind === "checking" ? [h("p", { class: "ob-muted", role: "status" }, "Checking for an interview in progress…"), h("button", { type: "button", class: "ob-btn ob-btn-primary", disabled: true, "data-testid": "ob-interview-checking" }, "Checking…")]
      : v.kind === "unconfigured" ? [h("p", { class: "ob-muted", "data-testid": "ob-interview-unconfigured" }, "The project interview is not set up here yet."), btn("write-own", "Write my own", writeOwn), ...(S.err ? [h("p", { class: "ob-error", role: "alert", "data-testid": "ob-interview-error" }, S.err)] : [])]
      : v.kind === "resume"
        ? [h("div", { class: "ob-card", "data-testid": "ob-interview-resume", "data-route": "onboarding/interview-resume" }, h("p", { class: "ob-muted" }, "Your project interview is in progress. Pick up where you left off."), btn("continue", "Continue the interview", open))]
        : [h("p", { class: "ob-muted" }, "Answer a few questions about the project, and the plan is drafted from your answers."), ...(v.note ? [h("p", { class: "ob-muted", "data-testid": "ob-interview-note" }, v.note)] : []), btn("start", "Start the project interview", open)];
    host.replaceChildren(h("div", { class: "ob-interview", "data-testid": "ob-interview-door", "data-route": "onboarding/interview-door", "data-state": v.kind === "none" ? "start" : v.kind }, body));
  }
  async function read() {
    const [live, manifests] = await Promise.allSettled([api("GET", "/api/v1/interview-sessions?live=true&limit=5", undefined, env.signal), api("GET", "/api/v1/interview-manifests", undefined, env.signal)]);
    if (dead) return;
    const lost = [live, manifests].filter((r) => r.status === "rejected").map((r) => r.reason);
    if (lost.some((e) => e && e.name === "AbortError")) return;
    S.unconfigured = lost.some((e) => e && e.code === "interview_unconfigured");
    S.live = live.status === "fulfilled" ? liveInterviewFor(live.value, env.setupId) : null;
    S.failed = !S.unconfigured && lost.length > 0;
    S.settled = true;
    draw();
  }
  draw();
  if (env.isAdmin()) read(); else S.settled = true;
  return { refresh() { if (env.isAdmin()) return read(); }, destroy() { dead = true; host.replaceChildren(); } };
}

// D#845 ON-10e2b: the survey's start card. A setup waiting at the survey with no run shows "Start the survey". For a private repo that starts it. A public repo's start answers 409 `public_survey_consent_required`
// (with the commit's first seven characters and the machine's name), and the card then shows the fixed consent copy and a second button that sends the consent. Nothing is stored in the browser.
export const SURVEY_CONSENT_VALUE = "public_repo_v1";
const SHA7_RE = /^[0-9a-f]{7}$/;
/** The consent copy (fixed wording). A commit that could not be read is "its latest commit"; a missing machine name is "your machine". */
export const surveyConsentCopy = (sha7, machine) =>
  "This repo is public. The survey reads its code at " + (typeof sha7 === "string" && SHA7_RE.test(sha7) ? sha7 : "its latest commit") + " on " + (typeof machine === "string" && machine !== "" ? machine : "your machine") +
  " and sends it to Claude. Anyone can propose changes to a public repo, so the plan it drafts may reflect text you didn't write. You'll review every item before anything is approved.";
/**
 * A refused survey start in words, by the server's closed code (never its message). `consent` is true for the code that opens the consent card, with the facts it names. Anything else is the plain failure.
 */
export function surveyStartRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  const machine = e && typeof e.machine === "string" && e.machine !== "" ? e.machine : "";
  if (code === "public_survey_consent_required") return { consent: true, sha7: e.sha7, machine, text: "" };
  if (code === "survey_needs_runner_update") return { consent: false, text: "Update fx-runner on " + (machine || "your machine") + " to survey a public repo." };
  if (code === "survey_needs_machine_owner") return { consent: false, text: "This machine's Claude login belongs to someone else on your team." };
  if (code === "survey_running") return { consent: false, text: PLAN_BY_ERROR.survey_running, reload: true };
  if (code === "forbidden") return { consent: false, text: PLAN_MEMBER };
  if (Object.hasOwn(PLAN_BY_ERROR, code)) return { consent: false, text: PLAN_BY_ERROR[code], reload: code === "setup_phase" };
  const own = e && (e.status === 0 || e.kind === "server_error") && typeof e.message === "string" && e.message !== "";
  return { consent: false, text: own ? e.message : "The survey didn't start. Try again, or write your own plan." };
}
/** Draws the start card into `host`. `env`: { setupId, isAdmin, announce, signal, onChanged() }. Returns { destroy }. A member sees the owner-or-admin line and no button. */
export function mountSurveyStart(host, env) {
  const S = { consent: null, err: "", busy: false };
  let dead = false;
  const admin = env.isAdmin();
  const btn = (id, label, fn) => h("button", { type: "button", class: "ob-btn ob-btn-primary", "data-testid": "ob-survey-" + id, disabled: S.busy, onClick: fn }, label);
  async function start(consented) {
    S.busy = true; S.err = ""; draw();
    try {
      await api("POST", "/api/v1/setups/" + encodeURIComponent(env.setupId) + "/survey/start", consented ? { consent: SURVEY_CONSENT_VALUE } : undefined, env.signal);
      S.busy = false; env.announce("The survey started."); env.onChanged(); return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      const r = surveyStartRefusal(e);
      S.busy = false;
      if (r.consent && !consented) S.consent = { sha7: r.sha7, machine: r.machine };
      else S.err = r.consent ? "The survey didn't start. Try again, or write your own plan." : r.text;
      if (S.err) env.announce(S.err);
      if (r.reload) env.onChanged();
    }
    if (!dead) draw();
  }
  function draw() {
    if (dead) return;
    const body = [];
    if (!admin) body.push(h("p", { class: "ob-muted", "data-testid": "ob-survey-member" }, PLAN_MEMBER));
    else if (S.consent) body.push(h("p", { class: "ob-muted", "data-testid": "ob-survey-copy" }, surveyConsentCopy(S.consent.sha7, S.consent.machine)), btn("consent", "Start the survey", () => start(true)));
    else body.push(btn("start", "Start the survey", () => start(false)));
    if (S.err) body.push(h("p", { class: "ob-error", role: "alert", "data-testid": "ob-survey-error" }, S.err));
    host.replaceChildren(h("div", { class: "ob-survey", "data-testid": "ob-survey", "data-stage": S.consent ? "consent" : "start" }, body));
  }
  draw();
  return { destroy() { dead = true; host.replaceChildren(); } };
}
