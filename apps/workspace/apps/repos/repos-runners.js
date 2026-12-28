// D#6 R2b-4b: the Runners section of the Repos app, and the runner-run setting in a repo's settings.
// D#6 R5b-2b-iii adds the repo mode picker, and D#6 R2b the local-review auto-merge control under it, at the end of this file.
//
// Two halves in one file, each a controller with no DOM (unit-tested with a fake call()) and a view built with h():
//  - the Runners section lists the account's runners, with each one's repos and whether its owner lets work run on their Claude
//    plan without asking each time. Only a runner's own registrant sees the switch (the server says so with
//    `can_change_plan_consent`). Turning it on or off sends nothing until the dialog's confirm button is pressed, and the switch is
//    never shown on before then.
//  - the setting "Runner runs on a member's plan" (ask / approve and tell me / approve without asking) for one repo. Owners and admins
//    change it (the server says so with `can_change`); everyone else sees the value. It shows the value in force and where it comes from.
// All words that describe approval come from the `copy` of GET /api/runners; what this file says itself is only labels around them.
// A refusal is shown as a sentence of this file's own, chosen by status, never the server's message. Text only.
import { h, timeNode, TWIN_COST, droppedPaths, narrowWarning, parsePathLines, pathLines, readTwin, twinDetail, twinRefusal } from "../_lib/dom.js";
import { api, ApiFailure } from "../_lib/api.js";
import { moneyText } from "../runners/runners-fleet.js";

export const RUNNERS_URL = "/api/runners";
export const consentUrl = (id) => RUNNERS_URL + "/" + encodeURIComponent(id) + "/plan-consent";
export const dialUrl = (repoId) => RUNNERS_URL + "/repos/" + encodeURIComponent(repoId) + "/plan-approval-dial";
export const DISPOSITIONS = ["ask", "announce", "act"];
const DIAL_KEYS = { ask: "dialRunnerRunsAsk", announce: "dialRunnerRunsAnnounce", act: "dialRunnerRunsAct" };
const NEEDED_COPY = ["planConsentText", "dialRunnerRuns", ...Object.values(DIAL_KEYS)];
export const STATE_WORDS = { online_idle: "Online", busy: "Busy", paused: "Paused", draining: "Draining", not_responding: "Not responding", offline: "Offline", outdated: "Needs an update", revoked: "Revoked" };
export const MODE_WORDS = { subscription: "Claude subscription", api_key: "API key" };
export const SWITCH_LABEL = "Run work without asking each time";
export const CONSENT_SENTENCES = {
  403: "Only the person who registered this runner can change this.",
  404: "This runner isn't there any more.",
  other: "That change couldn't be saved. Try again.",
};
export const DIAL_SENTENCES = {
  403: "Only owners and admins can change this.",
  409: "The setting changed while you were saving. The current value is shown.",
  other: "That change couldn't be saved. Try again.",
};
export const OFF_QUESTION = "Ask before each run again?";
export const OFF_TEXT = "Work on this runner's repos will wait for your approval again, unless the repo's setting approves it for you.";
const named = (p) => (p && typeof p.name === "string" && p.name.trim() !== "" ? p.name.trim() : "");
const cancelled = (e) => e && e.name === "AbortError";
// The holders-only refusal (D#7 DW-R7) is a 403 that carries its own fixed sentence and does not mean the viewer lost the control.
const holderOnly = (e) => e && e.status === 403 && e.code === "plan_holder_only" && !!e.message;
const sentence = (table, e) => (holderOnly(e) ? e.message : (e instanceof ApiFailure || (e && typeof e.status === "number") ? table[e.status] : undefined) || table.other);

/** One runner row from GET /api/runners, or null when it is not usable. A registrant without a name is left unnamed, never shown as a blank. */
export function readRunner(r) {
  if (!r || typeof r.id !== "string" || !r.registered_by || typeof r.registered_by.id !== "string") return null;
  const pc = r.plan_consent;
  return {
    id: r.id,
    mode: r.credential_mode,
    state: typeof r.state === "string" ? r.state : "",
    note: typeof r.state_note === "string" && r.state_note.trim() !== "" ? r.state_note.trim() : "",
    person: named(r.registered_by),
    repos: (Array.isArray(r.repos) ? r.repos : []).map(named).filter(Boolean),
    granted: !!pc && pc.granted === true,
    changedAt: pc && typeof pc.changed_at === "string" ? pc.changed_at : null,
    canChange: r.can_change_plan_consent === true,
  };
}

/** The copy strings this file shows, or null unless every one arrived. */
export function readCopy(body) {
  const c = body && body.copy;
  return c && typeof c === "object" && NEEDED_COPY.every((k) => typeof c[k] === "string" && c[k] !== "") ? c : null;
}

/** The runners and the copy, read once and shared by the section and the repo setting. */
export function createRunnerData({ call = api, signal, onChange = () => {} } = {}) {
  let st = { status: "loading", runners: [], copy: null };
  let gen = 0;
  async function load() {
    const mine = ++gen;
    try {
      const body = await call("GET", RUNNERS_URL, undefined, signal);
      if (mine !== gen) return;
      st = { status: "ready", runners: (body && Array.isArray(body.runners) ? body.runners : []).map(readRunner).filter(Boolean), copy: readCopy(body) };
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (st.status !== "ready") st = { status: "error", runners: [], copy: null };
    }
    onChange();
  }
  return { load, get state() { return st; } };
}

/** Turning the switch on or off for one runner: a question first, then exactly one POST when its confirm button is pressed. */
export function createConsentFlow({ call = api, signal, onChange = () => {}, onSaved = () => {} } = {}) {
  let st = null; // { runnerId, granted, phase: "ask" | "sending" | "error", error }
  const set = (next) => {
    st = next;
    onChange();
  };
  return {
    get state() { return st; },
    /** The switch was pressed: nothing is sent; the question opens for the other value. */
    begin(runner) {
      if (st && st.phase === "sending") return;
      set({ runnerId: runner.id, granted: !runner.granted, phase: "ask", error: "" });
    },
    cancel() {
      if (st && st.phase !== "sending") set(null);
    },
    async confirm() {
      if (!st || st.phase === "sending") return; // a double press is one request
      const asked = st;
      set({ ...asked, phase: "sending", error: "" });
      try {
        await call("POST", consentUrl(asked.runnerId), { granted: asked.granted }, signal);
        set(null);
        onSaved();
      } catch (e) {
        if (cancelled(e)) return;
        set({ ...asked, phase: "error", error: sentence(CONSENT_SENTENCES, e) });
        if (e && e.status === 404) onSaved();
      }
    },
  };
}

/** The runner-run setting of one repo: read, then a PUT per change. A refused or failed save leaves the value the server last gave. */
export function createDialController({ call = api, signal, repoId, onChange = () => {} } = {}) {
  let st = { status: "loading", dial: null, saving: false, error: "" };
  let gen = 0;
  const set = (patch) => {
    st = { ...st, ...patch };
    onChange();
  };
  const read = (b) =>
    b && DISPOSITIONS.includes(b.disposition) && ["default", "preset", "override"].includes(b.source)
      ? { disposition: b.disposition, source: b.source, preset: typeof b.preset === "string" ? b.preset : null, canChange: b.can_change === true }
      : null;
  async function load(quiet) {
    const mine = ++gen;
    try {
      const dial = read(await call("GET", dialUrl(repoId), undefined, signal));
      if (mine !== gen) return;
      set({ status: dial ? "ready" : "error", dial });
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (!quiet || st.status !== "ready") set({ status: "error" });
    }
  }
  async function save(disposition) {
    if (st.saving || st.status !== "ready" || !st.dial.canChange || !DISPOSITIONS.includes(disposition) || disposition === st.dial.disposition) return;
    gen++; // a read still out must not overwrite this write
    set({ saving: true, error: "" });
    try {
      const dial = read(await call("PUT", dialUrl(repoId), { disposition }, signal));
      set({ saving: false, dial: dial || st.dial, error: dial ? "" : DIAL_SENTENCES.other });
    } catch (e) {
      if (cancelled(e)) return;
      set({ saving: false, error: sentence(DIAL_SENTENCES, e), ...(e && e.status === 403 && !holderOnly(e) && st.dial ? { dial: { ...st.dial, canChange: false } } : {}) });
      if (e && e.status === 409) load(true);
    }
  }
  /** "Use the default": the server writes the default back and the next read says so. Nothing to do when it already is. */
  async function reset() {
    if (st.saving || st.status !== "ready" || !st.dial.canChange || st.dial.source === "default") return;
    gen++;
    set({ saving: true, error: "" });
    try {
      const dial = read(await call("PUT", dialUrl(repoId), { reset: true }, signal));
      set({ saving: false, dial: dial || st.dial, error: dial ? "" : DIAL_SENTENCES.other });
    } catch (e) {
      if (cancelled(e)) return;
      set({ saving: false, error: sentence(DIAL_SENTENCES, e), ...(e && e.status === 403 && !holderOnly(e) && st.dial ? { dial: { ...st.dial, canChange: false } } : {}) });
      if (e && e.status === 409) load(true);
    }
  }
  return { load, save, reset, get state() { return st; } };
}

/** Where the value in force comes from, in plain words. */
export function sourceWords(dial) {
  if (dial.source === "default") return "This is the default. Nobody has set it for this repo.";
  if (dial.source === "preset") return dial.preset ? "Set by the " + dial.preset.charAt(0).toUpperCase() + dial.preset.slice(1) + " preset." : "Set by a preset.";
  return "Set for this repo.";
}

// ── views ───────────────────────────────────────────────────────────────

const when = (iso) => (iso ? [", ", timeNode(iso, true)] : []);

function consentParts(r, flow) {
  if (r.mode !== "subscription" || r.state === "revoked") return [];
  const who = r.person || "A teammate";
  const parts = [];
  if (r.canChange) {
    const box = h("input", {
      type: "checkbox", role: "switch", id: "repos-consent-" + r.id, class: "repos-switch-input", "data-testid": "repos-consent-switch",
      // Never on before the question is answered: the box always shows what is saved.
      checked: r.granted, "aria-describedby": "repos-consent-state-" + r.id,
      onClick: (e) => {
        e.preventDefault();
        flow.begin(r);
      },
    });
    parts.push(h("label", { class: "repos-toggle", for: "repos-consent-" + r.id }, box, h("span", null, h("strong", null, SWITCH_LABEL))));
  }
  const line = r.granted ? who + " lets work run on their plan without asking" : who + " approves each run";
  parts.push(h("p", { id: "repos-consent-state-" + r.id, class: "repos-runner-line", "data-testid": "repos-consent-state" }, line));
  if (r.changedAt) parts.push(h("p", { class: "repos-muted repos-runner-line", "data-testid": "repos-consent-when" }, r.granted ? "Turned on by " : "Turned off by ", who, ...when(r.changedAt)));
  return parts;
}

export function runnerRow(r, flow) {
  return h(
    "li",
    { class: "repos-runner", "data-testid": "repos-runner", "data-state": r.state },
    h("p", { class: "repos-runner-head" }, h("strong", null, h("bdi", null, r.person ? r.person + "'s runner" : "A runner")), " ",
      h("span", { class: "repos-state", "data-testid": "repos-runner-state" }, [MODE_WORDS[r.mode], STATE_WORDS[r.state]].filter(Boolean).join(" · "))),
    r.note ? h("p", { class: "repos-muted repos-runner-line", "data-testid": "repos-runner-note" }, r.note) : null,
    r.repos.length ? h("p", { class: "repos-muted repos-runner-line", "data-testid": "repos-runner-repos" }, "Repos: ", h("bdi", null, r.repos.join(", "))) : h("p", { class: "repos-muted repos-runner-line", "data-testid": "repos-runner-repos" }, "No repos"),
    ...consentParts(r, flow)
  );
}

