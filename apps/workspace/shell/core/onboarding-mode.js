// D#37 WS-F9a (owner ruling R-F9-GATE (a)): the one place that decides what a signed-in session sees.
//   "open"             -> the full desktop (no onboarding read is made).
//   "no_subscription"  -> ONE GET /api/v1/onboarding. A valid body with a step still open puts the shell in
//                         onboarding mode: a desktop that offers and opens only the four apps below. Every other
//                         outcome (all done, 403, 401, 5xx, network, timeout, a bad body) is today's gate.
//   anything else      -> today's gate, with no read.
// A UI gate only: the server decides every call. Restriction is one-way (see app-registry.js restrictTo).
export const ONBOARDING_APPS = Object.freeze(["onboarding", "model-key", "repos", "themes"]);
export const STEP_IDS = Object.freeze(["model_key", "readonly_app", "preview", "pay", "write_app", "first_pr"]);
export const ENGINE_STEP_IDS = Object.freeze(["machine", "claude", "github_app", "project", "plan", "install", "live"]);
const ENGINE_STATES = Object.freeze(["done", "active", "pending", "failed"]);
// D#845 ON-22: why the Engine plan does not cover one more engine (the server's closed list).
const PLAN_GATES = Object.freeze(["plan_required", "engine_quantity", "plan_ended", "account_held", "unavailable"]);
const PR_STATES = Object.freeze(["open", "merged", "closed"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// D#845 ON-11a1: the setup phases and states the server sends on the engine track's `setup`.
const SETUP_PHASES = Object.freeze(["survey", "plan", "install", "await_merge", "finish", "done", "removed"]);
const SETUP_STATES = Object.freeze(["started", "ok", "failed", "skipped"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_TIMEOUT_MS = 5000;
const AFTER_RESTORE_MS = 300; // script.js restores or opens its first windows 200 ms after DESKTOP

/** A step still to do: not finished and not skipped. A skipped step (the preview, once a plan is chosen) is not waiting on anyone. */
export const isOpenStep = (s) => s.completed_at === null && !s.skipped;
/** D#845 FU-486: whether the engine track's Go live step has ended (done or failed). Takes the engine track's steps, never the pipeline track's, which has no live step. */
export const engineLiveEnded = (engineSteps) => { const l = (Array.isArray(engineSteps) ? engineSteps : []).find((x) => x && x.step === "live"); return !!l && (l.state === "done" || l.state === "failed"); };

const validTime = (t) => typeof t === "string" && !Number.isNaN(Date.parse(t));
/**
 * D#893 PR-9: whether the server offers the pipeline track. Only an explicit `offered: false` hides it; a body without the field (an older server) offers it, as it always did.
 * The engine track is always offered.
 */
function pipelineOffered(track) { return !(track && track.offered === false); }

/** The pipeline track's six steps in the server's order, or null when they do not fit. `skipped` is true only on a step with no time; a missing field reads as not skipped. */
function parsePipeline(list) {
  if (!Array.isArray(list) || list.length !== STEP_IDS.length) return null;
  const steps = [];
  for (let i = 0; i < STEP_IDS.length; i++) {
    const s = list[i];
    if (!s || s.step !== STEP_IDS[i]) return null;
    const t = s.completed_at;
    if (t !== null && !validTime(t)) return null;
    const skipped = s.skipped === undefined ? false : s.skipped;
    if (typeof skipped !== "boolean" || (skipped && t !== null)) return null;
    steps.push({ step: s.step, completed_at: t, skipped });
  }
  return steps;
}
/** A repo path the failure names (the file an install would overwrite): a plain relative path of at most 200 characters, no control character or backslash, no empty, `.` or `..` segment. Shown as text only. */
const plainRepoPath = (v) => typeof v === "string" && v.length >= 1 && v.length <= 200 && !v.startsWith("/") && !v.endsWith("/") && !/[\u0000-\u001f\u007f\\]/.test(v) && !v.split("/").some((x) => x === "" || x === "." || x === "..");
/** A failure's `paths` list (a layout_collision names several): plain repo paths only, at most 50, kept as `{ paths }`; none left means "not said". */
function pathsOf(v) {
  const kept = Array.isArray(v) ? v.filter(plainRepoPath).slice(0, 50) : [];
  return kept.length > 0 ? { paths: kept } : {};
}

/** The engine track's seven steps. A state agrees with the time (only `done` has one) and with the failure (only `failed` carries one). */
function parseEngine(list) {
  if (!Array.isArray(list) || list.length !== ENGINE_STEP_IDS.length) return null;
  const steps = [];
  for (let i = 0; i < ENGINE_STEP_IDS.length; i++) {
    const s = list[i];
    if (!s || s.step !== ENGINE_STEP_IDS[i] || !ENGINE_STATES.includes(s.state)) return null;
    const t = s.completed_at;
    if (t !== null && !validTime(t)) return null;
    if ((s.state === "done") !== (t !== null)) return null;
    const tier = s.tier === undefined ? null : s.tier;
    if (tier !== null && tier !== "microvm" && tier !== "standard") return null;
    const f = s.failure === undefined ? null : s.failure;
    if (f !== null && !(f && typeof f.code === "string" && f.code !== "" && validTime(f.at))) return null;
    if ((s.state === "failed") !== (f !== null)) return null;
    const entry = { step: s.step, state: s.state, completed_at: t, tier, failure: f === null ? null : { code: f.code, at: f.at, ...(typeof f.reason === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(f.reason) ? { reason: f.reason } : {}), ...(plainRepoPath(f.path) ? { path: f.path } : {}), ...pathsOf(f.paths) } };
    // D#845 ON-6c: the machine step's KVM fact and helper_missing, both optional. Anything but the closed values is "the machine has not said", never a failure of the whole track.
    if (s.step === "machine") {
      if (s.kvm === "present" || s.kvm === "absent") entry.kvm = s.kvm;
      if (s.helper_missing === true) entry.helper_missing = true;
      // D#845 ON-21b: the preflight codes with the cloud's one line each; only { code, fix } pairs of short strings are kept, and a value that is not a list is "not said".
      if (Array.isArray(s.preflight)) entry.preflight = s.preflight.filter((p) => p && typeof p.code === "string" && typeof p.fix === "string" && p.fix !== "" && p.fix.length <= 400).slice(0, 40).map((p) => ({ code: p.code, fix: p.fix }));
      // D#845 FU-601: the free memory the machine last reported, GB to one decimal; a non-negative number only, otherwise "not said".
      if (typeof s.mem_free_gb === "number" && Number.isFinite(s.mem_free_gb) && s.mem_free_gb >= 0) entry.mem_free_gb = s.mem_free_gb;
    }
    // D#845 ON-22: the project step's plan gate (a closed value, or none) and the engine counts the "Add an engine" prompt needs. Anything else is "no gate", never a failure of the whole track.
    if (s.step === "project") {
      if (PLAN_GATES.includes(s.plan_gate)) entry.plan_gate = s.plan_gate;
      const n = s.engines;
      if (n && Number.isInteger(n.quantity) && Number.isInteger(n.live) && n.quantity >= 0 && n.live >= 0) entry.engines = { quantity: n.quantity, live: n.live };
    }
    // D#845 ON-20b: the install step's setup and its pull request (number and state), kept only when all three fit; anything else is "no pull request", never a failure of the whole track.
    if (s.step === "install" && typeof s.setup_id === "string" && UUID_RE.test(s.setup_id) && Number.isInteger(s.pr_number) && s.pr_number > 0 && PR_STATES.includes(s.pr_state)) {
      entry.setup_id = s.setup_id.toLowerCase();
      entry.pr_number = s.pr_number;
      entry.pr_state = s.pr_state;
    }
    // Bug 7: the install step was finished by keeping the engine already in the repository.
    if (s.step === "install" && s.adopted === true) entry.adopted = true;
    steps.push(entry);
  }
  return steps;
}

/** D#845 ON-11a1: the engine track's live setup, kept only when its id is a UUID and its phase and state are known. Anything else is "no setup", never a failure of the track. `failure_reason` is the survey's closed word (a lowercase word, else null); the engine view maps it to words and ignores one it does not know. */
function parseSetup(v) {
  if (!v || typeof v !== "object" || typeof v.id !== "string" || !UUID.test(v.id)) return null;
  if (!SETUP_PHASES.includes(v.phase) || !SETUP_STATES.includes(v.state)) return null;
  return { id: v.id, phase: v.phase, state: v.state, survey_run_id: typeof v.survey_run_id === "string" && UUID.test(v.survey_run_id) ? v.survey_run_id : null, repo_id: typeof v.repo_id === "string" && UUID.test(v.repo_id) ? v.repo_id : null, kind: v.kind === "new" ? "new" : "existing", failure_reason: typeof v.failure_reason === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(v.failure_reason) ? v.failure_reason : null };
}

/**
 * D#845 ON-6: both tracks of a GET /api/v1/onboarding body (`tracks`, pipeline first), or null when the pipeline track or the envelope does not fit.
 * An engine track that does not fit gives `engine: null` (the pipeline track still reads; the app shows the engine track's own error).
 * `setup` is the engine track's `{ id, phase, state }` (null when absent or not valid). `chosen` is when the person chose each track, or null while they have not.
 */
export function parseTracks(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tracks) || body.tracks.length !== 2) return null;
  const [p, e] = body.tracks;
  if (!p || !e || p.track !== "pipeline" || e.track !== "engine") return null;
  const pipeline = parsePipeline(p.steps);
  const engine = parseEngine(e.steps);
  if (!pipeline) return null;
  if (p.chosen_at !== null && !validTime(p.chosen_at)) return null;
  if (e.chosen_at !== null && !validTime(e.chosen_at)) return null;
  return { pipeline, engine, setup: parseSetup(e.setup), chosen: { pipeline: p.chosen_at, engine: e.chosen_at }, offered: { pipeline: pipelineOffered(p), engine: true } };
}

/**
 * Which tracks the Onboarding screen shows, in the order the person chose them. The pipeline track also shows for an account that has already made progress
 * in it (before tracks existed it was the only one), so no one's setup disappears. An empty list is the first visit: the track choice.
 */
export function shownTracks(parsed) {
  // D#893 PR-9: with the pipeline track not offered there is nothing to choose: the engine track is the whole screen, chosen or not, and no earlier pipeline progress brings the other track back.
  if (parsed.offered && !parsed.offered.pipeline) return ["engine"];
  const { pipeline, chosen } = parsed;
  const started = pipeline.some((s) => s.completed_at !== null || s.skipped);
  const list = ["pipeline", "engine"].filter((t) => chosen[t] !== null || (t === "pipeline" && started));
  return list.sort((a, b) => (chosen[a] === null ? 0 : Date.parse(chosen[a])) - (chosen[b] === null ? 0 : Date.parse(chosen[b])));
}

/**
 * The track the person is working through. A track they chose is theirs; the pipeline track also shows for earlier progress without having been chosen, and then the engine
 * track is the path. With both chosen, the one chosen last. Before any choice (the first visit) it is the pipeline track, as it always was.
 */
export function primaryTrack(parsed) {
  if (parsed.offered && !parsed.offered.pipeline) return "engine";
  if (!parsed.engine) return "pipeline"; // an engine list that could not be read cannot be the path
  const { engine, pipeline } = parsed.chosen;
  if (engine === null) return "pipeline";
  if (pipeline === null) return "engine";
  return Date.parse(engine) >= Date.parse(pipeline) ? "engine" : "pipeline"; // chosen together (or not told apart): the engine path
}
/** How many steps are still open on the person's own path: the strip says this number, and the one step "Up next" is the first of them. A failed engine step is open. */
export function openStepCount(parsed) {
  if (primaryTrack(parsed) === "engine" && parsed.engine) return parsed.engine.filter((s) => s.state !== "done").length;
  return parsed.pipeline.filter(isOpenStep).length;
}

/** The pipeline track's six steps (`tracks[0]`), or null when they do not fit. The gate and the strip read only this, so an engine track they do not use can never close the desktop. */
export function parseSteps(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tracks) || !body.tracks[0] || body.tracks[0].track !== "pipeline") return null;
  // D#893 PR-9: a pipeline track that is not offered has no steps for the gate or the strip to read.
  if (!pipelineOffered(body.tracks[0])) return null;
  return parsePipeline(body.tracks[0].steps);
}

