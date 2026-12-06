// The Console's linked item: the card an engine email's link names (`item=ask:<uuid>` or `item=command:<uuid>`), opened from team-console.js with import(); not a boot file.
//  - One read per link, no timer. The item is looked up in the signed-in person's own account only (every read is the person's session), so another account's id is simply not found.
//  - An open ask is the pinned card itself: it is found on the page and focused. A settled one, a decision waiting in Needs you, and a command are drawn read-only here.
//  - Not found, or not readable as documented: "This item is not available". Every string is a text node (h()); a label sits in a <bdi>.
import { api } from "../_lib/api.js";
import { h } from "../_lib/dom.js";
import { ASKS_FIRST_URL, decisionWords, engineKindWords } from "../needs-you/needs-you-model.js";
import { REPOS_URL, hm } from "./team-model.js";
import { LINK_WORDS } from "./team-link.js";

export const IWORDS = {
  heading: "Linked item", loading: "Reading the linked item", failed: "The linked item could not be read.", opened: "Opened the linked ask.",
  cleared: (at) => "Settled" + (at ? " at " + at : "") + ".", answeredCloud: " It was answered in the cloud.",
  waiting: "A decision is waiting for you:", openNeedsYou: "Open Needs you", command: "A command to the engine", state: "State: ",
};
const COMMAND_KIND = { start_day: "Start day", pause_loop: "Pause loop", resume_loop: "Resume loop", answer_ask: "Answer to an ask", set_dial: "Dial change", request_spawn: "Spawn request", stop_agent: "Stop agent" };
const COMMAND_STATE = { pending: "waiting for the machine", delivered: "sent to the machine", applied: "applied", refused: "refused", expired: "expired", cancelled: "cancelled", not_confirmed: "not confirmed by the machine" };
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v) => (typeof v === "string" ? v : "");
const enc = encodeURIComponent;
export const itemUrls = {
  asks: (repoId) => REPOS_URL + "/" + enc(repoId) + "/asks?state=all&limit=200",
  commands: (repoId) => REPOS_URL + "/" + enc(repoId) + "/commands",
  decisions: () => ASKS_FIRST_URL,
};

/**
 * What the link names, from the three reads (`call` is api()). Returns { kind: "open" | "settled" | "decision" | "command" | "missing" | "failed", ... }.
 * A 404 or 403 is "missing" (the person cannot see it, which is the same as it not being there); any other failure is "failed", never "missing".
 */
