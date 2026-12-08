// ── Forge apps bridge: the shell side (D#473 FA-05b) ─────────────────────────
// The only `message` listener on the shell window. An installed app runs in a sandboxed iframe; this module gives each iframe one private
// MessageChannel and turns its calls into the server's `POST /api/v1/app-installs/{id}/calls`. The format is in apps-bridge-schema.js.
//
// What the shell decides, and what no app message can change:
//   - Which install a window belongs to, and which bundle hash it loaded, come from the record attach() was given when the shell made the window. No
//     field of any message is read as an install id or a hash (an install id in a hello is ignored; one in a call makes the call malformed).
//   - A message counts only when `event.source` is that window's own iframe and `event.origin` is one this window may have. A sandboxed app's origin
//     is the string "null", so the source is the real anchor; the origin check refuses an un-sandboxed or wrongly hosted page.
//   - One hello is accepted per page load, and it may come before the page's `load` event (the usual case) or after it. The first `load` after attach
//     belongs to the page that is already talking. Any later `load` is a new page: the old port is closed and one new hello is welcome. The shell
//     reloads a window through handle.reload(), which does the same reset first so the new page's early hello is not mistaken for a repeat; an app
//     that navigates itself loses its channel until the shell reloads it. A port an app sends is never used.
//   - The reply to a hello carries a protocol version and the theme, nothing else. The session is never handed to the app: the shell makes the
//     request with its own cookies and relays only the answer, with errors reduced to the closed table.
//   - Each window is capped at 120 calls a minute; the excess is dropped and counted.
//   - Which bridge a window gets is fixed by its type when the shell creates it (D#473 FA-05c). createBridge() makes the live one, which refuses a window
//     without an install id and a hash. createPreviewBridge() makes the fixture one: its transport is bundled fixtures and the shell's own fetch is not
//     reachable from it. Nothing an app says can change which one a window has, so a preview window's forged "live" hello reaches no server.
import { checkCall, ERROR_MESSAGES, isHello, mapError, PROTOCOL_VERSION, WINDOW_CAP_PER_MINUTE } from "./apps-bridge-schema.js";
import { fixtureTransport } from "./apps-bridge-fixtures.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const MINUTE_MS = 60_000;

