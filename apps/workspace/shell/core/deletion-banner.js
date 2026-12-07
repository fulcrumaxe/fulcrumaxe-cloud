// PH-3.13 H6c-2: the shell-wide banner shown to every member while an account deletion is pending
// ("This account will be deleted on <date>."), on every screen of the desktop, not only in the Account window.
// An owner or admin also gets "Cancel deletion". The date is formatted for the reader, never a raw timestamp, and
// every sentence here is ours: nothing the server wrote is shown. Built with createElement/textContent only.
//
// Loaded lazily (import() from cloud-live.js on the desktop-ready mark), so a signed-out load never fetches it.
// State comes from GET /api/v1/account (`deletion_due_at`, `your_role`) when the desktop is up, when the tab comes
// back into focus, and when the Account window announces `fulc:account-deletion-changed`. It does not subscribe to the
// live client: windows are tested to leave its subscriber count at zero when closed.
import { apiFetch } from "./cloud-live.js";

export const CHANGED_EVENT = "fulc:account-deletion-changed";
const CANCEL_FAILED = "We could not cancel the deletion. Try again.";
const CANCEL_STALE = "The deletion changed while you were cancelling it.";
const NO_RIGHTS = "Only owners and admins can cancel the deletion.";
const SIGN_IN = "For your safety, sign in again, then try again.";

/** "5 January 2027" in the reader's locale; "" for anything that is not a date. */
export function dueWords(iso) {
  const d = new Date(iso);
  return typeof iso !== "string" || Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

export function createDeletionBanner(env = {}) {
  const doc = env.doc || document;
  const win = env.win || window;
  const fetchApi = env.apiFetch || apiFetch;
  let el = null;
  let shown = ""; // "<due>|<role>" of the bar on screen, so a refresh that finds no change leaves it (and its note) alone
  let destroyed = false;
  let gen = 0; // bumped whenever the bar is removed or replaced; a Cancel answer from an older bar is dropped

  function remove() {
    gen++;
    if (el) el.remove();
    el = null;
    shown = "";
  }

  function show(dueAt, role, message) {
    remove();
    const date = dueWords(dueAt);
    if (!date) return;
    shown = dueAt + "|" + role;
    el = doc.createElement("div");
    el.className = "deletion-banner";
    el.setAttribute("role", "status");
    el.setAttribute("data-testid", "deletion-banner");
    const text = doc.createElement("span");
    text.className = "deletion-banner-text";
    text.setAttribute("data-testid", "deletion-banner-text");
    text.textContent = "This account will be deleted on " + date + ".";
    el.appendChild(text);
    if (role === "owner" || role === "admin") {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "deletion-banner-cancel";
      btn.setAttribute("data-testid", "deletion-banner-cancel");
      btn.textContent = "Cancel deletion";
      btn.addEventListener("click", () => cancel(btn, dueAt, role));
      el.appendChild(btn);
    }
    if (message) {
      const note = doc.createElement("span");
      note.className = "deletion-banner-note";
      note.setAttribute("data-testid", "deletion-banner-note");
      note.textContent = message;
      el.appendChild(note);
    }
    doc.body.insertBefore(el, doc.body.firstChild);
  }

  async function json(res) {
    try { return await res.json(); } catch { return null; }
  }

  async function refresh() {
    try {
      const res = await fetchApi("/api/v1/account", { headers: { Accept: "application/json" } });
      if (destroyed) return;
      if (!res.ok) return; // keep what is on screen; the next refresh tries again
      const a = await json(res);
      if (destroyed) return;
      if (a && typeof a.deletion_due_at === "string") {
        if (!el || shown !== a.deletion_due_at + "|" + a.your_role) show(a.deletion_due_at, a.your_role);
      }
      else remove();
    } catch {
      /* offline or aborted: leave the banner as it is */
    }
  }

  async function cancel(btn, dueAt, role) {
    btn.disabled = true;
    const started = gen;
    try {
      const res = await fetchApi("/api/v1/account/delete/cancel", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" } });
      if (destroyed || gen !== started) return; // cleared or replaced meanwhile: a late answer never brings the bar back
      if (res.ok) {
        remove();
        win.dispatchEvent(new win.CustomEvent(CHANGED_EVENT));
        return;
      }
      const body = await json(res);
      if (gen !== started) return;
      const code = body && body.error && body.error.code;
      if (code === "no_deletion_pending" || code === "deletion_changed") {
        show(dueAt, role, CANCEL_STALE);
        refresh();
        return;
      }
      show(dueAt, role, code === "insufficient_role" ? NO_RIGHTS : code === "reauth_required" ? SIGN_IN : CANCEL_FAILED);
    } catch {
      if (!destroyed && gen === started) show(dueAt, role, CANCEL_FAILED);
    }
  }

  const onVisible = () => { if (!doc.hidden) refresh(); };

  function start() {
    win.addEventListener(CHANGED_EVENT, refresh);
    win.addEventListener("focus", refresh);
    doc.addEventListener("visibilitychange", onVisible);
    refresh();
  }

  return {
    start,
    refresh,
    destroy() {
      destroyed = true;
      win.removeEventListener(CHANGED_EVENT, refresh);
      win.removeEventListener("focus", refresh);
      doc.removeEventListener("visibilitychange", onVisible);
      remove();
    },
  };
}

let started = null;
/** Started by cloud-live.js through import() once the desktop is up; a second call is a no-op. Styles live in core/notifications.css. */
export function startDeletionBanner() {
  if (!started) {
    started = createDeletionBanner();
    started.start();
  }
  return started;
}