/** The Runners section. `el` goes into the app; `data` is the shared read the repo setting also uses. */
export function createRunnersSection({ call = api, signal, doc = document, onData = () => {} } = {}) {
  let dlg = null;
  let parts = null;
  let lastRunner = "";
  const el = h("section", { class: "repos-runners", "aria-labelledby": "repos-runners-h", "data-testid": "repos-runners" });
  const data = createRunnerData({ call, signal, onChange: () => (paint(), onData()) });
  const flow = createConsentFlow({ call, signal, onChange: () => paint(), onSaved: () => data.load() });

  function paintDialog() {
    const d = flow.state;
    if (!d) {
      if (!dlg) return;
      const back = el.querySelector('[id="repos-consent-' + lastRunner + '"]');
      dlg.close();
      dlg.remove();
      dlg = parts = null;
      if (back) back.focus();
      return;
    }
    lastRunner = d.runnerId;
    const runner = data.state.runners.find((r) => r.id === d.runnerId);
    const copy = data.state.copy;
    if (!dlg) {
      parts = {
        title: h("h2", { class: "repos-subtitle", id: "repos-consent-h" }),
        body: h("div", { id: "repos-consent-d" }),
        err: h("p", { class: "repos-error", role: "alert", tabindex: "-1", "data-testid": "repos-consent-error" }),
        yes: h("button", { type: "button", class: "repos-btn", "data-testid": "repos-consent-confirm", onClick: () => parts.yes.getAttribute("aria-disabled") !== "true" && flow.confirm() }),
        no: h("button", { type: "button", class: "repos-btn", "data-testid": "repos-consent-cancel", onClick: () => flow.cancel() }, "Cancel"),
      };
      dlg = h("dialog", { class: "repos-dialog", "data-testid": "repos-consent-dialog", "aria-labelledby": "repos-consent-h", "aria-describedby": "repos-consent-d", onCancel: (e) => (e.preventDefault(), flow.cancel()) },
        h("div", { class: "repos-dialog-body" }, parts.title, parts.body, parts.err, h("div", { class: "repos-actions" }, parts.no, parts.yes)));
      doc.body.appendChild(dlg);
      dlg.showModal();
      parts.no.focus();
    }
    const turningOn = d.granted;
    parts.title.textContent = turningOn ? SWITCH_LABEL : OFF_QUESTION;
    parts.body.replaceChildren(
      ...(turningOn
        ? [h("p", null, copy ? copy.planConsentText : ""), h("p", { class: "repos-muted" }, "Repos on this runner: ", h("bdi", null, runner && runner.repos.length ? runner.repos.join(", ") : "none")), h("p", { class: "repos-muted" }, "Repos added to this runner later come under this too.")]
        : [h("p", null, OFF_TEXT)])
    );
    parts.err.textContent = d.error;
    parts.yes.textContent = turningOn ? "Turn on" : "Ask each time";
    parts.yes.setAttribute("aria-disabled", d.phase === "sending" ? "true" : "false");
    parts.no.textContent = d.phase === "error" ? "Close" : "Cancel";
    if (d.phase === "error") parts.err.focus();
  }

  function paint() {
    const s = data.state;
    const body =
      s.status === "loading" ? h("p", { class: "repos-muted", "data-testid": "repos-runners-loading" }, "Loading runners...")
      : s.status === "error" ? h("p", { class: "repos-error", role: "alert", "data-testid": "repos-runners-error" }, "Runners aren't available right now.")
      : s.runners.length === 0 ? h("p", { class: "repos-muted", "data-testid": "repos-runners-empty" }, "No runners yet. Register one with fx-runner on your machine.")
      : h("ul", { class: "repos-rows" }, s.runners.map((r) => runnerRow(r, flow)));
    const held = el.contains(doc.activeElement) ? doc.activeElement.id : "";
    el.replaceChildren(h("h3", { class: "repos-subtitle", id: "repos-runners-h" }, "Runners"), body);
    if (held) {
      const again = el.querySelector('[id="' + held + '"]');
      if (again) again.focus();
    }
    paintDialog();
  }
  paint();
  return {
    el,
    data,
    load: () => data.load(),
    destroy() {
      if (dlg) {
        dlg.close();
        dlg.remove();
        dlg = null;
      }
    },
  };
}

/** The runner-run setting for one repo. `el` goes into the repo's settings; it repaints itself. */
export function createDialControl({ call = api, signal, repoId, data, doc = document } = {}) {
  const el = h("fieldset", { class: "repos-dial", "data-testid": "repos-dial" });
  const ctl = createDialController({ call, signal, repoId, onChange: () => paint() });
  function paint() {
    const s = ctl.state;
    const copy = data.state.copy;
    if (s.status === "loading" || (data.state.status === "loading" && !copy)) return el.replaceChildren(h("p", { class: "repos-muted", "data-testid": "repos-dial-loading" }, "Loading..."));
    if (s.status === "error" || !s.dial || !copy) return el.replaceChildren(h("p", { class: "repos-error", role: "alert", "data-testid": "repos-dial-error" }, "This setting isn't available right now."));
    const held = el.contains(doc.activeElement) ? doc.activeElement.getAttribute("value") : null;
    const editable = s.dial.canChange;
    const name = "repos-dial-" + repoId;
    el.replaceChildren(
      h("legend", { class: "repos-subtitle" }, copy.dialRunnerRuns),
      ...DISPOSITIONS.map((d) =>
        h("label", { class: "repos-toggle" },
          h("input", { type: "radio", name, value: d, checked: s.dial.disposition === d, disabled: !editable || s.saving, "data-testid": "repos-dial-" + d, "aria-describedby": "repos-dial-source", onChange: () => ctl.save(d) }),
          h("span", null, h("strong", null, copy[DIAL_KEYS[d]])))
      ),
      h("p", { id: "repos-dial-source", class: "repos-muted", "data-testid": "repos-dial-source" }, sourceWords(s.dial)),
      ...(editable && s.dial.source !== "default"
        ? [h("button", { type: "button", class: "repos-btn", disabled: s.saving, "data-testid": "repos-dial-reset", onClick: () => ctl.reset() }, "Use the default")]
        : []),
      ...(editable ? [] : [h("p", { class: "repos-muted", "data-testid": "repos-dial-admin-only" }, "Only owners and admins can change this.")]),
      ...(s.error ? [h("p", { class: "repos-error", role: "alert", "data-testid": "repos-dial-save-error" }, s.error)] : [])
    );
    if (held) {
      const again = el.querySelector('[value="' + held + '"]');
      if (again) again.focus();
    }
  }
  paint();
  return { el, load: () => ctl.load(false), reload: () => ctl.load(true), repaint: paint };
}

// ── D#6 R5b-2b-iii: the repo mode picker (sandbox, local-only or cloud-verified) ─────────────────────────
//
// Same two halves: a controller with no DOM (unit-tested with a fake call()) and a view built with h(). Every word comes from the `copy` of
// GET /api/runners/repos/:id/execution-mode (runner-protocol's COPY); the only two sentences written here are for the moments before that
// answer exists (loading, and a read that failed), when there is no copy to use. A refusal is shown as a sentence chosen by status and
// code, never the server's message. Changing the mode asks for the repository's full name, typed back exactly (the server checks it
// too). Cloud-verified also sends the hash of the wording the server shipped, so the server's 409 `copy_changed` applies, and it is off
// while no usable model key is connected (`key_required`), with the reason wired to the radio by aria-describedby. A repo on a runner that is
// public now, or whose visibility can't be read (`runner_blocked`, read live by the server), shows the matching sentence: its runner jobs are refused.
export const MODES = ["sandbox", "runner_local", "runner_verified"];
const RUNNER_MODES = ["runner_local", "runner_verified"];
const BLOCKS = ["public_repo", "repo_visibility_unknown"];
const LABEL_KEY = { sandbox: "sandbox", runner_local: "localOnly", runner_verified: "cloudVerified" };
const HELP_KEY = { sandbox: "sandboxHelp", runner_local: "localOnlyHelp", runner_verified: "cloudVerifiedHelp" };
const NEEDED = ["title", "sandbox", "sandboxHelp", "localOnly", "localOnlyHelp", "cloudVerified", "cloudVerifiedHelp", "keyRequired", "keyRequiredWhy", "typeName", "apply", "cancel", "saving", "saved", "leaveCancels", "adminOnly", "saveFailed", "nameMismatch", "copyChanged", "keyGone", "publicRepo", "visibilityUnknown"];
// D#767: the confirm step's effect sentences. Checked only where they are actually used (pickerEffects below), the way AM_KEYS is
// checked only by readAutoMerge: a body from before they existed is still a usable view, just with nothing to show for them.
const EFFECT_KEYS = ["leaveQueued", "leaveSetsAside", "leaveAutoMergeOff", "needsReapproval"];
export const LOADING_TEXT = "Loading...";
export const UNAVAILABLE_TEXT = "This setting isn't available right now.";
export const modeUrl = (repoId) => "/api/runners/repos/" + encodeURIComponent(repoId) + "/execution-mode";

/** The state read, or null unless every part arrived (a copy with a missing string is not usable). */
export function readView(b) {
  const c = b && b.copy;
  if (!b || !MODES.includes(b.execution_mode) || typeof b.key_required !== "boolean" || typeof b.copy_sha256 !== "string" || !b.copy_sha256) return null;
  if (!c || typeof c !== "object" || !NEEDED.every((k) => typeof c[k] === "string" && c[k] !== "")) return null;
  // D#767's three facts: as lenient as full_name, can_change and auto_merge above, so a body that predates them (an older
  // fixture, or a server reply with nothing to report) still reads as a usable view, just with nothing to show for them.
  return {
    mode: b.execution_mode,
    fullName: typeof b.full_name === "string" ? b.full_name : null,
    keyRequired: b.key_required,
    hash: b.copy_sha256,
    canChange: b.can_change === true,
    blocked: BLOCKS.includes(b.runner_blocked) ? b.runner_blocked : null,
    copy: c,
    pendingRunnerRuns: Number.isInteger(b.pending_runner_runs) && b.pending_runner_runs >= 0 ? b.pending_runner_runs : 0,
    allowancesInForce: b.allowances_in_force === true,
    allowancesSetAside: b.allowances_set_aside === true,
    autoMerge: b.auto_merge === true,
  };
}

/** The sentence for a refused change, by status and code. `copy` is the picker's copy. */
export function refusalWords(e, copy) {
  const s = e && e.status;
  if (s === 403) return copy.adminOnly;
  if (s === 400 && e.code === "confirmation_mismatch") return copy.nameMismatch;
  if (s === 409 && e.code === "copy_changed") return copy.copyChanged;
  if (s === 409 && e.code === "api_key_required") return copy.keyGone;
  if (s === 409 && e.code === "public_repo") return copy.publicRepo;
  if (s === 409 && e.code === "repo_visibility_unknown") return copy.visibilityUnknown;
  return copy.saveFailed;
}

/**
 * D#767: the confirm step's effect sentences for the chosen target, in order, taken from the server's copy map. Leaving a
 * runner mode for the sandbox: the cancel sentence, then how many queued runs that cancels, then that the approved allowances
 * are set aside (only while one is in force), then that the local-review opt-in turns off (only while it is on), then what happens to the
 * repo's own Auto-merge setting. Coming from the sandbox onto a runner mode: the re-approval sentence, only while the repo's allowances
 * are set aside. Local-only to cloud-verified: only the two auto-merge sentences. Cloud-verified to local-only: none.
 *
 * `v.autoMerge` is the local-review opt-in, which the server turns off. `mainAutoMerge` is the repo's own Auto-merge setting, which no mode
 * change writes: true says it stays on (with the opt-in off too, since a local-only repo cannot merge on it until the repo leaves that
 * mode); false, or null (no Auto-merge switch shown, or the repo is locked to human merges), says nothing.
 */
function mainAutoMergeEffects(v, mainAutoMerge) {
  const words = v.copy.mainAutoMergeStays;
  return mainAutoMerge === true && typeof words === "string" && words !== "" ? [words] : [];
}

function pickerEffects(v, target, mainAutoMerge) {
  // A body from before these four strings existed (an older server, or another control's fixture that shares this route)
  // has nothing to show for them, rather than a sentence with a hole in it.
  if (!EFFECT_KEYS.every((k) => typeof v.copy[k] === "string" && v.copy[k] !== "")) return [];
  if (RUNNER_MODES.includes(v.mode) && target === "sandbox") {
    const effects = [v.copy.leaveCancels, v.copy.leaveQueued.replace("{n}", String(v.pendingRunnerRuns))];
    if (v.allowancesInForce) effects.push(v.copy.leaveSetsAside);
    if (v.autoMerge) effects.push(v.copy.leaveAutoMergeOff);
    return [...effects, ...mainAutoMergeEffects(v, mainAutoMerge)];
  }
  if (v.mode === "sandbox" && RUNNER_MODES.includes(target)) return v.allowancesSetAside ? [v.copy.needsReapproval] : [];
  // Local-only to cloud-verified cancels nothing and keeps the set, but the server turns the local-review opt-in off on any move that leaves local-only.
  if (v.mode === "runner_local" && target === "runner_verified") return [...(v.autoMerge ? [v.copy.leaveAutoMergeOff] : []), ...mainAutoMergeEffects(v, mainAutoMerge)];
  return [];
}

/**
 * D#767: the picker's facts right after a saved move, so the next pick on the same open panel warns from what is true now. Leaving a runner
 * mode for the sandbox is what the server just did to them: the queued runs are cancelled, an allowance in force is set aside, auto-merge is
 * off. Auto-merge is off after ANY move that leaves local-only (the server turns it off in the same transaction), so a move from local-only to
 * cloud-verified clears that fact too, and changes none of the others.
 */
function afterMove(v, next) {
  const autoMerge = v.mode === "runner_local" && next !== "runner_local" ? false : v.autoMerge;
  if (!RUNNER_MODES.includes(v.mode) || next !== "sandbox") return { mode: next, autoMerge };
  return { mode: next, pendingRunnerRuns: 0, allowancesInForce: false, allowancesSetAside: v.allowancesSetAside || v.allowancesInForce, autoMerge };
}

/**
 * What the picker shows for a state, with no DOM. `st`: { status, view, choice, typed, phase, error }.
 * `choice` is the mode picked and not yet applied (null when none); `phase` is idle | saving | error | saved. `mainAutoMerge` is the repo's
 * own Auto-merge setting as the app holds it (true, false, or null for no value). `lockLine` is the app's sentence for a repo locked to
 * human merges ("" when it isn't): the cloud-verified step shows it beside the mode's description, which says pull requests can merge.
 */
export function pickerModel(st, mainAutoMerge = null, lockLine = "") {
  if (st.status !== "ready" || !st.view) return { kind: st.status === "error" ? "error" : "loading" };
  const v = st.view;
  const busy = st.phase === "saving";
  const target = st.choice;
  const typedOk = v.fullName !== null && st.typed === v.fullName;
  return {
    kind: "ready",
    locked: !v.canChange,
    options: MODES.map((m) => ({
      mode: m,
      label: v.copy[LABEL_KEY[m]],
      help: v.copy[HELP_KEY[m]],
      checked: (target || v.mode) === m,
      // Staying on a verified repo is never blocked by the key; only moving onto cloud-verified needs one.
      keyOff: m === "runner_verified" && v.keyRequired && v.mode !== m,
      disabled: !v.canChange || busy || (m === "runner_verified" && v.keyRequired && v.mode !== m),
    })),
    keyReason: v.keyRequired && v.mode !== "runner_verified" ? [v.copy.keyRequired, v.copy.keyRequiredWhy] : null,
    // A sandbox repo is never blocked: moving it there is the way out.
    blocked: v.mode === "sandbox" || !v.blocked ? "" : v.blocked === "public_repo" ? v.copy.publicRepo : v.copy.visibilityUnknown,
    confirm: target ? { target, showWording: target === "runner_verified", lockLine: target === "runner_verified" ? lockLine : "", effects: pickerEffects(v, target, mainAutoMerge), applyDisabled: !typedOk || busy } : null,
    saving: busy,
    saved: st.phase === "saved",
    error: st.phase === "error" ? st.error : "",
  };
}

