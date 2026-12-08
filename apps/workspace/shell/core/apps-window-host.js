// ── Forge apps: the app window host (D#473 FA-07) ────────────────────────────
// One host per open app window. The shell draws the chrome (a "Third-party app" badge and the app's name) OUTSIDE the iframe; the iframe sits below it in
// its own region, so an app can neither cover nor remove the chrome. The frame is sandboxed with `allow-scripts` and nothing else, and has no `allow`
// attribute. What the window loads, and the answer to every state, come from the shell's own record, never from anything the app says.
//
// The install record {installId, bundleSha256, entry, usercontentOrigin} is injected (FA-07b makes the shell fill it from the owner list). App names are
// user text: they only ever reach the page through textContent.
//
// States (each draws a sentence, and a button where the person can do something in the window): broken, paused, updated, removed, taken_down,
// surface_off (no button: nothing to do in the app), not_set_up. A window is never blank.

import { createEngineCommand } from "./apps-engine-command.js";
import { mapError } from "./apps-bridge-schema.js";

export const BADGE_TEXT = "Third-party app";
export const HANDSHAKE_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;

// Same text as SURFACE_OFF_MESSAGE in apps/web/lib/surfaces/routeGates.ts (a test compares them).
export const SURFACE_OFF_COPY = "This feature is not part of your workspace yet.";

/** What each state says and offers. `name` is the app's name from the shell's record; `next` is the version a pending update carries, when known. */
export function stateCopy(state, name, next) {
  switch (state) {
    case "broken": return { text: `${name} did not start`, buttons: ["reload", "uninstall"] };
    case "paused": return { text: "Workspace paused, apps resume when it does", buttons: ["retry"] };
    case "updated": return { text: next ? `Updated, reload to use version ${next}` : "Updated, reload to use the new version", buttons: ["reload"] };
    case "removed": return { text: `${name} was uninstalled`, buttons: ["close"] };
    case "taken_down": return { text: "This app was taken down and can't be opened.", buttons: ["uninstall"] };
    case "surface_off": return { text: SURFACE_OFF_COPY, buttons: [] };
    default: return { text: "Custom apps are not set up on this deployment", buttons: ["close"] }; // not_set_up
  }
}
const BUTTON_LABEL = { reload: "Reload", retry: "Try again", uninstall: "Uninstall", close: "Close" };

/** The bridge's refusal codes that end a running window's session, and the state each one draws. */
const REFUSAL_STATE = { version_not_approved: "updated", app_not_installed: "removed", workspace_paused: "paused", app_taken_down: "taken_down", surface_off: "surface_off" };
/** The ticket route's closed codes (FA-07b), and the state each one draws. */
const TICKET_STATE = { surface_off: "surface_off", app_not_installed: "removed", app_taken_down: "taken_down", app_not_configured: "not_set_up" };

/** The frame's address, or a throw: the origin must be this install's own (`<installId>.<domain>`), the entry a plain relative path. */
export function appFrameUrl({ installId, bundleSha256, entry, usercontentOrigin }, ticket) {
  if (!UUID.test(installId) || !HASH.test(bundleSha256) || typeof ticket !== "string" || ticket === "") throw new Error("apps host: bad record");
  const parts = typeof entry === "string" && entry.length > 0 && entry.length <= 200 ? entry.split("/") : [];
  if (parts.length === 0 || parts.some((p) => p === "" || p === "." || p === ".." || /[\\\u0000-\u001f]/.test(p))) throw new Error("apps host: bad entry");
  const u = new URL(usercontentOrigin);
  const ok = u.origin === usercontentOrigin && u.hostname.startsWith(`${installId}.`) && (u.protocol === "https:" || (u.protocol === "http:" && u.hostname.endsWith(".localhost")));
  if (!ok) throw new Error("apps host: not this install's origin");
  return `${u.origin}/${bundleSha256}/${parts.map(encodeURIComponent).join("/")}?t=${encodeURIComponent(ticket)}`;
}

