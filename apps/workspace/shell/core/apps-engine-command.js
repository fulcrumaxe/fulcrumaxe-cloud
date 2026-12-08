// ── Forge apps: the engine command confirmation (D#473 FA-06.2) ──────────────
// `engine.command` is a confirm op: the server's relay endpoint never runs it (it answers `op_not_allowed`). The shell handles it: it checks the install's approved
// `engine:commands:send` scope, draws a confirmation in SHELL chrome (outside the app's frame) and, only when the person clicks Send, makes the person's own
// session call to the server's confirm endpoint (POST /api/v1/app-installs/{id}/engine-command). That endpoint is the bridge path: it runs the paused-account, surface,
// version-hash, scope, role and rate checks, writes the app audit row (app, install, op `engine.command`, outcome) and only then issues the command as the person, with the
// install named as the requester. An app message can name a repo and a phrase and nothing else; the words on the card are the shell's: the repo's name comes from the
// server's own repo list and the sentence from the Console command bar's parser, never from the app.
//
// Rules this module keeps:
//   - Scope first: an install without the approved scope gets `scope_not_approved` and nothing is drawn. The scope is read again on every call AND again at the click.
//     A member cannot read the owner list the scopes come from, so a member gets `forbidden_role` (the true reason), not `scope_not_approved`.
//   - An approval sentence (`answer_ask`) is never something an app may request: it is refused with `op_not_allowed` before anything is drawn.
//   - One card at a time per install (across its windows). A call made while a card is open is refused (`rate_limited`).
//   - After a decline the same install gets `declined` at once, with no card, for COOLDOWN_MS.
//   - Send is disabled for ARM_MS after the card is shown, and the delay starts again on a real regain: the tab going from hidden to visible, or the window getting focus
//     back from outside the page (also when the app's frame held focus as the window was left: a hasFocus() poll notices that). Focus coming back from the app's own frame (the person clicked into the app, then on Send) is not a regain. A press on Send while it is
//     still disarmed starts the delay again, so clicking over and over never arms it. A click whose pointerdown (or key press) came before the button was armed is ignored.
//     Cancel is the button nearest the frame in tab order, and takes focus when the card opens.
//   - Only a click on Send sends, once: the click is the only path to `send`. Cancel, or the window going away, sends nothing.
//   - Every string reaches the page through textContent.
export const COMMAND_SCOPE = "engine:commands:send";
export const ARM_MS = 1000;
export const COOLDOWN_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARG_KEYS = ["repo_id", "text"];
/** What an app may ask for. The approval sentences (`answer_ask`) are not among them. */
export const APP_COMMAND_KINDS = Object.freeze(["start_day", "pause_loop", "resume_loop", "set_dial", "request_spawn", "stop_agent"]);

const json = async (res) => ({ status: res.status, body: await res.json().catch(() => null) });
/** The owner list refused the person: they are not an owner or an admin. */
const roleRefusal = () => Object.assign(new Error("forbidden_role"), { code: "forbidden_role" });
const getJson = (url) => fetch(url, { credentials: "same-origin", headers: { Accept: "application/json" } }).then(json);

/** The approved scopes of an install, from the owner list. Anything unreadable is "none". */
async function defaultScopes(installId) {
  const res = await getJson("/api/v1/apps");
  if (res.status === 403) throw roleRefusal(); // /api/v1/apps is for owners and admins; a member is refused by role
  const items = res.status === 200 && res.body && Array.isArray(res.body.items) ? res.body.items : [];
  const row = items.find((r) => r && r.installId === installId && r.installed === true);
  return row && Array.isArray(row.approvedScopes) ? row.approvedScopes : [];
}
async function defaultRepos() {
  const res = await getJson("/api/v1/engine/repos");
  return res.status === 200 && res.body && Array.isArray(res.body.items) ? res.body.items : [];
}
async function defaultParse(text) {
  // Module-relative, never absolute: the built workspace is served under its content-hashed `/s/<hash>/` prefix, where nothing answers at `/apps/...`.
  const mod = await import("../apps/team/team-command-bar.js");
  return mod.parseCommand(text);
}
/**
 * The one server call of this module: the bridge's confirm endpoint, made from shell code with the shell's cookies. `decision` is "check" (before the card is drawn: the
 * per-call checks, no row on success), "send" (the click: checks again, an audit row, then the command as the person) or "decline" (an audit row, nothing sent).
 */