/** The mode of one repo: read it, pick, confirm, POST. Nothing is sent until the confirm button is pressed with the exact name typed. */
export function createModeController({ call = api, signal, repoId, onChange = () => {}, onApplied = () => {}, onMode = () => {} } = {}) {
  let st = { status: "loading", view: null, choice: null, typed: "", phase: "idle", error: "" };
  let gen = 0;
  const set = (patch) => {
    st = { ...st, ...patch };
    onChange();
  };
  async function load(quiet) {
    const mine = ++gen;
    try {
      const view = readView(await call("GET", modeUrl(repoId), undefined, signal));
      if (mine !== gen) return;
      if (!view) return quiet && st.view ? undefined : set({ status: "error", view: null });
      set({ status: "ready", view });
      onMode(view.mode); // a re-read after a refused change shows the mode now in force
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (!quiet || st.status !== "ready") set({ status: "error" });
    }
  }
  function choose(mode) {
    if (st.status !== "ready" || st.phase === "saving" || !st.view.canChange || !MODES.includes(mode)) return;
    const off = mode === "runner_verified" && st.view.keyRequired && st.view.mode !== mode;
    if (off) return;
    // Picking the current mode again backs out of a pending change.
    set({ choice: mode === st.view.mode ? null : mode, typed: "", phase: "idle", error: "" });
  }
  // Typing repaints nothing (the view only flips the apply button), so focus never leaves the input.
  const type = (text) => {
    if (st.phase !== "saving") st = { ...st, typed: text };
  };
  const cancel = () => st.phase !== "saving" && set({ choice: null, typed: "", phase: "idle", error: "" });
  async function apply() {
    const m = pickerModel(st);
    if (m.kind !== "ready" || !m.confirm || m.confirm.applyDisabled) return; // a double press is one request
    const mode = st.choice;
    const body = { mode, confirm_repo: st.typed, ...(mode === "runner_verified" ? { copy_sha256: st.view.hash } : {}) };
    gen++; // a read still out must not overwrite this write
    set({ phase: "saving", error: "" });
    try {
      const done = await call("POST", modeUrl(repoId), body, signal);
      const next = done && MODES.includes(done.execution_mode) ? done.execution_mode : mode;
      set({ view: { ...st.view, ...afterMove(st.view, next) }, choice: null, typed: "", phase: "saved", error: "" });
      onApplied(next); // the auto-merge control under the picker re-reads: leaving local-only turns it off
    } catch (e) {
      if (cancelled(e)) return;
      const copy = st.view.copy;
      set({ phase: "error", error: refusalWords(e, copy), ...(e && e.status === 403 ? { view: { ...st.view, canChange: false }, choice: null } : {}) });
      // The wording, the key or the mode moved under the user: show what is true now, keep their words about it.
      if (e && (e.status === 409 || e.status === 400)) load(true);
    }
  }
  return { load, choose, type, cancel, apply, get state() { return st; } };
}

/** The view. `el` goes into the repo's settings; it repaints itself and keeps focus on the control the user was on. */
export function createModeControl({ call = api, signal, repoId, doc = document, onApplied, onMode, mainAutoMerge = () => null, lockLine = () => "" } = {}) {
  const el = h("fieldset", { class: "repos-mode", "data-testid": "repos-mode" });
  const ctl = createModeController({ call, signal, repoId, onChange: () => paint(), onApplied, onMode });
  const id = (s) => "repos-mode-" + s;
  let focusError = false;
  function paint() {
    const m = pickerModel(ctl.state, mainAutoMerge(), lockLine());
    if (m.kind === "loading") return el.replaceChildren(h("p", { class: "repos-muted", "data-testid": "repos-mode-loading" }, LOADING_TEXT));
    if (m.kind === "error") return el.replaceChildren(h("p", { class: "repos-error", role: "alert", "data-testid": "repos-mode-load-error" }, UNAVAILABLE_TEXT));
    const v = ctl.state.view;
    const held = el.contains(doc.activeElement) ? doc.activeElement.id : "";
    const name = id("radio-" + repoId);
    const radios = m.options.map((o) =>
      h("label", { class: "repos-toggle", for: id("opt-" + o.mode) },
        h("input", {
          type: "radio", name, value: o.mode, id: id("opt-" + o.mode), checked: o.checked, disabled: o.disabled, "data-testid": "repos-mode-" + o.mode,
          "aria-describedby": o.keyOff ? id("key-reason") : m.locked ? id("locked") : id("help-" + o.mode),
          onChange: () => ctl.choose(o.mode),
        }),
        h("span", null, h("strong", null, o.label), h("span", { class: "repos-muted", id: id("help-" + o.mode) }, o.help)))
    );
    const parts = [h("legend", { class: "repos-subtitle" }, v.copy.title), h("div", { role: "radiogroup", "aria-label": v.copy.title, "data-testid": "repos-mode-group" }, ...radios)];
    if (m.blocked) parts.push(h("p", { class: "repos-error", role: "status", "data-testid": "repos-mode-blocked" }, m.blocked));
    if (m.keyReason) parts.push(h("p", { id: id("key-reason"), class: "repos-muted", "data-testid": "repos-mode-key-required" }, m.keyReason.join(" ")));
    if (m.locked) parts.push(h("p", { id: id("locked"), class: "repos-muted", "data-testid": "repos-mode-admin-only" }, v.copy.adminOnly));
    if (m.confirm) {
      const input = h("input", {
        type: "text", id: id("name"), class: "repos-allow-name", autocomplete: "off", autocapitalize: "off", spellcheck: "false", value: ctl.state.typed, disabled: m.saving,
        "data-testid": "repos-mode-name", "aria-describedby": id("name-help"),
        onInput: () => {
          ctl.type(input.value);
          const apply = el.querySelector("#" + id("apply"));
          if (apply) apply.setAttribute("aria-disabled", pickerModel(ctl.state).confirm.applyDisabled ? "true" : "false");
        },
      });
      parts.push(h("div", { class: "repos-confirm", role: "group", "aria-label": v.copy.apply, "data-testid": "repos-mode-confirm" },
        ...(m.confirm.showWording ? [h("p", { "data-testid": "repos-mode-wording" }, v.copy.cloudVerifiedHelp)] : []),
        ...(m.confirm.lockLine ? [h("p", { "data-testid": "repos-mode-locked" }, m.confirm.lockLine)] : []),
        ...(m.confirm.effects.length ? [h("ul", { class: "repos-rows", "data-testid": "repos-mode-effects" }, m.confirm.effects.map((e) => h("li", { "data-testid": "repos-mode-effect" }, e)))] : []),
        h("label", { for: id("name"), id: id("name-help") }, v.copy.typeName, " ", h("bdi", null, v.fullName || "")),
        input,
        h("div", { class: "repos-actions" },
          h("button", { type: "button", class: "repos-btn", id: id("apply"), "data-testid": "repos-mode-apply", "aria-disabled": m.confirm.applyDisabled ? "true" : "false", onClick: () => ctl.apply() }, m.saving ? v.copy.saving : v.copy.apply),
          h("button", { type: "button", class: "repos-btn", "data-testid": "repos-mode-cancel", disabled: m.saving, onClick: () => ctl.cancel() }, v.copy.cancel))));
    }
    parts.push(h("p", { class: "repos-muted", role: "status", "data-testid": "repos-mode-saved" }, m.saved ? v.copy.saved : ""));
    parts.push(h("p", { class: "repos-error", role: "alert", tabindex: "-1", id: id("error"), "data-testid": "repos-mode-error" }, m.error));
    el.replaceChildren(...parts);
    // A new error takes focus once; a repaint after it (a re-read) keeps focus there, and one the user has moved off is left alone.
    const toError = m.error && (!focusError || held === id("error"));
    focusError = !!m.error;
    const target = toError ? el.querySelector("#" + id("error")) : held ? el.querySelector('[id="' + held + '"]') : null;
    if (target) {
      target.focus();
      if (!toError && target.tagName === "INPUT" && target.type === "text") target.setSelectionRange(target.value.length, target.value.length);
    }
  }
  paint();
  return { el, load: () => ctl.load(false), reload: () => ctl.load(true), repaint: paint };
}

// ── D#6 R2b: the "Merge after reviews on your machine" control in a repo's settings, shown only while the repo runs on a runner (local-only).
//
// Same two halves as the mode picker above it (it lives in this file so the app's boot makes no extra request): a controller with no DOM (unit-tested with a fake call()) and a view built with h().
// It reads the same route as the picker (GET /api/runners/repos/:id/execution-mode), which also says whether auto-merge is on and carries the
// exact wording an admin reads first and its hash. Every word is the server's copy; this control writes none of its own, and stays hidden
// until it has an answer (the picker above already says when a read failed). Turning it on shows the wording, asks for the repository's full name typed back exactly (the
// server checks it too) and sends the hash of the wording that was shown, so the server's 409 `copy_changed` applies. Turning it off sends
// nothing but the off switch and asks nothing: it is the safe direction. A refusal is a sentence chosen by status and code, never the server's
// message. Owners and admins change it (the server says so with `can_change`); everyone else reads the state and the adminOnly line.
const AM_KEYS = ["autoMergeWording", "autoMergeTitle", "autoMergeIsOn", "autoMergeIsOff", "autoMergeTurnOn", "autoMergeTurnOff", "autoMergeSavedOn", "autoMergeSavedOff", "autoMergeHumanOnly", "autoMergeNotLocal"];

/** The state read, or null unless the picker's part and every auto-merge part arrived. */
export function readAutoMerge(b) {
  const v = readView(b);
  if (!v || typeof b.auto_merge !== "boolean" || typeof b.auto_merge_copy_sha256 !== "string" || !b.auto_merge_copy_sha256) return null;
  if (!AM_KEYS.every((k) => typeof v.copy[k] === "string" && v.copy[k] !== "")) return null;
  return { ...v, autoMerge: b.auto_merge, amHash: b.auto_merge_copy_sha256 };
}

/** The sentence for a refused change, by status and code. `copy` is the server's copy. */
export function autoMergeRefusal(e, copy) {
  const s = e && e.status;
  if (s === 403) return copy.adminOnly;
  if (s === 400 && e.code === "confirmation_mismatch") return copy.nameMismatch;
  if (s === 409 && e.code === "copy_changed") return copy.copyChanged;
  if (s === 409 && e.code === "human_merge_only") return copy.autoMergeHumanOnly;
  if (s === 409 && e.code === "not_runner_local") return copy.autoMergeNotLocal;
  return copy.saveFailed;
}

/** What the control shows for a state, with no DOM. `st`: { status, view, confirming, typed, phase, saved, error }; `phase` is idle | saving | error | saved. */
export function autoMergeModel(st) {
  // Before the answer, after a failed read, or on an answer without the auto-merge parts, there is nothing true to show: the picker above
  // already says when the read failed, so this control stays out of the way instead of repeating it.
  if (st.status !== "ready" || !st.view) return { kind: "hidden" };
  const v = st.view;
  // Only a repo on the local runner has the control; a sandbox or cloud-verified repo has no auto-merge opt-in to show.
  if (v.mode !== "runner_local") return { kind: "hidden" };
  const busy = st.phase === "saving";
  const typedOk = v.fullName !== null && st.typed === v.fullName;
  return {
    kind: "ready",
    on: v.autoMerge,
    locked: !v.canChange,
    statusText: v.autoMerge ? v.copy.autoMergeIsOn : v.copy.autoMergeIsOff,
    wording: v.copy.autoMergeWording,
    canTurnOn: v.canChange && !v.autoMerge && !st.confirming && !busy,
    canTurnOff: v.canChange && v.autoMerge && !busy,
    confirm: st.confirming && !v.autoMerge && v.canChange ? { applyDisabled: !typedOk || busy } : null,
    saving: busy,
    saved: st.phase === "saved" ? st.saved : "",
    error: st.phase === "error" ? st.error : "",
  };
}

