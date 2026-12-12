// D#473 FA-08a: the Apps window. It lists the workspace's custom apps (one card per app), shows what each one is allowed to do, and is where the owner
// installs, approves an update, revokes one permission, uninstalls and deletes. Every consent screen is drawn here, in a shell window, never inside an
// app's window. App names and uploader names are user text: they only ever reach the page through textContent (the `h` helper), and a missing field reads
// "Unknown", never a blank, null or undefined.
import { h, confirmAction } from "../_lib/dom.js";
import { api } from "../_lib/api.js";
import { onRefresh } from "../../core/cloud-live.js";

export const APP_ID = "custom-apps";
/** The one window every installed app opens in. It is registered with the shell at load (an app registered later would fall outside the shell's narrowed app scope). */
export const WINDOW_ID = "custom-app";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let shown = null; // { appId, host }: what the app window holds now
export const RESIDUAL = "This app can see the data its permissions allow, and could send it elsewhere.";
export const SURFACE_OFF = "This feature is not part of your workspace yet.";
export const NOT_IN_PLAN = "Your plan has no room for another custom app";

/** Each permission in plain words. A scope that has no words here is never offered (usage:read maps to no operation). */
export const SCOPE_WORDS = Object.freeze({
  "engine:timeline:read": "See the timeline of what your engine is doing",
  "engine:repos:read": "See the repos your engine works on",
  "engine:commands:send": "Ask your engine to run commands (you confirm each one first)",
  "backend:call": "Talk to its own backend",
  "identity:token": "Prove who you are to its own server",
  "runs:read": "Read your pipeline runs",
  "work_items:read": "Read your work items",
  "repos:read": "Read your repos",
  "discussions:read": "Read your discussions and comments",
  "work_items:write": "Change the priority of work items",
  "runs:cancel": "Cancel runs",
  "comments:write": "Post comments",
  "model:call": "Ask an AI model to write text for it, using your workspace's AI Gateway credits (up to 20 calls a day); what it sends goes to the model provider",
});
const known = (s) => Object.hasOwn(SCOPE_WORDS, s);
const text = (v, fallback = "Unknown") => (typeof v === "string" && v.trim() !== "" ? v : fallback);

/** One card per app: the installed version (or the newest approved one), the version waiting for approval and whether the app is installed. */
export function groupApps(items) {
  const byApp = new Map();
  for (const r of Array.isArray(items) ? items : []) {
    if (!r || typeof r.appId !== "string") continue;
    if (!byApp.has(r.appId)) byApp.set(r.appId, []);
    byApp.get(r.appId).push(r);
  }
  return [...byApp.entries()].map(([appId, rows]) => {
    const pending = rows.find((r) => r.status === "pending") || null;
    const approved = rows.filter((r) => r.status === "approved");
    const current = rows.find((r) => r.installed) || approved[approved.length - 1] || pending;
    return { appId, name: text(current.appName), current, pending, installed: rows.some((r) => r.installed) };
  });
}

/** How a card tells itself from another upload of the same name: version, upload date, uploader and the first characters of the app's id. */
export function identityLine(row) {
  return [`Version ${text(row.version)}`, `uploaded ${text(row.uploadedAt, "at an unknown time").slice(0, 10)}`, `by ${text(row.uploaderName)}`, `id ${String(row.appId).slice(0, 8)}`].join(" · ");
}

/** Which boxes start ticked. An install starts with everything asked ticked. An update starts with only what the owner already approved: a newly added permission starts unticked and must be ticked on purpose. */
export function initialPicked(row, approvedBefore = [], update = false) {
  return new Set((row.requestedScopes || []).filter((s) => known(s) && (!update || approvedBefore.includes(s))));
}

