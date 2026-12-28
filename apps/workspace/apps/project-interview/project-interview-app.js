// D#291 PI-7a: the Project interview app. A person answers the template's questions one at a time; the server keeps the answers and the template's words.
//
// Rules this file keeps:
//   * The server owns the interview. The question shown, its position, the answers and the revision come from the server on every read; nothing is stored in
//     web storage. The only thing held here is the unsent text of the question on screen (the draft), so a refused save never loses what was typed.
//   * Every write names the revision it was made against. A 409 stale_rev says so in words and keeps the draft; "Reload" re-reads and puts the draft back.
//   * The template's words (heading, question, why) reach the page only through h(), which sets text and never markup. The follow-up area draws only data the server sends.
//   * Finish is disabled while the server lists required sections without an answer. Skipping or "Not sure yet" does not fill a required section.
//   * It starts from the repo picker, or from `?setup=<id>` (the onboarding hand-over), which fixes the repo to the setup's own.
// D#291 PI-6c adds the repository's suggestions beside the question on screen:
//   * They come from the signals route for the person's own session (a read through the read-only App; nothing is stored, no model is called). Every word of a suggestion is set as text, never markup.
//   * Accept is an ordinary write at the revision on screen, through the signals/accept route; a stale revision is answered exactly as for any other write (words, Reload, the draft kept).
//   * A repository on the write App only hides the panel; any other skip shows the server's one-line note. Loading, empty and error each say so in words.
// D#291 PI-7b adds the document beside the flow:
//   * The preview is the server's own rendering of the answers (GET .../prd, the one renderer Finish uses), drawn with the shared markdown renderer. Nothing here
//     composes the document, and a section's Edit changes answers through the question read and the edit write, never free Markdown.
//   * Finish is a screen of its own (title, required sections, gaps) whose one action, "Send to plan review", finishes and opens the onboarding plan review.
import { h } from "../_lib/dom.js";
import { renderMarkdown } from "../_lib/markdown.js";
import { api } from "../_lib/api.js";
import { on, onRefresh } from "../../core/cloud-live.js";

