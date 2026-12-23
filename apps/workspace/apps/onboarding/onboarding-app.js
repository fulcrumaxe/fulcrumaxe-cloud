// D#37 WS-F9a: the Onboarding app. Two tracks, read from GET /api/v1/onboarding (`tracks`): the pipeline track's six steps (this file) and, since D#845 ON-6,
// the engine track's seven (onboarding-engine.js). The first visit offers the choice; "Add the other track" stays while only one is chosen.
//
// Rules this file keeps:
//   * Progress belongs to the server. The current step is the first one whose completed_at is null, the times shown
//     are the server's, and nothing here computes, stores (no web storage) or writes progress. The app re-reads when
//     its window regains focus (which is how a hand-off returns), when a preview settles, and on the shell's live
//     events for what steps 1 and 2 stand for (the model key, the GitHub App install). Those two steps can reopen,
//     so a step that was done may be open again on the next read. While one is open, step 3's panel is not mounted.
//   * Choosing a plan never waits for the earlier steps. While `pay` is open, a secondary action (on the screen, and on
//     step 3 beside the preview) opens the same plan picker under step 4, whatever step is current. The preview stays
//     optional: once the server reports it skipped (a plan is chosen and no preview finished) it shows "Skipped", has no
//     Start button, and does not count as open. The wording is in TEXT; the two places it is offered are in render().
//   * Steps 1, 2 and 5 only open the app that does the step. Step 3 is onboarding-preview.js. Step 4 is the gate's own
//     plan picker (FULCSubscriptionGate.mountPlans), not a copy. Step 6 opens Runs, where the first pull request shows; it is Done or Up next by its time, with no text of its own.
//   * Every node comes from h(); the server's text is never parsed as markup.
import { h, timeNode, confirmAction } from "../_lib/dom.js";
import { api, ApiFailure, isBillingRedirect } from "../_lib/api.js";
import { engineLiveEnded, isOpenStep, openStepCount, parseTracks, primaryTrack, shownTracks } from "../../core/onboarding-mode.js";
import { on, onRefresh } from "../../core/cloud-live.js";
import { mountPreview } from "./onboarding-preview.js";

const LABELS = {
  model_key: "Add your model key",
  readonly_app: "Install the GitHub App (read-only)",
  preview: "Try a free preview",
  pay: "Choose a plan",
  write_app: "Install the GitHub App (write)",
  first_pr: "Get your first pull request",
};
const HANDOFF = { model_key: ["model-key", "Open Model Key"], readonly_app: ["repos", "Open Repos"], write_app: ["repos", "Open Repos"], first_pr: ["runs", "Open Runs"] };
// Domain events after which step 1 or 2 may have changed.
// (D#845: a setup that moved, too: it changes what the engine track's steps show.)
const LIVE_EVENTS = ["model_connection.changed", "model_connection.broken", "installation.changed", "setup.changed"];
// The repo list step 3 offers follows the account's repos too (a detach or a sync changes it without changing a step),
// so this event re-reads that list only, not the steps.
const REPO_EVENT = "repos.changed";
const TEXT = {
  skipAhead: "Skip ahead: choose a plan",
  skipPreview: "Skip the preview and choose a plan",
  skipped: "Skipped",
};
const FORBIDDEN = "Only owners and admins can see setup progress.";
const LOAD_FAILED = "Your setup progress couldn't be loaded.";
const ENGINE_UNREADABLE = "The engine setup couldn't be loaded.";
// A part of the page that did not arrive: the browser keeps a failed import(), so no button on this page can fetch it again and none is offered.
const PART_UNAVAILABLE = "Part of this page could not be loaded. Reload the page to see it.";
const CHOICE = { engine: "Run the engine on my machine or server", pipeline: "Let the cloud run builds" };
const ADD_OTHER = "Add the other track";
const CHOICE_FAILED = "Your choice couldn't be saved. Try again.";
// The engine track's words live in onboarding-engine.js, fetched only when that track is on screen (a static import would be one more boot request).
let engineModule = null;
const loadEngine = () => (engineModule = engineModule || import("./onboarding-engine.js").catch((e) => { engineModule = null; throw e; }));
const CHOICE_TITLE = "Choose how to set up your workspace";
/** An optional read: a failure leaves that detail out (the steps then show their generic state); only an abort passes through. */
const soft = (p) => p.catch((e) => { if (e && e.name === "AbortError") throw e; return null; });

const REPO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The repo another app (the Team app) asked this one to open at the project step: a repo id, or "". It is untrusted, and the picker uses it only when its own list holds that id. */
const wantedRepo = (arg) => (arg && typeof arg === "object" && typeof arg.repo_id === "string" && REPO_ID.test(arg.repo_id.toLowerCase()) ? arg.repo_id.toLowerCase() : "");