/** What the owner sees before saying yes: each permission, what is new in an update, what an update drops, the backend and the hosts, and the residual line. */
export function consentModel(row, approvedBefore = [], update = false) {
  const asked = (row.requestedScopes || []).filter(known);
  const b = row.backend && typeof row.backend === "object" ? row.backend : { declared: false, egress: [], egressFromSecret: [] };
  const backend = [];
  if (!b.declared) backend.push("This app has no backend of its own.");
  else {
    backend.push("This app has a backend. It runs on one of your machines, chosen when you install it.");
    backend.push(b.egress.length > 0 ? `Its backend can reach these hosts: ${b.egress.join(", ")}.` : "Its backend can reach no hosts outside your workspace.");
    const implied = b.impliedEgress || [];
    if (implied.length > 0) backend.push(`Its connections let it reach these service hosts: ${implied.join(", ")}.`);
    if (b.egressFromSecret.length > 0) backend.push(`It can also reach the host inside each of these secrets you supply: ${b.egressFromSecret.join(", ")}.`);
    for (const c of b.connections || []) {
      const what = c.scopes.map((s) => s.label).join(", ");
      backend.push(`Connects to your ${c.providerName} account: ${what}. ${c.client === "installer" ? "Uses a sign-in you set up yourself." : "Signed in through the app publisher's own app."}`);
      if (c.restricted) backend.push(`${c.providerName} treats these permissions as restricted: the publisher may need ${c.providerName}'s review.`);
    }
  }
  return {
    scopes: asked.map((scope) => ({ scope, words: SCOPE_WORDS[scope], isNew: update === true && !approvedBefore.includes(scope) })),
    dropped: approvedBefore.filter((s) => known(s) && !asked.includes(s)).map((scope) => ({ scope, words: SCOPE_WORDS[scope] })),
    backend,
    residual: RESIDUAL,
  };
}

/** The sentence for a refused or failed call. Nothing from the server's own text is shown. */
export function failureText(err) {
  const code = err && typeof err.code === "string" ? err.code : "";
  const status = err && typeof err.status === "number" ? err.status : 0;
  if (code === "surface_off") return SURFACE_OFF;
  if (code === "app_limit_reached") return NOT_IN_PLAN;
  if (code === "version_mismatch" || code === "no_pending_version") return "This app changed while you were looking. The list has been reloaded.";
  if (code === "app_taken_down") return "This app was taken down and can't be installed.";
  if (code === "account_not_active") return "Your workspace is paused. Apps resume when it does.";
  if (code === "machine_not_isolated") return "This machine also runs one of your engine projects, so an app from the marketplace can't run on it. Pick another machine or add a server.";
  if (code === "secret_not_set") return "Set every secret the app asks for first.";
  if (code === "secret_not_declared" || code === "secret_name_refused") return "The app does not ask for that secret.";
  if (code === "backend_not_in_plan") return "Your plan doesn't include another app backend. Stop one first.";
  if (code === "scope_not_approved") return "Approve this app's permission to talk to its backend first.";
  if (code === "not_configured") return "The cloud can't do that right now. Try again later.";
  if (status === 403) return "Only an owner or an admin can manage apps.";
  if (status === 0) return "You're offline. Check your connection and try again.";
  return "That did not work. Try again.";
}


/** The sentence for the runner's last closed report. The words are chosen here; nothing the runner or server wrote is shown. */
export const CODE_WORDS = Object.freeze({
  start_failed: "it could not start",
  bundle_mismatch: "its files did not match what was approved",
  secret_unavailable: "its secrets could not be read",
  exit_nonzero: "it stopped with an error",
  out_of_memory: "it ran out of memory",
  disk_full: "its data folder is full",
  resource_limit: "it went over its limits",
  egress_abuse: "it sent more data out than it is allowed to",
  unsupported: "this machine can't run it",
});

/** What a machine picker offers: names (never ids), and which machines the app may run on. A machine the list has no name for reads "A machine". */
export function machineOptions(machines, runners) {
  const names = new Map((Array.isArray(runners) ? runners : []).filter((r) => r && typeof r.id === "string").map((r) => [r.id, text(r.name, "A machine")]));
  return (Array.isArray(machines) ? machines : []).filter((m) => m && typeof m.runner_id === "string").map((m) => ({
    id: m.runner_id, name: names.get(m.runner_id) || "A machine", allowed: m.isolation === "allowed",
    note: m.isolation === "allowed" ? "" : "Also runs one of your engine projects, so a marketplace app can't run here.",
  }));
}

