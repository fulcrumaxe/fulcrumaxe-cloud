// ── Forge apps: where an app window gets its install record (D#473 FA-07b) ───────
// The window host (apps-window-host.js) is built from an injected record. This module reads it from the owner list (GET /api/v1/apps, which carries the
// installed row's install id, entry path and usercontent origin) and hands it to the host. Nothing here comes from the app itself.
import { createBridge } from "./apps-bridge.js";
import { createAppWindowHost } from "./apps-window-host.js";

const NIL = "00000000-0000-4000-8000-000000000000";
const refusal = (status, code) => ({ status, body: { error: { code } } });

/** The shell's own list request: `{status, body}`, a body that is not JSON is null. */
async function fetchList() {
  const res = await fetch("/api/v1/apps", { credentials: "same-origin", headers: { Accept: "application/json" } });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function postUninstall(appId) {
  const res = await fetch(`/api/v1/apps/${encodeURIComponent(appId)}/uninstall`, { method: "POST", credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": "application/json" } });
  if (!res.ok) throw new Error(`uninstall answered ${res.status}`);
}

/** `{record, app}` for the app's installed row, or null: no installed row, or one the server could not fully describe. */
export function recordFromRows(rows, appId) {
  const row = Array.isArray(rows) ? rows.find((r) => r && r.appId === appId && r.installed === true) : undefined;
  if (!row || [row.installId, row.bundleSha256, row.entry].some((v) => typeof v !== "string")) return null;
  // A null origin means apps are not set up on this deployment: the ticket route says so first and the host draws that state, so "" is never used as an address.
  return { record: { installId: row.installId, bundleSha256: row.bundleSha256, entry: row.entry, usercontentOrigin: row.usercontentOrigin ?? "" }, app: { name: row.appName, version: row.version } };
}

/**
 * Fills `container` with the app's window. `appName` is the shell's own record of the name, used when the list cannot say (an app that is no longer installed).
 * `closeWindow()` closes the window. Every dependency is injectable for tests; the defaults are the browser's own.
 */
export async function mountAppWindow({ doc = document, container, appId, appName, closeWindow, fetchRows = fetchList, uninstall = postUninstall, confirm = (m) => window.fulcConfirm(m), bridge = createBridge(), getTicket }) {
  let list = null;
  try { list = await fetchRows(); } catch { list = null; } // fx-swallow-ok: an unreadable list draws the broken state below
  const rowsOf = (l) => (l && l.status === 200 && l.body ? l.body.items : null);
  const found = recordFromRows(rowsOf(list), appId);
  const gone = { record: { installId: NIL, bundleSha256: "0".repeat(64), entry: "none", usercontentOrigin: "" }, app: { name: appName, version: "" } };
  const stub = !found
    ? async () => (list && list.status === 404 && list.body && list.body.error && list.body.error.code === "surface_off" ? refusal(404, "surface_off") : list && list.status === 200 ? refusal(404, "app_not_installed") : Promise.reject(new Error("list")))
    : getTicket;
  const host = createAppWindowHost({
    doc, bridge, record: (found ?? gone).record, app: (found ?? gone).app, confirm, getTicket: stub,
    refreshRecord: async () => recordFromRows(rowsOf(await fetchRows()), appId),
    actions: { uninstall: async () => { await uninstall(appId); closeWindow(); }, close: closeWindow },
  });
  container.replaceChildren(host.el); // dom-insert-ok: host.el is the element createAppWindowHost just built
  return host;
}