// FU-477: the repo list changes while this window is not focused (Repos > Refresh from GitHub, an install, an uninstall). The shell's live client says so; the
// picker then re-reads through the same guarded refresh the window gaining focus uses.
const REPO_EVENTS = ["repos.changed", "installation.changed"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Plain words for every refusal the interview routes make, by code. A code not listed falls back to the server's own sentence.
const WORDS = {
  interview_members_disabled: "Only an owner or admin can start an interview in this account. Ask one of them to turn it on for members.",
  interview_setup_forbidden: "Only an owner or admin can run this project's interview.",
  interview_exists: "This project already has an interview in progress.",
  setup_moved: "This project has already moved past the plan step, so the interview can't replace its plan. Your answers and the document are kept here.",
  stale_rev: "This interview changed somewhere else, so your answer was not saved. Reload to see the latest answers; what you typed is kept.",
  session_not_active: "This interview is finished or was abandoned, so it can no longer change.",
  interview_limit: "You have reached a limit on interviews. Finish or abandon one that is in progress, or try again tomorrow.",
  invalid_input: "That answer could not be saved. Check it and try again.",
  finish_incomplete: "Answer every required section before you finish.",
  interview_unconfigured: "The project interview is not set up here yet.",
  payload_too_large: "Your answers together are too long to turn into one document. Shorten some of them.",
};
const words = (e) => (e && WORDS[e.code]) || (e && e.message) || "Something went wrong. Try again.";
// D#291 FU-383: Start for a new project, refused by what the repository is. By the server's closed code: [words, where to go]. A null sentence is the server's own (it names the other project).
const GO = { repos: ["Open Repos", "repos"], plan: ["Open the plan review", "onboarding"], onb: ["Open Onboarding", "onboarding"], runners: ["Open Runners", "runners"], billing: ["Open Budget & billing", "budget-billing"] };
const REFUSED = {
  plan_has_draft: ["This project already has a plan draft. Open the plan review to edit it, or choose Start over there.", "plan"],
  setup_past_plan: ["This project has already moved past the plan step.", "onb"],
  project_not_new: ["This repository is already set up as a project, so it can't be started as a new one. Choose a repository you haven't set up."],
  project_placed: ["This repository is already placed on a machine as a project, so it can't be started as a new one. To start it as new, remove it in Repos first, then start again.", "repos"],
  another_setup_live: [null, "onb"],
  forbidden: ["Ask an owner or admin to start a new project."],
  no_eligible_machine: ["Every machine is full or offline. Add a machine, or free one up.", "runners"],
  machine_not_eligible: ["That machine can't take a project right now. Add a machine, or try again in a minute.", "runners"],
  engine_quantity: ["Every engine on your plan is in use. Add an engine to place another project.", "billing"],
  repo_visibility_unknown: ["GitHub didn't say whether this repository is public or private. Try again in a minute."],
  account_not_active: ["This account isn't active, so it can't start a project."],
};
export function newProjectStartView(e) {
  const r = e && Object.hasOwn(REFUSED, e.code) ? REFUSED[e.code] : null;
  if (!r) return { words: words(e), button: null };
  const g = r[1] && GO[r[1]];
  return { words: r[0] || (e.message && !/null|undefined/.test(e.message) ? e.message : "Onboarding handles one project at a time. Finish or remove the other project first."), button: g ? { label: g[0], app: g[1] } : null };
}
const left = (n) => n + (n === 1 ? " section left" : " sections left");
const abortish = (e) => e && e.name === "AbortError";
const SECTION = /^## (.+)$/;
const fileName = (title) => ((title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "prd") + ".md";
const handled = (session, q) => (((session.answers || {})[q.section_id]) || {})[q.question_id];

function mountInterview(host, launchArg) {
  const abort = new AbortController();
  const sig = abort.signal;
  const setupArg = (() => { const v = new URLSearchParams(window.location.search).get("setup") || (launchArg && launchArg.setup_id) || ""; return UUID.test(v) ? v.toLowerCase() : ""; })();
  const st = { fix: null, moved: false, view: "loading", manifests: [], repos: [], live: [], setup: null, setupMissing: false, pick: { manifest: "", repo: "" }, session: null, q: null, trail: [], drafts: {}, error: "", last: null, busy: false, prd: null, prdError: "", tab: "flow", edit: "", sig: { key: "", state: "hidden", note: "", items: [], error: "" }, sigEl: null };
  let destroyed = false;

  const root = h("div", { class: "pi-app", role: "region", "aria-label": "Project interview", tabindex: 0, "data-testid": "pi-app" });
  host.replaceChildren(root);
  const say = (s) => { st.error = s; };
  // The window's mark in the dock while a refusal is on screen, so one that scrolled out of sight is still noticed. Cleared when the message goes.
  const flag = (on) => { try { const t = window.FULCTaskbar; if (t && typeof t.setAppBadge === "function") t.setAppBadge("project-interview", on ? "!" : ""); } catch { /* the dock is a nicety */ } };
  const draw = () => { if (!destroyed) flag(!!st.error); if (!destroyed) root.replaceChildren(h("h2", { class: "pi-title" }, "Plan a new project"), h("p", { class: "pi-error", role: "alert", "data-testid": "pi-error" }, st.error), ...(st.fix ? [h("button", { type: "button", class: "pi-btn", "data-testid": "pi-fix", onClick: () => { if (window.FULCWM) window.FULCWM.open(st.fix.app, st.fix.app === "onboarding" ? { repo_id: st.fix.repo } : undefined); } }, st.fix.label)] : []), screen()); };
  const safe = async (fn) => {
    st.busy = true; st.last = null; st.fix = null; say(""); draw();
    try { await fn(); } catch (e) { if (abortish(e)) return; say(words(e)); st.last = e; }
    st.busy = false; draw();
  };

  /** Reads what the start screen shows. `quiet` is the focus refresh: a failed read there changes nothing on screen. */
  async function load(quiet) {
    const soft = (p) => p.catch((e) => { if (abortish(e)) throw e; return null; });
    const [ms, repos, live, onb] = await Promise.all([
      api("GET", "/api/v1/interview-manifests", undefined, sig).catch((e) => { if (abortish(e)) throw e; if (!quiet) say(words(e)); return null; }),
      soft(api("GET", "/api/v1/repos", undefined, sig)),
      soft(api("GET", "/api/v1/interview-sessions?live=true&limit=5", undefined, sig)),
      setupArg ? soft(api("GET", "/api/v1/onboarding", undefined, sig)) : null,
    ]);
    const setup = onb && Array.isArray(onb.tracks) && onb.tracks[1] ? onb.tracks[1].setup : null;
    const ok = setup && setup.id === setupArg && setup.repo_id ? setup : null;
    return { failed: !ms, manifests: ms ? ms.manifests : [], repos: repos ? repos.data.filter((r) => r.full_name) : [], live: live ? live.sessions : [], setup: ok, setupMissing: !!setupArg && !ok };
  }
  const shown = (d) => JSON.stringify([d.manifests, d.repos, d.live, d.setup, d.setupMissing]);

  async function begin() {
    st.view = "loading"; draw();
    try {
      const d = await load(false);
      Object.assign(st, { manifests: d.manifests, repos: d.repos, live: d.live, setup: d.setup, setupMissing: d.setupMissing });
      st.pick.manifest = st.manifests.length === 1 ? 0 : "";
    } catch (e) { if (abortish(e)) return; say(words(e)); }
    st.view = "start"; draw();
  }

  // The window gaining focus re-reads the start screen's data. The screen is only redrawn when that data changed, and never while a pointer is down or a
  // field is focused: a redraw there replaces the button under the press (no click) or the select under the person's choice.
  let pointerDown = false;
  root.addEventListener("pointerdown", () => { pointerDown = true; });
  const release = () => { pointerDown = false; };
  window.addEventListener("pointerup", release); window.addEventListener("pointercancel", release);
  const editing = () => { const a = document.activeElement; return !!a && root.contains(a) && /^(SELECT|TEXTAREA|INPUT)$/.test(a.tagName); };
  let refreshing = false;
  async function refresh() {
    if (st.view !== "start" || st.busy || refreshing) return;
    refreshing = true;
    try {
      const d = await load(true);
      if (d.failed || destroyed || st.view !== "start" || st.busy || pointerDown || editing()) return;
      if (shown(d) === shown(st)) return;
      Object.assign(st, { manifests: d.manifests, repos: d.repos, live: d.live, setup: d.setup, setupMissing: d.setupMissing });
      if (st.manifests.length === 1) st.pick.manifest = 0;
      draw();
    } catch (e) { if (!abortish(e)) say(words(e)); } finally { refreshing = false; }
  }

  const offs = [...REPO_EVENTS.map((type) => on(type, refresh)), onRefresh(refresh)];

  /** Reads the question and the document it belongs to. The document failing (too long, say) costs the preview only; the walk goes on. */
  async function open(session, questionId) {
    const base = "/api/v1/interview-sessions/" + session.id;
    const [q, prd] = await Promise.all([
      api("GET", base + "/question" + (questionId ? "?question_id=" + encodeURIComponent(questionId) : ""), undefined, sig),
      api("GET", base + "/prd", undefined, sig).catch((e) => { if (abortish(e)) throw e; return { failed: words(e) }; }),
    ]);
    st.q = q; st.session = { ...session, rev: q.rev }; st.view = "question"; st.moved = false;
    st.prd = prd.failed ? null : prd; st.prdError = prd.failed || "";
    loadSignals();
  }
  /** Asks for the repository's suggestions for the question on screen. Not awaited: the walk never waits on it, and a late answer for a question that is no longer on screen is dropped. */
  function loadSignals() {
    const q = st.q && st.q.question;
    if (!q || st.q.status !== "active") { st.sig = { key: "", state: "hidden", note: "", items: [], error: "" }; return; }
    const key = st.session.id + ":" + q.question_id;
    st.sig = { key, state: "loading", note: "", items: [], error: "" };
    const ref = { section_id: q.section_id, question_id: q.question_id };
    api("POST", "/api/v1/interview-sessions/" + st.session.id + "/signals", { facts_target: ref, readme_target: ref }, sig).then((r) => {
      if (st.sig.key !== key) return;
      if (r.outcome === "skipped") st.sig = r.reason === "write_app_only" ? { key, state: "hidden", note: "", items: [], error: "" } : { key, state: "note", note: String(r.note || "There are no suggestions from this repository."), items: [], error: "" };
      else {
        const items = (r.suggestions || []).filter((x) => x.question_id === q.question_id && x.section_id === q.section_id && x.text);
        st.sig = { key, state: items.length ? "ready" : "empty", note: "", items, error: "" };
      }
    }, (e) => {
      if (abortish(e) || st.sig.key !== key) return;
      st.sig = { key, state: "error", note: "", items: [], error: words(e) };
    }).then(() => { if (!destroyed && st.sigEl && root.contains(st.sigEl)) paintSignals(st.sigEl); });
  }
  const retrySignals = () => { loadSignals(); if (st.sigEl) paintSignals(st.sigEl); };
  const start = () => safe(async () => {
    const m = st.manifests[st.pick.manifest];
    const repoId = st.setup ? st.setup.repo_id : st.pick.repo;
    if (!m || !repoId) { say("Choose the interview and the repository first."); return; }
    let s;
    try {
      // From the onboarding hand-over the setup is already known; from the repo picker the server decides what the repository is (FU-383).
      s = st.setup ? await api("POST", "/api/v1/interview-sessions", { manifest_id: m.id, manifest_version: m.version, repo_id: repoId, setup_id: st.setup.id }, sig)
        : (await api("POST", "/api/v1/repos/" + repoId + "/new-project-interview", { manifest_id: m.id, manifest_version: m.version }, sig)).session;
    } catch (e) {
      if (!st.setup && e && Object.hasOwn(REFUSED, e.code)) { const v = newProjectStartView(e); say(v.words); st.fix = v.button && { ...v.button, repo: repoId }; return; }
      // A second start for one setup (another tab, an API call): open the live interview the server names.
      if (!(e && e.code === "interview_exists" && e.sessionId)) throw e;
      s = await api("GET", "/api/v1/interview-sessions/" + e.sessionId, undefined, sig);
      say(WORDS.interview_exists + " Continuing it.");
    }
    st.trail = [];
    await open(s);
  });
  const resume = (s) => safe(async () => { st.trail = []; await open(s); });
  const abandon = (s) => safe(async () => { await api("POST", "/api/v1/interview-sessions/" + s.id + "/abandon", { rev: s.rev }, sig); await begin(); });

  const post = (slug, body) => api("POST", "/api/v1/interview-sessions/" + st.session.id + "/" + slug, body, sig);
  /** Writes the question on screen. An existing answer is edited; every other write replaces what the question has in one call, so a failed write leaves the earlier state as it was. */
  function save(kind, text) {
    const q = st.q.question, prior = handled(st.session, q);
    return safe(async () => {
      let s = st.session;
      const target = { section_id: q.section_id, question_id: q.question_id };
      const editing = kind === "answer" && prior && prior.status === "answered";
      s = await post(editing ? "edit" : kind === "accept" ? "signals/accept" : kind, { rev: s.rev, ...target, [kind === "accept" ? "suggestion_id" : "text"]: text }).catch((e) => { if (e && e.status === 422 && e.code === "unknown_suggestion") loadSignals(); throw e; });
      delete st.drafts[q.question_id];
      const sec = st.edit && st.prd && st.prd.sections.find((x) => x.section_id === st.edit);
      const next = sec && sec.question_ids[sec.question_ids.indexOf(q.question_id) + 1];
      if (!st.edit) st.trail.push(q.question_id);
      if (!next) st.edit = "";
      await open(s, next || undefined);
    });
  }
  const KIND = { facts: "Facts from your repository", readme: "From your README" };
  /** Draws the panel's contents for the state in st.sig into `el`. Only ever text: a suggestion is the repository's words, and a README is anyone's. */
  function paintSignals(el) {
    const s = st.sig;
    el.hidden = s.state === "hidden";
    el.setAttribute("aria-busy", String(s.state === "loading"));
    if (s.state === "hidden") { el.replaceChildren(); return; }
    const head = h("h3", { class: "pi-sub", id: "pi-sugg-title" }, "Suggestions from your repository");
    let body;
    if (s.state === "loading") body = h("p", { class: "pi-muted", role: "status", "data-testid": "pi-sugg-loading" }, "Looking at your repository…");
    else if (s.state === "error") body = h("div", { "data-testid": "pi-sugg-error" }, h("p", { class: "pi-error", role: "alert" }, s.error || "Suggestions could not be loaded."), h("button", { type: "button", class: "pi-btn", "data-testid": "pi-sugg-retry", onClick: retrySignals }, "Try again"));
    else if (s.state === "note") body = h("p", { class: "pi-muted", role: "status", "data-testid": "pi-sugg-note" }, s.note);
    else if (s.state === "empty") body = h("p", { class: "pi-muted", role: "status", "data-testid": "pi-sugg-empty" }, "Nothing in your repository suggests an answer to this question.");
    else body = h("ul", { class: "pi-sugg-list", "data-testid": "pi-sugg-list" }, s.items.map((x, i) => h("li", { class: "pi-sugg-item", "data-testid": "pi-sugg-item" },
      h("p", { class: "pi-muted" }, KIND[x.kind] || "From your repository"),
      h("p", { class: "pi-sugg-text", "data-testid": "pi-sugg-text" }, x.text),
      h("button", { type: "button", class: "pi-btn", disabled: st.busy, "aria-label": "Use this suggestion as my answer: " + (KIND[x.kind] || "from your repository"), "data-testid": "pi-sugg-accept-" + i, onClick: () => save("accept", x.id) }, "Use as my answer"))));
    el.replaceChildren(head, body);
  }
  function suggestionsPanel() {
    const el = h("section", { class: "pi-sugg", role: "region", "aria-labelledby": "pi-sugg-title", "data-testid": "pi-sugg" });
    st.sigEl = el; paintSignals(el);
    return el;
  }
  const back = () => safe(async () => { await open(st.session, st.trail.pop()); });
  const reload = () => safe(async () => {
    const q = st.q.question;
    await open(await api("GET", "/api/v1/interview-sessions/" + st.session.id, undefined, sig), q ? q.question_id : undefined);
  });
  /** A question the person skipped, in a required section that still has no answer: the way back to it once the walk is over. */
  const skippedRequired = () => {
    const need = new Set(st.q.unanswered_required);
    for (const sec of Object.keys(st.session.answers || {})) if (need.has(sec)) for (const id of Object.keys(st.session.answers[sec])) if (st.session.answers[sec][id].status !== "answered") return id;
    return "";
  };
  const toFinish = () => { st.view = "finish"; st.tab = "flow"; draw(); };
  /** "Send to plan review": finishes the interview at the revision on screen, then opens the onboarding plan review. */
  const finish = () => safe(async () => {
    try {
      const r = await post("finish", { rev: st.session.rev });
      st.session = r.session;
      st.prd = await api("GET", "/api/v1/interview-sessions/" + st.session.id + "/prd", undefined, sig).catch((e) => { if (abortish(e)) throw e; return st.prd; });
      st.view = "done"; st.edit = "";
      toPlanReview();
    } catch (e) {
      // The plan moved on while the interview was open: the document stays readable here, and Onboarding is where the project is.
      if (e && e.code === "setup_moved") { st.moved = true; st.view = "done"; say(WORDS.setup_moved); return; }
      if (!(e && e.code === "finish_incomplete")) throw e;
      // The server's own list is the fallback for a read that was out of date: say how many are left, then show the walk again.
      say(WORDS.finish_incomplete + (Array.isArray(e.sections) ? " " + left(e.sections.length) + "." : ""));
      await open(st.session);
    }
  });
  const toPlanReview = () => { if (window.FULCWM) window.FULCWM.open("onboarding", st.session.repo_id ? { repo_id: st.session.repo_id, ...(st.session.setup_id ? { setup_id: st.session.setup_id } : {}) } : undefined); };
  const editSection = (sec) => safe(async () => { st.edit = sec.section_id; st.tab = "flow"; await open(st.session, sec.question_ids[0]); });
  const leaveEdit = () => safe(async () => { st.edit = ""; await open(st.session); });

  function startScreen() {
    const one = st.manifests.length === 1, fixed = !!st.setup;
    const hint = h("p", { class: "pi-muted", "data-testid": "pi-new-hint" });
    const showHint = () => { const r = st.repos.find((x) => x.id === st.pick.repo); hint.textContent = r ? "Start a new project in " + r.full_name : ""; };
    showHint();
    const sel = (key, items, label, testid) => h("label", { class: "pi-field" }, label, h("select", { class: "pi-select", "data-testid": testid, onChange: (ev) => { st.pick[key] = ev.target.value; showHint(); } }, h("option", { value: "" }, "Choose…"), items.map(([v, t]) => h("option", { value: String(v), selected: String(st.pick[key]) === String(v) }, t))));
    const repoName = fixed && (st.repos.find((r) => r.id === st.setup.repo_id) || {}).full_name;
    // With nothing new taken in the engine, only an interview handed over by a set-up that has begun can start; earlier interviews can still be resumed.
    const closed = fixed ? "" : (window.FULCSurfaces?.engineClosed?.() || "");
    return h("div", { class: "pi-start" },
      st.live.length ? h("div", { class: "pi-card", "data-testid": "pi-resume" }, h("h3", { class: "pi-sub" }, "Pick up where you left off"), st.live.map((s) => h("div", { class: "pi-row" }, h("span", {}, "Started " + new Date(s.started_at).toLocaleDateString()), h("button", { type: "button", class: "pi-btn", "data-testid": "pi-resume-btn", onClick: () => resume(s) }, "Continue"), h("button", { type: "button", class: "pi-btn", onClick: () => abandon(s) }, "Abandon")))) : null,
      closed ? h("p", { class: "pi-note", "data-testid": "pi-closed" }, closed) : [
      st.setupMissing ? h("p", { class: "pi-note", "data-testid": "pi-setup-missing" }, "That setup isn't available, so choose a repository here instead.") : null,
      st.manifests.length ? (one ? h("p", { class: "pi-muted", "data-testid": "pi-manifest-one" }, "Interview: " + st.manifests[0].title) : sel("manifest", st.manifests.map((m, i) => [i, m.title]), "Interview", "pi-manifest")) : null,
      fixed ? h("p", { class: "pi-muted", "data-testid": "pi-repo-fixed" }, "For the repository " + (repoName || "of your setup")) : [sel("repo", st.repos.map((r) => [r.id, r.full_name]), "Repository", "pi-repo"), hint],
      h("div", { class: "pi-start-row" },
        h("button", { type: "button", class: "pi-btn pi-primary", disabled: st.busy || !st.manifests.length, "data-testid": "pi-start", onClick: start }, "Start the interview"),
        // The same refusal as the alert above the form, beside the button the person just pressed (the alert can sit out of sight).
        st.error ? h("span", { class: "pi-start-refusal", "data-testid": "pi-start-refusal" }, st.error) : null,
        st.error && st.fix ? h("button", { type: "button", class: "pi-btn", "data-testid": "pi-start-fix", onClick: () => { if (window.FULCWM) window.FULCWM.open(st.fix.app, st.fix.app === "onboarding" ? { repo_id: st.fix.repo } : undefined); } }, st.fix.label) : null),
      ]);
  }

  function questionScreen() {
    const q = st.q.question, n = st.q.unanswered_required.length;
    const fin = h("button", { type: "button", class: "pi-btn pi-primary", disabled: st.busy || n > 0 || !st.prd || (st.q.status !== "active" && st.q.status !== "capped"), "data-testid": "pi-finish", onClick: toFinish }, n ? "Finish · " + left(n) : "Finish");
    const leftNote = n ? h("span", { class: "pi-muted", "data-testid": "pi-left" }, left(n)) : null;
    if (!q) {
      const skipped = n ? skippedRequired() : "";
      return withPreview(h("div", { class: "pi-q" }, h("p", { "data-testid": "pi-walk-over" }, "You've been through every question."),
        skipped ? h("button", { type: "button", class: "pi-btn", "data-testid": "pi-back-skipped", onClick: () => safe(async () => open(st.session, skipped)) }, "Go to a skipped question") : null,
        st.trail.length ? h("button", { type: "button", class: "pi-btn", onClick: back }, "Back") : null, h("div", { class: "pi-finish" }, fin, leftNote)));
    }
    const prior = handled(st.session, q);
    const text = Object.hasOwn(st.drafts, q.question_id) ? st.drafts[q.question_id] : (prior && prior.text) || "";
    const ta = h("textarea", { class: "pi-text", rows: 6, value: text, "data-testid": "pi-text", "aria-label": q.prompt, onInput: (ev) => { st.drafts[q.question_id] = ev.target.value; } });
    const fu = Array.isArray(st.q.followups) && st.q.followups.length ? h("ul", { class: "pi-followups", "data-testid": "pi-followups" }, st.q.followups.map((f) => h("li", {}, String(f)))) : null;
    const btn = (label, testid, run) => h("button", { type: "button", class: "pi-btn", disabled: st.busy, "data-testid": testid, onClick: run }, label);
    return withPreview(h("div", { class: "pi-q" },
      st.edit ? h("p", { class: "pi-note", "data-testid": "pi-editing" }, "Editing this section. ", btn("Back to the interview", "pi-edit-done", leaveEdit)) : null,
      h("h3", { class: "pi-sub", "data-testid": "pi-heading" }, q.heading, q.required ? " (required)" : ""),
      h("p", { class: "pi-count", "data-testid": "pi-count" }, "Question " + q.position + " of " + q.total),
      h("p", { class: "pi-prompt", "data-testid": "pi-prompt" }, q.prompt),
      q.why ? h("p", { class: "pi-why", "data-testid": "pi-why" }, "Why we ask: " + q.why) : null,
      ta, fu, suggestionsPanel(),
      h("div", { class: "pi-actions" }, btn("Save answer", "pi-save", () => save("answer", ta.value)), btn("Skip", "pi-skip", () => save("skip")), btn("Not sure yet", "pi-not-sure", () => save("not-sure")), st.trail.length && !st.edit ? btn("Back", "pi-back", back) : null,
        st.last && st.last.code === "stale_rev" ? btn("Reload", "pi-reload", reload) : null),
      h("div", { class: "pi-finish" }, fin, leftNote)));
  }

  /** The document as the server rendered it. A `## ` line is a section heading here (the shared renderer has no headings); a live interview's heading gets an Edit button. */
  function docNodes(md, editable) {
    const out = [];
    let buf = [];
    const flush = () => { if (buf.length) out.push(renderMarkdown(buf.join("\n"))); buf = []; };
    for (const line of md.split("\n")) {
      const m = SECTION.exec(line);
      const sec = m && editable && st.prd.sections.find((x) => x.heading === m[1]);
      if (m) { flush(); out.push(h("h4", { class: "pi-sec" }, m[1], sec ? h("button", { type: "button", class: "pi-btn pi-edit", disabled: st.busy, "aria-label": "Edit " + m[1], "data-testid": "pi-edit-" + sec.section_id, onClick: () => editSection(sec) }, "Edit") : null)); }
      else buf.push(line);
    }
    flush();
    return out;
  }
  /** Copy and Download of the document's Markdown, as the server wrote it. */
  function saveBar() {
    const md = st.prd.markdown, note = h("span", { class: "pi-muted", role: "status", "data-testid": "pi-copy-note" });
    const copy = async () => { try { await navigator.clipboard.writeText(md); note.textContent = "Copied."; } catch { note.textContent = "Could not copy. Use Download instead."; } };
    const download = () => {
      const url = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
      const a = h("a", { href: url, download: fileName(st.prd.title) });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      note.textContent = "Downloaded.";
    };
    return h("div", { class: "pi-actions" }, h("button", { type: "button", class: "pi-btn", "data-testid": "pi-copy", onClick: copy }, "Copy"), h("button", { type: "button", class: "pi-btn", "data-testid": "pi-download", onClick: download }, "Download"), note);
  }
  function previewPane(editable) {
    return h("aside", { class: "pi-preview", "data-testid": "pi-preview", "aria-label": "Preview of the document" }, h("h3", { class: "pi-sub" }, "Preview"),
      st.prd ? [saveBar(), h("div", { class: "pi-doc", "data-testid": "pi-doc" }, docNodes(st.prd.markdown, editable))] : h("p", { class: "pi-muted", "data-testid": "pi-preview-gone" }, st.prdError || "The preview is not available."));
  }
  /** The flow beside its preview; below a window width of 560px the two are tabs. */
  function withPreview(flow) {
    const live = st.q.status === "active" || st.q.status === "capped";
    const tab = (id, label) => h("button", { type: "button", class: "pi-btn pi-tab" + (st.tab === id ? " pi-on" : ""), "aria-pressed": String(st.tab === id), "data-testid": "pi-tab-" + id, onClick: () => { st.tab = id; draw(); } }, label);
    return h("div", { class: "pi-wrap" }, h("div", { class: "pi-tabs" }, tab("flow", "Questions"), tab("preview", "Preview")),
      h("div", { class: "pi-body", "data-tab": st.tab }, h("div", { class: "pi-flow" }, flow), previewPane(live)));
  }

  function finishScreen() {
    const p = st.prd, n = p.unanswered_required.length;
    const gaps = (p.markdown.match(/^_Not answered\._$/gm) || []).length;
    return withPreview(h("div", { class: "pi-fin", "data-testid": "pi-finish-screen" },
      h("h3", { class: "pi-sub", "data-testid": "pi-fin-title" }, p.title),
      h("ul", { class: "pi-req", "data-testid": "pi-req" }, p.sections.filter((x) => x.required).map((x) => h("li", {}, x.heading + ": " + (p.unanswered_required.includes(x.section_id) ? "needs an answer" : "answered")))),
      h("p", { "data-testid": "pi-gaps" }, gaps ? gaps + (gaps === 1 ? " section has" : " sections have") + " no answer yet. You can fill them in during plan review." : "Every section has an answer."),
      h("div", { class: "pi-actions" },
        h("button", { type: "button", class: "pi-btn pi-primary", disabled: st.busy || n > 0, "data-testid": "pi-send", onClick: finish }, "Send to plan review"),
        h("button", { type: "button", class: "pi-btn", disabled: st.busy, "data-testid": "pi-fin-back", onClick: () => { st.view = "question"; draw(); } }, "Back to the interview"),
        st.last && st.last.code === "stale_rev" ? h("button", { type: "button", class: "pi-btn", "data-testid": "pi-reload", onClick: reload }, "Reload") : null)));
  }
  /** After Finish: the same document, read-only, with the way into the plan review. */
  function doneScreen() {
    return h("div", { "data-testid": "pi-done" }, h("p", {}, st.moved ? "Your answers and the document are kept below." : "Your interview is finished. Your plan draft is ready to review."),
      h("button", { type: "button", class: "pi-btn pi-primary", "data-testid": "pi-open-plan", onClick: toPlanReview }, st.moved ? "Open Onboarding" : "Open the plan review"),
      st.prd ? [h("h3", { class: "pi-sub", "data-testid": "pi-done-title" }, st.prd.title), saveBar(), h("div", { class: "pi-doc", "data-testid": "pi-doc" }, docNodes(st.prd.markdown, false))] : h("p", { class: "pi-muted" }, st.prdError));
  }

  function screen() {
    if (st.view === "loading") return h("p", { class: "pi-muted", role: "status" }, "Loading…");
    if (st.view === "question") return questionScreen();
    if (st.view === "finish" && st.prd) return finishScreen();
    if (st.view === "done") return doneScreen();
    return startScreen();
  }

  begin();
  return { refresh, destroy() { destroyed = true; for (const off of offs) off(); abort.abort(); window.removeEventListener("pointerup", release); window.removeEventListener("pointercancel", release); flag(false); host.replaceChildren(); } };
}

let current = null;
let mountedAt = null;
const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") throw new Error("Project interview app: the FULC SDK global is missing");
FULC.register({
  id: "project-interview",
  title: "New project",
  icon: "✎",
  defaultSize: { w: 640, h: 560 },
  onOpen({ contentEl, launchArg }) { if (current) current.destroy(); mountedAt = contentEl; current = mountInterview(contentEl, launchArg); },
  // D#845 ON-12: the onboarding door opens this app again while it is already open: start over from the hand-over it carries.
  onLaunch({ launchArg }) { if (!mountedAt) return; if (current) current.destroy(); current = mountInterview(mountedAt, launchArg); },
  onFocus() { if (current) current.refresh(); },
  onClose() { if (current) current.destroy(); current = null; mountedAt = null; },
});