/** The health tile: one line, the buttons that fit it, and a kind for styling. Derived from the status read alone, so a reload shows the same thing. */
export function tileModel(st, name, appName) {
  const on = name || "its machine";
  if (!st) return { kind: "none", text: "The backend is not running. Pick a machine and start it.", actions: ["start"] };
  if (st.machine_gone) return { kind: "gone", text: "This app's machine is gone", actions: ["reinstall"] };
  if (st.isolation !== "allowed") return { kind: "isolation", text: `${appName} was stopped: its machine no longer meets the isolation rule`, actions: ["move", "delete"] };
  const job = st.job && typeof st.job === "object" ? st.job : null;
  const waiting = job && (job.state === "issued" || job.state === "delivered");
  if (st.desired === "stopped" || st.desired === "deleted") return { kind: "stopped", text: waiting ? `Stopping when ${on} is back online` : "Stopped", actions: waiting ? [] : ["start", "move", "delete"] };
  if (st.state === "running") return { kind: "running", text: `Running on ${on}`, actions: ["stop", "move", "replace"] };
  if (st.state === "starting" || st.state === null || waiting) return { kind: "starting", text: `Starting on ${on}…`, actions: ["stop"] };
  const why = CODE_WORDS[st.code];
  return { kind: "failed", text: `Not running on ${on}${why ? `: ${why}` : ""}`, actions: ["start", "stop", "move", "replace"] };
}

/** Polled while the Apps window is open: the runner reports within a claim interval, the tile reads it at most this much later. */
export const BACKEND_POLL_MS = 15000;

/** The routes with no body schema (uninstall, reject) refuse a body, so none is sent for them. */
const post = (path, body) => api("POST", path, body);