/** Auto-merge of one repo: read it, ask for the name, POST. Nothing is sent to turn it on until the confirm button is pressed with the exact name typed. */
export function createAutoMergeController({ call = api, signal, repoId, onChange = () => {}, onSaved = () => {} } = {}) {
  let st = { status: "loading", view: null, confirming: false, typed: "", phase: "idle", saved: "", error: "" };
  let gen = 0;
  const set = (patch) => {
    st = { ...st, ...patch };
    onChange();
  };
  async function load(quiet) {
    const mine = ++gen;
    try {
      const view = readAutoMerge(await call("GET", modeUrl(repoId), undefined, signal));
      if (mine !== gen) return;
      if (!view) return quiet && st.view ? undefined : set({ status: "error", view: null });
      // A repo that is no longer on the local runner, or already on, has nothing to confirm.
      set({ status: "ready", view, ...(view.mode !== "runner_local" || view.autoMerge ? { confirming: false, typed: "" } : {}) });
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (!quiet || st.status !== "ready") set({ status: "error" });
    }
  }
  const begin = () => {
    const m = autoMergeModel(st);
    if (m.kind === "ready" && m.canTurnOn) set({ confirming: true, typed: "", phase: "idle", saved: "", error: "" });
  };
  // Typing repaints nothing (the view only flips the apply button), so focus never leaves the input.
  const type = (text) => {
    if (st.phase !== "saving") st = { ...st, typed: text };
  };
  const cancel = () => st.phase !== "saving" && set({ confirming: false, typed: "", phase: "idle", saved: "", error: "" });
  async function send(body, savedKey) {
    gen++; // a read still out must not overwrite this write
    set({ phase: "saving", error: "", saved: "" });
    try {
      const done = await call("POST", modeUrl(repoId), body, signal);
      const on = done && typeof done.auto_merge === "boolean" ? done.auto_merge : body.auto_merge;
      set({ view: { ...st.view, autoMerge: on }, confirming: false, typed: "", phase: "saved", saved: st.view.copy[savedKey], error: "" });
      load(true); // show what the server says now
      onSaved(); // the mode picker re-reads too: its confirm step says whether this opt-in is on
    } catch (e) {
      if (cancelled(e)) return;
      const copy = st.view.copy;
      set({ phase: "error", error: autoMergeRefusal(e, copy), ...(e && e.status === 403 ? { view: { ...st.view, canChange: false }, confirming: false } : {}) });
      // The wording, the name or the mode moved under the user: show what is true now, keep their words about it.
      if (e && (e.status === 409 || e.status === 400)) load(true);
    }
  }
  function turnOn() {
    const m = autoMergeModel(st);
    if (m.kind !== "ready" || !m.confirm || m.confirm.applyDisabled) return; // a double press is one request
    return send({ auto_merge: true, confirm_repo: st.typed, copy_sha256: st.view.amHash }, "autoMergeSavedOn");
  }
  function turnOff() {
    const m = autoMergeModel(st);
    if (m.kind !== "ready" || !m.canTurnOff) return;
    return send({ auto_merge: false }, "autoMergeSavedOff");
  }
  return { load, begin, type, cancel, turnOn, turnOff, get state() { return st; } };
}

/** The view. `el` goes into the repo's settings; it repaints itself and keeps focus on the control the user was on. */
export function createAutoMergeControl({ call = api, signal, repoId, doc = document, onSaved } = {}) {
  const el = h("fieldset", { class: "repos-mode", "data-testid": "repos-automerge" });
  const ctl = createAutoMergeController({ call, signal, repoId, onChange: () => paint(), onSaved });
  const id = (s) => "repos-automerge-" + s;
  let focusError = false;
  let focusName = false;
  function paint() {
    const m = autoMergeModel(ctl.state);
    el.hidden = m.kind === "hidden";
    if (m.kind === "hidden") return el.replaceChildren();
    const v = ctl.state.view;
    const held = el.contains(doc.activeElement) ? doc.activeElement.id : "";
    const parts = [
      h("legend", { class: "repos-subtitle" }, v.copy.autoMergeTitle),
      h("p", { "data-testid": "repos-automerge-state" }, m.statusText),
      h("p", { class: "repos-muted", id: id("wording"), "data-testid": "repos-automerge-wording" }, m.wording)
    ];
    if (m.locked) parts.push(h("p", { id: id("locked"), class: "repos-muted", "data-testid": "repos-automerge-admin-only" }, v.copy.adminOnly));
    if (!m.locked && !m.confirm) {
      const label = m.on ? v.copy.autoMergeTurnOff : v.copy.autoMergeTurnOn;
      parts.push(h("div", { class: "repos-actions" },
        h("button", { type: "button", class: "repos-btn", id: id("toggle"), "data-testid": "repos-automerge-toggle", "aria-describedby": id("wording"), disabled: m.saving, onClick: () => (m.on ? ctl.turnOff() : ctl.begin()) }, m.saving ? v.copy.saving : label)));
    }
    if (m.confirm) {
      const input = h("input", {
        type: "text", id: id("name"), class: "repos-allow-name", autocomplete: "off", autocapitalize: "off", spellcheck: "false", value: ctl.state.typed, disabled: m.saving,
        "data-testid": "repos-automerge-name", "aria-describedby": id("name-help"),
        onInput: () => {
          ctl.type(input.value);
          const apply = el.querySelector("#" + id("apply"));
          if (apply) apply.setAttribute("aria-disabled", autoMergeModel(ctl.state).confirm.applyDisabled ? "true" : "false");
        },
      });
      parts.push(h("div", { class: "repos-confirm", role: "group", "aria-label": v.copy.autoMergeTurnOn, "data-testid": "repos-automerge-confirm" },
        h("label", { for: id("name"), id: id("name-help") }, v.copy.typeName, " ", h("bdi", null, v.fullName || "")),
        input,
        h("div", { class: "repos-actions" },
          h("button", { type: "button", class: "repos-btn", id: id("apply"), "data-testid": "repos-automerge-apply", "aria-disabled": m.confirm.applyDisabled ? "true" : "false", onClick: () => ctl.turnOn() }, m.saving ? v.copy.saving : v.copy.autoMergeTurnOn),
          h("button", { type: "button", class: "repos-btn", "data-testid": "repos-automerge-cancel", disabled: m.saving, onClick: () => ctl.cancel() }, v.copy.cancel))));
    }
    parts.push(h("p", { class: "repos-muted", role: "status", "data-testid": "repos-automerge-saved" }, m.saved));
    parts.push(h("p", { class: "repos-error", role: "alert", tabindex: "-1", id: id("error"), "data-testid": "repos-automerge-error" }, m.error));
    el.replaceChildren(...parts);
    // A new error takes focus once; opening the question puts focus on the name field; a repaint keeps focus where the user was.
    const toError = m.error && (!focusError || held === id("error"));
    focusError = !!m.error;
    const toName = !!m.confirm && !focusName && !toError;
    focusName = !!m.confirm;
    const target = toError ? el.querySelector("#" + id("error")) : toName ? el.querySelector("#" + id("name")) : held ? el.querySelector('[id="' + held + '"]') : null;
    if (target) {
      target.focus();
      if (target.tagName === "INPUT" && target.type === "text") target.setSelectionRange(target.value.length, target.value.length);
    }
  }
  paint();
  return { el, load: () => ctl.load(false), reload: () => ctl.load(true) };
}

// ── D#694 B7-2: the merge queue line and its help block for the open repo (kept in this file: a new file would pass the boot budget) ──
// The state is derived by the server on each read (never stored): on, off, runner (Local-only: the runner merges), not_installed (no GitHub App on the repository) or unreadable; anything else, or a missing field, reads as "could not be read", never as off.
// Every sentence is fixed text drawn as a text node. The help is collapsed until the line's "About the merge queue" link opens it.
export const QUEUE_LINE = Object.freeze({
  on: "Merge queue: on (GitHub merges for you once it is queued)",
  off: "Merge queue: off",
  runner: "Merge queue: your runner handles merges for this repository.",
  not_installed: "Merge queue: not read, because the GitHub App is not installed on this repository.",
  unreadable: "Merge queue: could not be read",
});
export const QUEUE_ABOUT = "About the merge queue";
export const QUEUE_RETRY = "Try again";

/** Each block of the help: a heading and short plain sentences. */
export const QUEUE_HELP = Object.freeze([
  { heading: "What the product does", text: "The product queues the pull request instead of merging it, whenever the repository has a merge queue. There is nothing to turn on." },
  { heading: "Your CI must run on merge_group", text: "The repository's CI workflows must run on `merge_group`, or queue entries never get checks. GitHub then removes the entry when its timeout passes, and the item shows \"GitHub removed it from the merge queue\"." },
  { heading: "Permissions", text: "The product needs no extra GitHub App permission." },
  { heading: "Human merge only", text: "\"Human merge only\" still wins: nothing is queued while it is on." },
  { heading: "Taking a pull request out", text: "Use \"Remove from queue\" on the item." },
  { heading: "In GitHub's merge queue", text: "On an item, \"In GitHub's merge queue\" means GitHub holds the pull request in its queue and merges it once its checks pass." },
  { heading: "How fresh this line is", text: "This line is read from GitHub at most once every 5 minutes. \"Try again\" within that time shows the same answer." },
]);

/** The settings' merge queue state: on or off only when the server said exactly that. */
export const queueState = (settings) => {
  const s = settings && typeof settings.merge_queue === "object" && settings.merge_queue !== null ? settings.merge_queue.state : undefined;
  return s === "on" || s === "off" || s === "runner" || s === "not_installed" ? s : "unreadable";
};

/** The line, its links and (when `open`) the help block. `onToggle` flips the help; `onRetry` re-reads the settings. */
export function queueView(settings, { open, onToggle, onRetry }) {
  const state = queueState(settings);
  const link = (label, testid, onClick, extra) => h("button", { type: "button", class: "repos-link", "data-testid": testid, onClick, ...extra }, label);
  return h("div", { class: "repos-queue", "data-testid": "repos-queue" },
    h("p", { class: "repos-queue-line", "data-testid": "repos-queue-line", "data-state": state }, QUEUE_LINE[state],
      state === "unreadable" ? [" ", link(QUEUE_RETRY, "repos-queue-retry", onRetry)] : [],
      " ", link(QUEUE_ABOUT, "repos-queue-about", onToggle, { "aria-expanded": open ? "true" : "false", ...(open ? { "aria-controls": "repos-queue-help" } : {}) })),
    open
      ? h("div", { id: "repos-queue-help", class: "repos-queue-help repos-muted", "data-testid": "repos-queue-help" },
          QUEUE_HELP.map((b) => h("section", null, h("h4", { class: "repos-queue-heading" }, b.heading), h("p", null, b.text))))
      : []);
}

// ── D#598 P5c-a: the switch for merging plan updates automatically, in the open repo's settings (kept in this file: a new file would pass the boot budget) ──
// Off until an owner or admin turns it on. The answer is { auto_merge, default }; anything else reads as "isn't available", never as off. Words are this file's own
// fixed sentences, drawn as text nodes; a refusal is chosen by status, never from the server's message. The state is announced twice: by the switch itself and by a
// polite status line after each save.
export const PLAN_WRITEBACK_LABEL = "Merge plan updates automatically";
export const PLAN_WRITEBACK_SENTENCE = "Merge plan updates by itself when they match what we computed and checks pass. Off: a person merges them.";
export const PLAN_WRITEBACK_WORDS = Object.freeze({
  savedOn: "Saved. Plan updates are merged automatically.",
  savedOff: "Saved. A person merges plan updates.",
  adminOnly: "Only owners and admins can change this.",
  saveFailed: "That change couldn't be saved. Try again.",
});
export const planWritebackUrl = (repoId) => "/api/v1/repos/" + encodeURIComponent(repoId) + "/plan-writeback/setting";

/**
 * The merge dial holds a plan update whose switch is on (the switch and the dial must both allow). Said plainly, with the setting's name and where it is changed;
 * the stop notice (writebackNotice in the pipeline) says the same about the same setting and the same place.
 */
export const PLAN_WRITEBACK_HELD = "Automatic merging is on, but \"Merging a pull request once its reviews pass\" is set to ask, so a person merges plan updates for now. Change that in Roles, Autonomy.";

/** The answer read, or null unless both fields are booleans. `dial` and `last` are null when the answer carries no usable word or receipt. */
export const readPlanWriteback = (b) => {
  if (!(b && typeof b.auto_merge === "boolean" && typeof b.default === "boolean")) return null;
  const merges = Array.isArray(b.recent_merges) ? b.recent_merges.filter((m) => m && typeof m.at === "string" && /^\d{4}-\d\d-\d\d/.test(m.at)) : [];
  // `waiting` is the server's fixed sentences for plan updates that wait for a person; drawn as text, and anything that is not a sentence is dropped.
  const waiting = Array.isArray(b.waiting) ? b.waiting.filter((w) => typeof w === "string" && w !== "") : [];
  return { on: b.auto_merge, dial: b.merge_dial === "act" || b.merge_dial === "announce" || b.merge_dial === "ask" ? b.merge_dial : null, last: merges.length > 0 ? merges[0].at.slice(0, 10) : null, waiting };
};

/** What the switch shows for a state, with no DOM. `st`: { status: loading | ready | error, on, phase: idle | saving | saved | error, error }. */
export function planWritebackModel(st, canChange) {
  if (st.status === "loading") return { kind: "loading", text: LOADING_TEXT };
  if (st.status !== "ready") return { kind: "error", text: UNAVAILABLE_TEXT };
  return {
    kind: "ready",
    on: st.phase === "saving" ? st.want === true : st.on === true, // while saving the switch shows what was asked for
    busy: st.phase === "saving",
    adminOnly: !canChange,
    saved: st.phase === "saved" ? (st.on ? PLAN_WRITEBACK_WORDS.savedOn : PLAN_WRITEBACK_WORDS.savedOff) : "",
    error: st.phase === "error" ? st.error : "",
    // The merge dial holds the merge: the switch is on and the dial says ask. Shown whenever it is true, not only after a save.
    held: st.on === true && st.dial === "ask" ? PLAN_WRITEBACK_HELD : "",
    last: st.last ? "Last plan update merged automatically on " + st.last + "." : "",
    waiting: st.waiting || [],
  };
}