/**
 * D#893 PR-9: the engine track's seven steps (`tracks[1]`) when the pipeline track is NOT offered, else null. That is the case where the gate reads the engine track
 * instead of the pipeline track. A pipeline track with no `offered` field, or `offered: true`, never gets here, so today's gate is unchanged for it.
 */
export function parseEngineOnlySteps(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tracks) || body.tracks.length !== 2) return null;
  const [p, e] = body.tracks;
  if (!p || p.track !== "pipeline" || pipelineOffered(p) || !e || e.track !== "engine") return null;
  return parseEngine(e.steps);
}

// The steps resolveAccess last parsed, so the setup strip (below) does not read a second time.
let bootSteps = null;
let bootLeft = null; // the open steps on the person's own path, read with the same body

/** @returns {Promise<"desktop" | "onboarding" | "gate">} */
export async function resolveAccess(session, doFetch = (...a) => fetch(...a)) {
  const access = session && session.workspace_access;
  if (access === "open") return "desktop";
  if (access !== "no_subscription") return "gate";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const res = await doFetch("/api/v1/onboarding", { credentials: "include", headers: { Accept: "application/json" }, signal: controller.signal });
    if (!res.ok) return "gate";
    const body = await res.json();
    // D#893 PR-9: with no pipeline track offered, the engine track decides: a step still open (not done, a failed one included) is onboarding mode, all done is the gate.
    if (body && Array.isArray(body.tracks) && body.tracks[0] && body.tracks[0].offered === false) {
      bootSteps = null;
      const engine = parseEngineOnlySteps(body);
      return engine && engine.some((s) => s.completed_at === null) ? "onboarding" : "gate";
    }
    const steps = parseSteps(body);
    bootSteps = steps;
    bootLeft = leftOf(body);
    return steps && steps.some(isOpenStep) ? "onboarding" : "gate";
  } catch (_) {
    return "gate";
  } finally {
    clearTimeout(timer);
  }
}