function mount(contentEl) {
  let items = null;
  let loadError = null;
  let consent = null; // { row, update: boolean, picked: Set }
  let notice = "";
  let busy = false;
  let alive = true;
  // FA-16b: what the backend of each installed app with one is doing, by app id. { status, machines, secrets } or { error } for a read that failed.
  const bk = new Map();
  let runners = [];
  const picked = new Map(); // app id -> the machine the person chose in the picker
  const root = h("div", { class: "ca-root", "data-testid": "ca-root" });
  contentEl.replaceChildren(root);

  async function load() {
    try {
      const res = await api("GET", "/api/v1/apps");
      items = Array.isArray(res && res.items) ? res.items : [];
      loadError = null;
    } catch (err) {
      loadError = err;
    }
    if (alive) draw();
    if (items !== null && loadError === null) await loadBackends();
  }
  const hasBackend = (card) => card.installed && card.current && card.current.backend && card.current.backend.declared === true;
  /** Reads the backend state of every installed app that has one. A failed read shows as its own sentence on that card, never as a blank. */
  async function loadBackends() {
    const cards = groupApps(items).filter(hasBackend);
    if (cards.length === 0) return;
    try {
      const r = await api("GET", "/api/runners");
      runners = Array.isArray(r && r.runners) ? r.runners : [];
    } catch {
      // fx-swallow-ok: machine names are only wording; the picker then reads "A machine" and the app reads still show their own failure
    }
    await Promise.all(cards.map(async (c) => {
      const id = encodeURIComponent(c.appId);
      try {
        const [status, machines, secrets] = await Promise.all([api("GET", `/api/v1/apps/${id}/backend`), api("GET", `/api/v1/apps/${id}/backend/machines`), api("GET", `/api/v1/apps/${id}/backend/secrets`)]);
        bk.set(c.appId, { status: status.backend, machines: machines.machines, secrets: secrets.secrets });
      } catch (err) {
        bk.set(c.appId, { error: failureText(err).replace("That did not work.", "Could not read this app's backend.") });
      }
    }));
    // A half-typed secret is never redrawn away: the state is kept and shows on the next draw.
    if (alive && !consent && ![...root.querySelectorAll('input[type="password"]')].some((i) => i.value !== "")) draw();
  }
  async function act(run, done) {
    if (busy) return;
    busy = true;
    notice = "";
    try {
      await run();
      notice = done;
      consent = null;
    } catch (err) {
      notice = failureText(err);
      consent = null; // the sentence shows beside the list as it now stands, and nothing half-approved stays on screen
    }
    busy = false;
    await load();
  }

  const openApp = (card) => window.FULCWM.open(WINDOW_ID, { appId: card.appId, name: card.name });
  /** An app that is uninstalled or deleted must not stay open: its window closes (the Apps window says what happened). */
  const closeAppWindow = (card) => { if (shown && shown.appId === card.appId && window.FULCWM) window.FULCWM.close(WINDOW_ID); };

  function consentView() {
    const { row, update } = consent;
    const approvedBefore = update ? (items.find((r) => r.appId === row.appId && r.installed) || {}).approvedScopes || [] : [];
    const m = consentModel(row, approvedBefore, update === true);
    const boxes = m.scopes.map((s) =>
      h("label", { class: "ca-scope", "data-testid": "ca-scope-" + s.scope },
        h("input", { type: "checkbox", checked: consent.picked.has(s.scope), onChange: (e) => { if (e.target.checked) consent.picked.add(s.scope); else consent.picked.delete(s.scope); } }),
        " ", s.words, s.isNew ? h("strong", { class: "ca-new" }, " (new in this version)") : null));
    const where = update ? "/versions/approve" : "/install";
    return h("section", { class: "ca-consent", "data-testid": "ca-consent", "aria-label": "Review permissions" },
      h("h2", null, h("bdi", null, text(row.appName)), update ? ` wants to update to version ${text(row.version)}` : " asks for permission"),
      h("p", { class: "ca-sub" }, identityLine(row)),
      m.scopes.length === 0 ? h("p", null, "This app asks for no permissions. It can load, but cannot read anything in your workspace.") : h("div", { class: "ca-scopes" }, boxes),
      m.dropped.length > 0 ? h("div", { "data-testid": "ca-dropped" }, h("p", null, "This version no longer asks for:"), h("ul", null, m.dropped.map((d) => h("li", null, d.words)))) : null,
      h("div", { class: "ca-backend", "data-testid": "ca-backend" }, m.backend.map((l) => h("p", null, l))),
      h("p", { class: "ca-residual", "data-testid": "ca-residual" }, m.residual),
      h("div", { class: "ca-actions" },
        h("button", { type: "button", class: "ca-btn", "data-testid": "ca-approve", disabled: busy, onClick: () => act(async () => { await post(`/api/v1/apps/${encodeURIComponent(row.appId)}${where}`, { bundleSha256: row.bundleSha256, scopes: [...consent.picked] }); const run = update ? bk.get(row.appId) : null; if (run && run.status && run.status.desired === "running" && !run.status.machine_gone) await post(`/api/v1/apps/${encodeURIComponent(row.appId)}/backend/start`, { runner_id: run.status.runner_id }); }, update ? `${text(row.appName)} was updated.` : `${text(row.appName)} was installed.`) }, update ? "Approve update" : "Install"),
        update ? h("button", { type: "button", class: "ca-btn", "data-testid": "ca-reject", disabled: busy, onClick: async () => { if (await confirmAction(`Reject version ${text(row.version)} of ${text(row.appName)}? The version you have keeps running.`)) act(() => post(`/api/v1/apps/${encodeURIComponent(row.appId)}/versions/reject`), "The update was rejected.") } }, "Reject") : null,
        h("button", { type: "button", class: "ca-btn", "data-testid": "ca-cancel", onClick: () => { consent = null; draw(); } }, "Cancel")));
  }


  /** The backend of an installed app: the health tile, the machine picker, the secret fields and the buttons that fit the tile. */
  function backendView(card) {
    const id = encodeURIComponent(card.appId);
    const b = bk.get(card.appId);
    if (!b) return h("p", { class: "ca-sub", "data-testid": "ca-backend-loading" }, "Reading the backend…");
    if (b.error) return h("p", { class: "ca-panel", "data-testid": "ca-backend-error" }, b.error);
    const opts = machineOptions(b.machines, runners);
    const nameOf = (rid) => (opts.find((o) => o.id === rid) || {}).name || (runners.find((r) => r && r.id === rid) || {}).name;
    const tile = tileModel(b.status, b.status ? nameOf(b.status.runner_id) : "", card.name);
    const secrets = Array.isArray(b.secrets) ? b.secrets : [];
    const allSet = secrets.every((x) => x.set);
    const okId = (rid) => opts.some((o) => o.id === rid && o.allowed);
    const chosen = [picked.get(card.appId), b.status && !b.status.machine_gone ? b.status.runner_id : "", (opts.find((o) => o.allowed) || {}).id].find(okId) || "";
    const btn = (label, testid, fn, dis) => h("button", { type: "button", class: "ca-btn", "data-testid": testid, disabled: busy || dis === true, onClick: fn }, label);
    const call = (action, body, done) => () => act(() => post(`/api/v1/apps/${id}/backend/${action}`, body), done);
    const fields = secrets.map((x) => {
      const input = h("input", { type: "password", autocomplete: "new-password", "data-testid": "ca-secret-" + x.name, "aria-label": x.name, spellcheck: "false" });
      return h("div", { class: "ca-secret" }, h("label", null, h("bdi", null, x.name), " ", h("span", { class: "ca-sub", "data-testid": "ca-secret-state-" + x.name }, x.set ? "Set" : "Not set")), " ", input, " ",
        btn(x.set ? "Replace" : "Save", "ca-secret-save-" + x.name, async () => {
          const value = input.value;
          if (value === "") return;
          input.value = ""; // the value leaves the page at once: it is sent in the body of one POST and nowhere else
          await act(async () => {
            await post(`/api/v1/apps/${id}/backend/secrets`, { name: x.name, value });
            // A running backend takes a new secret only when it starts again: the same machine, one call.
            if (b.status && b.status.desired === "running" && !b.status.machine_gone) await post(`/api/v1/apps/${id}/backend/start`, { runner_id: b.status.runner_id });
          }, `${x.name} was saved.`);
        }));
    });
    const picker = h("div", { class: "ca-machines" },
      h("label", null, "Machine ", h("select", { "data-testid": "ca-machine", onChange: (e) => { picked.set(card.appId, e.target.value); draw(); } },
        opts.length === 0 ? h("option", { value: "" }, "No machines yet") : opts.map((o) => h("option", { value: o.id, selected: o.id === chosen, disabled: !o.allowed }, o.allowed ? o.name : `${o.name} (not allowed)`)))),
      " ", btn("Add a server", "ca-add-server", () => window.FULCWM.open("runners", { tab: "servers" })),
      opts.filter((o) => !o.allowed).map((o) => h("p", { class: "ca-sub", "data-testid": "ca-machine-note" }, h("bdi", null, o.name), ": ", o.note)));
    const can = chosen !== "" && allSet;
    const moveTo = (done) => call("start", { runner_id: chosen }, done);
    const actions = {
      start: btn("Start", "ca-backend-start", moveTo(`${card.name} is starting.`), !can),
      stop: btn("Stop", "ca-backend-stop", call("stop", undefined, `${card.name} is stopping.`)),
      move: btn("Move here", "ca-backend-move", moveTo(`${card.name} is moving.`), !can),
      reinstall: btn("Reinstall", "ca-backend-reinstall", moveTo(`${card.name} is starting on the new machine.`), !can),
      replace: null,
      delete: btn("Delete data", "ca-backend-delete", async () => { if (await confirmAction(`Delete ${card.name}'s data on its machine? This cannot be undone.`)) call("delete", undefined, `${card.name}'s data is being deleted.`)(); }),
    };
    return h("section", { class: "ca-backend-panel", "data-testid": "ca-backend-panel", "aria-label": `${card.name} backend` },
      h("p", { class: "ca-tile ca-tile-" + tile.kind, role: "status", "data-testid": "ca-tile", "data-kind": tile.kind }, tile.text),
      fields, picker,
      h("div", { class: "ca-actions" }, tile.actions.map((a) => actions[a]).filter(Boolean)));
  }

  function cardView(card) {
    const id = encodeURIComponent(card.appId);
    const name = card.name;
    const approved = card.current.approvedScopes || [];
    const btn = (label, testid, fn) => h("button", { type: "button", class: "ca-btn", "data-testid": testid, disabled: busy, onClick: fn }, label);
    const review = (row, update) => () => { consent = { row, update, picked: initialPicked(row, approved, update === true) }; draw(); };
    const permissions = !card.installed ? null : approved.length === 0
      ? h("p", { class: "ca-none", "data-testid": "ca-no-scopes" }, "No permissions are approved. The app can load, but cannot read anything.")
      : h("ul", { class: "ca-granted" }, approved.map((s) => h("li", { "data-testid": "ca-granted-" + s }, known(s) ? SCOPE_WORDS[s] : s, " ",
          btn("Revoke", "ca-revoke-" + s, async () => { if (await confirmAction(`Revoke ${name}'s permission to ${known(s) ? SCOPE_WORDS[s].toLowerCase() : s}?`)) act(() => post(`/api/v1/apps/${id}/scopes/revoke`, { scope: s }), `${name} no longer has access to ${known(s) ? SCOPE_WORDS[s].toLowerCase() : s}.`); }))));
    const installTarget = card.installed ? null : card.pending || card.current;
    return h("article", { class: "ca-card", "data-testid": "ca-card", "data-app-id": card.appId },
      h("header", null, h("h3", null, h("bdi", { "data-testid": "ca-name" }, name)), h("span", { class: "ca-state", "data-testid": "ca-state" }, card.installed ? "Installed" : "Not installed")),
      h("p", { class: "ca-sub", "data-testid": "ca-identity" }, identityLine(card.current)),
      card.installed && card.pending ? h("p", { class: "ca-update", "data-testid": "ca-update" }, `An update is waiting: version ${text(card.pending.version)}.`) : null,
      permissions,
      hasBackend(card) ? backendView(card) : null,
      h("div", { class: "ca-actions" },
        card.installed ? btn("Open", "ca-open", () => openApp(card)) : null,
        installTarget ? btn("Review and install", "ca-install", review(installTarget, false)) : null,
        card.installed && card.pending ? btn("Review update", "ca-review-update", review(card.pending, true)) : null,
        card.installed ? btn("Uninstall", "ca-uninstall", async () => { if (await confirmAction(`Uninstall ${name}? Its window closes. The app stays here, so you can install it again.`)) { closeAppWindow(card); act(() => post(`/api/v1/apps/${id}/uninstall`), `${name} was uninstalled.`); } }) : null,
        btn("Delete", "ca-delete", async () => { if (await confirmAction(`Delete ${name} and all its versions? This cannot be undone.`)) { closeAppWindow(card); act(() => api("DELETE", `/api/v1/apps/${id}`), `${name} was deleted.`); } })));
  }

  function draw() {
    if (!alive) return;
    const kids = [];
    if (notice) kids.push(h("p", { class: "ca-notice", role: "status", "data-testid": "ca-notice" }, notice));
    if (consent) kids.push(consentView());
    else if (loadError) {
      kids.push(h("div", { class: "ca-panel", "data-testid": "ca-error" }, h("p", null, loadError.code === "surface_off" ? SURFACE_OFF : failureText(loadError).replace("That did not work.", "Could not load your apps.")),
        loadError.code === "surface_off" ? null : h("button", { type: "button", class: "ca-btn", "data-testid": "ca-retry", onClick: load }, "Try again")));
    } else if (items === null) kids.push(h("p", { class: "ca-panel", "data-testid": "ca-loading" }, "Loading apps…"));
    else if (items.length === 0) kids.push(h("p", { class: "ca-panel", "data-testid": "ca-empty" }, "No apps yet. When your engine publishes an app, it shows up here for you to review."));
    else kids.push(...groupApps(items).map(cardView));
    root.replaceChildren(...kids);
  }

  draw();
  void load();
  const off = onRefresh(() => { if (!consent && !busy) void load(); });
  // The tile follows the runner's reports: read again on a timer while the window is open and showing (a form with a half-typed secret is not redrawn: only the status is re-read).
  const poll = setInterval(() => { if (!consent && !busy && !document.hidden && items !== null) void loadBackends(); }, BACKEND_POLL_MS);
  return { destroy() { alive = false; clearInterval(poll); off(); contentEl.replaceChildren(); } };
}