function mountOnboarding(host, launchArg) {
  let wanted = wantedRepo(launchArg);
  const abort = new AbortController();
  const st = { steps: null, parsed: null, eng: null, error: "", ctx: {}, price: null, choosing: false, choiceError: "", planBusy: false, planNote: "", planLink: false };
  let destroyed = false, busy = false, again = false, preview = null, payShown = false, picker = null, installPanel = null, installKey = "", survey = null, surveyKey = "", interview = null, interviewKey = "", twinChoice = null, twinKey = "", publicTwin = null, publicTwinKey = "", publicTwinPanel = null, plan = null, planFor = "";
  // The plan picker opens once, into payHost, and stays until pay is done. The server decides when pay is done.
  function showPlans() {
    if (payShown) return;
    payShown = true;
    if (window.FULCSubscriptionGate) window.FULCSubscriptionGate.mountPlans(payHost, !!window.currentIsAdmin);
  }
  function choosePlan() {
    showPlans();
    render();
    payHost.focus();
    if (payHost.scrollIntoView) payHost.scrollIntoView({ block: "nearest" });
  }
  const planButton = (label, testid) => h("button", { type: "button", class: "ob-btn", "data-testid": testid, onClick: choosePlan }, label);
  const openApp = (id, arg) => window.FULCWM && (arg === undefined ? window.FULCWM.open(id) : window.FULCWM.open(id, arg));

  const title = h("h2", { class: "ob-title", tabindex: -1, "data-testid": "ob-title" }, "Set up your workspace");
  const live = h("p", { class: "ob-live", role: "status", "aria-live": "polite", "data-testid": "ob-live" });
  const errorEl = h("div", { class: "ob-error", role: "alert", "data-testid": "ob-error" });
  const body = h("div", { class: "ob-body" });
  const previewHost = h("div", { class: "ob-panel", "data-no-preview": "" });
  const payHost = h("div", { class: "ob-panel", tabindex: -1, "data-testid": "ob-pay-panel" });
  // D#845 ON-7b: the project step's picker keeps its own state, so its host outlives every redraw of the body.
  const projectHost = h("div", { class: "ob-panel", "data-testid": "ob-project-host" });
  const installHost = h("div", { class: "ob-panel", "data-testid": "ob-install-host" });
  // D#845 ON-11b: the plan review keeps its edits and ticks in the same way, so its host outlives every redraw too.
  const planHost = h("div", { class: "ob-panel", "data-testid": "ob-plan-host" });
  const surveyHost = h("div", { class: "ob-panel", "data-testid": "ob-survey-host" });
  const interviewHost = h("div", { class: "ob-panel", "data-testid": "ob-interview-host" }); // D#845 ON-12: the door into the project interview, for a new project's setup
  const twinHost = h("div", { class: "ob-panel", "data-testid": "ob-twin-choice-host" }); // D#845 ON-27e (FU-297): the twin's plan choice, drawn for the setup's own repo
  const publicTwinHost = h("div", { class: "ob-panel", "data-testid": "ob-public-twin-host" }); // FU-479: the private-twin offer in the install step, after a public repo's install is refused
  // The scrolling region is itself focusable, so the keyboard can scroll it when no control is on screen.
  host.replaceChildren(h("div", { class: "ob-app", role: "region", "aria-label": "Setup progress", tabindex: 0, "data-testid": "ob-app" }, title, live, errorEl, body));

  function stepAction(step) {
    if (HANDOFF[step]) {
      const [app, label] = HANDOFF[step];
      return h("button", { type: "button", class: "ob-btn ob-btn-primary", "data-testid": "ob-open-" + app, onClick: () => openApp(app) }, label);
    }
    if (step === "preview" && !preview) {
      preview = mountPreview(previewHost, { openApp, announce: (t) => (live.textContent = t), onSettled: load, onChoosePlan: choosePlan, canChoosePlan: () => !!st.steps && st.steps.find((s) => s.step === "pay")?.completed_at === null });
    }
    if (step === "pay") showPlans();
    return null;
  }

  // renderBody() re-appends the picker's host (and the other panel hosts) to the body, and moving a node out of the document drops focus to <body> even though the node comes straight back.
  // So the control that held focus inside a panel host (the picker's stage heading, say) is remembered and given focus again once the render is done.
  const panelHosts = () => [projectHost, installHost, planHost, surveyHost, interviewHost, twinHost, publicTwinHost];
  const render = (reread) => {
    const held = document.activeElement;
    const keep = held && held !== document.body && panelHosts().some((x) => x.contains(held)) ? held : null;
    renderBody(); syncPicker(); syncInstall(); syncSurvey(); syncInterview(reread === true); syncTwinChoice(); syncPublicTwin(); syncPlan(reread === true); restoreFocus();
    if (keep && keep.isConnected && (!document.activeElement || document.activeElement === document.body)) keep.focus({ preventScroll: true });
  };
  /** D#845 ON-20b: the install panel is mounted for one setup's open pull request and goes when the step moves on or the pull request is another's. */
  function syncInstall() {
    const step = st.parsed && st.parsed.engine && shownTracks(st.parsed).includes("engine") ? st.parsed.engine.find((s) => s.step === "install") : null;
    const key = !destroyed && st.eng && step && step.state === "active" && step.pr_state === "open" ? step.setup_id + ":" + step.pr_number : "";
    if (installKey === key) return;
    if (installPanel) { installPanel.destroy(); installPanel = null; }
    installKey = key;
    if (key) installPanel = st.eng.mountInstallPanel(installHost, { setupId: step.setup_id, announce: (t) => (live.textContent = t), isAdmin: () => window.currentIsAdmin !== false, onChanged: load, signal: abort.signal });
  }
  /** "See that setup" on the picker's setup_exists refusal: the page reads again for the setup the server named (not the one it last showed), and says so only when that is the setup it now shows. */
  async function openSetup(id) {
    await load();
    const cur = st.parsed ? st.parsed.setup : null;
    if (cur && id && cur.id.toLowerCase() === id) live.textContent = "Showing the setup for this repo";
  }
  /** The picker is mounted while the project step is open and its plan gate is clear (an owner or admin only), and goes when the step moves on. */
  function syncPicker() {
    const step = st.parsed && st.parsed.engine && shownTracks(st.parsed).includes("engine") ? st.parsed.engine.find((s) => s.step === "project") : null;
    const want = !destroyed && !!st.eng && !!step && step.state === "active" && !step.plan_gate && window.currentIsAdmin !== false;
    if (!want && picker) { picker.destroy(); picker = null; }
    else if (want && !picker) picker = st.eng.mountProjectPicker(projectHost, { wanted: () => wanted, wantedDone: () => { wanted = ""; }, announce: (t) => (live.textContent = t), openApp, canOpen, runAction: runPlanAction, onPlaced: load, openSetup, search: window.location.search, signal: abort.signal, clearReturn: () => window.history.replaceState(null, "", window.location.pathname + window.location.hash) });
  }
  /** The plan review is mounted while the setup waits at the plan (its draft to review, or the approved one waiting for its install), and goes when the setup moves on or is another one. */
  function syncPlan(reread) {
    const step = st.parsed && st.parsed.engine && shownTracks(st.parsed).includes("engine") ? st.parsed.engine.find((s) => s.step === "plan") : null;
    const setup = st.parsed ? st.parsed.setup : null;
    const want = !destroyed && !!st.eng && !!step && (step.state === "active" || step.state === "done") && !!setup && setup.phase === "plan";
    if (plan && (!want || planFor !== setup.id)) { plan.destroy(); plan = null; st.planNoDraft = null; }
    if (want && !plan) {
      planFor = setup.id;
      plan = st.eng.mountPlanReview(planHost, { setupId: setup.id, isAdmin: () => window.currentIsAdmin !== false, announce: (t) => (live.textContent = t), signal: abort.signal, onChanged: load, onPublicRepo: setPublicTwin, runAction: runPlanAction, ctx: () => engineEnv().ctx, onDraft: (none) => { if (st.planNoDraft !== none) { st.planNoDraft = none; render(); } } });
    } else if (plan && reread) plan.refresh(); // a setup change read the steps again: the draft may have moved too
  }
  /** D#845 ON-10e2b: the survey's start card is mounted while the setup waits at the survey with no run (a public repo's survey starts only here, after consent), and goes when the setup moves on. */
  function syncSurvey() {
    const setup = st.parsed ? st.parsed.setup : null;
    const want = !destroyed && !!st.eng && !!setup && setup.phase === "survey" && setup.state === "started" && setup.survey_run_id === null && setup.kind !== "new" && shownTracks(st.parsed).includes("engine");
    const key = want ? setup.id : "";
    if (surveyKey === key) return;
    if (survey) { survey.destroy(); survey = null; }
    surveyKey = key;
    if (key) survey = st.eng.mountSurveyStart(surveyHost, { setupId: setup.id, isAdmin: () => window.currentIsAdmin !== false, announce: (t) => (live.textContent = t), signal: abort.signal, onChanged: load });
  }
  /** D#845 ON-27e (FU-297): the twin's plan choice is mounted for the setup's own repository (`setup.repo_id`) while the survey has not started, so a reload keeps it. An owner or admin only. */
  function syncTwinChoice() {
    const setup = st.parsed ? st.parsed.setup : null;
    const want = !destroyed && !!st.eng && !!setup && !!setup.repo_id && setup.phase === "survey" && setup.state === "started" && setup.survey_run_id === null && window.currentIsAdmin !== false && shownTracks(st.parsed).includes("engine");
    const key = want ? setup.id + ":" + setup.repo_id : "";
    if (twinKey === key) return;
    if (twinChoice) { twinChoice.destroy(); twinChoice = null; }
    twinKey = key;
    if (key) twinChoice = st.eng.mountTwinPlanChoice(twinHost, { setup, signal: abort.signal, announce: (t) => (live.textContent = t) });
  }
  /** FU-479: a public repo's install was refused for want of a private repo (Approve's answer or the install's Try again): the private-twin offer is shown in the install step, for that setup only. */
  function syncPublicTwin() {
    const setup = st.parsed ? st.parsed.setup : null;
    if (publicTwin && (!setup || setup.id !== publicTwin)) publicTwin = null;
    const want = !destroyed && !!st.eng && !!publicTwin && !!setup && !!setup.repo_id && window.currentIsAdmin !== false && shownTracks(st.parsed).includes("engine");
    const key = want ? setup.id + ":" + setup.repo_id : "";
    if (publicTwinKey === key) return;
    if (publicTwinPanel) { publicTwinPanel.destroy(); publicTwinPanel = null; }
    publicTwinKey = key;
    if (key) publicTwinPanel = st.eng.mountPublicTwinOffer(publicTwinHost, { repoId: setup.repo_id, signal: abort.signal, announce: (t) => (live.textContent = t) });
  }
  const setPublicTwin = (on) => { const s = st.parsed ? st.parsed.setup : null; publicTwin = on && s ? s.id : null; render(); };
  /** D#845 ON-12: the door into the project interview is mounted while a new project's setup waits with no survey (plan stage not_started), and goes when the setup moves on. */
  function syncInterview(reread) {
    const setup = st.parsed ? st.parsed.setup : null;
    const want = !destroyed && !!st.eng && st.eng.interviewOffered(setup, st.planNoDraft) && shownTracks(st.parsed).includes("engine");
    const key = want ? setup.id : "";
    if (interviewKey === key) { if (interview && reread) interview.refresh(); return; }
    if (interview) { interview.destroy(); interview = null; }
    interviewKey = key;
    if (key) interview = st.eng.mountInterviewDoor(interviewHost, { setupId: setup.id, isAdmin: () => window.currentIsAdmin !== false, canOpen, openApp, announce: (t) => (live.textContent = t), onChanged: load, signal: abort.signal });
  }
  function renderBody() {
    if (destroyed) return;
    errorEl.replaceChildren(...(st.error ? [h("span", null, st.error + " "), st.error === PART_UNAVAILABLE ? null : h("button", { type: "button", class: "ob-btn", "data-testid": "ob-retry", onClick: load }, "Try again")].filter(Boolean) : []));
    if (!st.steps) {
      body.replaceChildren(st.error ? "" : h("p", { class: "ob-muted" }, "Loading your setup progress…"));
      return;
    }
    const shown = shownTracks(st.parsed);
    // The track choice on the first visit; otherwise each chosen track in the order it was chosen, with "Add the other track" while one is missing.
    const parts = (pipelineNodes) => [
      ...(shown.length === 0 ? [choiceScreen()] : shown.flatMap((t) => [shown.length > 1 ? h("h3", { class: "ob-sub" }, CHOICE[t]) : "", ...(t === "pipeline" ? pipelineNodes : [st.parsed.engine ? st.eng.engineSection(st.parsed.engine, engineEnv()) : engineUnreadable()])])),
      shown.length === 1 && st.parsed.offered.pipeline ? h("button", { type: "button", class: "ob-btn", "data-testid": "ob-add-other", "aria-label": ADD_OTHER + ": " + CHOICE[shown[0] === "engine" ? "pipeline" : "engine"], onClick: () => choose(shown[0] === "engine" ? "pipeline" : "engine") }, ADD_OTHER) : "",
    ].filter(Boolean);
    if (!shown.includes("pipeline")) {
      if (preview) { preview.destroy(); preview = null; }
      payShown = false;
      payHost.replaceChildren();
      // dom-insert-ok: parts() builds every entry with h() and drops the empty ones with filter(Boolean)
      body.replaceChildren(...parts([]));
      return;
    }
    // Exactly one step is "Up next", and it is on the person's own path. When both tracks show, the pipeline list on the engine path (or the reverse) keeps its states but marks
    // nothing and offers no action: its model key, plan and preview steps are not what this person is doing. The GitHub App (write) step is shown once, in the engine list.
    const open = st.steps.findIndex(isOpenStep);
    const secondary = shown.length > 1 && primaryTrack(st.parsed) !== "pipeline";
    const current = secondary ? -1 : open;
    const payOpen = st.steps.find((s) => s.step === "pay").completed_at === null;
    if (!payOpen && payShown) {
      payShown = false; // paid: the picker has done its job
      payHost.replaceChildren();
    }
    // The preview panel exists only while step 3 can be acted on (it is the current step) or has been finished (its
    // result stays on screen). When an earlier step reopens, the panel goes: no stale repo list, no live Start button.
    // It is mounted afresh, and re-reads the repos and the preview, the next time step 3 is current.
    const previewAt = st.steps.findIndex((s) => s.step === "preview");
    // A skipped step keeps the panel only while it shows a preview that exists (one still running when the plan was chosen),
    // so its result lands; a panel that would still offer Start goes, as there is nothing left to start.
    const pv = st.steps[previewAt];
    if (preview && previewAt !== current && pv.completed_at === null && !(pv.skipped && preview.active())) {
      preview.destroy();
      preview = null;
    }
    if (preview) preview.rerender(); // the "Choose a plan" button follows whether pay is still open
    const items = st.steps.map((s, i) => {
      if (secondary && s.step === "write_app" && shown.includes("engine")) return null; // the engine list's GitHub App step is the same fact
      const done = s.completed_at !== null;
      const li = h("li", { class: "ob-step" + (done ? " ob-done" : "") + (i === current ? " ob-current" : ""), "data-testid": "ob-step-" + s.step, "aria-current": i === current ? "step" : null },
        h("div", { class: "ob-step-head" }, h("strong", null, LABELS[s.step]),
          done ? h("span", { class: "ob-state" }, "Done ", timeNode(s.completed_at, true))
            : s.skipped ? h("span", { class: "ob-state", "data-testid": "ob-skipped" }, TEXT.skipped)
            : i === current ? h("span", { class: "ob-state" }, "Up next") : null));
      // Step 6 keeps its button once done: Runs is where the pull request is.
      const action = i === current || (done && s.step === "first_pr") ? stepAction(s.step) : null;
      if (action) li.append(action); // steps 3 and 4 return no node: appending null would print "null"
      if (s.step === "preview" && preview) li.append(previewHost);
      if (s.step === "preview" && i === current && payOpen && !payShown) li.append(planButton(TEXT.skipPreview, "ob-skip-preview"));
      if (s.step === "pay" && payShown && payOpen) li.append(payHost); // under step 4 whether or not it is current
      return li;
    }).filter(Boolean);
    const skipAhead = payOpen && !payShown && !secondary ? planButton(TEXT.skipAhead, "ob-skip-ahead") : "";
    // dom-insert-ok: parts() builds every entry with h() and drops the empty ones with filter(Boolean)
    body.replaceChildren(...parts([open === -1 ? h("p", { "data-testid": "ob-complete" }, "Setup is complete.") : "", skipAhead, h("ol", { class: "ob-steps", "aria-label": "Setup steps" }, items)]));
  }

  function choiceScreen() {
    return h("div", { class: "ob-choice", "data-testid": "ob-choice" }, h("h3", { class: "ob-sub" }, CHOICE_TITLE),
      ["engine", "pipeline"].map((t) => h("button", { type: "button", class: "ob-btn ob-btn-primary", "data-testid": "ob-choose-" + t, disabled: st.choosing, onClick: () => choose(t) }, CHOICE[t])),
      st.choiceError ? h("p", { class: "ob-error", role: "alert", "data-testid": "ob-choice-error" }, st.choiceError) : "");
  }
  const canOpen = (id) => !!(window.FULCApps && window.FULCApps.get(id)); // an app the unpaid desktop keeps off is not offered
  /** The engine track's own error state: its steps could not be read, the pipeline track beside it is unaffected. */
  const engineUnreadable = () => h("section", { class: "ob-track", "data-testid": "ob-track-engine-error", "aria-label": "Engine setup" },
    h("p", { class: "ob-error", role: "alert", "data-testid": "ob-engine-error" }, ENGINE_UNREADABLE + " "), h("button", { type: "button", class: "ob-btn", "data-testid": "ob-engine-retry", onClick: load }, "Try again"));
  // D#845 ON-6c: the machine's KVM fact and helper_missing come from the machine step itself (the same machine the step's tier is read from), never from a second read.
  const machineFacts = () => {
    const m = st.parsed && st.parsed.engine ? st.parsed.engine[0] : null;
    return m ? { ...(m.kvm ? { kvm: m.kvm } : {}), ...(m.helper_missing ? { helper_missing: true } : {}), ...(m.preflight ? { preflight: m.preflight } : {}), ...(Number.isFinite(m.mem_free_gb) ? { mem_free_gb: m.mem_free_gb } : {}) } : {};
  };
  // D#845 ON-20b: the install step's pull request (number and state) from the engine track, into the view-model's `install.pr`.
  const installCtx = () => { const pr = st.parsed && st.parsed.engine && st.eng ? st.eng.installPr(st.parsed.engine) : null; return pr ? { ...(st.ctx.install || {}), pr } : st.ctx.install; };
  const engineEnv = () => ({ projectHost, installHost, planHost, surveyHost, interviewHost, twinHost, publicTwinHost, ctx: { ...st.ctx, secondary: !!st.parsed && shownTracks(st.parsed).length > 1 && primaryTrack(st.parsed) !== "engine", publicTwin: !!publicTwin && !!st.parsed && !!st.parsed.setup && st.parsed.setup.id === publicTwin, install: installCtx(), setup: st.parsed ? st.parsed.setup : null, machine: machineFacts(), origin: window.location.origin, isAdmin: window.currentIsAdmin !== false, price: st.price, planBusy: st.planBusy, installNote: st.installNote, surveyNote: st.surveyNote || "", surveyConsent: st.surveyConsent || null, finishStill: st.finishStill === true, planNote: st.planNote, planNoDraft: st.planNoDraft === true, detail: st.repoName ? { repo: st.repoName } : undefined, planAdded: st.planAdded === true, planLink: st.planLink }, price: st.price, announce: (t) => (live.textContent = t), canOpen, openApp, runAction: runPlanAction });
  // D#845 ON-22: the project step's purchase buttons. Checkout is the existing one (the server never sells a second subscription: an account that already pays gets the item added, and the answer is its own success path).
  // Returning from Stripe reloads the app, which reads the step again. "Add an engine" changes the quantity on the subscription and reads now; the account follows the provider's confirmation, so the step says so and refreshes when the app is shown again (no timer here).
const HELD_NOTE = "You already have the Engine plan.";
const FINISHING_AGAIN = "Finishing again\u2026";
const FINISH_STILL = "Still finishing. If it cannot finish, this step will say why.";
// FU-486: the "still finishing" note belongs to the engine track's Go live step. st.steps is the pipeline track, which has no live step.
const liveEnded = () => engineLiveEnded(st.parsed && st.parsed.engine);
const FINISH_REREAD_MS = 4000;
const FINISH_MAX_REREADS = 12;
let finishRun = 0;
const ADDED_NOTE = "Engine added. This step updates when the provider confirms the change.";
  // A retry redraws the install step and drops focus to body. Put it back on the retry button (or the step when the button is gone) for the action's own redraw and the next one, within 1.5 s; after that, or on any key or click, background redraws never move focus.
  let refocus = 0;
  let refocusUntil = 0;
  const armFocus = () => { refocus = 2; refocusUntil = Date.now() + 1500; };
  const restoreFocus = () => {
    if (!refocus) return;
    refocus--;
    if (Date.now() > refocusUntil) { refocus = 0; return; }
    if (document.activeElement && document.activeElement !== document.body) { refocus = 0; return; }
    // The install retry, and the failed survey's own buttons (Try again, the consent's Start the survey, Write my own plan), so focus returns after a refusal redraws the step.
    const t = ["retry_install", "retry_survey", "retry_survey_consent", "blank_survey"].map((id) => body.querySelector('[data-testid="ob-engine-' + id + '"]:not([disabled])')).find(Boolean) || body.querySelector('[data-testid="ob-engine-install"]') || body.querySelector('[data-testid="ob-engine-plan"]');
    if (t) t.focus(); else refocus = 0;
  };
  host.addEventListener("pointerdown", () => { refocus = 0; }, true);
  host.addEventListener("keydown", () => { refocus = 0; }, true);
  async function runPlanAction(id) {
    if (st.planBusy) return;
    st.planBusy = true;
    st.planNote = "";
    st.planAdded = false;
    st.planLink = false;
    st.installNote = "";
    st.finishStill = false;
    st.surveyNote = "";
    render();
    if (id === "blank_survey") {
      // D#845 bug 6: "Write my own plan" on the failed survey: the same blank draft the interview door asks for at the survey phase; the setup then reads as the plan step. A refusal says why in fixed words.
      let failure = null;
      try {
        await api("POST", "/api/v1/setups/" + st.parsed.setup.id + "/draft/blank", undefined, abort.signal);
      } catch (e) {
        if (e && e.name === "AbortError") return;
        failure = (await loadEngine()).surveyBlankRefusal(e instanceof ApiFailure ? e : null);
      }
      st.planBusy = false;
      if (failure === null) {
        st.surveyConsent = null;
        live.textContent = "An empty plan is ready.";
        await load();
        return;
      }
      st.surveyNote = failure.text;
      live.textContent = failure.text;
      armFocus();
      if (failure.reread) await load(); else render();
      return;
    }
    if (id === "retry_survey" || id === "retry_survey_consent") {
      // D#845 live bug 6: the failed survey's Try again. The same start as the survey card (the consent only after the person pressed "Start the survey"); the setup then reads as surveying. A refusal says why beside the button.
      const consented = id === "retry_survey_consent";
      let failure = null;
      try {
        await api("POST", "/api/v1/setups/" + st.parsed.setup.id + "/survey/retry", consented ? { consent: "public_repo_v1" } : undefined, abort.signal);
      } catch (e) {
        if (e && e.name === "AbortError") return;
        failure = (await loadEngine()).surveyRetryRefusal(e instanceof ApiFailure ? e : null);
      }
      st.planBusy = false;
      if (failure === null) {
        st.surveyConsent = null;
        live.textContent = "The survey started.";
        await load();
        return;
      }
      if (failure.consent) st.surveyConsent = failure.consent;
      st.surveyNote = failure.text;
      live.textContent = failure.text;
      armFocus();
      if (failure.reread) await load(); else render();
      return;
    }
    if (id === "retry_install") {
      // FU-313: the failed install's Try again. The server issues the next attempt; the step then reads as running.
      try {
        await api("POST", "/api/v1/setups/" + st.parsed.setup.id + "/install/retry", undefined, abort.signal);
      } catch (e) {
        if (e && e.name === "AbortError") return;
        const r = (await loadEngine()).retryRefusal(e instanceof ApiFailure ? e : null);
        st.installNote = r.text;
        st.planBusy = false;
        armFocus();
        live.textContent = r.text;
        if (r.twin) publicTwin = st.parsed && st.parsed.setup ? st.parsed.setup.id : null; // FU-479
        if (r.reread) await load(); else render();
        return;
      }
      st.planBusy = false;
      publicTwin = null;
      armFocus();
      live.textContent = "The install is running on " + ((st.ctx && st.ctx.name) || "your machine") + ".";
      await load();
      return;
    }
    if (id === "retry_finish") {
      // FU-390/FU-392: the server starts the finish pass for this setup and answers 202 at once. Say so, then read the step again after a short wait and say what it did (still going, or the failed step with its reason).
      try {
        await api("POST", "/api/v1/setups/" + st.parsed.setup.id + "/finish/retry", undefined, abort.signal);
      } catch (e) {
        if (e && e.name === "AbortError") return;
        const r = (await loadEngine()).finishRetryRefusal(e instanceof ApiFailure ? e : null);
        st.installNote = r.text;
        live.textContent = r.text;
        st.planBusy = false;
        await load();
        return;
      }
      st.installNote = FINISHING_AGAIN;
      live.textContent = FINISHING_AGAIN;
      render();
      const before = st.eng.liveFailureKey(st.parsed.engine);
      const mine = ++finishRun;
      await new Promise((resolve) => setTimeout(resolve, FINISH_REREAD_MS));
      if (destroyed) return;
      st.planBusy = false;
      await load();
      while (busy && !destroyed) await new Promise((resolve) => setTimeout(resolve, 50)); // a read already in flight made load() a no-op: wait for the step's own read
      // FU-484: the pass can report later than this first read (a retry only makes the finish due again), and nothing signals the page when it does. While the step still shows the failure it showed before the click, read again, a bounded number of times, so the step follows the result without a reload.
      for (let i = 0; i < FINISH_MAX_REREADS && !destroyed && mine === finishRun && st.parsed && st.eng.finishNotReported(st.parsed.engine, before); i++) {
        await new Promise((resolve) => setTimeout(resolve, FINISH_REREAD_MS));
        if (destroyed || mine !== finishRun) return;
        await load();
        while (busy && !destroyed) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (destroyed || mine !== finishRun) return;
      const ended = liveEnded();
      st.installNote = "";
      st.finishStill = !ended;
      live.textContent = ended ? "Finishing ended. The step shows the result." : FINISH_STILL;
      render();
      return;
    }
    try {
      if (id === "add_engine") {
        // FU-371: every caller (the step's gate and the picker's refusal) buys through this confirm; nothing is posted before it is accepted, and the quantity comes from the fresh billing read, never the onboarding one.
        const eng = await loadEngine();
        const outcome = await eng.addEngineConfirmed({ call: api, signal: abort.signal, confirm: (question) => confirmAction(question, { cancelFirst: true }) });
        if (outcome !== "added") {
          st.planBusy = false;
          st.planNote = outcome === "no_price" ? eng.ENGINE_NO_PRICE : outcome === "changed" ? eng.ENGINE_CHANGED : "";
          st.planLink = outcome === "no_price";
          render();
          return;
        }
        st.planBusy = false;
        st.planNote = ADDED_NOTE;
        st.planAdded = true;
        await load();
        return;
      }
      const res = await api("POST", "/api/v1/billing/checkout-session", { plan: "engine", quantity: 1, success_path: "/", cancel_path: "/" }, abort.signal);
      if (res && res.already_held === true) {
        // Nothing was written: the subscription already holds the engine and the server mirrored that read, so the step reads again and shows the current state.
        st.planBusy = false;
        st.planNote = HELD_NOTE;
        st.planAdded = true; // shows the sentence in place of the purchase button until the step reads as ungated
        await load();
        return;
      }
      if (res && res.added === true) {
        // The engine joined the subscription already paid for: stay here, say so and read the step again (a reload would offer "Choose plan" until the provider's confirmation lands).
        st.planBusy = false;
        st.planNote = ADDED_NOTE;
        st.planAdded = true;
        await load();
        return;
      }
      if (!res || typeof res.url !== "string" || !isBillingRedirect(res.url, window.location.origin)) throw new Error("link");
      window.location.assign(new URL(res.url).href); // Stripe's own page, or this app's success path when the item was added to the existing subscription
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      const words = await loadEngine().catch(() => null); // the engine step is on screen, so its words are already fetched
      const refusal = words ? words.planRefusal(e instanceof ApiFailure ? e : null) : { text: "The Engine plan couldn't be changed. Try again.", link: false, code: "" };
      st.planNote = refusal.text;
      st.planLink = refusal.link;
      st.planBusy = false;
      if (words && words.PLAN_REREAD.includes(refusal.code)) { await load(); return; } // the step reads again and shows its current buttons; the sentence stays under it
    }
    st.planBusy = false;
    render();
  }
  async function choose(track) {
    if (st.choosing) return;
    st.choosing = true;
    st.choiceError = "";
    render();
    let saved = false;
    try {
      await api("PUT", "/api/v1/onboarding/track", { track }, abort.signal);
      saved = true;
    } catch (e) {
      if (e && e.name === "AbortError") return;
      st.choiceError = e instanceof ApiFailure && e.status === 403 ? FORBIDDEN : CHOICE_FAILED;
    }
    st.choosing = false;
    if (saved) await load();
    else render();
  }
  /** The details the engine track's copy joins in: the machine's name (from the runners list) and the Engine plan's price. Either may be missing. */
  async function readExtras(parsed) {
    const setup = parsed && parsed.setup;
    // The engine list is read only for a setup whose live step is not done, to say a start that expired or failed.
    const liveOpen = !!setup && typeof setup.repo_id === "string" && parsed.engine.some((x) => x.step === "live" && x.state !== "done");
    const [runners, plans, repos] = await Promise.all([soft(api("GET", "/api/runners", undefined, abort.signal)), soft(api("GET", "/api/plans", undefined, abort.signal)), liveOpen ? soft(api("GET", "/api/v1/engine/repos", undefined, abort.signal)) : null]);
    st.ctx = st.eng.machineContext(runners, Date.now());
    const startFailed = liveOpen ? st.eng.startFailedFor(repos, setup.repo_id) : null;
    if (startFailed) st.ctx.live = { startFailed };
    st.price = st.eng.enginePrice(plans);
  }
  /** D#845 FU-485: the failure words name the setup's repository. Its full name is read once per repository, and only while an engine step is failed (no read on a healthy page). */
  async function readRepoName(parsed) {
    const setup = parsed.setup;
    const failed = parsed.engine.some((x) => x.state === "failed");
    if (!failed || !setup || typeof setup.repo_id !== "string") { st.repoName = ""; return; }
    if (st.repoNameFor === setup.repo_id && st.repoName) return;
    const name = st.eng.repoFullName(await soft(api("GET", "/api/v1/repos/" + encodeURIComponent(setup.repo_id), undefined, abort.signal)));
    st.repoNameFor = setup.repo_id;
    st.repoName = name;
  }

  async function load() {
    if (destroyed) return;
    if (busy) {
      again = true; // a read is in flight and may predate what asked for this one (a settled preview): read once more after it
      return;
    }
    busy = true;
    try {
      const parsed = parseTracks(await api("GET", "/api/v1/onboarding", undefined, abort.signal));
      if (!parsed) throw new Error("shape");
      if (parsed.engine && shownTracks(parsed).includes("engine")) {
        st.eng = await loadEngine().catch(() => { throw PART_UNAVAILABLE; });
        await readExtras(parsed);
        await readRepoName(parsed);
      }
      st.parsed = parsed;
      st.steps = parsed.pipeline;
      if (liveEnded()) st.finishStill = false; // FU-394: the live step turned failed or done, so the "still finishing" note goes
      st.error = "";
      // WS-F9b: the shell's finish-setup strip follows what this app has just read (owners/admins only; no-op otherwise).
      if (parsed.offered.pipeline && window.FULCOnboardingMode && window.FULCOnboardingMode.reportSteps) window.FULCOnboardingMode.reportSteps(parsed.pipeline, openStepCount(parsed));
    } catch (e) {
      if (e && e.name === "AbortError") return;
      st.error = e === PART_UNAVAILABLE ? e : e instanceof ApiFailure && e.status === 403 ? FORBIDDEN : LOAD_FAILED;
    } finally {
      busy = false;
    }
    render(true);
    if (again) {
      again = false;
      load();
    }
  }

  render();
  load();
  setTimeout(() => title.focus(), 0);
  // The shell's single event client is the only source of live updates; no timer here.
  const offs = [...LIVE_EVENTS.map((type) => on(type, load)), on(REPO_EVENT, () => preview && preview.refreshRepos()), onRefresh(load)];

  return {
    refresh: load,
    // FU-383: the interview hands over its setup, and the track it belongs to may be older than the setup (a project made a moment ago): read it again.
    launch(arg) { wanted = wantedRepo(arg); if (picker) picker.preselect(); if (arg && typeof arg.setup_id === "string") load(); },
    destroy() {
      destroyed = true;
      abort.abort();
      for (const off of offs) off();
      if (preview) preview.destroy();
      if (picker) picker.destroy();
      if (installPanel) installPanel.destroy();
      if (plan) plan.destroy();
      if (twinChoice) twinChoice.destroy();
      if (publicTwinPanel) publicTwinPanel.destroy();
      host.replaceChildren();
    },
  };
}

let current = null;
const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") throw new Error("Onboarding app: the FULC SDK global is missing");
const refresh = () => current && current.refresh();
FULC.register({
  id: "onboarding",
  title: "Onboarding",
  icon: "✓",
  defaultSize: { w: 640, h: 560 },
  onOpen({ contentEl, launchArg }) {
    if (current) current.destroy();
    current = mountOnboarding(contentEl, launchArg);
  },
  onLaunch({ launchArg }) {
    if (current) current.launch(launchArg);
  },
  onFocus: refresh,
  onShow: refresh,
  onClose() {
    if (current) current.destroy();
    current = null;
  },
});