/** The shell's own load-ticket request. Returns `{status, body}`; a body that is not JSON is null. */
async function defaultTicket(installId) {
  const res = await fetch("/api/shell/app-ticket", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ install_id: installId }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * `bridge` is a createBridge() result, `record` the install record, `app` `{name, version}`. `actions` = `{uninstall, close}` (the Apps window's own uninstall and
 * the window manager's close). `confirm(message)` is the shell's modal. `refreshRecord()` may return `{record, app}` for a newer approved version.
 */
export function createAppWindowHost({ doc = document, bridge, record, app, actions, confirm = null, getTicket = defaultTicket, refreshRecord = null, engineDeps = {}, handshakeMs = HANDSHAKE_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!actions || typeof actions.uninstall !== "function" || typeof actions.close !== "function") throw new Error("apps host: actions.uninstall and actions.close are required");
  const el = (tag, cls, attrs = {}) => { const e = doc.createElement(tag); if (cls) e.className = cls; Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); return e; };
  const root = el("div", "app-host", { "data-app-host": "" });
  const chrome = el("div", "app-host-chrome", { "data-app-chrome": "" });
  const badge = el("span", "app-host-badge", { "data-app-badge": "" });
  badge.textContent = BADGE_TEXT;
  const nameEl = el("span", "app-host-name");
  const body = el("div", "app-host-body");
  const confirmEl = el("div", "app-host-confirm", { "data-app-confirm-region": "" }); // the engine command card is drawn here: shell chrome, not in the frame
  const engine = createEngineCommand({ doc, mount: confirmEl, mapError, ...engineDeps });
  chrome.append(badge, nameEl);
  root.append(chrome, confirmEl, body); // the frame lives in `body`, below the chrome and never over it
  let rec = record, info = app, handle = null, timer = null, run = 0, current = "loading", pending = null;
  const setName = () => { nameEl.textContent = info.name || "Unknown"; };
  setName();

  function stop() {
    if (timer !== null) { clearTimer(timer); timer = null; }
    if (handle) { handle.detach(); handle = null; }
    engine.cancelOpen(); // a confirmation still open when the window changes state is dropped, and sends nothing
  }
  function show(state) {
    stop();
    run += 1;
    current = state;
    root.setAttribute("data-state", state);
    const draw = () => {
      const copy = stateCopy(state, info.name || "Unknown", pending && pending.app.version);
      const panel = el("div", "app-host-panel", { "data-app-state": state, role: "status" });
      const p = el("p", "app-host-sentence");
      p.textContent = copy.text;
      panel.append(p);
      for (const kind of copy.buttons) {
        const b = el("button", "app-host-button", { type: "button", "data-app-action": kind });
        b.textContent = BUTTON_LABEL[kind];
        b.addEventListener("click", () => { void act(kind); });
        panel.append(b);
      }
      body.replaceChildren(panel);
    };
    draw();
    if (state === "updated" && refreshRecord) {
      const mine = run;
      Promise.resolve().then(refreshRecord).then((next) => { if (mine === run && next) { pending = next; draw(); } }, () => {}); // fx-swallow-ok: the sentence keeps its generic wording
    }
  }
  async function act(kind) {
    if (kind === "reload" || kind === "retry") {
      if (pending) { rec = pending.record; info = pending.app; pending = null; setName(); }
      return load();
    }
    if (kind === "close") return actions.close();
    if (confirm && !(await confirm(`Uninstall ${info.name || "this app"}?`))) return undefined;
    return actions.uninstall();
  }
  async function load() {
    stop();
    const mine = ++run;
    current = "loading";
    root.setAttribute("data-state", "loading");
    let res;
    try { res = await getTicket(rec.installId); } catch { if (mine === run) show("broken"); return; } // fx-swallow-ok: a failed ticket request draws the broken state
    if (mine !== run) return;
    const code = res && res.body && res.body.error && typeof res.body.error.code === "string" ? res.body.error.code : "";
    const ok = res && res.status === 200 && res.body && typeof res.body.ticket === "string" && typeof res.body.bundle_sha256 === "string";
    if (!ok) return show(Object.hasOwn(TICKET_STATE, code) ? TICKET_STATE[code] : res && res.status === 404 ? "removed" : "broken");
    if (res.body.bundle_sha256 !== rec.bundleSha256) return show("updated");
    let src;
    try { src = appFrameUrl(rec, res.body.ticket); } catch { return show("broken"); } // fx-swallow-ok: a record that names no valid address draws the broken state
    const frame = el("iframe", "", { sandbox: "allow-scripts", title: `${info.name || "App"} (third-party app)`, "data-forge-app": "", "data-app-name": info.name || "App" });
    handle = bridge.attach({
      iframe: frame, installId: rec.installId, bundleSha256: rec.bundleSha256,
      engineCommand: (args) => engine.run(rec.installId, args, rec.bundleSha256),
      onHello: () => { if (timer !== null) { clearTimer(timer); timer = null; } },
      onRefusal: (c) => { if (Object.hasOwn(REFUSAL_STATE, c)) show(REFUSAL_STATE[c]); },
    });
    // attach() comes first, and the frame gets its src before it joins the page: a frame inserted without one fires a `load` for its blank page, which
    // the bridge would count as the app's first page and then close the app's channel on the real page's load.
    frame.setAttribute("src", src);
    body.replaceChildren(frame);
    current = "running";
    root.setAttribute("data-state", "running");
    timer = setTimer(() => { timer = null; show("broken"); }, handshakeMs);
  }

  return { el: root, ready: load(), reload: load, state: () => current, destroy() { stop(); run += 1; root.remove(); } };
}