/** Limits every launcher, dock, icon, switcher and open() call to the four apps. False means it could not: fall back to the gate. */
export function enterOnboardingMode() {
  if (!window.FULCApps || typeof window.FULCApps.restrictTo !== "function") return false;
  window.FULCApps.restrictTo(ONBOARDING_APPS);
  return true;
}

/** Opens (and so focuses) Onboarding once the desktop is up and its first windows are restored. Bounded: gives up after 10 s. */
export function openOnboardingWhenReady() {
  let tries = 0;
  const tick = () => {
    if (window.currentStep === "DESKTOP" && window.FULCWM) {
      setTimeout(() => window.FULCWM.open("onboarding"), AFTER_RESTORE_MS);
    } else if (++tries < 100) {
      setTimeout(tick, 100);
    }
  };
  tick();
}
// ---- WS-F9b: the "finish setup" strip. Owners and admins only; members make no read. ----
// Shown on the whole desktop (open sessions as well as onboarding mode) until every step is done or skipped. One read at
// boot (none when resolveAccess already made it), then only what the Onboarding app reports; no timer.
const DISMISS_KEY = "fulc.setup-strip.dismissed";
const REOPENABLE = ["model_key", "readonly_app"]; // the two steps that follow live state and can open again
const strip = { active: false, steps: null, left: null, el: null, dismissed: null, ro: null };
/** The open steps on the person's own path for a GET /api/v1/onboarding body, or null when the body does not fit. */
function leftOf(body) { const parsed = parseTracks(body); return parsed ? openStepCount(parsed) : null; }