/** The shell's own request: same-origin, with its cookies. Returns `{status, body}`; a body that is not JSON is null. */
async function fetchTransport({ installId, body }) {
  const res = await fetch(`/api/v1/app-installs/${encodeURIComponent(installId)}/calls`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

function themeOf(win) {
  const t = win.document && win.document.documentElement ? win.document.documentElement.getAttribute("data-theme") : null;
  return typeof t === "string" && t.length > 0 && t.length <= 64 ? t : "default";
}

/**
 * One bridge per shell window. `transport`, `win`, `now` and `Channel` are injectable for tests; the defaults are the browser's own.
 * attach() returns `{ detach, reload, stats }`; stats() counts what was dropped, by reason, so a drop is never invisible.
 */
export function createBridge(opts = {}) {
  return buildBridge(opts, false);
}

/** The bridge for preview windows (no install, no server): every answer comes from the bundled fixtures. There is no `transport` option on purpose. */
export function createPreviewBridge({ transport: _ignored, ...opts } = {}) {
  return buildBridge({ ...opts, transport: fixtureTransport }, true);
}

function buildBridge({ win = window, transport = fetchTransport, now = () => Date.now(), Channel = MessageChannel, getTheme = () => themeOf(win) }, preview) {
  const windows = new Set();
  let listening = false;

  const drop = (rec, reason) => { rec.dropped[reason] = (rec.dropped[reason] || 0) + 1; };

  function closePort(rec) {
    if (rec.port) { rec.port.onmessage = null; rec.port.close(); rec.port = null; }
  }

  async function onCall(rec, port, event) {
    const t = now();
    rec.recent = rec.recent.filter((x) => t - x < MINUTE_MS);
    if (rec.recent.length >= WINDOW_CAP_PER_MINUTE) return drop(rec, "rate");
    rec.recent.push(t);
    const checked = checkCall(event.data);
    if (!checked.ok) {
      drop(rec, checked.reason);
      // A refused backend.fetch is answered, so the app's own await does not hang. Nothing has gone to the server. Without a usable id there is nothing to answer.
      const id = event.data && event.data.id;
      if (checked.reason.startsWith("backend_") && rec.port === port && typeof id === "string" && id.length >= 1 && id.length <= 64) {
        port.postMessage({ v: PROTOCOL_VERSION, id, ok: false, error: mapError(400, null) });
      }
      return;
    }
    const { id, op, args } = checked.call;
    let reply;
    if (op === "engine.command") {
      // A confirm op never goes to the server. The window's own handler (shell chrome, the person's click) answers it; a window without one is refused.
      let out = { ok: false, code: "op_not_allowed" };
      try { if (rec.engineCommand) out = await rec.engineCommand(args); } catch { out = { ok: false, code: "internal" }; } // fx-swallow-ok: the app sees the closed "internal" answer
      const code = out && out.ok === false && Object.hasOwn(ERROR_MESSAGES, out.code) ? out.code : "internal";
      reply = out && out.ok === true ? { v: PROTOCOL_VERSION, id, ok: true, result: out.result } : { v: PROTOCOL_VERSION, id, ok: false, error: { code, message: ERROR_MESSAGES[code] } };
      if (rec.port === port) port.postMessage(reply);
      return;
    }
    try {
      const res = await transport({ installId: rec.installId, body: { op, args, bundle_sha256: rec.bundleSha256 } });
      if (res.status >= 200 && res.status < 300 && res.body && typeof res.body === "object" && "result" in res.body) reply = { v: PROTOCOL_VERSION, id, ok: true, result: res.body.result };
      else {
        const error = mapError(res.status, res.body);
        if (rec.onRefusal) rec.onRefusal(error.code);
        reply = { v: PROTOCOL_VERSION, id, ok: false, error };
      }
    } catch {
      reply = { v: PROTOCOL_VERSION, id, ok: false, error: mapError(0, null) };
    }
    if (rec.port === port) port.postMessage(reply); // a reload in between closed this port: the answer has no one to go to
  }

  function onMessage(event) {
    const rec = [...windows].find((w) => w.iframe.contentWindow !== null && event.source === w.iframe.contentWindow);
    if (!rec) return; // a sibling frame, a child frame, a popup or the shell itself: not a window this bridge owns
    if (!rec.origins.includes(event.origin)) return drop(rec, "origin");
    if (!rec.awaiting) return drop(rec, "extra_hello");
    if (!isHello(event.data)) return drop(rec, "bad_hello");
    rec.awaiting = false;
    if (rec.onHello) rec.onHello(); // the window host's "did it start" clock (FA-07)
    const channel = new Channel();
    rec.port = channel.port1;
    const port = channel.port1;
    port.onmessage = (e) => { void onCall(rec, port, e); };
    // The app's own transferred ports (event.ports) are never read. The target is "*" because a sandboxed frame has an opaque origin.
    event.source.postMessage({ v: PROTOCOL_VERSION, theme: getTheme() }, "*", [channel.port2]);
  }

  /**
   * Binds a window. `installId` and `bundleSha256` come from the shell's own record of the window. `origins` lists the origins a message may carry
   * (default: only the sandboxed frame's "null"). `onRefusal(code)` lets the shell draw its "reload" / "removed" / "paused" states; `onHello()` fires when the page's one hello is accepted. `engineCommand(args)` answers the confirm op `engine.command` (apps-engine-command.js); without it the op is refused.
   */
  function attach({ iframe, installId, bundleSha256, origins = ["null"], onRefusal = null, onHello = null, engineCommand = null }) {
    if (preview) { installId = null; bundleSha256 = null; engineCommand = null; } // a preview window has neither, and never gets one from anywhere
    else {
      if (typeof installId !== "string" || !UUID.test(installId)) throw new Error("apps bridge: a window needs an install id");
      if (typeof bundleSha256 !== "string" || !HASH.test(bundleSha256)) throw new Error("apps bridge: a window needs a bundle hash");
    }
    const rec = { iframe, installId, bundleSha256, origins, onRefusal, onHello, engineCommand, port: null, awaiting: true, loaded: false, recent: [], dropped: {} };
    // Call attach() before the frame is given its src, so the first `load` is the first page's.
    const onLoad = () => {
      if (!rec.loaded) { rec.loaded = true; return; }
      closePort(rec); // a new page: the old channel goes first, then one hello is welcome again
      rec.awaiting = true;
    };
    iframe.addEventListener("load", onLoad);
    windows.add(rec);
    if (!listening) { win.addEventListener("message", onMessage); listening = true; }
    return {
      stats: () => ({ ...rec.dropped }),
      /** Reloads the window: the old channel is closed and a fresh hello is welcome from the new page, even one that arrives before its `load`. */
      reload() {
        closePort(rec);
        rec.awaiting = true;
        rec.loaded = false;
        iframe.src = iframe.src;
      },
      detach() {
        iframe.removeEventListener("load", onLoad);
        closePort(rec);
        windows.delete(rec);
        if (windows.size === 0 && listening) { win.removeEventListener("message", onMessage); listening = false; }
      },
    };
  }

  return { attach };
}