/** One repo's switch: read it, PUT the other value with a fresh Idempotency-Key, show what the server answered. */
export function createPlanWritebackController({ call = api, signal, repoId, onChange = () => {} } = {}) {
  let st = { status: "loading", on: false, phase: "idle", error: "" };
  const set = (patch) => {
    st = { ...st, ...patch };
    onChange();
  };
  async function load() {
    try {
      const v = readPlanWriteback(await call("GET", planWritebackUrl(repoId), undefined, signal));
      set(v ? { status: "ready", on: v.on, dial: v.dial, last: v.last, waiting: v.waiting } : { status: "error" });
    } catch (e) {
      if (!cancelled(e)) set({ status: "error" });
    }
  }
  async function change(on) {
    if (st.status !== "ready" || st.phase === "saving") return;
    set({ phase: "saving", error: "", want: on });
    try {
      const v = readPlanWriteback(await call("PUT", planWritebackUrl(repoId), { auto_merge: on }, signal, { idempotencyKey: crypto.randomUUID() }));
      if (!v) return set({ phase: "error", error: PLAN_WRITEBACK_WORDS.saveFailed });
      set({ on: v.on, dial: v.dial, last: v.last, waiting: v.waiting, phase: "saved" });
    } catch (e) {
      if (!cancelled(e)) set({ phase: "error", error: e && e.status === 403 ? PLAN_WRITEBACK_WORDS.adminOnly : PLAN_WRITEBACK_WORDS.saveFailed });
    }
  }
  return { load, change, get state() { return st; } };
}

/**
 * The view. `el` goes into the repo's settings; `canChange()` says whether the signed-in person is an owner or admin. Every node is built once and only its
 * state changes, so focus stays on the switch through a save (it is never disabled while saving: `aria-disabled` and an ignored press instead) and each new
 * status or error sentence is read out. A failed save moves focus to the error, as the auto-merge control does.
 */
export function createPlanWritebackControl({ call = api, signal, repoId, canChange = () => false } = {}) {
  const ctl = createPlanWritebackController({ call, signal, repoId, onChange: () => paint() });
  const note = h("p", { class: "repos-muted", "data-testid": "repos-plan-writeback-note" });
  const box = h("input", {
    type: "checkbox", role: "switch", id: "repos-plan-writeback-switch", "data-testid": "repos-plan-writeback-switch", "aria-describedby": "repos-plan-writeback-help",
    onChange: () => {
      const m = planWritebackModel(ctl.state, canChange());
      if (m.kind === "ready" && !m.busy) ctl.change(box.checked);
      else box.checked = m.on; // a press while saving changes nothing
    },
  });
  const adminOnly = h("p", { class: "repos-muted", "data-testid": "repos-plan-writeback-admin-only" }, PLAN_WRITEBACK_WORDS.adminOnly);
  const saved = h("p", { class: "repos-muted", role: "status", "data-testid": "repos-plan-writeback-saved" });
  const failed = h("p", { class: "repos-error", role: "alert", tabindex: "-1", id: "repos-plan-writeback-error", "data-testid": "repos-plan-writeback-error" });
  const held = h("p", { class: "repos-muted", role: "status", "data-testid": "repos-plan-writeback-held" });
  const last = h("p", { class: "repos-muted", "data-testid": "repos-plan-writeback-last" });
  const waiting = h("ul", { class: "repos-muted", "aria-label": "Plan updates waiting for a person", "data-testid": "repos-plan-writeback-waiting" });
  const group = h("div", { "data-testid": "repos-plan-writeback-group" },
    h("label", { class: "repos-toggle", for: "repos-plan-writeback-switch" }, box, h("span", null, h("strong", null, PLAN_WRITEBACK_LABEL),
      h("span", { class: "repos-muted", id: "repos-plan-writeback-help", "data-testid": "repos-plan-writeback-help" }, PLAN_WRITEBACK_SENTENCE))),
    held, waiting, last, adminOnly, saved, failed);
  const el = h("div", { class: "repos-toggle-group", "data-testid": "repos-plan-writeback" }, note, group);
  let hadError = false;
  function paint() {
    const m = planWritebackModel(ctl.state, canChange());
    const ready = m.kind === "ready";
    group.hidden = !ready;
    note.hidden = ready;
    note.textContent = ready ? "" : m.text;
    note.setAttribute("data-state", m.kind);
    if (!ready) return;
    box.checked = m.on;
    box.disabled = m.adminOnly; // a member's switch is plainly off-limits; a save in flight only sets aria-disabled
    box.setAttribute("aria-disabled", m.busy ? "true" : "false");
    adminOnly.hidden = !m.adminOnly;
    held.textContent = m.held;
    held.hidden = m.held === "";
    waiting.replaceChildren(...m.waiting.map((text) => h("li", null, text)));
    waiting.hidden = m.waiting.length === 0;
    last.textContent = m.last;
    last.hidden = m.last === "";
    saved.textContent = m.saved;
    failed.textContent = m.error;
    if (m.error && !hadError) failed.focus();
    hadError = !!m.error;
  }
  paint();
  return { el, load: () => ctl.load(), repaint: paint };
}

// ── D#845 ON-16a2: the Remove from fulcrumaxe sheet and the removal line on a repo's row (one file with the rest of the Repos app: a new file costs a boot request) ──
// D#845 ON-16a2: the "Remove from fulcrumaxe" sheet of the Repos app, and the removal line on a repo's row.
//
// The sheet is a modal dialog opened from a repo's settings. It always says the engine is stopped (a fact, not a box) and has two boxes:
// "Delete its sandbox and snapshots" (on by default) and "Open a PR removing the engine files" (off by default). Pressing the confirm button
// sends exactly one POST /api/runners/repos/:id/remove { delete_sandbox, removal_pr }; nothing is sent before that. The GitHub repository is
// never deleted, and the sheet says so.
//
// The row line comes from the `removal` field of GET /api/v1/repos: waiting_machine, removing or failed (null when there is none, or it is done).
// Two halves, as in repos-runners.js: a controller with no DOM (unit-tested with a fake call()) and views built with h(). A refusal is shown
// as a sentence of this file's own, chosen by status and code, never the server's message. Machine and repo names are drawn inside <bdi>.

export const removeUrl = (repoId) => "/api/runners/repos/" + encodeURIComponent(repoId) + "/remove";
export const TITLE = "Remove from fulcrumaxe";
export const DELETE_LABEL = "Delete its sandbox and snapshots";
export const PR_LABEL = "Open a PR removing the engine files";
/** What a fresh sheet has ticked. */
export const DEFAULT_TICKS = Object.freeze({ deleteSandbox: true, removalPr: false });
export const STATES = ["waiting_machine", "removing", "failed"];

const MACHINE_FALLBACK = "its machine";

/** The removal of one repo as the row shows it, or null when it is none or not one of the three states. */
export function removalView(removal) {
  if (!removal || typeof removal !== "object" || !STATES.includes(removal.state)) return null;
  const machine = typeof removal.machine_name === "string" && removal.machine_name.trim() !== "" ? removal.machine_name : MACHINE_FALLBACK;
  const code = typeof removal.failure_code === "string" && removal.failure_code !== "" ? removal.failure_code : null;
  return { state: removal.state, machine, code };
}

/** The sentence around the machine's name: [before, after]. The name goes between them, in <bdi>. */
export function removalWords(view) {
  if (view.state === "waiting_machine") return ["Waiting for ", " to come back"];
  if (view.state === "removing") return ["Removing from ", "…"];
  return ["Couldn't remove the engine's sandbox from ", (view.code ? " (" + view.code + ")" : "") + ". Remove the machine to clear it, or place the project on another machine."];
}

/** The same sentence as plain text (tests, and the aria text). */
export function removalText(view) {
  const [a, b] = removalWords(view);
  return a + view.machine + b;
}

/** The row line, or null. The machine's name is in <bdi>. */
export function removalLine(removal) {
  const view = removalView(removal);
  if (!view) return null;
  const [a, b] = removalWords(view);
  return h("p", { class: "repos-muted repos-removal", "data-testid": "repos-removal", "data-state": view.state, role: "status" }, a, h("bdi", { "data-testid": "repos-removal-machine" }, view.machine), b);
}

/** What the sheet says about a machine that is offline, or null when the machine is not being waited for. */
export function waitingExplanation(removal) {
  const view = removalView(removal);
  return view && view.state === "waiting_machine" ? view : null;
}

// What the removal PR did, in this file's own words. The ON-16b codes are closed; an unknown one reads as the generic line.
export const PR_CODE_SENTENCES = {
  install_pr_not_merged: "No merged install PR was found, so no PR was opened.",
  tree_truncated: "The repo is too large to list safely, so no removal PR was opened.",
  removal_branch_conflict: "A branch for the removal PR already exists with other changes, so no PR was opened.",
  github_unavailable: "GitHub didn't answer, so no removal PR was opened.",
};
export const PR_OTHER = "The removal PR couldn't be opened.";
export const PR_NOTHING = "The engine left no files to remove, so no PR was needed.";

/** Only an https://github.com address is ever linked. */
export function githubUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin === "https://github.com" ? u.href : "";
  } catch {
    return "";
  }
}

/**
 * The PR line of the answer: { text, number, url } where `number` is set for a PR that was opened (or is already open), or null when no PR was asked for.
 * "Opened PR #<n>" with its link, or the sentence for the code.
 */
export function prLine(pr) {
  if (pr === null || pr === undefined) return null;
  if (typeof pr !== "object") return { text: PR_OTHER, number: null, url: "" };
  if (typeof pr.code === "string") return { text: PR_CODE_SENTENCES[pr.code] || PR_OTHER, number: null, url: "" };
  if (pr.outcome === "nothing_to_remove") return { text: PR_NOTHING, number: null, url: "" };
  if ((pr.outcome === "opened" || pr.outcome === "exists") && Number.isInteger(pr.number) && pr.number > 0) {
    return { text: "Opened PR #" + pr.number, number: pr.number, url: githubUrl(pr.url) };
  }
  return { text: PR_OTHER, number: null, url: "" };
}

export const REFUSALS = {
  forbidden: "Only owners and admins can remove a project.",
  not_found: "That repo isn't there any more.",
  setup_running: "Wait for the install to finish, or let it fail, then remove.",
  placement_busy: "Another change to this machine is in progress. Try again.",
  invalid_message: "That request wasn't valid. Close this and try again.",
  project_not_on_server: "This project isn't on that server any more. Close this and open it again.",
  projects_placed: "Other projects are placed on that server. Remove them first, or leave the box unticked.",
  credential_changed: "The Hetzner token that made this server isn't the connected one any more. Connect it again, or untick the box to remove the project only.",
  server_deleting: "This server is already being deleted.",
  not_configured: "Deleting a server isn't available right now. Untick the box to remove the project only.",
  other: "The project couldn't be removed. Try again.",
};

// MC-12: "Also delete server". The sheet asks which server (if any) holds this project, and shows the box only for a server the account made.
export const serversUrl = (repoId) => "/api/v1/machine-servers?repo_id=" + encodeURIComponent(repoId);
export const deleteServerUrl = (serverId) => "/api/v1/machine-servers/" + encodeURIComponent(serverId) + "/delete-with-project";
const MONEY = /^[0-9]{1,6}(\.[0-9]+)?$/;

/** The server the project is on, as the box needs it: { id, name, money } where `money` is "€X" (the stored monthly price of the server and its IPv4) or "" when none was stored. Null when the read is not one server. */
export function serverView(body) {
  const s = body && Array.isArray(body.servers) && body.servers.length === 1 ? body.servers[0] : null;
  if (!s || typeof s.id !== "string" || s.id === "") return null;
  const p = s.price;
  const priced = p && typeof p.currency === "string" && /^[A-Z]{3}$/.test(p.currency) && MONEY.test(String(p.monthly_gross)) && MONEY.test(String(p.ipv4_monthly_gross));
  return { id: s.id, name: typeof s.name === "string" && s.name.trim() !== "" ? s.name : "Unnamed server", money: priced ? moneyText(p.currency, p.monthly_gross, p.ipv4_monthly_gross) : "" };
}

/** The box's words around the server's name: [before, after]. The name goes between them, in <bdi>. */
export function serverWords(view) {
  return ["Also delete server ", view.money ? " (stops " + view.money + " a month)" : ""];
}
export const serverText = (view) => serverWords(view).join(view.name);
export const SERVER_FACT = "The server and its disk are deleted with it, and so are the sandbox and snapshots. Nothing is left to stop.";
export const SERVER_DONE = "The server is being deleted. This takes a minute or two.";

/** The sentence for a refused or failed removal: by code, then by status. */
export function refusalSentence(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (Object.prototype.hasOwnProperty.call(REFUSALS, code) && code !== "other") return REFUSALS[code];
  if (e && e.status === 403) return REFUSALS.forbidden;
  if (e && e.status === 404) return REFUSALS.not_found;
  return REFUSALS.other;
}

/** The answer's own summary, or null unless it has the shape the route sends. */
export function readAnswer(b) {
  if (!b || typeof b !== "object" || (b.machine_parts !== "queued" && b.machine_parts !== "none")) return null;
  return { queued: b.machine_parts === "queued", already: b.already_removed === true, pr: prLine(b.pr === undefined ? null : b.pr) };
}

/** The server route's answer (202 `{ id, repo_id, status: "deleting" }`), as the same summary shape; `serverDelete` says the server went with it. Null for anything else. */
export function readServerAnswer(b) {
  return b && typeof b === "object" && b.status === "deleting" ? { queued: false, already: false, pr: null, serverDelete: true } : null;
}

