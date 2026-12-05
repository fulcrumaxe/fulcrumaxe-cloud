// The Console's command bar: a person types a phrase, it becomes a card in plain words, Approve sends the one command through the existing commands route, and the card follows
// that command to applied, refused or not confirmed. The app's lazily loaded command module (team-app.js fetches it with import() when the Console tab is first chosen).
//  - A phrase that is not one of the seven kinds shows help and sends nothing. Cancel sends nothing. A note is never filled from the typed text: an answer carries no note.
//  - Only closed things are sent: ids, enums and numbers the route's own schema checks. Every string is a text node (h() children); a lookup by typed text goes through Object.hasOwn
//    or a loop over the closed lists, never an index into an object.
//  - A card's progress follows notices (createCoalescer), never a timer: the commands are read again when a notice names this repo (or the shell's slow safety nudge fires), and only
//    while a card is waiting. The runner's own report raises no notice of its own, so a card can lag until the next one.
import { api } from "../_lib/api.js";
import { h } from "../_lib/dom.js";
import { LIVE_EVENT, commandsUrl, createCoalescer } from "./team-model.js";
import { DIAL_CLASSES, OP_WORDS, ROLES, commandRow, lockReason, readCommands, sendFailure } from "./team-operate.js";

export const MAX_TEXT = 200;
export const MAX_CARDS = 5;
export const BAR_WORDS = {
  label: "Type a command for the engine", go: "Check", approve: "Approve", cancel: "Cancel", head: "Command bar", noRights: "Only an owner or admin can send commands.", placeholder: "For example: pause the loop",
  sending: "Sending…", waiting: "Sent. Waiting for the machine to report back.", applied: "Applied. The engine did it.", refused: "Refused", expired: "Expired. The machine did not pick it up in time.",
  not_confirmed: "Not confirmed. The machine had it but never reported back, so it may or may not have happened.", cancelled: "Cancelled.", failed: "Not sent. ", unsure: "It may or may not have been sent. Choose Send again to retry; it will not be sent twice.", send: "Send again", dropped: "Cancelled. Nothing was sent.",
  tooLong: "That is too long for a command. Keep it under " + MAX_TEXT + " characters.", level: "A dial level is 1 to 5.", role: "I don't know that role.", discussion: "A Discussion number is 1 or more.",
  noteless: "No note is sent.", helpHead: "I didn't understand that, and nothing was sent. These work:", empty: "Type a command, then choose Check.",
};
export const HELP = [
  "start the day", "pause the loop", "resume the loop", "approve ask 0123456789abcdef (or decline, or defer)", "set merge standard to 3 for today (or: until I change it)",
  "start an executor on D#12", "stop agent <agent id>",
];
/** Kinds the server still takes while the repo is halted (engine-commands.ts). */
export const HALT_OK = ["pause_loop", "answer_ask", "stop_agent"];
export const EXPIRY_MARGIN_MS = 1000, NOT_CONFIRMED_AFTER_MS = 15 * 60 * 1000;
const SETTLED = ["applied", "refused", "expired", "not_confirmed", "cancelled", "failed", "dropped"];
/** A part of a card sentence that is a name or an id, drawn in a <bdi>. The parser stays DOM-free: parts are strings and {bdi} objects. */
const bdi = (v) => ({ bdi: v });