/** "01"-style record of which reopenable steps are open, taken when the strip is dismissed. */
export const stripSnapshot = (steps) => REOPENABLE.map((id) => (steps.find((s) => s.step === id).completed_at === null ? "1" : "0")).join("");
/** The strip shows while a step is open and it was not dismissed. Dismissal ends when a reopenable step opens that was closed at the time. */
export function stripState(steps, dismissed, left = null) {
  if (!steps || (left === null ? !steps.some(isOpenStep) : left === 0)) return { show: false, dismissed: null };
  if (dismissed !== null) {
    const now = stripSnapshot(steps);
    if (![...now].some((c, i) => c === "1" && dismissed[i] === "0")) return { show: false, dismissed };
  }
  return { show: true, dismissed: null };
}
function readDismissed() {
  try { const v = window.sessionStorage.getItem(DISMISS_KEY); if (v !== null) return v; } catch (_) { /* storage blocked: memory only */ }
  return strip.dismissed;
}
function writeDismissed(v) {
  strip.dismissed = v;
  try { if (v === null) window.sessionStorage.removeItem(DISMISS_KEY); else window.sessionStorage.setItem(DISMISS_KEY, v); } catch (_) { /* memory only */ }
}
function renderStrip() {
  const st = strip.steps ? stripState(strip.steps, readDismissed(), strip.left) : { show: false, dismissed: null };
  if (strip.steps && st.dismissed === null && readDismissed() !== null) writeDismissed(null);
  if (!st.show) {
    if (strip.ro) { strip.ro.disconnect(); strip.ro = null; }
    if (strip.el) strip.el.remove();
    strip.el = null;
    reserveStripBand(null);
    return;
  }
  const left = strip.left !== null ? strip.left : strip.steps.filter(isOpenStep).length;
  const text = "Finish setup: " + left + (left === 1 ? " step left" : " steps left");
  if (strip.el) { strip.el.querySelector(".setup-strip-text").textContent = text; return; }
  const el = document.createElement("section");
  el.className = "setup-strip";
  el.setAttribute("aria-label", "Finish setup");
  el.setAttribute("data-testid", "setup-strip");
  const label = document.createElement("span");
  label.className = "setup-strip-text";
  label.textContent = text;
  const go = document.createElement("button");
  go.type = "button"; go.className = "setup-strip-btn"; go.textContent = "Open Onboarding";
  go.setAttribute("data-testid", "setup-strip-open");
  go.addEventListener("click", () => window.FULCWM && window.FULCWM.open("onboarding"));
  const no = document.createElement("button");
  no.type = "button"; no.className = "setup-strip-btn"; no.textContent = "Dismiss";
  no.setAttribute("aria-label", "Dismiss the finish setup reminder");
  no.setAttribute("data-testid", "setup-strip-dismiss");
  no.addEventListener("click", () => {
    writeDismissed(stripSnapshot(strip.steps));
    renderStrip();
    const next = document.querySelector("#taskbar button");
    if (next) next.focus();
  });
  el.append(label, go, no);
  strip.el = el;
  const host = document.getElementById("windows-container");
  if (host) {
    host.append(el);
    reserveStripBand(el);
    if (typeof ResizeObserver !== "undefined") { strip.ro = new ResizeObserver(() => reserveStripBand(el)); strip.ro.observe(el); }
  } else {
    (document.getElementById("desktop-screen") || document.body).append(el);
  }
}
/** Keeps the work area clear of the strip: the windows container reserves a band as tall as the strip (it wraps on narrow screens). */
function reserveStripBand(el) {
  const host = document.getElementById("windows-container");
  if (!host) return;
  if (!el) { host.classList.remove("has-setup-strip"); host.style.removeProperty("--setup-strip-h"); return; }
  host.style.setProperty("--setup-strip-h", Math.ceil(el.getBoundingClientRect().height) + "px");
  host.classList.add("has-setup-strip");
}
/** What the Onboarding app calls after each read of the steps. Ignored unless this session is showing the strip. */
export function reportSteps(steps, left = null) {
  if (!strip.active || !Array.isArray(steps) || steps.length !== STEP_IDS.length) return;
  strip.steps = steps;
  strip.left = Number.isInteger(left) && left >= 0 ? left : null;
  renderStrip();
}
/** Owners and admins only. Never throws and never blocks the desktop: any failure leaves no strip. */
export async function startSetupStrip(session, doFetch = (...a) => fetch(...a)) {
  if (!session || !session.is_admin || strip.active) return false;
  strip.active = true;
  try {
    if (!bootSteps) {
      const res = await doFetch("/api/v1/onboarding", { credentials: "include", headers: { Accept: "application/json" } });
      if (res.ok) { const body = await res.json(); bootSteps = parseSteps(body); bootLeft = leftOf(body); }
    }
    if (bootSteps && !strip.steps) { strip.steps = bootSteps; strip.left = bootLeft; }
    renderStrip();
  } catch (_) { /* no strip */ }
  return true;
}

// boot.js reads these from window (a page tag loads this file first), so boot imports nothing new.
if (typeof window !== "undefined") window.FULCOnboardingMode = { resolveAccess, enterOnboardingMode, openOnboardingWhenReady, startSetupStrip, reportSteps };