/** The sheet's controller: begin(repo), toggle, cancel, confirm. Exactly one POST per confirm; a double press is one request. */
/** D#845 ON-27e: whether a removal ends the repo's private twin too: only one the sheet confirmed done, and only when it was opened from the twin card's "Remove everything". An unreadable answer, a 404 and the plain "Remove from fulcrumaxe" button never do. */
export const endsTwinAfter = (ok, d) => ok === true && !!d && d.endsTwin === true;
export const TWIN_ENDS_LINE = "The private twin ends with it: its open publish and sync pull requests are closed, and the private repo stays on GitHub.";
export function createRemoveFlow({ call = api, signal, onChange = () => {}, onDone = () => {} } = {}) {
  let st = null; // { repoId, name, deleteSandbox, removalPr, server, deleteServer, phase: "ask" | "sending" | "done" | "error", error, answer }; `server` is null until a read finds the project's server
  let opened = 0;
  const set = (next) => {
    st = next;
    onChange();
  };
  // MC-12: which server holds this project. A read that fails or finds none leaves the box out; the removal itself is unchanged.
  async function loadServer(repoId, mine) {
    let view = null;
    try {
      view = serverView(await call("GET", serversUrl(repoId), undefined, signal));
    } catch {
      // fx-swallow-ok: no server read means no box; the sheet removes the project exactly as before
    }
    if (view && st && opened === mine && st.phase === "ask") set({ ...st, server: view });
  }
  return {
    get state() { return st; },
    begin(repo, opts = {}) {
      if (st && st.phase === "sending") return;
      set({ repoId: repo.id, endsTwin: opts.twin === true, name: repo.full_name || repo.product, deleteSandbox: DEFAULT_TICKS.deleteSandbox, removalPr: DEFAULT_TICKS.removalPr, server: null, deleteServer: false, phase: "ask", error: "", answer: null });
      void loadServer(repo.id, ++opened);
    },
    toggle(key, value) {
      if (!st || st.phase === "sending" || st.phase === "done" || (key !== "deleteSandbox" && key !== "removalPr" && key !== "deleteServer") || (key === "deleteServer" && !st.server)) return;
      set({ ...st, [key]: value === true, phase: "ask", error: "" });
    },
    cancel() {
      if (st && st.phase !== "sending") set(null);
    },
    async confirm() {
      if (!st || st.phase === "sending" || st.phase === "done") return;
      const asked = st;
      set({ ...asked, phase: "sending", error: "" });
      try {
        // Ticked: one request that queues the project's removal and the server's delete together (the machine's own parts are skipped: its disk goes with it).
        const answer = asked.deleteServer && asked.server
          ? readServerAnswer(await call("POST", deleteServerUrl(asked.server.id), { repo_id: asked.repoId, removal_pr: asked.removalPr }, signal))
          : readAnswer(await call("POST", removeUrl(asked.repoId), { delete_sandbox: asked.deleteSandbox, removal_pr: asked.removalPr }, signal));
        if (!answer) {
          set({ ...asked, phase: "error", error: REFUSALS.other });
          onDone(false, asked);
          return;
        }
        set({ ...asked, phase: "done", error: "", answer });
        onDone(true, asked);
      } catch (e) {
        if (cancelled(e)) return;
        set({ ...asked, phase: "error", error: refusalSentence(e) });
        if (e && e.status === 404) onDone(false, asked);
      }
    },
  };
}

/**
 * The sheet. `open(repo)` shows it; `repaint()` re-reads the repo's removal (the list reloaded); `destroy()` removes it.
 * `getRepo(id)` returns the repo as the list has it now, or undefined. `onClosed()` is where focus goes back.
 */
export function createRemoveSheet({ call = api, signal, doc = document, getRepo, onDone = () => {}, onClosed = () => {} } = {}) {
  let dlg = null;
  let parts = null;
  const flow = createRemoveFlow({ call, signal, onChange: () => paint(), onDone });

  function close() {
    if (!dlg) return;
    dlg.close();
    dlg.remove();
    dlg = parts = null;
    onClosed();
  }

  function box(testid, label, checked, key, disabled) {
    const input = h("input", { type: "checkbox", checked, disabled, "data-testid": testid, onChange: () => flow.toggle(key, input.checked) });
    return h("label", { class: "repos-toggle" }, input, h("span", null, h("strong", null, [].concat(label))));
  }

  function paint() {
    const d = flow.state;
    if (!d) return close();
    if (!dlg) {
      parts = {
        title: h("h2", { class: "repos-subtitle", id: "repos-remove-h" }, TITLE),
        body: h("div", { id: "repos-remove-d" }),
        err: h("p", { class: "repos-error", role: "alert", tabindex: "-1", "data-testid": "repos-remove-error" }),
        yes: h("button", { type: "button", class: "repos-btn", "data-testid": "repos-remove-confirm", onClick: () => parts.yes.getAttribute("aria-disabled") !== "true" && flow.confirm() }, TITLE),
        no: h("button", { type: "button", class: "repos-btn", "data-testid": "repos-remove-cancel", onClick: () => flow.cancel() }, "Cancel"),
      };
      dlg = h("dialog", { class: "repos-dialog", "data-testid": "repos-remove-dialog", "aria-labelledby": "repos-remove-h", "aria-describedby": "repos-remove-d", onCancel: (e) => (e.preventDefault(), flow.cancel()) },
        h("div", { class: "repos-dialog-body" }, parts.title, parts.body, parts.err, h("div", { class: "repos-actions" }, parts.no, parts.yes)));
      doc.body.appendChild(dlg);
      dlg.showModal();
      parts.no.focus();
    }
    const repo = getRepo(d.repoId);
    const sending = d.phase === "sending";
    const done = d.phase === "done";
    const waiting = waitingExplanation(repo && repo.removal);
    const nodes = [
      h("p", null, h("bdi", { "data-testid": "repos-remove-name" }, d.name), " stops working with fulcrumaxe. The GitHub repo itself is never deleted."),
    ];
    if (!done && d.endsTwin) nodes.push(h("p", { "data-testid": "repos-remove-twin" }, TWIN_ENDS_LINE));
    if (!done) {
      // MC-12: with the server box ticked the machine's own parts are skipped (its disk, sandbox and snapshots go with the server), so the stop fact and the sandbox box give way to one line.
      if (d.deleteServer) nodes.push(h("p", { "data-testid": "repos-remove-server-fact" }, SERVER_FACT));
      else nodes.push(h("p", { "data-testid": "repos-remove-stop" }, "Its engine is stopped on its machine."), box("repos-remove-sandbox", DELETE_LABEL, d.deleteSandbox, "deleteSandbox", sending));
      nodes.push(box("repos-remove-pr", PR_LABEL, d.removalPr, "removalPr", sending));
      if (d.server) {
        const [before, after] = serverWords(d.server);
        nodes.push(box("repos-remove-server", [before, h("bdi", { "data-testid": "repos-remove-server-name" }, d.server.name), after], d.deleteServer, "deleteServer", sending));
      }
      if (waiting) {
        nodes.push(h("p", { class: "repos-muted", "data-testid": "repos-remove-waiting" }, h("bdi", null, waiting.machine), " will stop and clean up when it reconnects."));
      }
    } else {
      const a = d.answer;
      nodes.push(h("p", { "data-testid": "repos-remove-done" }, a.already ? "It was already removed." : "Removed."));
      if (a.serverDelete) nodes.push(h("p", { class: "repos-muted", "data-testid": "repos-remove-server-done" }, SERVER_DONE + (d.removalPr ? " The removal PR is opened with it." : "")));
      if (a.queued) nodes.push(h("p", { class: "repos-muted", "data-testid": "repos-remove-machine" }, "Its machine stops the engine and cleans up when it can. The repo's row shows how that is going."));
      if (a.pr) {
        nodes.push(h("p", { "data-testid": "repos-remove-pr-line", "data-outcome": a.pr.number ? "opened" : "none" },
          a.pr.url ? [h("a", { href: a.pr.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "repos-remove-pr-link" }, a.pr.text)] : a.pr.text));
      }
    }
    parts.body.replaceChildren(...nodes);
    parts.err.textContent = d.error;
    parts.yes.hidden = done;
    parts.yes.setAttribute("aria-disabled", sending ? "true" : "false");
    parts.no.textContent = done || d.phase === "error" ? "Close" : "Cancel";
    if (d.phase === "error") parts.err.focus();
    if (done) parts.no.focus();
  }

  return {
    flow,
    open(repo, opts) {
      flow.begin(repo, opts);
    },
    repaint() {
      if (dlg && flow.state) paint();
    },
    get isOpen() { return dlg !== null; },
    destroy() {
      if (dlg) {
        dlg.close();
        dlg.remove();
        dlg = parts = null;
      }
    },
  };
}

// D#845 ON-27e: the Repos app's private twin card. It shows for either repo of a live twin: for the private repo "Publishes to <public repo>", the publish and sync pull requests, the
// Private paths editor (owners and admins; a member reads the card without it), and the Pause, Stop publishing and Remove everything sheets, each saying what stays on GitHub.
// The controller has no DOM (a call() stands in for the server) and is unit-tested; the view is built with h() only, so no server text is read as markup. With twins off (the routes answer
// 503) or no twin, the card is empty. Nothing is sent until a button is pressed, and every click is wired as () => fn(), never with the event.
const twinUrl = (repoId) => "/api/v1/repos/" + encodeURIComponent(repoId) + "/twin";
const pathsUrl = (twinId) => "/api/v1/twins/" + encodeURIComponent(twinId) + "/paths";
/** The sheets for the two twin-only undo routes. "Remove everything" is the repo's own removal sheet, followed by Stop publishing. */
export const TWIN_SHEETS = {
  pause: { title: "Pause the twin", confirm: "Pause", lines: ["Nothing is published or synced while the twin is paused. The engine keeps working in the private repo.", "Everything already on GitHub stays: both repos and any pull request that is open."] },
  cancel: { title: "Cancel the twin", confirm: "Cancel the twin", lines: ["The twin is dropped before anything was copied into it.", "The empty private repo stays on GitHub. Delete it there if you don't want it; we never delete a repo."] },
  stop: { title: "Stop publishing", confirm: "Stop publishing", lines: ["The twin ends here. Publish and sync pull requests that are still open are closed with a note, and an open publish branch is deleted from the public repo. Its files were public while it existed, and GitHub keeps a closed pull request's commit reachable.", "The private repo stays on GitHub as an ordinary project, and what was already published stays in the public repo. We never delete a repo."] },
};
export const REMOVE_EVERYTHING = "Remove everything";
const PATHS_LOAD_FAILED = "The private paths couldn't be loaded.";
const PATHS_SAVED = "Saved.";
const FIXED_SHOWN = 50;
export const MEMBER_TEXT = "Only owners and admins can see or change the private paths.";
export const PATHS_HELP = "Files that match these paths are never published to the public repo. One path or pattern per line.";
export const SECRET_RESIDUAL = "A secret that looks like nothing we know can still be published. A publish branch is public as soon as it is pushed, so the pull request is not a last look. Look at it at once, and add any private file you find to the paths above.";