const fail = (reason) => ({ ok: false, reason });
const ok = (kind, args, parts) => ({ ok: true, kind, args, parts });
/** The typed text as one plain line: no control characters, one space between words, no closing full stop. */
export const clean = (text) => String(text == null ? "" : text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");

/** Parses one typed phrase into a command's kind and args, or says why not. Pure; never reads anything but its argument. */
export function parseCommand(text) {
  const t = clean(text);
  if (t === "") return fail("empty");
  if (t.length > MAX_TEXT) return fail("long");
  let m;
  if (/^(?:please )?start(?: the)? day$/i.test(t)) return ok("start_day", {}, ["Start the engine's day."]);
  if (/^pause(?: the)?(?: loop)?$/i.test(t)) return ok("pause_loop", {}, ["Pause the engine's loop."]);
  if (/^resume(?: the)?(?: loop)?$/i.test(t)) return ok("resume_loop", {}, ["Resume the engine's loop."]);
  if ((m = /^(approve|decline|defer)(?: ask)? #?([0-9a-f]{16})$/i.exec(t))) {
    const choice = m[1].toLowerCase(), id = m[2].toLowerCase();
    return ok("answer_ask", { ask_id: id, choice }, [choice[0].toUpperCase() + choice.slice(1) + " the ask ", bdi(id), ". " + BAR_WORDS.noteless]);
  }
  if ((m = /^stop agent ([A-Za-z0-9_-]{1,64})$/i.exec(t))) return ok("stop_agent", { agent_id: m[1] }, ["Stop the agent ", bdi(m[1]), ". Work it has not finished can be lost."]);
  if ((m = /^set ([a-z. -]{2,40}?) (?:to )?(?:level )?(\d{1,3})(?: (for today|until i change it))?$/i.exec(t))) {
    const want = m[1].toLowerCase().replace(/\s+/g, " ");
    const cls = Object.keys(DIAL_CLASSES).find((k) => k === want || k.replace(/[.-]/g, " ") === want || DIAL_CLASSES[k].toLowerCase() === want);
    if (!cls) return fail("unknown");
    const level = Number(m[2]);
    if (!(level >= 1 && level <= 5)) return fail("level");
    const ttl = m[3] && m[3].toLowerCase() === "until i change it" ? "none" : "for_today";
    return ok("set_dial", { dial_class: cls, level, ttl }, ["Set ", bdi(DIAL_CLASSES[cls]), " to level " + level + ", " + (ttl === "none" ? "until I change it" : "for today") + "."]);
  }
  if ((m = /^(?:start|spawn|request)(?: an?| the)? ([a-z_ -]{3,40}?)(?: agent)? (?:for|on) (?:d)?#?(\d{1,12})$/i.exec(t))) {
    const role = m[1].toLowerCase().trim().replace(/\s+/g, "-");
    if (!Object.hasOwn(ROLES, role)) return fail("role");
    const discussion = Number(m[2]);
    if (!(Number.isSafeInteger(discussion) && discussion >= 1 && discussion <= 2147483647)) return fail("discussion");
    return ok("request_spawn", { role, discussion }, ["Ask the engine to start " + (/^[aeiou]/.test(role) ? "an " : "a ") + ROLES[role].toLowerCase() + " agent for D#" + discussion + "."]);
  }
  return fail("unknown");
}
export const failWords = (reason) => (reason === "long" ? BAR_WORDS.tooLong : reason === "level" ? BAR_WORDS.level : reason === "role" ? BAR_WORDS.role : reason === "discussion" ? BAR_WORDS.discussion : "");

/** Why a card of this kind cannot be approved now, or "". A halted repo still takes the three kinds the server takes. */
export function blockedWords(kind, settings, repo) {
  if (!settings || !settings.canEdit) return BAR_WORDS.noRights;
  const why = lockReason(settings, repo);
  return why === OP_WORDS.halted && HALT_OK.includes(kind) ? "" : why;
}

/** The card's progress from the command the list sent for it. */
export function progressOf(c, nowMs) {
  const row = commandRow(c, nowMs, () => "");
  if (row.state === "pending" || row.state === "delivered") return { phase: "waiting", detail: BAR_WORDS.waiting };
  if (row.state === "refused") return { phase: "refused", detail: BAR_WORDS.refused + ". " + row.detail };
  return { phase: row.state, detail: BAR_WORDS[row.state] || row.detail };
}

/** The bar with no DOM. `call` is api() in the page; a test passes a fake with the same shape. */
export function createCommandBar({ call = api, signal, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {}, subscribe, listen, hidden = () => false, uuid = () => crypto.randomUUID() } = {}) {
  let wakes = [];
  let st = { repoId: "", cards: [], help: "", last: "" }, offs = [], on = false, seq = 0, ver = 0;
  const set = (patch) => { st = { ...st, ...patch }; onChange(); };
  const edit = (key, patch) => set({ cards: st.cards.map((c) => (c.key === key ? { ...c, ...patch } : c)) });
  const waiting = () => st.cards.some((c) => c.phase === "waiting");
  const gate = createCoalescer({ now, setTimer, clearTimer, run: () => { if (on && !hidden() && waiting()) read(); } });
  async function read() {
    const id = st.repoId, mine = ++ver;
    gate.mark(["commands"]);
    try {
      const list = readCommands(await call("GET", commandsUrl(id) + "?limit=50", undefined, signal));
      if (!list || mine !== ver) return;
      set({ cards: st.cards.map((c) => { const hit = c.phase === "waiting" && list.find((x) => x.id === c.id); return hit ? { ...c, ...progressOf(hit, now()) } : c; }) });
    } catch { /* the next notice reads again; a card never turns "applied" without the runner's report */ }
  }
  const onChanged = (dto) => {
    const rid = dto && dto.data && (typeof dto.data.repo_id === "string" || Number.isInteger(dto.data.repo_id)) ? String(dto.data.repo_id) : "";
    if (on && !hidden() && waiting() && (rid === "" || rid === st.repoId)) gate.note(["commands"]);
  };
  function stop() { on = false; ver += 1; offs.forEach((off) => off()); offs = []; gate.cancel(); wakes.forEach((w) => clearTimer(w)); wakes = []; }
  /** Two one-shot reads for a sent command: when its life ends and when the machine is given up on (neither is a poll). */
  const wake = (expiresAt) => {
    const exp = Date.parse(expiresAt);
    if (!Number.isFinite(exp)) return;
    for (const at of [exp + EXPIRY_MARGIN_MS, exp + NOT_CONFIRMED_AFTER_MS + EXPIRY_MARGIN_MS]) wakes.push(setTimer(() => { if (on && waiting()) read(); }, Math.max(0, at - now())));
  };
  return {
    get state() { return st; },
    show(repoId) {
      if (repoId === "") { if (on) stop(); return; }
      if (on && repoId === st.repoId) return;
      if (on) stop();
      st = { repoId, cards: [], help: "", last: "" };
      on = true;
      offs = [typeof subscribe === "function" ? subscribe(() => { if (on && !hidden() && waiting()) gate.note(["commands"]); }) : () => {}, typeof listen === "function" ? listen(LIVE_EVENT, onChanged) : () => {}];
      onChange();
    },
    /** Types a phrase: a card (never sent here) or the help. Returns the new card's key, or "". */
    submit(text) {
      const p = parseCommand(text);
      if (!p.ok) { set({ help: p.reason === "empty" ? BAR_WORDS.empty : failWords(p.reason) || "unknown", last: "" }); return ""; }
      const key = "k" + ++seq;
      const cards = [{ key, kind: p.kind, args: p.args, parts: p.parts, phase: "proposed", detail: "", id: "", idem: "" }, ...st.cards];
      while (cards.length > MAX_CARDS) { const i = cards.map((c) => SETTLED.includes(c.phase)).lastIndexOf(true); if (i < 0) break; cards.splice(i, 1); }
      set({ cards, help: "", last: key });
      return key;
    },
    cancel(key) { const c = st.cards.find((x) => x.key === key); if (c && c.phase === "proposed") edit(key, { phase: "dropped", detail: BAR_WORDS.dropped }); },
    /** Sends one card once: the phase changes before the request leaves, so a second press finds it already sending. `why` is the sentence for a locked repo, or "". */
    async approve(key, why) {
      const c = st.cards.find((x) => x.key === key);
      if (!c || (c.phase !== "proposed" && c.phase !== "unsure") || why) return false;
      const idem = c.idem || uuid(); // one key per card, kept until the send settles: a retry after an unknown outcome cannot make a second command
      edit(key, { phase: "sending", detail: BAR_WORDS.sending, idem });
      try {
        const res = await call("POST", commandsUrl(st.repoId), { kind: c.kind, args: c.args }, signal, { idempotencyKey: idem });
        if (!res || typeof res.command_id !== "string") { edit(key, { phase: "unsure", detail: BAR_WORDS.unsure }); return false; }
        edit(key, { phase: "waiting", detail: BAR_WORDS.waiting, id: res.command_id, idem: "" });
        wake(res.expires_at);
        return true;
      } catch (e) {
        if (signal && signal.aborted || e && e.name === "AbortError") return false;
        const final = e && e.status >= 400 && e.status < 500 && !(e.status === 409 && e.code === "idempotency_in_progress");
        edit(key, final ? { phase: "failed", detail: BAR_WORDS.failed + sendFailure(e), idem: "" } : { phase: "unsure", detail: BAR_WORDS.unsure });
        return false;
      }
    },
    stop,
  };
}

/** Draws the bar into `host`. `getState()` is the Team model's state (settings and repos), read at paint and again at Approve. Returns the controller team-app.js calls. */
export function mountCommandBar(host, { getState, ...deps }) {
  const ctl = createCommandBar({ ...deps, onChange: () => paint() });
  const input = h("input", { type: "text", class: "tm-input tcb-input", id: "tcb-input", maxLength: MAX_TEXT, autocomplete: "off", spellcheck: false, placeholder: BAR_WORDS.placeholder, "data-testid": "tcb-input" });
  const go = h("button", { type: "submit", class: "tm-btn tcb-btn", "data-testid": "tcb-go" }, BAR_WORDS.go);
  const form = h("form", { class: "tcb-form", onSubmit: (e) => { e.preventDefault(); const key = ctl.submit(input.value); if (key) { input.value = ""; want = "approve:" + key; } paint(); } },
    h("label", { class: "tcb-label", for: "tcb-input" }, BAR_WORDS.label), h("div", { class: "tcb-row" }, input, go));
  const help = h("div", { class: "tcb-help", role: "status", "data-testid": "tcb-help" });
  const live = h("div", { class: "tcb-live", role: "status", "aria-live": "polite", "data-testid": "tcb-live" }); // one live region for every card: what changed is said here
  const said = new Map();
  const list = h("ul", { class: "tm-list tcb-cards", role: "list", "data-testid": "tcb-cards" });
  const norights = h("p", { class: "tm-muted", "data-testid": "tcb-norights" }, BAR_WORDS.noRights);
  host.replaceChildren(h("section", { class: "tcb", role: "group", "aria-label": BAR_WORDS.head, "data-testid": "tcb" }, form, help, live, list, norights));
  let want = "", sig = "";
  const view = () => {
    const s = getState(), settings = s && s.settings, repo = s && s.repos ? s.repos.find((r) => r.id === ctl.state.repoId) : null;
    return { settings, repo, can: !!(settings && settings.canEdit) };
  };
  const whyNot = (kind) => { const v = view(); return blockedWords(kind, v.settings, v.repo); };
  const card = (c) => {
    const why = c.phase === "proposed" || c.phase === "unsure" ? whyNot(c.kind) : "", id = "tcb-why-" + c.key;
    const approve = h("button", { type: "button", class: "tm-btn tcb-btn", "data-fk": "approve:" + c.key, "data-testid": "tcb-approve", "aria-disabled": why ? "true" : "false", "aria-describedby": why ? id : null,
      onClick: () => { if (approve.getAttribute("aria-disabled") !== "true") want = "state:" + c.key; ctl.approve(c.key, whyNot(c.kind)); } }, c.phase === "unsure" ? BAR_WORDS.send : BAR_WORDS.approve);
    const cancel = h("button", { type: "button", class: "tm-btn tcb-btn", "data-fk": "cancel:" + c.key, "data-testid": "tcb-cancel", onClick: () => { ctl.cancel(c.key); want = "input"; paint(); } }, BAR_WORDS.cancel);
    return h("li", { class: "tm-item tcb-card", "data-testid": "tcb-card", "data-phase": c.phase, "data-kind": c.kind },
      h("p", { class: "tcb-words", "data-testid": "tcb-words" }, c.parts.map((x) => (typeof x === "string" ? x : h("bdi", null, x.bdi)))),
      c.phase === "proposed" || c.phase === "unsure" ? h("div", { class: "tcb-actions" }, approve, c.phase === "proposed" ? cancel : null) : null,
      why ? h("p", { class: "tm-muted", id, "data-testid": "tcb-why" }, why) : null,
      c.detail ? h("p", { class: "tcb-state", tabindex: "-1", "data-fk": "state:" + c.key, "data-testid": "tcb-state" }, c.detail) : null);
  };
  function paint() {
    const { can } = view(), s = ctl.state, active = document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute("data-fk") : null;
    form.hidden = !can; norights.hidden = can; list.hidden = !can || !s.cards.length;
    help.hidden = !can || !s.help;
    if (!can) return;
    const next = JSON.stringify([s.help, s.cards.map((c) => [c.key, c.phase, c.detail, c.phase === "proposed" || c.phase === "unsure" ? whyNot(c.kind) : ""])]);
    const changed = next !== sig;
    sig = next;
    if (changed) {
      help.replaceChildren(...(s.help === "unknown" ? [document.createTextNode(BAR_WORDS.helpHead), h("ul", { role: "list" }, HELP.map((x) => h("li", null, x)))] : s.help ? [document.createTextNode(s.help)] : []));
      list.replaceChildren(...s.cards.map(card));
      for (const c of s.cards) if (c.detail && said.get(c.key) !== c.detail) { said.set(c.key, c.detail); live.textContent = c.detail; }
    }
    const to = want || (changed ? active : null);
    want = "";
    if (to === "input") input.focus();
    else if (to) { const el = list.querySelector('[data-fk="' + to + '"]'); if (el) el.focus(); }
  }
  paint();
  return { show: (id) => { ctl.show(id); paint(); }, destroy: () => { ctl.stop(); host.replaceChildren(); } };
}
