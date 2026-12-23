// The Team app's Console tab: the repo's engine timeline as one swim lane per agent, and the other events beneath. The app's lazily loaded Console module (team-app.js fetches it
// with import() when the tab is first chosen, so it is not a boot file): the model (no DOM, unit-tested) and the drawing. Rules, as in team-model.js:
//  - The cloud sends closed fields, shown as sent. Every string is a text node (h() children), never markup; a name sits in a <bdi>. A figure not sent reads "no figure", never zero.
//  - Reads follow notices, one read of the timeline in 10 s at most (createCoalescer), nothing on a timer; a tab not shown, or a hidden page, reads nothing. The one timer here
//    only redraws the "N min ago" words.
//  - Every panel carries its data age. A gap is a banner with no way to dismiss it.
import { api } from "../_lib/api.js";
import { h } from "../_lib/dom.js";
import { LIVE_EVENT, REPOS_URL, SAFETY_MS, STALE_HEARD_S, UNKNOWN_AFTER_MS, asOfWords, createCoalescer, gapBanner, hm, noticeNames, readEnvelope } from "./team-model.js";

export const FEED_LIMIT = 40;
export const TICK_MS = 60000;
/** A notice that names only these parts changed nothing the timeline shows. */
const TIMELINE_NAMES = ["agents", "lanes", "gates", "asks", "log", "status"];
export const timelineUrl = (repoId) => REPOS_URL + "/" + encodeURIComponent(String(repoId)) + "/timeline?limit=100";

export const CWORDS = {
  lanes: "Agent lanes", events: "Events", loading: "Reading the timeline", failed: "The timeline could not be read.", kept: " The lanes below are the last that were read.",
  noAgents: "No agent has started or stopped in the events read.", noEvents: "No other events in the events read.", noFigure: "no figure", earlier: "started earlier",
  unknown: "unknown", running: "running", stopped: "stopped", withheld: (n) => n + (n === 1 ? " event" : " events") + " on this page could not be shown",
};
const VERDICT = { pass: "passed", fail: "failed", blocked: "blocked", done: "done" };
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v) => (typeof v === "string" ? v : "");
const posInt = (v) => (Number.isInteger(v) && v >= 1 ? v : 0);
const at = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const ageWords = (s) => (s < 3600 ? Math.floor(s / 60) + " min" : Math.floor(s / 3600) + " h");

/** The timeline route's body, or null when it does not have the documented shape (a failed read, never an empty list). */
export function readTimeline(raw) {
  const env = readEnvelope(raw);
  if (!env || !isObj(raw) || !Number.isInteger(raw.withheld_events) || raw.withheld_events < 0) return null;
  const items = env.items.filter((i) => typeof i.session_id === "string" && Number.isInteger(i.seq) && at(i.ts) !== null && typeof i.kind === "string" && isObj(i.detail));
  return { ...env, items, withheld: raw.withheld_events + env.items.length - items.length };
}

const tokenCounts = (u) => (isObj(u) && ["input", "output", "cache_read", "cache_write"].every((k) => Number.isInteger(u[k]) && u[k] >= 0)
  ? { input: u.input, output: u.output, cacheRead: u.cache_read, cacheWrite: u.cache_write } : null);

/**
 * One lane per agent, newest start first. `items` come newest first, as the route sends them. An agent is joined by its spawn id (start, link) and agent id (link, stop)
 * within one session. A stop with no start in the page is a lane that "started earlier". A lane with no stop is running only while the engine is live and the start is
 * under 3 h old; otherwise it is unknown, whatever else was sent.
 */