/** Puts the named app in the window. The launch argument is untrusted: only a well-formed app id and a short name are read. */
async function showApp(el, arg) {
  if (shown) { shown.host.destroy(); shown = null; }
  const ok = arg && typeof arg === "object" && typeof arg.appId === "string" && UUID.test(arg.appId);
  if (!ok) {
    el.replaceChildren(h("p", { class: "ca-panel", "data-testid": "ca-no-app" }, "Open an app from the Apps window."));
    return;
  }
  const name = typeof arg.name === "string" && arg.name.length <= 200 ? text(arg.name) : "Unknown";
  const { mountAppWindow } = await import("../../core/apps-window-source.js");
  const host = await mountAppWindow({ container: el, appId: arg.appId, appName: name, closeWindow: () => window.FULCWM.close(WINDOW_ID) });
  shown = { appId: arg.appId, host };
}

let current = null;
let appEl = null;
if (typeof window !== "undefined" && window.FULC && typeof window.FULC.register === "function") {
  window.FULC.register({
    id: WINDOW_ID,
    title: "App",
    icon: "[]",
    defaultSize: { w: 720, h: 520 },
    onOpen({ contentEl, launchArg }) { appEl = contentEl; return showApp(contentEl, launchArg); },
    onLaunch({ launchArg }) { return appEl ? showApp(appEl, launchArg) : undefined; },
    onClose() { if (shown) { shown.host.destroy(); shown = null; } appEl = null; },
  });
  window.FULC.register({
    id: "custom-apps",
    title: "Apps",
    icon: "[]",
    defaultSize: { w: 760, h: 560 },
    onOpen({ contentEl }) { if (current) current.destroy(); current = mount(contentEl); },
    onClose() { if (current) current.destroy(); current = null; },
  });
}