function defaultServerCall({ installId, bundleSha256, decision, repoId, kind, args, key }) {
  return fetch(`/api/v1/app-installs/${encodeURIComponent(installId)}/engine-command`, {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ decision, repo_id: repoId, kind, args, bundle_sha256: bundleSha256, ...(decision === "send" ? { idempotency_key: key } : {}) }),
  }).then(json);
}
/**
 * Calls `cb` on a real regain: the tab going from hidden to visible, or the window getting focus back from outside the page. Focus coming back from a child frame
 * (the app's iframe) fires the same window `focus` event on the very press that clicks Send, so it must not count: when the window blurs because focus moved into an
 * iframe and the page still holds focus a moment later, the next `focus` is that return and is skipped. A blur because the whole window lost focus is not skipped.
 * One case gives no second `blur`: the iframe holds focus and then the whole browser window loses OS focus (only the frame's own window hears it). While the skip is
 * armed, `doc.hasFocus()` is therefore polled every REGAIN_POLL_MS; the moment it reads false the window is away, the skip is dropped, and the person's return is a
 * real regain. The poll runs only while the skip is armed and stops when it clears, on the next `focus` or `blur`, and when the watcher is stopped.
 * Returns the function that stops listening.
 */
export const REGAIN_POLL_MS = 200;
export function defaultWatchRegain(doc, cb, setTimer = setTimeout, clearTimer = clearTimeout, setPoll = setInterval, clearPoll = clearInterval) {
  const win = doc.defaultView;
  let wasHidden = doc.visibilityState === "hidden";
  let fromChild = false;
  let settle = null;
  let poll = null;
  const stopPoll = () => { if (poll !== null) { clearPoll(poll); poll = null; } };
  const clearSkip = () => { fromChild = false; stopPoll(); };
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") { wasHidden = true; return; }
    if (wasHidden) { wasHidden = false; cb(); }
  };
  const onBlur = () => {
    clearSkip();
    if (settle !== null) clearTimer(settle);
    const active = doc.activeElement;
    if (!active || String(active.tagName).toUpperCase() !== "IFRAME") { settle = null; return; }
    // Focus went into a child frame, or the whole window lost it while the frame held it: after the event the page tells the two apart.
    settle = setTimer(() => {
      settle = null;
      fromChild = typeof doc.hasFocus === "function" ? doc.hasFocus() === true : false;
      if (fromChild) poll = setPoll(() => { if (typeof doc.hasFocus !== "function" || doc.hasFocus() !== true) clearSkip(); }, REGAIN_POLL_MS);
    }, 0);
  };
  const onFocus = () => {
    if (settle !== null) { clearTimer(settle); settle = null; }
    if (fromChild) { clearSkip(); return; }
    cb();
  };
  if (typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisibility);
  if (win && typeof win.addEventListener === "function") { win.addEventListener("blur", onBlur); win.addEventListener("focus", onFocus); }
  return () => {
    if (settle !== null) clearTimer(settle);
    stopPoll();
    if (typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisibility);
    if (win && typeof win.removeEventListener === "function") { win.removeEventListener("blur", onBlur); win.removeEventListener("focus", onFocus); }
  };
}

/** What the windows of one page share, per install: the open card and the decline cooldown. */
export const makeSharedState = () => ({ open: new Set(), cooldownUntil: new Map() });
const SHARED = makeSharedState();

/**
 * `mount` is an element the host keeps outside the app's frame. `mapError(status, body)` is the bridge's closed error table. Every other dependency is injectable.
 * `run(installId, args, bundleSha256)` resolves to `{ok:true, result}` or `{ok:false, code}` (the codes of apps-bridge-schema's table).
 */
