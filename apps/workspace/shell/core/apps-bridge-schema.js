// ── Forge apps bridge: the message format (D#473 FA-05b) ─────────────────────
// The one place that says what an app and the shell may say to each other. FE-01 builds against this file, so a change here is a change to the
// frozen bridge API (test/apps-bridge.test.mjs pins every key set below).
//
//   app -> shell (window.postMessage, once per page load)   hello = { v: 1, type: "hello" }          (other fields are never read)
//   shell -> app (the reply, carrying the one MessageChannel port)   { v: 1, theme }                   (closed set: no account, user or session data)
//   app -> shell (over the port)   call  = { v: 1, id, op, args }                                      (exactly these keys)
//   shell -> app (over the port)   ok    = { v: 1, id, ok: true, result }
//                                  error = { v: 1, id, ok: false, error: { code, message } }          (code and message from the closed table below)

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_CHARS = 256 * 1024;
export const WINDOW_CAP_PER_MINUTE = 120;
const MAX_DEPTH = 32;
// The walk's budget: every value costs one node and real JSON of at most MAX_MESSAGE_CHARS characters has fewer nodes than characters.
const MAX_NODES = MAX_MESSAGE_CHARS;

export const HELLO_TYPE = "hello";
export const REPLY_KEYS = Object.freeze(["v", "theme"]);
export const CALL_KEYS = Object.freeze(["v", "id", "op", "args"]);
export const OK_KEYS = Object.freeze(["v", "id", "ok", "result"]);
export const ERROR_KEYS = Object.freeze(["v", "id", "ok", "error"]);

// The closed op table: the dispatch ops of the server's table (packages/api/src/appBridge/ops.ts).
export const OPS = Object.freeze([
  "runs.list", "runs.get", "work_items.list", "work_items.get", "work_items.timeline", "repos.list", "repos.get",
  "discussions.list", "discussions.get", "discussions.comments", "work_items.setPriority", "runs.cancel", "discussions.postComment",
  "backend.fetch",
  "engine.timeline", "engine.listRepos", "engine.getRepo",
]);

// `backend.fetch` (FA-14b): the call the server relays to the app's backend on the installer's machine. The shell checks its arguments before anything
// leaves the window, with the figures of the relay (packages/api/src/appBridge/relay.ts; test/apps-bridge.test.mjs reads that file and fails on drift).
// A path is never decoded here, so `%2F` stays three characters and means whatever the backend makes of it.
export const BACKEND_FETCH_OP = "backend.fetch";
export const BACKEND_METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export const BACKEND_BODY_MAX_BYTES = 1024 * 1024;
export const BACKEND_PATH_MAX_CHARS = 2048;
// One slash first, then URL characters only (no backslash, NUL, space or authority), then an optional query.
const BACKEND_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;
const STRAY_PERCENT = /%(?![0-9A-Fa-f]{2})/;
const hasDotSegment = (p) => p.split("/").some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg));

/**
 * Checks the arguments of one `backend.fetch`. Returns null when they are in the relay's accepted shape, else the named code of the first rule broken:
 * `backend_args` (keys, types, a body on a GET), `backend_method`, `backend_path`, `backend_body_size`.
 */
export function checkBackendFetchArgs(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "backend_args";
  if (Object.keys(args).some((k) => k !== "method" && k !== "path" && k !== "body")) return "backend_args";
  const { method, path, body } = args;
  if (typeof method !== "string" || !BACKEND_METHODS.includes(method)) return "backend_method";
  if (typeof path !== "string" || path.length > BACKEND_PATH_MAX_CHARS || !BACKEND_PATH.test(path) || STRAY_PERCENT.test(path)) return "backend_path";
  const pathOnly = path.split("?")[0];
  if (pathOnly.includes("//") || hasDotSegment(pathOnly)) return "backend_path";
  if (body !== undefined && (typeof body !== "string" || method === "GET")) return "backend_args";
  if (body !== undefined && new TextEncoder().encode(body).byteLength > BACKEND_BODY_MAX_BYTES) return "backend_body_size";
  return null;
}

// The confirm ops: the server never runs them (it answers `op_not_allowed`). The shell draws its own confirmation and the person's click makes the call (FA-06).
export const CONFIRM_OPS = Object.freeze(["engine.command"]);