export function buildLanes(items, nowMs, live) {
  const lanes = [], bySpawn = new Map(), byAgent = new Map();
  const make = (it, d) => { const l = { role: text(d.role), discussion: posInt(d.discussion), pr: 0, start: "", stop: "", verdict: "", model: "", tokens: null, durationS: null, state: "unknown", ts: it.ts }; lanes.push(l); return l; };
  for (const it of items.slice().reverse()) {
    const d = it.detail, sid = it.session_id;
    if (it.kind === "agent_started") {
      const l = make(it, d); l.start = it.ts; l.model = text(d.model);
      if (typeof d.spawn_id === "string") bySpawn.set(sid + ":" + d.spawn_id, l);
    } else if (it.kind === "agent_linked") {
      const l = bySpawn.get(sid + ":" + d.spawn_id);
      if (l && typeof d.agent_id === "string") byAgent.set(sid + ":" + d.agent_id, l);
    } else if (it.kind === "agent_stopped") {
      const key = sid + ":" + d.agent_id;
      const l = byAgent.get(key) || make(it, d);
      byAgent.set(key, l);
      Object.assign(l, { stop: it.ts, verdict: text(d.verdict), pr: posInt(d.pr), tokens: tokenCounts(d.usage), durationS: Number.isInteger(d.duration_s) && d.duration_s >= 0 ? d.duration_s : null, state: "stopped" });
      l.role = l.role || text(d.role); l.discussion = l.discussion || posInt(d.discussion);
      l.model = l.model || text(d.model);
    }
  }
  for (const l of lanes) if (l.state !== "stopped") l.state = live && l.start && nowMs - at(l.start) < UNKNOWN_AFTER_MS ? "running" : "unknown";
  return lanes.sort((a, b) => (at(b.start || b.stop) - at(a.start || a.stop)));
}

/** Where each lane's bar sits in the window the lanes cover, as 0-100 figures (layout only: the words carry the facts). */
export function barSpans(lanes, nowMs) {
  const ts = lanes.flatMap((l) => [l.start, l.stop]).filter(Boolean).map(at);
  if (!ts.length) return [];
  const from = Math.min(...ts), to = Math.max(nowMs, ...ts), span = Math.max(1, to - from);
  return lanes.map((l) => {
    const a = l.start ? at(l.start) : from, b = l.stop ? at(l.stop) : to;
    const left = ((a - from) / span) * 100;
    return { left, width: Math.min(100 - left, Math.max(1.5, ((b - a) / span) * 100)) };
  });
}

const dis = (d) => (posInt(d.discussion) ? " D#" + d.discussion : "");
const pr = (d) => (posInt(d.pr) ? "PR #" + d.pr : "a PR");
/** One sentence per other event kind, from the closed fields only. A kind without a sentence is not drawn (the route's list and this one are written apart on purpose). */
const SENTENCE = {
  spawn_blocked: (d) => "Spawn of " + (text(d.role) || "an agent") + dis(d) + " blocked" + (text(d.reason) ? ": " + d.reason : ""),
  merge_lane: (d) => pr(d) + " in the merge lane: " + (text(d.state) || CWORDS.unknown), merged: (d) => pr(d) + " merged",
  gate_receipt: (d) => pr(d) + " gate " + (text(d.gate) || "result") + ": " + (text(d.result) || CWORDS.unknown),
  ask_raised: (d) => "Needs you: " + (text(d.ask_kind) || "a question") + dis(d), ask_cleared: () => "A question was cleared",
  halt_applied: () => "Halt applied", host_started: (d) => "Engine started" + (text(d.reason) ? ": " + d.reason : ""), host_stopped: (d) => "Engine stopped" + (text(d.reason) ? ": " + d.reason : ""), host_resumed: () => "Resumed on the machine",
  bridge_refused: (d) => "Runner would not start the engine" + (text(d.reason) ? ": " + d.reason : ""), bridge_recovered: () => "Runner uses the engine again",
};
/** The rows with a closed reason a person may ask about: [table group, the code, the gate if any]. The words are in team-why.js, loaded only when "Why?" is chosen. */
const WHY = { spawn_blocked: (d) => ["spawn_blocked", d.reason, ""], host_stopped: (d) => ["host_stopped", d.reason, ""], bridge_refused: (d) => ["bridge_refused", d.reason, ""], gate_receipt: (d) => ["gate", d.result, d.gate] };
export function feedRows(items) {
  return items.filter((i) => Object.hasOwn(SENTENCE, i.kind)).slice(0, FEED_LIMIT).map((i) => {
    const w = Object.hasOwn(WHY, i.kind) ? WHY[i.kind](i.detail) : null; // a missing code is asked about as "no code", and gets the neutral line
    return { id: i.session_id + ":" + i.seq, time: hm(i.ts), text: SENTENCE[i.kind](i.detail), why: w && { group: w[0], code: text(w[1]), gate: text(w[2]) } };
  });
}

const tokenWords = (t) => (t ? "in " + t.input.toLocaleString("en-US") + " · out " + t.output.toLocaleString("en-US") + " · cache read " + t.cacheRead.toLocaleString("en-US") + " · cache write " + t.cacheWrite.toLocaleString("en-US") : CWORDS.noFigure);