export function createEngineCommand({
  doc = document, mount, mapError, loadScopes = defaultScopes, loadRepos = defaultRepos, parse = defaultParse, serverCall = defaultServerCall, uuid = () => crypto.randomUUID(),
  now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, watchRegain = (cb) => defaultWatchRegain(doc, cb), state = SHARED,
}) {
  let open = null; // this window's card: { installId, close(result) }
  const fail = (code) => ({ ok: false, code });
  const serverFail = (res) => fail(mapError(res.status, res.body).code);
  /** The server's record of a decline. The person's answer does not wait on it and a failure to record it changes nothing. */
  const recordDecline = (call) => Promise.resolve().then(() => serverCall({ ...call, decision: "decline" })).catch(() => null); // fx-swallow-ok: best effort, the card is already gone

  function draw(repoName, parts) {
    const card = doc.createElement("div");
    card.className = "app-confirm";
    card.setAttribute("data-app-confirm", "");
    card.setAttribute("role", "alertdialog");
    const title = doc.createElement("p");
    title.className = "app-confirm-title";
    title.textContent = "This app wants your engine to run a command";
    const repo = doc.createElement("p");
    repo.setAttribute("data-confirm-repo", "");
    repo.textContent = `Project: ${repoName}`;
    const what = doc.createElement("p");
    what.setAttribute("data-confirm-command", "");
    for (const part of parts) {
      if (typeof part === "string") what.append(doc.createTextNode(part));
      else { const b = doc.createElement("bdi"); b.textContent = String(part.bdi); what.append(b); }
    }
    const buttons = doc.createElement("div");
    buttons.className = "app-confirm-buttons";
    const go = doc.createElement("button");
    go.type = "button";
    go.setAttribute("data-confirm-action", "send");
    const cancel = doc.createElement("button");
    cancel.type = "button";
    cancel.setAttribute("data-confirm-action", "cancel");
    cancel.textContent = "Cancel";
    // DOM order: Send, then Cancel. Cancel is the last stop before the frame, so Shift+Tab out of the app lands on it, never on Send. The CSS shows Cancel first.
    buttons.append(go, cancel);
    card.append(title, repo, what, buttons);
    mount.replaceChildren(card);
    return { card, cancel, go };
  }

  async function run(installId, args, bundleSha256) {
    if (typeof args !== "object" || args === null || Array.isArray(args)) return fail("invalid_request");
    if ((state.cooldownUntil.get(installId) ?? 0) > now()) return fail("declined"); // a recent decline: no card, no reads, no server call
    if (open || state.open.has(installId)) return fail("rate_limited");
    let scopes = [];
    try { scopes = await loadScopes(installId); } catch (e) { return fail(e && e.code === "forbidden_role" ? "forbidden_role" : "internal"); } // fx-swallow-ok: an unreadable scope list is a refusal, never a card
    if (!Array.isArray(scopes) || !scopes.includes(COMMAND_SCOPE)) return fail("scope_not_approved");
    const keys = Object.keys(args);
    if (keys.length !== ARG_KEYS.length || !ARG_KEYS.every((k) => keys.includes(k)) || typeof args.repo_id !== "string" || !UUID.test(args.repo_id) || typeof args.text !== "string") return fail("invalid_request");
    let parsed, repos;
    try { [parsed, repos] = await Promise.all([parse(args.text), loadRepos()]); } catch { return fail("internal"); } // fx-swallow-ok: no words from the server, no card
    if (!parsed || parsed.ok !== true || typeof parsed.kind !== "string" || !Array.isArray(parsed.parts)) return fail("invalid_request");
    if (!APP_COMMAND_KINDS.includes(parsed.kind)) return fail("op_not_allowed"); // an approval sentence is never an app's to ask for
    const repo = repos.find((r) => r && r.repo_id === args.repo_id.toLowerCase());
    if (!repo || typeof repo.full_name !== "string") return fail("not_found");
    const call = { installId, bundleSha256, repoId: repo.repo_id, kind: parsed.kind, args: parsed.args };
    // The server's per-call checks (paused workspace, surface, version hash, scope, role, rate), before a card is drawn. A refusal leaves its own audit row.
    let checked;
    try { checked = await serverCall({ ...call, decision: "check" }); } catch { return fail("internal"); } // fx-swallow-ok: an unreachable server is a refusal, never a card
    if (!checked || checked.status < 200 || checked.status >= 300) return checked ? serverFail(checked) : fail("internal");
    if (open || state.open.has(installId)) return fail("rate_limited"); // another call drew its card while this one was reading
    return new Promise((resolve) => {
      const { card, go, cancel } = draw(repo.full_name, parsed.parts);
      const onSendSpot = (ev) => {
        if (!ev) return false;
        if (ev.target === go) return true;
        if (typeof go.getBoundingClientRect !== "function" || typeof ev.clientX !== "number" || typeof ev.clientY !== "number") return false;
        const r = go.getBoundingClientRect();
        return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      };
      let sent = false, armed = false, armTimer = null, pointerArmed = false, keyArmed = null;
      const off = [];
      const arm = () => { armTimer = null; armed = true; go.disabled = false; go.setAttribute("data-armed", "true"); go.textContent = "Send command"; };
      const disarm = () => {
        armed = false; pointerArmed = false; keyArmed = null;
        go.disabled = true; go.setAttribute("data-armed", "false"); go.textContent = "Send command (wait a moment)";
        if (armTimer !== null) clearTimer(armTimer);
        armTimer = setTimer(arm, ARM_MS);
      };
      const close = (result) => {
        if (armTimer !== null) { clearTimer(armTimer); armTimer = null; }
        off.forEach((f) => f());
        open = null; state.open.delete(installId); mount.replaceChildren();
        resolve(result);
      };
      const decline = () => {
        if (sent) return;
        sent = true;
        state.cooldownUntil.set(installId, now() + COOLDOWN_MS);
        open = null; state.open.delete(installId);
        if (armTimer !== null) { clearTimer(armTimer); armTimer = null; }
        off.forEach((f) => f());
        mount.replaceChildren();
        recordDecline(call).then(() => resolve(fail("declined")));
      };
      open = { installId, decline };
      state.open.add(installId);
      disarm();
      off.push(watchRegain(() => { if (!sent) disarm(); })); // back in view or in focus: the person gets the full delay again
      cancel.addEventListener("click", decline);
      // A press that started before the button was armed never counts, whenever it is released.
      go.addEventListener("pointerdown", () => { pointerArmed = armed; if (!armed && !sent) disarm(); });
      // A disabled button may not get the event itself, so the card also looks at where a press landed: a press on Send's spot while it is disarmed starts the delay again.
      card.addEventListener("pointerdown", (ev) => { if (!armed && !sent && onSendSpot(ev)) disarm(); }, true);
      go.addEventListener("keydown", (ev) => { if (ev && (ev.key === "Enter" || ev.key === " ")) keyArmed = armed; });
      go.addEventListener("click", async (ev) => {
        if (sent || !armed) return;
        if (ev && ev.isTrusted === false) return; // only a real input event from the person
        const byPointer = ev && typeof ev.detail === "number" && ev.detail > 0;
        const started = byPointer ? pointerArmed : keyArmed;
        pointerArmed = false;
        const wasKey = keyArmed;
        keyArmed = null;
        if (byPointer ? started !== true : wasKey === false) return;
        sent = true;
        go.disabled = true;
        try {
          // The scope again, at the click: a revoke or an uninstall in another tab while the card was open means nothing is sent and the card closes.
          let now_ = [];
          try { now_ = await loadScopes(installId); } catch (e) { return close(fail(e && e.code === "forbidden_role" ? "forbidden_role" : "internal")); } // fx-swallow-ok: unreadable scopes at the click, nothing sent
          if (!Array.isArray(now_) || !now_.includes(COMMAND_SCOPE)) return close(fail("scope_not_approved"));
          const res = await serverCall({ ...call, decision: "send", key: uuid() });
          close(res && res.status >= 200 && res.status < 300 ? { ok: true, result: { state: "sent" } } : res ? serverFail(res) : fail("internal"));
        } catch {
          close(fail("internal")); // fx-swallow-ok: the app sees the closed "internal" answer
        }
      });
      try { cancel.focus({ preventScroll: true }); } catch { /* a fake DOM or a hidden page: focus is a courtesy */ } // fx-swallow-ok: nothing depends on it
    });
  }

  /** The window went away or reloaded: a card still open is dropped and nothing is sent. */
  const cancelOpen = () => { if (open) open.decline(); };
  return { run, cancelOpen };
}