// The closed set of errors an app can see, each with a fixed message. Nothing from a response body other than the matched code is relayed.
export const ERROR_MESSAGES = Object.freeze({
  app_not_installed: "This app is no longer installed.",
  app_taken_down: "This app was taken down.",
  version_not_approved: "This app was updated. Reload it to continue.",
  op_not_allowed: "This app may not make that request.",
  scope_not_approved: "This app has not been given that permission.",
  forbidden_role: "Your role does not allow that.",
  workspace_paused: "This workspace is paused.",
  rate_limited: "Too many requests. Try again shortly.",
  audit_unavailable: "The request could not be recorded, so it was not made.",
  surface_off: "This feature is not part of your workspace yet.",
  declined: "The person did not confirm it.",
  invalid_request: "The request was not valid.",
  not_found: "That item was not found.",
  signed_out: "You are signed out.",
  internal: "Something went wrong.",
});

/** Maps a server answer to `{code, message}` from the closed table. A code outside the table falls back on the HTTP status; a body is never relayed. */
export function mapError(status, body) {
  const raw = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error.code : undefined;
  const code = typeof raw === "string" ? raw.split(":")[0] : "";
  const known = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) && code !== "signed_out" ? code : null;
  const chosen = known ?? (status === 401 ? "signed_out" : status === 404 ? "not_found" : status === 429 ? "rate_limited" : status >= 400 && status < 500 ? "invalid_request" : "internal");
  return { code: chosen, message: ERROR_MESSAGES[chosen] };
}

/**
 * True for plain JSON values only: no class instances, ArrayBuffer, Blob, Map, function or non-finite number. One walk, with a WeakSet of the objects
 * already seen: an object met twice is refused, which covers cycles AND shared references (structured clone keeps those, and a tiny object nested N deep
 * with two links to the next level would otherwise cost 2^N steps). Real JSON has neither. A node budget and an array length check bound the rest
 * (a sparse array of length 2**32-1 is refused before a single index is read).
 */
export function isPlainJson(value) {
  const seen = new WeakSet();
  let nodes = 0;
  const walk = (v, depth) => {
    if (++nodes > MAX_NODES) return false;
    if (v === null || typeof v === "string" || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    if (typeof v !== "object" || depth > MAX_DEPTH || seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) {
      if (v.length > MAX_NODES || Object.getPrototypeOf(v) !== Array.prototype) return false;
      for (let i = 0; i < v.length; i++) if (!walk(v[i], depth + 1)) return false;
      return true;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const k of Object.keys(v)) if (k === "__proto__" || !walk(v[k], depth + 1)) return false;
    return true;
  };
  return walk(value, 0);
}

const sameKeys = (obj, keys) => {
  const have = Object.keys(obj);
  return have.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
};

/** The handshake an app sends. Only `v` and `type` are read; anything else in it (an install id, say) is ignored, never trusted. */
export function isHello(data) {
  // The cheap checks first, so a hostile payload is never walked for a message that is not even shaped like a hello.
  return data !== null && typeof data === "object" && !Array.isArray(data) && data.v === PROTOCOL_VERSION && data.type === HELLO_TYPE && isPlainJson(data);
}

/** Checks one app call. Returns `{ok:true, call}` or `{ok:false, reason}`; the reason is for the shell's own counters, never shown to the app. */
export function checkCall(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { ok: false, reason: "shape" };
  if (!sameKeys(data, CALL_KEYS)) return { ok: false, reason: "shape" };
  if (!isPlainJson(data)) return { ok: false, reason: "not_plain" };
  // The op's own arguments next, so a refusal names what was wrong instead of the generic size: the message cap below is the smaller of the two for a body.
  if (data.op === BACKEND_FETCH_OP) {
    const code = checkBackendFetchArgs(data.args);
    if (code !== null) return { ok: false, reason: code };
  }
  let chars = Infinity;
  try { chars = JSON.stringify(data).length; } catch { return { ok: false, reason: "not_plain" }; }
  if (chars > MAX_MESSAGE_CHARS) return { ok: false, reason: "size" };
  if (data.v !== PROTOCOL_VERSION) return { ok: false, reason: "version" };
  if (typeof data.id !== "string" || data.id.length < 1 || data.id.length > 64) return { ok: false, reason: "id" };
  if (typeof data.op !== "string" || !(OPS.includes(data.op) || CONFIRM_OPS.includes(data.op))) return { ok: false, reason: "op" };
  if (data.args === null || typeof data.args !== "object" || Array.isArray(data.args)) return { ok: false, reason: "args" };
  return { ok: true, call: { id: data.id, op: data.op, args: data.args } };
}