/** What the page draws, from the read and the clock. */
export function describeConsole(st, nowMs) {
  const env = st.env;
  if (!env) return { kind: st.failed ? "failed" : "loading", text: st.failed ? CWORDS.failed : CWORDS.loading };
  const live = env.heard_age_s !== null && env.heard_age_s <= STALE_HEARD_S;
  const lanes = buildLanes(env.items, nowMs, live), spans = barSpans(lanes, nowMs);
  const asOf = asOfWords(env, nowMs);
  const gap = [gapBanner([env]), env.withheld ? CWORDS.withheld(env.withheld) : ""].filter(Boolean).join(". ");
  return {
    kind: "ready", failed: st.failed ? CWORDS.failed + CWORDS.kept : "", gap, asOf,
    warn: live ? "" : env.heard_age_s === null ? "last seen: never" : "last seen " + ageWords(env.heard_age_s) + " ago",
    lanes: lanes.map((l, i) => ({
      ...l, span: spans[i], word: CWORDS[l.state], verdictWord: Object.hasOwn(VERDICT, l.verdict) ? VERDICT[l.verdict] : l.verdict,
      when: (l.start ? "started " + hm(l.start) : CWORDS.earlier) + (l.stop ? " · stopped " + hm(l.stop) : "") + (l.durationS !== null ? " · " + Math.floor(l.durationS / 60) + " min" : ""), tokenWords: tokenWords(l.tokens),
    })),
    feed: feedRows(env.items),
  };
}

/**
 * The reads. `show(repoId)` starts listening and reads; `hide()` stops both. The first read of a repo is made at once, a later show of the same repo goes through the gate.
 * `env` carries the shell's own hooks (subscribe, listen, hidden, visibility), the same ones the Team model takes.
 */
export function createConsole({ call = api, signal, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {}, subscribe, listen, hidden = () => false, visibility } = {}) {
  let st = { repoId: "", env: null, failed: false }, offs = [], ticker = null, ver = 0, lastRead = -Infinity, on = false;
  const set = (patch) => { st = { ...st, ...patch }; onChange(); };
  const gate = createCoalescer({ now, setTimer, clearTimer, run: () => { if (on && !hidden()) read(); } });
  async function read() {
    const id = st.repoId, mine = ++ver;
    gate.mark(["timeline"]);
    lastRead = now();
    try {
      const env = readTimeline(await call("GET", timelineUrl(id), undefined, signal));
      if (mine === ver) set(env ? { env, failed: false } : { failed: true });
    } catch (e) {
      if (!(signal && signal.aborted) && !(e && e.name === "AbortError") && mine === ver) set({ failed: true });
    }
  }
  const onChanged = (dto) => {
    const rid = dto && isObj(dto.data) && (typeof dto.data.repo_id === "string" || Number.isInteger(dto.data.repo_id)) ? String(dto.data.repo_id) : "";
    if (!on || hidden() || (rid !== "" && rid !== st.repoId)) return;
    if (noticeNames(dto && dto.data).some((n) => TIMELINE_NAMES.includes(n))) gate.note(["timeline"]);
  };
  const nudged = (why) => { if (on && !hidden()) { if (why === "resync") read(); else if (now() - lastRead >= SAFETY_MS) gate.note(["timeline"]); } };
  const tick = () => { ticker = setTimer(() => { if (on) { if (!hidden()) onChange(); tick(); } }, TICK_MS); };
  function stop() {
    on = false; ver += 1;
    offs.forEach((off) => off()); offs = [];
    gate.cancel();
    if (ticker !== null) { clearTimer(ticker); ticker = null; }
  }
  return {
    get state() { return st; },
    /** The repo the tab is showing; "" when the tab is not shown. */
    show(repoId) {
      if (repoId === "") { if (on) stop(); return; }
      if (on && repoId === st.repoId) return;
      const again = repoId === st.repoId && st.env !== null;
      if (on) stop();
      st = { repoId, env: again ? st.env : null, failed: false };
      on = true;
      offs = [typeof subscribe === "function" ? subscribe(nudged) : () => {}, typeof listen === "function" ? listen(LIVE_EVENT, onChanged) : () => {}, typeof visibility === "function" ? visibility(() => { if (!hidden()) gate.note(["timeline"]); }) : () => {}];
      tick();
      if (again) gate.note(["timeline"]); else if (!hidden()) read();
      onChange();
    },
    stop,
  };
}