/** The card's state machine. `call(method, path, body, signal)` is the server; `phase`: loading, off (no twin, or twins are off), ready. */
export function createTwinController({ call = api, signal, repoId, canChange = () => true }) {
  const state = { phase: "loading", row: null, paths: null, pathsState: "idle", busy: false, error: "", notice: "", warn: "", draft: null, issues: { phase: "idle", list: [], canBring: false } };
  let dead = false;
  const aborted = (e) => e && e.name === "AbortError";
  async function loadPaths() {
    if (!state.row || !canChange()) { state.pathsState = "member"; return; }
    state.pathsState = "loading";
    try {
      const p = await call("GET", pathsUrl(state.row.id), undefined, signal);
      if (!p || !Array.isArray(p.overlay_globs) || !Array.isArray(p.binary_globs) || typeof p.revision !== "string") throw new Error("shape");
      state.paths = { overlay: p.overlay_globs, binary: p.binary_globs, install: Array.isArray(p.install_paths) ? p.install_paths : [], fixed: Array.isArray(p.fixed_roots) ? p.fixed_roots : [], identifier: p.identifier_rules_path || "", plan: p.plan_data_rules_path || "", revision: p.revision };
      state.pathsState = "ok";
    } catch (e) {
      if (aborted(e)) return;
      state.pathsState = e && e.status === 403 ? "member" : "error";
    }
  }
  async function load() {
    try {
      const body = await call("GET", twinUrl(repoId), undefined, signal);
      if (dead) return;
      state.row = body && typeof body === "object" && "twin" in body ? readTwin(body) : null;
      state.phase = state.row ? "ready" : "off";
    } catch (e) {
      if (aborted(e) || dead) return;
      state.row = null;
      state.phase = "off"; // twins are off (503), or the repo has none: no card
    }
    if (state.row) await loadPaths();
  }
  /** pause, resume, stop or cancel. The answer is the twin as it now is. */
  async function act(action) {
    if (state.busy || !state.row) return false;
    state.busy = true; state.error = ""; state.notice = "";
    try {
      const ends = action === "stop" || action === "cancel"; // both are the one DELETE: the twin row ends and the private repo stays on GitHub
      const next = readTwin({ twin: await call(ends ? "DELETE" : "POST", "/api/v1/twins/" + state.row.id + (ends ? "" : "/" + action), undefined, signal) });
      if (next) { state.row = next.state === "removed" ? null : next; if (!state.row) state.phase = "off"; }
      state.busy = false;
      return true;
    } catch (e) {
      if (aborted(e)) return false;
      state.error = twinRefusal(e);
      state.busy = false;
      if (e && e.code === "twin_state") await load();
      return false;
    }
  }
  /** D#845 ON-27f: the public repo's open issues (newest 20, read through the App). Only a ready, paused or conflicting twin has them; "not configured" or a state that moved on draws no list. */
  async function loadIssues() {
    const live = state.row && ["ready", "paused", "conflict"].includes(state.row.state);
    if (!live) { state.issues = { phase: "idle", list: [], canBring: false }; return; }
    try {
      const b = await call("GET", "/api/v1/twins/" + state.row.id + "/issues", undefined, signal);
      if (!b || !Array.isArray(b.issues)) throw new Error("shape");
      const pos = (n) => Number.isInteger(n) && n > 0;
      const list = b.issues.filter((i) => i && pos(i.number) && typeof i.title === "string" && typeof i.author === "string" && (i.brought_issue === null || pos(i.brought_issue)));
      state.issues = { phase: "ok", list: list.slice(0, 50).map((i) => ({ number: i.number, title: i.title, author: i.author, brought: i.brought_issue })), canBring: b.can_bring === true && canChange() };
    } catch (e) {
      if (aborted(e) || dead) return;
      state.issues = { phase: e && (e.code === "not_configured" || e.code === "twin_state" || e.code === "not_found") ? "idle" : "error", list: [], canBring: false };
    }
  }
  /** Bring one public issue into the private repo (once per issue: a second answer is the same private number). */
  async function bring(n) {
    if (state.busy || !state.row) return false;
    state.busy = true; state.error = ""; state.notice = "";
    let ok = false;
    try {
      const r = await call("POST", "/api/v1/twins/" + state.row.id + "/issues/" + n + "/bring", undefined, signal);
      const hit = state.issues.list.find((i) => i.number === n);
      if (hit && r && Number.isInteger(r.private_issue) && r.private_issue > 0) { hit.brought = r.private_issue; ok = true; } else throw new Error("shape");
    } catch (e) {
      if (aborted(e)) return false;
      state.error = twinRefusal(e);
      state.busy = false;
      if (e && e.code === "twin_state") await load();
      if (e && (e.code === "issue_not_open" || e.code === "twin_state")) await loadIssues();
      return false;
    }
    state.busy = false;
    return ok;
  }
  /** Check again: the sweep compares the two repos within a minute or two, so the answer is the twin as it reads now and the counts follow. */
  async function check() {
    if (state.busy || !state.row) return false;
    state.busy = true; state.error = ""; state.notice = "";
    try {
      const next = readTwin({ twin: await call("POST", "/api/v1/twins/" + state.row.id + "/check", undefined, signal) });
      if (next) state.row = next;
      state.busy = false;
      return true;
    } catch (e) {
      if (aborted(e)) return false;
      state.error = twinRefusal(e);
      state.busy = false;
      if (e && e.code === "twin_state") await load();
      return false;
    }
  }
  /** Merge the open publish pull request (the sync one is the engine's). The cloud merges its own recorded pull request; whatever the answer, the twin is read again. */
  async function merge() {
    if (state.busy || !state.row) return false;
    state.busy = true; state.error = ""; state.notice = "";
    let done = false;
    // A repo with no checks is asked about first: the confirmation travels with the next click on the same pull request, and with no other.
    const key = state.row.id + ":" + state.row.publish_pr, confirmed = state.noChecks === key;
    state.noChecks = "";
    try {
      await call("POST", "/api/v1/twins/" + state.row.id + "/merge", confirmed ? { pr: "publish", confirm_no_checks: true } : { pr: "publish" }, signal);
      done = true;
    } catch (e) {
      if (aborted(e)) return false;
      if (e && e.code === "twin_no_checks") state.noChecks = key;
      state.error = twinRefusal(e);
    }
    state.busy = false;
    await load();
    return done;
  }
  /** FU-413: approve the rule change the twin is refused for, by the shas the card shows. The answer is the twin as it now reads; a stale change is read again. */
  async function approveRules() {
    const pending = state.row && state.row.rule_change;
    if (state.busy || !pending) return false;
    state.busy = true; state.error = ""; state.notice = "";
    const body = {};
    for (const f of pending.files) body[f.slot === "identifier" ? "identifier_sha" : "plan_data_sha"] = f.new;
    let done = false;
    try {
      await call("POST", "/api/v1/twins/" + state.row.id + "/approve-rules", body, signal);
      done = true;
    } catch (e) {
      if (aborted(e)) return false;
      state.error = twinRefusal(e);
    }
    state.busy = false;
    await load();
    return done;
  }
  /** Save the editor's text. Narrowing the private set asks once (`state.warn`); the same save sent again is the confirmation. */
  async function savePaths(overlayText, binaryText) {
    if (state.busy || !state.paths || !state.row) return false;
    state.draft = { overlay: overlayText, binary: binaryText }; // what was typed stays on screen through the warning, a refusal or a stale read
    const overlay = parsePathLines(overlayText), binary = parsePathLines(binaryText);
    const dropped = droppedPaths(state.paths.overlay, overlay);
    const asked = narrowWarning(dropped);
    if (dropped.length > 0 && state.warn !== asked) { state.warn = asked; state.notice = ""; return false; }
    state.busy = true; state.error = ""; state.notice = ""; state.warn = "";
    try {
      await call("PUT", pathsUrl(state.row.id), { revision: state.paths.revision, overlay_globs: overlay, binary_globs: binary }, signal);
      state.notice = PATHS_SAVED;
      state.draft = null;
      state.busy = false;
      await loadPaths();
      return true;
    } catch (e) {
      if (aborted(e)) return false;
      state.error = e && e.status === 422 ? "One of those paths isn't allowed, or a rule file would no longer be private." : twinRefusal(e);
      state.busy = false;
      if (e && e.code === "twin_paths_changed") await loadPaths();
      return false;
    }
  }
  return { state, load, loadIssues, bring, act, check, merge, approveRules, savePaths, dismissWarn() { state.warn = ""; }, destroy() { dead = true; } };
}

/**
 * The card. `env`: { signal, repoId, getRepo(id), canChange(), removeRepo(repo), onChanged(), announce(text), call?, doc? }. `el` is empty until a twin is read.
 */
export function createTwinCard(env) {
  const doc = env.doc || document;
  const ctl = createTwinController({ call: env.call, signal: env.signal, repoId: env.repoId, canChange: env.canChange });
  const el = h("section", { class: "repos-twin", "aria-label": "Private twin", "data-testid": "repos-twin" });
  let sheet = null, overlayText = null, binaryText = null, warnHost = null, saveBtn = null;
  const line = (t, id, cls, role) => h("p", { class: cls || "repos-muted", role, "data-testid": "repos-twin-" + id }, t);
  // A request in flight sets aria-disabled and the press is ignored, like the Mode, Auto-merge and Remove controls: the button stays focusable, so focus is never lost to it.
  const btn = (id, label, fn, extra) => h("button", { type: "button", class: "repos-btn", "data-testid": "repos-twin-" + id, "aria-disabled": ctl.state.busy ? "true" : "false", onClick: () => { if (!ctl.state.busy) fn(); }, ...extra }, label);
  /** A repaint destroys the control that was pressed. Put focus on the first of `ids` that is still drawn, else on the page's stable target; never over focus the person has already moved elsewhere. */
  function restore(...ids) {
    const a = doc.activeElement;
    if (a && a !== doc.body && !el.contains(a)) return;
    for (const id of ids) {
      const t = id && el.querySelector('[data-testid="' + id + '"]');
      if (t) return t.focus();
    }
    if (env.focusFallback) env.focusFallback();
  }
  function closeSheet() { if (!sheet) return; sheet.dlg.close(); sheet.dlg.remove(); sheet = null; }
  function openSheet(kind) {
    const s = TWIN_SHEETS[kind];
    const yes = h("button", { type: "button", class: "repos-btn", "data-testid": "repos-twin-sheet-confirm", onClick: () => confirm(kind) }, s.confirm);
    const no = h("button", { type: "button", class: "repos-btn", "data-testid": "repos-twin-sheet-cancel", onClick: () => { closeSheet(); paint(); restore("repos-twin-" + kind); } }, "Cancel");
    const dlg = h("dialog", { class: "repos-dialog", "data-testid": "repos-twin-sheet", "aria-labelledby": "repos-twin-h", onCancel: (e) => { e.preventDefault(); closeSheet(); restore("repos-twin-" + kind); } },
      h("div", { class: "repos-dialog-body" }, h("h2", { class: "repos-subtitle", id: "repos-twin-h" }, s.title), s.lines.map((t) => h("p", null, t)), h("div", { class: "repos-actions" }, no, yes)));
    doc.body.appendChild(dlg);
    dlg.showModal();
    sheet = { dlg, kind };
    no.focus();
  }
  async function confirm(kind) {
    closeSheet();
    const run = ctl.act(kind); // busy is set before its first await, so this paint shows it
    paint();
    restore("repos-twin-" + kind);
    if (await run) { env.announce(kind === "pause" ? "Paused." : kind === "cancel" ? "Cancelled." : "Stopped publishing."); env.onChanged(); }
    paint();
    restore(kind === "pause" ? "repos-twin-resume" : "", "repos-twin-" + kind); // Pause leaves Resume; Stop and Cancel end the card, so focus goes to the page's heading
  }
  async function resume() {
    const run = ctl.act("resume");
    paint();
    restore("repos-twin-resume");
    if (await run) env.announce("Resumed.");
    paint();
    restore("repos-twin-pause", "repos-twin-resume");
  }
  async function checkAgain() {
    const run = ctl.check();
    paint();
    restore("repos-twin-check");
    if (await run) env.announce("Checking again. The counts follow within a minute or two.");
    paint();
    restore("repos-twin-check");
  }
  async function mergePublish() {
    const run = ctl.merge();
    paint();
    restore("repos-twin-merge");
    const ok = await run;
    if (ok) { env.announce("Merged."); env.onChanged(); }
    paint();
    restore("repos-twin-check", "repos-twin-pause", "repos-twin-resume"); // a merged pull request leaves the card, so focus goes to the nearest control that is still drawn
  }
  async function approveRules() {
    const run = ctl.approveRules();
    paint();
    restore("repos-twin-approve-rules");
    if (await run) { env.announce("Rule change approved. The next publish is held to it."); env.onChanged(); }
    paint();
    restore("repos-twin-check", "repos-twin-pause", "repos-twin-resume");
  }
  /** FU-413: what a publish found changed in a rule file: each file's path and its git sha before and now (text only, never the file), and a link to the change on the private repo. */
  function ruleChangeView(rc) {
    if (!rc) return "";
    const sha = (x) => (x === null ? "none" : x.slice(0, 12));
    return h("div", { class: "repos-muted", "data-testid": "repos-twin-rule-change" },
      h("ul", null, rc.files.map((f) => h("li", { "data-testid": "repos-twin-rule-file" }, f.label + " ", h("bdi", null, f.path), ": ", h("code", { "data-testid": "repos-twin-rule-old" }, sha(f.old)), " to ", h("code", { "data-testid": "repos-twin-rule-new" }, sha(f.new))))),
      rc.compare_url ? h("a", { href: rc.compare_url, target: "_blank", rel: "noopener noreferrer", "data-testid": "repos-twin-rule-diff" }, "See the change on GitHub") : "");
  }
  async function bringIssue(n) {
    const run = ctl.bring(n);
    paint();
    restore("repos-twin-bring-" + n);
    if (await run) env.announce("Brought as #" + ctl.state.issues.list.find((i) => i.number === n).brought + ".");
    paint();
    restore("repos-twin-brought-" + n, "repos-twin-bring-" + n);
  }
  /** The public repo's open issues: a title and author are the stranger's text, drawn as text only. Members read the list; the button is for an owner or admin. */
  function issuesView() {
    const I = ctl.state.issues;
    if (I.phase === "error") return [line("The public repo's issues couldn't be read right now.", "issues-error", "repos-error", "alert"), btn("issues-retry", "Try again", async () => { await ctl.loadIssues(); paint(); })];
    if (I.phase !== "ok") return [];
    return [h("h4", { class: "repos-subtitle" }, "Issues on the public repo"),
      I.list.length === 0 ? line("No open issues.", "issues-none") : h("ul", { class: "repos-twin-issues", "data-testid": "repos-twin-issues" }, I.list.map((i) => h("li", { "data-testid": "repos-twin-issue" },
        h("span", null, "#" + i.number + " ", h("bdi", null, i.title), " · ", h("bdi", null, i.author)),
        i.brought !== null ? line("Brought as #" + i.brought, "brought-" + i.number)
          : I.canBring ? btn("bring-" + i.number, "Bring into private repo", () => bringIssue(i.number)) : "")))];
  }
  async function save() {
    const run = ctl.savePaths(overlayText.value, binaryText.value);
    paint(true);
    if (await run) env.announce(ctl.state.notice);
    paint(true);
  }
  /** The warning goes away as soon as the list is edited, with its "Save again" label, without rebuilding the box being typed in. */
  function dismissWarn() {
    if (!ctl.state.warn) return;
    ctl.dismissWarn();
    if (warnHost) warnHost.replaceChildren();
    if (saveBtn) saveBtn.replaceChildren("Save");
  }
  function editor() {
    const S = ctl.state, p = S.paths;
    if (S.pathsState === "member") return [line(MEMBER_TEXT, "paths-member")];
    if (S.pathsState === "loading" || S.pathsState === "idle") return [line("Loading the private paths…", "paths-loading")];
    if (S.pathsState !== "ok" || !p) return [line(PATHS_LOAD_FAILED, "paths-error", "repos-error", "alert"), btn("paths-retry", "Try again", async () => { await ctl.load(); paint(); })];
    overlayText = h("textarea", { class: "repos-input", rows: 5, id: "repos-twin-overlay", "data-testid": "repos-twin-overlay", "aria-disabled": S.busy ? "true" : "false", readOnly: S.busy, value: S.draft ? S.draft.overlay : pathLines(p.overlay), onInput: dismissWarn });
    binaryText = h("textarea", { class: "repos-input", rows: 3, id: "repos-twin-binary", "data-testid": "repos-twin-binary", "aria-disabled": S.busy ? "true" : "false", readOnly: S.busy, value: S.draft ? S.draft.binary : pathLines(p.binary) });
    // The install list can run to thousands of paths: the first FIXED_SHOWN are drawn, then one line says how many more there are.
    const fixed = [...p.fixed, ...[p.identifier, p.plan].filter(Boolean), ...p.install.slice(0, FIXED_SHOWN)];
    const more = p.install.length - Math.min(p.install.length, FIXED_SHOWN);
    warnHost = h("div", null, ...(S.warn ? [line(S.warn + " Save again to confirm.", "paths-warn", "repos-error", "alert")] : []));
    saveBtn = btn("paths-save", S.warn ? "Save and publish those files" : "Save", save);
    return [
      h("h4", { class: "repos-subtitle" }, "Private paths"),
      line(PATHS_HELP, "paths-help"),
      h("label", { class: "repos-label", for: "repos-twin-overlay" }, "Your private paths"), overlayText,
      h("label", { class: "repos-label", for: "repos-twin-binary" }, "Binary files that may be published"), binaryText,
      h("details", null, h("summary", null, "Always private (" + (fixed.length + more) + ")"), h("ul", { "data-testid": "repos-twin-fixed" }, fixed.map((x) => h("li", null, h("bdi", null, x))), more > 0 ? h("li", { "data-testid": "repos-twin-fixed-more" }, "and " + more + " more") : "")),
      line("Name rules file: " + (p.identifier || "none set") + ". Plan rules file: " + (p.plan || "none set") + ".", "paths-rules"),
      line("The cloud always checks for this repo's own name and its owner-qualified forms.", "paths-names-checked"),
      ...(p.identifier ? [] : [line("Other private names are not checked: no name rules file is set.", "paths-names-warn", "repos-error")]),
      ...(p.plan ? [] : [line("Plan figures are not checked: no plan rules file is set.", "paths-plan-warn", "repos-error")]),
      line("Rules files are read from the last published version, so a rules file changed since then blocks publishing until the change is approved.", "paths-rules-note"),
      line(SECRET_RESIDUAL, "residual"),
      warnHost,
      saveBtn,
    ];
  }
  /** Every repaint (a repo-list refresh included) keeps focus on the same control when it is still drawn. */
  function paint(keepFocus) {
    const a = doc.activeElement;
    const held = a && a !== doc.body && el.contains(a) && a.getAttribute ? a.getAttribute("data-testid") : null;
    draw(keepFocus);
    if (held && !el.contains(doc.activeElement)) { const t = el.querySelector('[data-testid="' + held + '"]'); if (t) t.focus(); }
  }
  function draw(keepFocus) {
    const S = ctl.state;
    if (S.phase !== "ready" || !S.row) return el.replaceChildren();
    const repo = env.getRepo(env.repoId);
    const pub = env.getRepo(S.row.public_repo_id);
    const own = S.row.private_repo_id === env.repoId;
    const owner = repo && typeof repo.full_name === "string" ? repo.full_name.split("/")[0] : "";
    const v = twinDetail(S.row, owner, pub && pub.full_name).twin;
    if (!v) return el.replaceChildren();
    const admin = env.canChange();
    const acts = v.actions.filter((a) => a.id === "pause" || a.id === "resume" || a.id === "stop" || a.id === "cancel" || a.id === "check" || a.id === "merge" || a.id === "approve_rules");
    // dom-insert-ok: every entry is built with h() (or is "" or a list of them), and the list is flattened and its empty entries dropped
    el.replaceChildren(...[
      h("h3", { class: "repos-subtitle" }, "Private twin"),
      own ? line(["Publishes to ", h("bdi", null, pub ? pub.full_name : "your public repo")], "publishes", "repos-muted") : line(["Work runs in ", h("bdi", null, S.row.private_name)], "runs-in", "repos-muted"),
      v.lines.map((t) => line(t, "line")),
      line(TWIN_COST, "cost"),
      v.private_url ? h("a", { href: v.private_url, target: "_blank", rel: "noopener noreferrer", "data-testid": "repos-twin-link" }, "Open " + S.row.private_name + " on GitHub") : "",
      ruleChangeView(v.rule_change),
      admin ? h("div", { class: "repos-actions" }, acts.map((a) => (a.id === "resume" ? btn("resume", a.label, resume) : a.id === "check" ? btn("check", a.label, checkAgain) : a.id === "merge" ? btn("merge", a.label, mergePublish) : a.id === "approve_rules" ? btn("approve-rules", a.label, approveRules) : btn(a.id, a.label, () => openSheet(a.id))))
        .concat(S.row.private_repo_id === env.repoId && env.getRepo(env.repoId) ? [btn("remove", REMOVE_EVERYTHING, () => env.removeRepo(env.getRepo(env.repoId)))] : [])) : "",
      S.error ? line(S.error, "error", "repos-error", "alert") : "",
      issuesView(),
      own ? editor() : "",
    ].flat(2).filter(Boolean));
    if (keepFocus) { const f = el.querySelector('[data-testid="repos-twin-paths-save"]'); if (f) f.focus(); }
  }
  async function load() {
    await ctl.load();
    paint();
    await ctl.loadIssues(); // a read through GitHub: the card is drawn first
    paint();
  }
  return {
    el, ctl, load,
    /** A re-read of the repo list repaints the card, but never over text the person is still typing. */
    repaint() {
      const P = ctl.state.paths, D = ctl.state.draft;
      if (P && overlayText && el.contains(overlayText) && (overlayText.value !== (D ? D.overlay : pathLines(P.overlay)) || binaryText.value !== (D ? D.binary : pathLines(P.binary)))) return;
      paint();
    },
    /** The repo's own removal was sent: the twin ends with it (Remove everything is that removal, then Stop publishing). A twin already ended is not an error. */
    async stopAfterRemoval() { if (ctl.state.row && await ctl.act("stop")) env.onChanged(); paint(); },
    destroy() { ctl.destroy(); closeSheet(); el.replaceChildren(); },
  };
}