export async function resolveItem(call, repoId, item, signal) {
  const get = async (url) => {
    try {
      return await call("GET", url, undefined, signal);
    } catch (e) {
      if (e && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  };
  try {
    if (item.kind === "command") {
      const res = await get(itemUrls.commands(repoId));
      const c = res && Array.isArray(res.commands) ? res.commands.find((x) => isObj(x) && x.id === item.id) : null;
      return c ? { kind: "command", label: Object.hasOwn(COMMAND_KIND, c.kind) ? COMMAND_KIND[c.kind] : IWORDS.command, state: Object.hasOwn(COMMAND_STATE, c.state) ? COMMAND_STATE[c.state] : "" } : { kind: "missing" };
    }
    const res = await get(itemUrls.asks(repoId));
    const a = res && Array.isArray(res.items) ? res.items.find((x) => isObj(x) && (x.decision_id === item.id || x.ask_id === item.id)) : null;
    if (a) {
      const decision = a.source === "decide" || (a.decision_id !== undefined && a.decision_id !== null);
      const sentence = decision ? decisionWords(a.decision_type, a.pr, a.discussion, a.ask_kind) : engineKindWords(a.ask_kind);
      return typeof a.cleared_at === "string" && a.cleared_at !== ""
        ? { kind: "settled", sentence, at: hm(a.cleared_at), cloud: a.how === "answered_cloud" }
        : { kind: "open", askId: text(a.ask_id), sentence };
    }
    const decisions = await get(itemUrls.decisions());
    const d = decisions && Array.isArray(decisions.data) ? decisions.data.find((x) => isObj(x) && x.id === item.id) : null;
    return d ? { kind: "decision", label: text(d.label) } : { kind: "missing" };
  } catch (e) {
    if (e && e.name === "AbortError") return { kind: "aborted" };
    return { kind: "failed" };
  }
}

/** Waits (at most `ms`) for `find()` to return an element, watching `root` for changes instead of polling. */
function waitFor(root, find, ms, setTimer = setTimeout, clearTimer = clearTimeout) {
  return new Promise((resolve) => {
    const now = find();
    if (now) return resolve(now);
    const done = (v) => { mo.disconnect(); clearTimer(t); resolve(v); };
    const mo = new MutationObserver(() => { const el = find(); if (el) done(el); });
    const t = setTimer(() => done(null), ms);
    mo.observe(root, { childList: true, subtree: true });
  });
}

/** Draws the linked item into `host`. `deps` are the Team app's hooks (signal, call). */
export function mountItem(host, { signal, call = api, root = host.parentElement || host } = {}) {
  let mine = 0;
  const said = h("p", { class: "tc-sr", role: "status", "aria-live": "polite", "data-testid": "tc-item-said" });
  const body = h("div", { "data-testid": "tc-item-body" });
  const heading = h("h3", { class: "tm-sub", id: "tc-item-h", tabindex: "-1", "data-testid": "tc-item-heading" }, IWORDS.heading);
  const section = h("section", { class: "tm-panel tc-item", "aria-labelledby": "tc-item-h", "data-testid": "tc-item" }, heading, said, body);
  section.hidden = true;
  host.replaceChildren(section);
  const para = (testid, ...kids) => h("p", { "data-testid": testid }, ...kids);
  function draw(r) {
    section.hidden = false;
    if (r.kind === "missing") return body.replaceChildren(h("p", { role: "status", "data-testid": "tc-item-missing" }, LINK_WORDS.missing));
    if (r.kind === "failed") return body.replaceChildren(h("p", { class: "tm-error", role: "alert", "data-testid": "tc-item-failed" }, IWORDS.failed));
    if (r.kind === "command") return body.replaceChildren(para("tc-item-command", h("bdi", null, r.label)), ...(r.state ? [para("tc-item-state", IWORDS.state + r.state + ".")] : []));
    if (r.kind === "decision") {
      return body.replaceChildren(para("tc-item-decision", IWORDS.waiting + " ", h("bdi", null, r.label || "")),
        h("button", { type: "button", class: "tm-btn", "data-testid": "tc-item-open-needs-you", onClick: () => { if (window.FULCWM) window.FULCWM.open("needs-you"); } }, IWORDS.openNeedsYou));
    }
    // settled, or an open ask whose pinned card did not appear (its list could not be read): the sentence read-only, with when it was settled (the read does not say who answered, so no name is shown)
    body.replaceChildren(para("tc-item-sentence", h("bdi", null, r.sentence)),
      ...(r.kind === "settled" ? [para("tc-item-settled", LINK_WORDS.settled + " " + IWORDS.cleared(r.at) + (r.cloud ? IWORDS.answeredCloud : ""))] : []));
  }
  async function show(repoId, item) {
    const n = ++mine;
    section.hidden = false;
    body.replaceChildren(h("p", { class: "tm-muted", role: "status" }, IWORDS.loading));
    const r = await resolveItem(call, repoId, item, signal);
    if (n !== mine || r.kind === "aborted") return;
    if (r.kind === "open") {
      // The pinned card is the open ask: find it on the page, bring it into view and focus it. A card that never shows (the asks list failed) falls back to the read-only sentence.
      const id = "engine-" + repoId + "-" + r.askId;
      const card = await waitFor(root, () => [...root.querySelectorAll("[data-testid='tc-ask']")].find((e) => e.getAttribute("data-id") === id) || null, 4000);
      if (n !== mine) return;
      if (card) {
        section.hidden = true;
        card.setAttribute("tabindex", "-1");
        card.setAttribute("data-linked", "true");
        card.focus();
        if (typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "center" });
        said.textContent = IWORDS.opened;
        return;
      }
    }
    draw(r);
    heading.focus();
  }
  return {
    show,
    clear() { mine += 1; section.hidden = true; body.replaceChildren(); said.textContent = ""; },
    destroy() { mine += 1; host.replaceChildren(); },
  };
}