const bdi = (v) => h("bdi", null, v);
let whySeq = 0;
const whyOpen = new Set(); // rows whose "Why?" is open: kept across a rebuild of the list
const WHY_FAILED = "The explanation could not be loaded. Reload the page to see it."; // the browser keeps a failed import(), so trying again cannot help
/** A "Why?" link and the region it opens. The table (team-why.js) is fetched by a literal import() on the first click, so it is not counted at boot. A failed fetch says so. */
const whyLink = (key, w) => {
  const id = "tc-why-" + ++whySeq, region = h("p", { class: "tm-muted tm-why", id, hidden: true, "data-testid": "tc-why-text" });
  const btn = h("button", { type: "button", class: "tm-why-btn", "aria-expanded": "false", "aria-controls": id, "data-focus": "why-" + key, "data-testid": "tc-why", onClick: () => run() }, "Why?");
  const run = (want) => import("./team-why.js").then((m) => { if (m.toggleWhy(btn, region, w.group, w.code, { gate: w.gate }, want)) whyOpen.add(key); else whyOpen.delete(key); }).catch(() => { region.replaceChildren(h("span", null, WHY_FAILED)); region.hidden = false; btn.setAttribute("aria-expanded", "true"); });
  if (whyOpen.has(key)) run(true);
  return [" ", btn, region];
};
/** Draws the Console into `host`. Every node is built with h(), so a server string is a text node and never markup. Returns the controller team-app.js calls. */
export function mountConsole(host, deps) {
  const ctl = createConsole({ ...deps, onChange: () => paint() });
  const status = h("p", { class: "tm-muted", role: "status", "data-testid": "tc-status" });
  const gap = h("p", { class: "tm-banner", role: "note", "data-testid": "tc-gap" });
  const failed = h("p", { class: "tm-muted", role: "status", "data-testid": "tc-failed" });
  const panel = (key, title, testid) => {
    const asof = h("span", { class: "tm-asof", "data-testid": testid + "-asof" }), warn = h("span", { class: "tm-warn", "data-testid": testid + "-warn" }), body = h("div", { class: "tm-panel-body" });
    const heading = h("h3", { class: "tm-sub", id: "tc-" + key }, title);
    return { asof, warn, body, el: h("section", { class: "tm-panel", "aria-labelledby": "tc-" + key, "data-testid": testid }, h("div", { class: "tm-panel-head" }, heading, asof, warn), body) };
  };
  const lanes = panel("lanes", CWORDS.lanes, "tc-lanes"), events = panel("events", CWORDS.events, "tc-events");
  // The pinned asks (team-console-asks.js): their own lazy module, fetched when the tab first shows a repo; until then, and while the tab is not shown, nothing of it listens or reads.
  const asksHost = h("div", { "data-testid": "tc-asks-host" });
  let asks = null, asksLoad = null, asksFor = "";
  const showAsks = (id) => {
    asksFor = id;
    if (asks) { asks.show(id); return; }
    if (id === "") return;
    asksLoad = asksLoad || import("./team-console-asks.js").then((m) => { asks = m.mountAsks(asksHost, deps); asks.show(asksFor); }).catch(() => { asksLoad = null; asksHost.replaceChildren(h("p", { class: "tm-muted", role: "status", "data-testid": "tc-asks-unavailable" }, "The open asks could not be loaded. Reload the page to see them.")); });
  };
  // The repository settings check (team-console-preflight.js): its own lazy module, fetched when the tab first shows a repo. It reads nothing until its button is pressed.
  const preHost = h("div", { "data-testid": "tc-pre-host" });
  let pre = null, preLoad = null, preFor = "";
  const showPre = (id) => {
    preFor = id;
    if (pre) { pre.show(id); return; }
    if (id === "") return;
    preLoad = preLoad || import("./team-console-preflight.js").then((m) => { pre = m.mountPreflight(preHost, deps); pre.show(preFor); }).catch(() => { preLoad = null; preHost.replaceChildren(h("p", { class: "tm-muted", role: "status", "data-testid": "tc-pre-unavailable" }, "The settings check could not be loaded. Reload the page to see it.")); });
  };
  // The item an email link names (team-console-item.js): its own lazy module, fetched only when a link asks for it.
  const itemHost = h("div", { "data-testid": "tc-item-host" });
  let itemCtl = null, itemLoad = null, itemRepo = "";
  const clearItem = () => { itemRepo = ""; if (itemCtl) itemCtl.clear(); };
  host.replaceChildren(itemHost, asksHost, preHost, status, gap, failed, h("div", { class: "tm-panels" }, lanes.el, events.el));
  const setText = (el, v) => { if (el.textContent !== v) el.textContent = v; };
  const bar = (l) => { // layout only: the bar's place in the window; the words beside it carry the facts
    const el = h("div", { class: "tc-bar", "data-state": l.state });
    if (l.span) { el.style.left = l.span.left.toFixed(2) + "%"; el.style.width = l.span.width.toFixed(2) + "%"; }
    return el;
  };
  const laneItem = (l) => h("li", { class: "tm-item", "data-testid": "tc-lane", "data-state": l.state },
    h("strong", { class: "tm-role" }, bdi(l.role || CWORDS.unknown)), l.discussion ? " D#" + l.discussion : null, l.pr ? " · PR #" + l.pr : null, " ",
    h("span", { class: "tm-state", "data-testid": "tc-lane-state" }, l.word + (l.verdictWord ? " · " : "")), l.verdictWord ? bdi(l.verdictWord) : null,
    h("div", { class: "tc-track", "aria-hidden": "true" }, bar(l)),
    h("p", { class: "tm-muted", "data-testid": "tc-lane-when" }, l.when), h("p", { class: "tm-muted", "data-testid": "tc-lane-tokens" }, "Tokens: " + l.tokenWords));
  let sig = "";
  function paint() {
    const d = describeConsole(ctl.state, Date.now());
    const note = d.kind === "ready" ? "" : d.text;
    setText(status, note); status.hidden = !note;
    setText(gap, d.kind === "ready" ? d.gap : ""); gap.hidden = !(d.kind === "ready" && d.gap);
    setText(failed, d.kind === "ready" ? d.failed : ""); failed.hidden = !(d.kind === "ready" && d.failed);
    for (const p of [lanes, events]) { setText(p.asof, d.kind === "ready" ? d.asOf : ""); setText(p.warn, d.kind === "ready" ? d.warn : ""); p.el.hidden = d.kind !== "ready"; }
    if (d.kind !== "ready") return;
    const s = JSON.stringify([d.lanes, d.feed]); // the lists are rebuilt only when what they show changes; the clock alone redraws the words above
    if (s === sig) return;
    sig = s;
    lanes.body.replaceChildren(d.lanes.length ? h("ul", { class: "tm-list", role: "list", "data-testid": "tc-lane-list" }, d.lanes.map(laneItem)) : h("p", { class: "tm-muted", "data-testid": "tc-lanes-empty" }, CWORDS.noAgents));
    const held = events.body.contains(document.activeElement) ? document.activeElement.getAttribute("data-focus") : null; // focus stays on the same "Why?" through a rebuild
    events.body.replaceChildren(d.feed.length ? h("ul", { class: "tm-list", role: "list", "data-testid": "tc-feed" }, d.feed.map((r) => h("li", { class: "tm-item", "data-testid": "tc-event" }, h("span", { class: "tm-time" }, r.time), " ", r.text, r.why ? whyLink(r.id, r.why) : null))) : h("p", { class: "tm-muted" }, CWORDS.noEvents));
    if (held) { const again = [...events.body.querySelectorAll("[data-focus]")].find((el) => el.getAttribute("data-focus") === held); if (again) again.focus(); }
  }
  paint();
  return {
    show: (id) => { if (id !== itemRepo) clearItem(); ctl.show(id); showAsks(id); showPre(id); paint(); },
    /** Opens the item a link names, for the repo the Console is showing. */
    open: (repoId, item) => {
      itemRepo = repoId;
      itemLoad = itemLoad || import("./team-console-item.js").then((m) => { itemCtl = m.mountItem(itemHost, { signal: deps.signal, call: deps.call, root: host }); });
      itemLoad.then(() => { if (itemRepo === repoId) itemCtl.show(repoId, item); }).catch(() => { itemLoad = null; itemHost.replaceChildren(h("p", { class: "tm-muted", role: "status", "data-testid": "tc-item-unavailable" }, "The linked item could not be loaded. Reload the page to see it.")); });
    },
    destroy: () => { ctl.stop(); if (asks) asks.destroy(); if (pre) pre.destroy(); if (itemCtl) itemCtl.destroy(); asks = null; asksLoad = null; pre = null; preLoad = null; itemCtl = null; itemLoad = null; host.replaceChildren(); },
  };
}