// ── D#845 ON-19a: the GitHub identity setting of a repo (`app` or `personal`). One separate section at the end of this file; it only stores the choice, the token never reaches the cloud. ──
export const identityUrl = (repoId) => "/api/v1/repos/" + encodeURIComponent(repoId) + "/github-identity";
export const IDENTITY_WORDS = Object.freeze({
  acting: "Acting as you on GitHub (all your repos)", app: "Using the fulcrumaxe app on GitHub", open: "Act as me on GitHub…", back: "Switch back to the fulcrumaxe app",
  title: "Act as you on GitHub?", tick: "I understand the engine can reach all my repos", confirm: "Act as me", yourMachine: "your machine",
  adminOnly: "Only owners and admins can change this.", failed: "That change couldn't be saved. Try again.",
  public: "A personal GitHub identity can't be used on a public repo.", unknown: "GitHub didn't say whether this repo is public or private. Try again in a minute.",
});
/** The fixed sentence, as parts so the machine and repo names can be drawn as text inside <bdi>: the parts joined are exactly the words the Spec fixes. */
export const identityConfirmParts = (machine, repo) => ["The engine on ", machine, " will act as you on GitHub. It can reach every repo your GitHub account can reach, not just ", repo, ". Its pull requests and comments will come from you. You can switch back at any time."];
const ID_SCOPE_LINES = { workflow: "This sign-in can change GitHub Actions workflows in every repo it reaches.", danger: "This sign-in can also delete repos or change org settings." };
/** The warning lines for a closed list of GitHub scope names (the runner reports it; none until it does). A name that is not listed adds nothing. */
export const identityScopeLines = (scopes) => [].concat(scopes.includes("workflow") ? [ID_SCOPE_LINES.workflow] : [], scopes.includes("delete_repo") || scopes.includes("admin:org") ? [ID_SCOPE_LINES.danger] : []);
export const identitySentence = (e) => (e && e.status === 403 ? IDENTITY_WORDS.adminOnly : e && e.status === 409 && e.code === "personal_identity_public_repo" ? IDENTITY_WORDS.public : e && e.status === 409 && e.code === "repo_visibility_unknown" ? IDENTITY_WORDS.unknown : IDENTITY_WORDS.failed);
const readIdentity = (b) => (b && (b.github_identity === "app" || b.github_identity === "personal") ? { identity: b.github_identity, machine: typeof b.machine === "string" && b.machine.trim() !== "" ? b.machine.trim() : null, scopes: Array.isArray(b.github_scopes) ? b.github_scopes.filter((s) => typeof s === "string") : [] } : null);

/** One repo's identity: read it, PUT the other value, show what the server answered. No DOM. */
export function createGithubIdentityController({ call = api, signal, repoId, onChange = () => {}, onSaved = () => {} } = {}) {
  let st = { status: "loading", identity: "app", machine: null, scopes: [], phase: "idle", error: "" };
  const set = (patch) => { st = { ...st, ...patch }; onChange(); };
  async function load() {
    try {
      const v = readIdentity(await call("GET", identityUrl(repoId), undefined, signal));
      set(v ? { status: "ready", ...v } : { status: "error" });
    } catch (e) {
      if (!cancelled(e)) set({ status: "error" });
    }
  }
  // No Idempotency-Key: the route does not accept one (it answers 400 idempotency_not_supported), and setting a value is idempotent by nature.
  async function change(identity) {
    if (st.status !== "ready" || st.phase === "saving") return false;
    set({ phase: "saving", error: "" });
    try {
      const v = readIdentity(await call("PUT", identityUrl(repoId), { github_identity: identity }, signal));
      if (!v) { set({ phase: "error", error: IDENTITY_WORDS.failed }); return false; }
      set({ ...v, phase: "idle" });
      onSaved(v.identity);
      return true;
    } catch (e) {
      if (!cancelled(e)) set({ phase: "error", error: identitySentence(e) });
      return false;
    }
  }
  return { load, change, get state() { return st; } };
}

/** The view. The switch to `personal` opens a dialog with the fixed text, the scope lines and a box; its confirm button stays off until the box is ticked. Switching back sends at once. */
export function createGithubIdentityControl({ call = api, signal, repoId, getRepoName = () => "", canChange = () => false, onSaved = () => {}, doc = document } = {}) {
  const ctl = createGithubIdentityController({ call, signal, repoId, onChange: () => paint(), onSaved });
  const line = h("p", { "data-testid": "repos-identity-line" });
  const err = h("p", { class: "repos-error", role: "alert", "data-testid": "repos-identity-error" });
  const btn = h("button", { type: "button", class: "repos-btn", "data-testid": "repos-identity-button", onClick: () => (ctl.state.identity === "personal" ? ctl.change("app") : openDialog()) });
  const el = h("div", { class: "repos-toggle-group", "data-testid": "repos-identity" }, h("strong", null, "GitHub identity"), line, btn, err);
  let dlg = null;
  let dErr = null; // the refusal line inside the dialog: the modal makes everything outside it inert, so the outer line cannot be seen or announced while it is open
  const shut = () => { if (dlg) { dlg.close(); dlg.remove(); dlg = null; dErr = null; } btn.focus(); };
  function openDialog() {
    if (dlg || ctl.state.status !== "ready") return;
    const [a, m, b, r, c] = identityConfirmParts(ctl.state.machine || IDENTITY_WORDS.yourMachine, getRepoName());
    const tick = h("input", { type: "checkbox", "data-testid": "repos-identity-tick", onChange: () => yes.setAttribute("aria-disabled", tick.checked ? "false" : "true") });
    const yes = h("button", { type: "button", class: "repos-btn", "aria-disabled": "true", "data-testid": "repos-identity-confirm", onClick: async () => { if (tick.checked && (await ctl.change("personal"))) shut(); } }, IDENTITY_WORDS.confirm);
    dlg = h("dialog", { class: "repos-dialog", "data-testid": "repos-identity-dialog", "aria-labelledby": "repos-identity-h", "aria-describedby": "repos-identity-d", onCancel: (e) => (e.preventDefault(), shut()) },
      h("div", { class: "repos-dialog-body" }, h("h2", { class: "repos-subtitle", id: "repos-identity-h" }, IDENTITY_WORDS.title),
        h("p", { id: "repos-identity-d", "data-testid": "repos-identity-text" }, a, h("bdi", null, m), b, h("bdi", null, r), c),
        ...identityScopeLines(ctl.state.scopes).map((t) => h("p", { "data-testid": "repos-identity-scope" }, t)),
        h("label", { class: "repos-toggle" }, tick, h("span", null, IDENTITY_WORDS.tick)),
        (dErr = h("p", { class: "repos-error", role: "alert", tabindex: "-1", "data-testid": "repos-identity-dialog-error" })),
        h("div", { class: "repos-actions" }, h("button", { type: "button", class: "repos-btn", "data-testid": "repos-identity-cancel", onClick: shut }, "Cancel"), yes)));
    doc.body.appendChild(dlg);
    dlg.showModal();
    tick.focus();
  }
  function paint() {
    const s = ctl.state;
    el.hidden = s.status === "loading";
    line.textContent = s.status !== "ready" ? "This setting isn't available right now." : s.identity === "personal" ? IDENTITY_WORDS.acting : IDENTITY_WORDS.app;
    line.setAttribute("data-identity", s.identity);
    btn.hidden = s.status !== "ready";
    btn.textContent = s.identity === "personal" ? IDENTITY_WORDS.back : IDENTITY_WORDS.open;
    btn.disabled = !canChange();
    btn.setAttribute("aria-disabled", s.phase === "saving" ? "true" : "false");
    err.textContent = dlg ? "" : s.error;
    if (dErr && dErr.textContent !== s.error) { dErr.textContent = s.error; if (s.error) dErr.focus(); }
  }
  paint();
  return { el, load: () => ctl.load(), repaint: paint, destroy: () => { if (dlg) { dlg.close(); dlg.remove(); dlg = null; } } };
}
