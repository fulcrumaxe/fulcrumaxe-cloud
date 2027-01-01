// D#605 FL-9: the Runners app's logic, with no DOM (unit-tested with a fake call()). The page is runners-app.js.
//
// One read, GET /api/runners, gives every runner with the words it is shown by: a state, the controls the caller is offered (and the reason
// for each they are not), the account line, and the data "Register this machine again" starts from. The cloud decides all of it; this file
// only words it. A refusal is shown as a sentence chosen by status and code here, never the server's message. Nothing here puts null or
// undefined on a screen: every text function returns a string.
import { api, createRetryGate, retryWords, waitSeconds } from "../_lib/api.js";

export const RUNNERS_URL = "/api/runners";
export const KEYLESS_WORDS = "This server was made without one of your SSH keys, so it can't be started again. Delete it and create a new one with your key.";
/** The words at the foot of a stopped server that has no key and so can't be started: the one reason, and Delete is its only action. */
export const keylessParked = (s) => s.state === "parked" && !s.keyId && !s.job;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TOKENS_URL = "/api/runners/provisioning-tokens";
export const CODES_URL = "/api/runners/registration-codes";
export const REPOS_URL = "/api/v1/repos";
export const actionUrl = (id, action) => RUNNERS_URL + "/" + encodeURIComponent(id) + "/" + action;
export const tokenUrl = (id) => TOKENS_URL + "/" + encodeURIComponent(id);

export const MODE_WORDS = { subscription: "Claude subscription", api_key: "API key" };
// Each state is a mark and words, so no state is shown by colour alone. The mark is decoration (aria-hidden); the words carry the meaning.
export const STATE_MARKS = { online_idle: "●", busy: "◐", paused: "❚❚", draining: "◔", not_responding: "◌", offline: "○", outdated: "▲", revoked: "✕" };
export const STATE_WORDS = { online_idle: "Online", busy: "Busy", paused: "Paused", draining: "Finishing current work", not_responding: "Not responding", offline: "Offline", outdated: "Needs an update", revoked: "Revoked" };
export const ONLY_ADMINS = "Only owners and admins can add a runner.";
export const TTL_CHOICES = [
  { seconds: 3600, words: "1 hour" },
  { seconds: 21600, words: "6 hours" },
  { seconds: 86400, words: "24 hours" },
];
const LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/;
const text = (v) => (typeof v === "string" ? v.trim() : "");
const cancelled = (e) => e && e.name === "AbortError";
const statusOf = (e) => (e && typeof e.status === "number" ? e.status : 0);
// D#6 RUNNER-PING: while a "Check runner now" waits for its answer, the read is repeated this often (the cloud decides within 60 s).
export const CHECK_POLL_MS = 5000;
// D#6 RUNNER-PING: shown on a runner whose check was sent but whose answer could not be read; the re-reads have stopped and the button works again.
export const CHECK_READ_FAILED = "Couldn't check the runner. Try again.";
const CHECK_STATUSES = ["checking", "answered", "no_reply"];

/** One runner of the read, or null when it is not usable. Every text field is a string. */
export function readRunner(r) {
  if (!r || typeof r.id !== "string" || !r.registered_by || typeof r.registered_by.id !== "string" || typeof r.state !== "string") return null;
  const person = text(r.registered_by.name) || "A team member";
  const cap = r.capacity && typeof r.capacity === "object" ? r.capacity : null;
  const prov = r.provisioning && typeof r.provisioning === "object" ? r.provisioning : null;
  return {
    id: r.id,
    name: text(r.name) || "Unnamed runner (" + person + ")",
    hasName: r.has_name === true,
    person,
    state: r.state,
    note: text(r.state_note),
    check: r.check && CHECK_STATUSES.includes(r.check.status) ? r.check.status : "",
    revokedReason: r.revoked_reason === "registrant_left" ? "registrant_left" : "",
    mode: r.credential_mode,
    version: text(r.binary_version),
    lastSeen: typeof r.last_seen_at === "string" ? r.last_seen_at : "",
    loadLabel: text(r.load_label),
    capacity: cap ? { light: cap.light, heavy: cap.heavy, total: cap.total_limit, limitedBy: typeof cap.limited_by === "string" ? cap.limited_by : "" } : null,
    runs: (Array.isArray(r.current_runs) ? r.current_runs : []).filter((x) => x && typeof x.id === "string").map((x) => ({ id: x.id, label: text(x.label) || "A run" })),
    repos: (Array.isArray(r.repos) ? r.repos : []).map((x) => text(x && x.name)).filter(Boolean),
    labels: (Array.isArray(r.labels) ? r.labels : []).map(text).filter(Boolean),
    facts: r.facts && typeof r.facts === "object" ? { os: text(r.facts.os), arch: text(r.facts.arch), engine: text(r.facts.engine), platform: text(r.facts.platform), support: text(r.facts.support), preflight: readPreflight(r.facts.preflight) } : null,
    sandboxes: readSandboxes(r.sandboxes),
    paused: r.paused === true,
    draining: r.draining === true,
    controls: r.controls && typeof r.controls === "object" ? r.controls : null,
    prov: prov ? { by: text(prov.minted_by && prov.minted_by.name) || "A team member", ip: text(prov.first_ip) } : null,
    again: r.register_again && typeof r.register_again === "object" ? { name: text(r.register_again.name), labels: Array.isArray(r.register_again.labels) ? r.register_again.labels.map(text).filter(Boolean) : [], repoIds: Array.isArray(r.register_again.repo_ids) ? r.register_again.repo_ids.filter((x) => typeof x === "string") : [] } : null,
  };
}

/** The whole read, or null unless it has the runners list, the viewer's role and the account line. */
export function readFleet(body) {
  if (!body || !Array.isArray(body.runners) || !body.viewer || !body.account || typeof body.account.capacity !== "number") return null;
  const a = body.account;
  return {
    runners: body.runners.map(readRunner).filter(Boolean),
    role: body.viewer.role,
    isAdmin: body.viewer.role === "owner" || body.viewer.role === "admin",
    account: { limit: typeof a.limit === "number" ? a.limit : null, capacity: a.capacity, running: typeof a.running === "number" ? a.running : 0, count: a.runner_count, most: typeof a.runner_limit === "number" ? a.runner_limit : null },
  };
}

/** "Capacity 16 of account limit 16 · 3 running". The capacity is already held to the limit by the cloud, so it never reads above it. */
export function accountText(a) {
  const running = a.running + " running";
  // The cloud already holds the capacity to the limit; this holds it again, so no stale or odd reply can show more than the limit.
  return a.limit === null ? "Capacity " + a.capacity + " · " + running + " · account limit unavailable" : "Capacity " + Math.min(a.capacity, a.limit) + " of account limit " + a.limit + " · " + running;
}

/** The sentence under the account line when the plan's runner count is reached, or "". */
export function runnerLimitText(a) {
  if (a.most === null || a.count < a.most) return "";
  return a.count > a.most ? "Over your plan's runner limit: remove one to add another" : "You have all " + a.most + " runners your plan allows: remove one to add another";
}

/** The state as { mark, words }: "Paused · Resumes within 5 min", "Finishing current work", "Revoked: registrant left". */
export function stateParts(r) {
  const mark = STATE_MARKS[r.state] || "";
  // D#6 RUNNER-PING: a check in flight reads "Checking…" until the cloud has the answer ("Online · just now" or "Not responding — no reply in 60 s").
  // A runner that already reads Not responding says Checking… too while a new check waits, then gives its answer again, so the press visibly did something.
  if (r.check === "checking" && (r.state === "online_idle" || r.state === "busy" || r.state === "offline" || r.state === "not_responding")) return { mark, words: "Checking…" };
  if (r.state === "not_responding") return { mark, words: ["Not responding", r.note].filter(Boolean).join(" — ") };
  // A wake-capable runner past the 2-minute window but inside its 35-minute slot reads "Online · Last heard 7 min ago" (the note comes from the cloud).
  if (r.state === "busy") return { mark, words: [r.loadLabel || "Busy", r.note].filter(Boolean).join(" · ") };
  if (r.state === "online_idle") return { mark, words: ["Online", r.note].filter(Boolean).join(" · ") };
  if (r.state === "paused") return { mark, words: ["Paused", r.note].filter(Boolean).join(" · ") };
  if (r.state === "revoked") return { mark, words: r.note || "Revoked" };
  return { mark, words: STATE_WORDS[r.state] || "Unknown" };
}

export const versionText = (r) => [r.version || "Version unknown", r.state === "outdated" ? "Update needed" : ""].filter(Boolean).join(" · ");
// How often the open Runners page reads the fleet again on its own, so "Last check-in" and the capacity are what the cloud has now, not what it had when the page opened.
export const FLEET_REFRESH_MS = 30_000;
// The cause a runner gives for holding work back (its `limited_by`), in words; a cause this build does not know says nothing rather than show a code.
export const LIMITED_WORDS = {
  memory: "memory is short",
  cpu: "the CPU is busy",
  disk: "disk space is low",
  paused: "claiming is paused",
  usage_limit: "the Claude usage limit is reached",
  ceiling: "it is at its job limit",
};
/** "Held back: memory is short", or "" when the runner gave no cause (or one this build does not know). */
export function heldBackText(r) {
  if (r.state === "revoked" || r.capacity === null || !Object.hasOwn(LIMITED_WORDS, r.capacity.limitedBy)) return "";
  return LIMITED_WORDS[r.capacity.limitedBy];
}
/** "just now", "5 min ago", "3 h ago", "2 days ago" for an ISO time against `nowMs`; "" when it is not a time. A time a little ahead of the clock reads "just now". */
export function agoText(iso, nowMs) {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const secs = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (secs < 90) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return mins + " min ago";
  const hours = Math.floor(mins / 60);
  if (hours < 48) return hours + " h ago";
  return Math.floor(hours / 24) + " days ago";
}
export const capacityText = (r) =>
  r.state === "revoked" ? "None" : r.capacity === null ? "Capacity unknown" : "Light " + r.capacity.light.in_use + " of " + r.capacity.light.limit + " · Heavy " + r.capacity.heavy.in_use + " of " + r.capacity.heavy.limit;
// D#845 ON-21b: the preflight codes the machine reported, each with the cloud's one fixed line. null: the machine has not said (an old runner, or none yet); []: every check passed. Anything that is not a
// { code, fix } pair of short strings is dropped, so nothing else can reach the screen.
const readPreflight = (list) => (Array.isArray(list) ? list.filter((x) => x && typeof x.code === "string" && typeof x.fix === "string" && x.fix !== "" && x.fix.length <= 400).slice(0, 40).map((x) => ({ code: x.code, fix: x.fix })) : null);
export const NO_PREFLIGHT = "Not reported yet";
export const PREFLIGHT_OK = "All checks passed";
/** The Machines row's preflight lines: the distinct fixed lines of the reported codes, or null while the machine has not said (the row then says NO_PREFLIGHT), or [] when every check passed. */
export const preflightLines = (r) => (r.facts === null || r.facts.preflight === null ? null : [...new Set(r.facts.preflight.map((p) => p.fix))]);
/** The words for the sandbox engine a machine reports (never the raw code). An engine this build does not know shows no word rather than its code. */
export const ENGINE_WORDS = { os_sandbox: "OS sandbox", microvm: "microVM" };
export const factsText = (r) => (r.facts === null ? "Not reported yet" : [r.facts.platform || r.facts.os, r.facts.arch, ENGINE_WORDS[r.facts.engine], r.facts.support].filter(Boolean).join(" · ") || "Not reported yet");
export const provText = (r) => (r.prov === null ? "" : "Made from a token by " + r.prov.by + (r.prov.ip ? " · first seen at " + r.prov.ip : ""));

/** Which controls a row shows, in order: [{ action, label }]. A removed runner has none (the register-again button is separate). */
export function controlList(r) {
  if (r.controls === null) return [];
  const held = r.paused || r.draining;
  return [
    ...(held ? [{ action: "resume", label: "Resume" }] : [{ action: "pause", label: "Pause" }, { action: "drain", label: "Finish current work" }]),
    { action: "rename", label: "Rename" },
    { action: "check", label: "Check runner now" },
    { action: "remove", label: "Remove" },
  ].map((c) => ({ ...c, allowed: r.controls[c.action] ? r.controls[c.action].allowed === true : false, reason: r.controls[c.action] && typeof r.controls[c.action].reason === "string" ? r.controls[c.action].reason : "" }));
}

export const ACTION_SENTENCES = {
  403: "You can't do that to this runner.",
  404: "That runner isn't there any more.",
  409: "That runner was already removed.",
  503: "The check couldn't be sent. Try again in a moment.",
  400: "That name isn't allowed. Use 1 to 64 printable characters.",
  other: "That change couldn't be saved. Try again.",
};
const sentence = (table, e) => table[statusOf(e)] || table.other;

/**
 * The fleet: one read, and the actions on a runner. A runner with an action in flight ignores every other click on it, so a double click is one request.
 * `act` resolves to "" on success (the read is repeated, so the row shows what is now true) or the sentence to show.
 */
/**
 * The machines-only deployment has no runner routes. The Servers tab still needs to know whether the caller is an owner or admin, so this stands in
 * for the fleet read and takes that from the session: no runners, and the role.
 */
export async function sessionFleet(_method, _url, _body, signal) {
  const me = await api("GET", "/api/cloud/auth/me", undefined, signal);
  return { runners: [], viewer: { role: me && me.is_admin === true ? "admin" : "member" }, account: { capacity: 0, running: 0, runner_count: 0, limit: null } };
}

export function createFleet({ call = api, signal, onChange = () => {}, schedule = (fn, ms) => setTimeout(fn, ms) } = {}) {
  let st = { status: "loading", fleet: null };
  const pending = new Set();
  let gen = 0;
  let polling = false;
  // Runners whose check was waiting when a read failed: the re-reads stop and the row says so until the next press or the next good read.
  const readFailedFor = new Set();
  // One timer at a time, and only while some runner's check or sandbox command is still waiting: an idle page never polls.
  function pollWhileChecking() {
    if (polling || (signal && signal.aborted) || !st.fleet || !st.fleet.runners.some((r) => r.check === "checking" || sandboxCommandWaiting(r))) return;
    polling = true;
    schedule(() => {
      polling = false;
      if (!(signal && signal.aborted)) load();
    }, CHECK_POLL_MS);
  }
  async function load() {
    const mine = ++gen;
    try {
      const fleet = readFleet(await call("GET", RUNNERS_URL, undefined, signal));
      if (mine !== gen) return;
      st = fleet ? { status: "ready", fleet } : { status: st.fleet ? "ready" : "error", fleet: st.fleet };
      if (fleet) readFailedFor.clear();
      else stopWaitingChecks();
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (st.status !== "ready") st = { status: "error", fleet: null };
      stopWaitingChecks();
    }
    onChange();
    pollWhileChecking();
  }
  // A failed read must not leave "Checking…" on the row for good, nor read again every 5 s: the waiting checks are dropped from the last good read.
  function stopWaitingChecks() {
    if (!st.fleet) return;
    const runners = st.fleet.runners.map((r) => {
      if (r.check !== "checking") return r;
      readFailedFor.add(r.id);
      return { ...r, check: "" };
    });
    st = { ...st, fleet: { ...st.fleet, runners } };
  }
  async function act(id, action, body) {
    if (pending.has(id)) return "";
    readFailedFor.delete(id);
    pending.add(id);
    onChange();
    let result = "";
    try {
      await call("POST", actionUrl(id, action), body === undefined ? {} : body, signal);
    } catch (e) {
      if (cancelled(e)) {
        pending.delete(id);
        return "";
      }
      result = action === SANDBOX_ACTION ? sandboxSentence(e) : sentence(ACTION_SENTENCES, e);
    }
    pending.delete(id);
    await load();
    return result;
  }
  return { load, act, isPending: (id) => pending.has(id), readFailed: (id) => readFailedFor.has(id), get state() { return st; } };
}

// ── Sandboxes (D#587 B-7b-ii) ───────────────────────────────────────────
// What a runner reports about its sandboxes is its own claim, shown as such: every list says how old it is and reads "out of date" once the runner no longer
// reports. The buttons send a typed command (stop, delete or reap); the answer comes back through the same read, one state per command.

export const SANDBOX_ACTION = "sandbox-commands";
export const SANDBOX_STATE_WORDS = { creating: "Starting", running: "Running", stopped: "Stopped", snapshotted: "Saved as a snapshot", error: "Error" };
export const SANDBOX_STATUS_WORDS = {
  never: "This runner hasn't reported any sandboxes.",
  current: "",
  stale_older: "Out of date: this runner no longer reports sandboxes (it is on an older version).",
  stale_engine: "Out of date: this runner has gone back to the standard sandbox and no longer reports these.",
  removed: "Runner removed. These were its last reported sandboxes.",
};
export const SANDBOX_COMMAND_STATE_WORDS = {
  pending: "Waiting for the runner",
  delivered: "Sent, waiting for the runner's answer",
  applied: "Done",
  refused: "Refused",
  expired: "Expired before the runner took it",
  unanswered: "Unanswered: the runner never replied",
  cancelled: "Cancelled",
};
export const SANDBOX_REFUSAL_WORDS = { name_unknown: "the runner has no such sandbox", in_use: "it is in use", unsupported: "this runner can't do that yet", failed: "it failed on the runner" };
export const SANDBOX_NOT_ADMIN = "Only owners and admins can change a runner's sandboxes.";
const SANDBOX_SENTENCES = {
  400: "That sandbox request isn't valid.",
  403: SANDBOX_NOT_ADMIN,
  404: "That runner isn't there any more.",
  429: "Too many sandbox requests are waiting for this runner. Try again once they finish.",
  other: "That request couldn't be sent. Try again.",
};
const SANDBOX_CONFLICTS = { runner_revoked: "That runner was removed.", not_supported: "This runner doesn't take sandbox commands." };
export const sandboxSentence = (e) => (statusOf(e) === 409 ? (e && Object.hasOwn(SANDBOX_CONFLICTS, e.code) ? SANDBOX_CONFLICTS[e.code] : SANDBOX_SENTENCES.other) : sentence(SANDBOX_SENTENCES, e));

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const when = (v) => (typeof v === "string" ? v : "");

/** The sandbox part of one runner of the read, or null when the cloud sent none. */
export function readSandboxes(s) {
  if (!s || typeof s !== "object" || !Object.hasOwn(SANDBOX_STATUS_WORDS, s.status)) return null;
  const lim = s.limits && typeof s.limits === "object" ? s.limits : {};
  return {
    status: s.status,
    seenAt: when(s.seen_at),
    canCommand: s.can_command === true,
    limits: { vms: num(lim.vms), vcpus: num(lim.vcpus), memoryMb: num(lim.memory_mb) },
    boxes: (Array.isArray(s.sandboxes) ? s.sandboxes : []).filter((b) => b && typeof b.name === "string").map((b) => ({ name: b.name, state: text(b.state), created: when(b.created_at), lastUsed: when(b.last_used_at), diskBytes: num(b.disk_bytes) || 0, snapshots: num(b.snapshot_count) || 0, snapshotAgeS: num(b.snapshot_newest_secs) })),
    commands: (Array.isArray(s.commands) ? s.commands : []).filter((c) => c && typeof c.id === "string" && Object.hasOwn(SANDBOX_COMMAND_STATE_WORDS, c.state)).map((c) => ({ id: c.id, kind: text(c.kind), name: text(c.name), state: c.state, refusal: text(c.refusal), issued: when(c.issued_at) })),
  };
}

/** True while a command of this runner waits for the runner or its answer: the page reads again on its own until none does. */
export const sandboxCommandWaiting = (r) => r.sandboxes !== null && r.sandboxes.commands.some((c) => c.state === "pending" || c.state === "delivered");

export function bytesText(n) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return (i === 0 || v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + " " + units[i];
}
const mbText = (mb) => (mb >= 1024 ? Math.round((mb / 1024) * 10) / 10 + " GB" : mb + " MB");
/** "5 min", "3 h", "2 days" for a number of seconds. */
export function spanText(secs) {
  if (secs < 90) return secs + " s";
  const mins = Math.floor(secs / 60);
  if (mins < 90) return mins + " min";
  const hours = Math.floor(mins / 60);
  return hours < 48 ? hours + " h" : Math.floor(hours / 24) + " days";
}

/** The line above the list: how old it is, and the reason when it is out of date. */
export function sandboxStatusText(s, nowMs) {
  const age = s.seenAt ? "Reported " + agoText(s.seenAt, nowMs) : "";
  return [age, SANDBOX_STATUS_WORDS[s.status]].filter(Boolean).join(" · ");
}

/** The quota lines: sandboxes running against the VM limit, the other limits as the runner gave them, and the disk the listed sandboxes hold. */
export function sandboxQuotaLines(s) {
  const live = s.boxes.filter((b) => b.state === "running" || b.state === "creating").length;
  return [
    s.limits.vms === null ? "Running: " + live + " (limit not reported)" : "Running: " + live + " of " + s.limits.vms + " allowed",
    "Disk in use: " + bytesText(s.boxes.reduce((n, b) => n + b.diskBytes, 0)),
    "vCPU limit: " + (s.limits.vcpus === null ? "not reported" : s.limits.vcpus) + " · Memory limit: " + (s.limits.memoryMb === null ? "not reported" : mbText(s.limits.memoryMb)),
  ];
}

/** One sandbox as { name, state, ages, disk }; a missing field reads "not reported", never blank. */
export function sandboxLine(b, nowMs) {
  const created = b.created ? "Created " + agoText(b.created, nowMs) : "Created: not reported";
  const used = b.lastUsed ? "Last used " + agoText(b.lastUsed, nowMs) : "Never used";
  const snaps = b.snapshots === 0 ? "No snapshots" : b.snapshots + (b.snapshots === 1 ? " snapshot" : " snapshots") + (b.snapshotAgeS === null ? "" : ", newest " + spanText(b.snapshotAgeS) + " old");
  return { name: b.name, state: SANDBOX_STATE_WORDS[b.state] || "Unknown", ages: [created, used].join(" · "), disk: bytesText(b.diskBytes) + " · " + snaps };
}

/** The buttons a sandbox row shows, and the Reap button: [{ action, label, allowed, reason }]. The cloud checks all of it again when the request arrives. */
export function sandboxControls(s, isAdmin, box) {
  const why = !isAdmin ? SANDBOX_NOT_ADMIN : !s.canCommand ? SANDBOX_STATUS_WORDS[s.status] || "This runner doesn't take sandbox commands." : "";
  if (box === undefined) {
    const none = !s.boxes.some((b) => b.state === "stopped" || b.state === "snapshotted");
    return { action: "reap_sandboxes", label: "Reap stopped sandboxes", allowed: why === "" && !none, reason: why || (none ? "No sandbox is stopped." : "") };
  }
  const live = box.state === "running" || box.state === "creating";
  return [
    { action: "stop_sandbox", label: "Stop", allowed: why === "" && live, reason: why || (live ? "" : "Not running.") },
    { action: "delete_sandbox", label: "Delete", allowed: why === "", reason: why },
  ];
}

/** One command as a sentence: "Delete sandbox web-1: Refused (it is in use)". */
export function sandboxCommandText(c) {
  const what = c.kind === "reap_sandboxes" ? "Reap stopped sandboxes" : (c.kind === "stop_sandbox" ? "Stop" : "Delete") + " sandbox " + c.name;
  const refused = c.state === "refused" && c.refusal ? " (" + (SANDBOX_REFUSAL_WORDS[c.refusal] || "no reason given") + ")" : "";
  return what + ": " + SANDBOX_COMMAND_STATE_WORDS[c.state] + refused;
}

/** The confirmation a delete or a reap asks for, in words. */
export const sandboxConfirm = (action, name) =>
  action === "delete_sandbox"
    ? { title: "Delete " + name + "?", body: "The sandbox and its snapshots are removed from the runner's machine. This can't be undone.", button: "Delete sandbox" }
    : { title: "Reap stopped sandboxes?", body: "Every stopped sandbox on this runner, with its snapshots, is removed from the machine. This can't be undone.", button: "Reap sandboxes" };

// ── Add a runner ────────────────────────────────────────────────────────

export const ADD_SENTENCES = {
  403: ONLY_ADMINS,
  409: "You already have {limit} unused tokens. Revoke one first.",
  400: "One of those repos isn't in this account any more. Reload and pick again.",
  other: "That couldn't be made. Try again.",
};
/** A refused repo, by the server's code (409): a runner is never bound to a repo that isn't private. */
export const ADD_REPO_SENTENCES = {
  public_repo: "One of those repos is public. A public repository can't run on a runner, so pick only private ones.",
  repo_visibility_unknown: "A repo's visibility couldn't be read. Try again in a moment.",
};
const addSentence = (e) => (statusOf(e) === 409 && e && Object.hasOwn(ADD_REPO_SENTENCES, e.code) ? ADD_REPO_SENTENCES[e.code] : sentence(ADD_SENTENCES, e));

/** Labels typed as "gpu, macos" to a list, or null when one is not a valid label (1 to 32 of a-z, 0-9 and -, up to 16). */
export function parseLabels(input) {
  const parts = String(input || "").split(/[\s,]+/).filter(Boolean);
  return parts.length <= 16 && parts.every((p) => LABEL.test(p)) ? [...new Set(parts)] : null;
}

/** The copy-ready commands for a made secret. The secret is read from standard input, so it is not an argument of fx-runner and never in the process list. */
export function commandsFor({ secret, origin, mode, name }) {
  const base = "fx-runner register --code-stdin --credential-mode " + mode + " --cloud-url " + shellQuote(origin) + (name ? " --name " + shellQuote(name) : "");
  return { register: " printf '%s' " + shellQuote(secret) + " | " + base, service: "fx-runner service install --system" };
}
/** One shell word in single quotes; a quote inside it is closed, escaped and reopened. */
const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

/**
 * The "Add a runner" sheet's state. Two paths: a one-time code (an interactive machine) and a provisioning token (a machine with no browser).
 * The secret lives in `made` alone and is dropped when the sheet closes, so reopening it shows only the unused tokens' names and expiries.
 */
export function createAdder({ call = api, signal, origin = "", onChange = () => {} } = {}) {
  let st = null;
  // Counts the sheet's openings and closings. A reply that arrives after the sheet it was asked for has closed is dropped, so a secret never comes back.
  let sheet = 0;
  let tokens = { status: "idle", list: [], limit: 5, error: "" };
  const set = (next) => {
    st = next;
    onChange();
  };
  async function loadTokens() {
    tokens = { ...tokens, status: "loading" };
    onChange();
    try {
      const body = await call("GET", TOKENS_URL, undefined, signal);
      const list = body && Array.isArray(body.tokens) ? body.tokens : [];
      tokens = {
        status: "ready",
        limit: body && typeof body.limit === "number" ? body.limit : 5,
        list: list.filter((t) => t && typeof t.id === "string").map((t) => ({ id: t.id, name: text(t.name) || "Unnamed token", by: text(t.minted_by && t.minted_by.name) || "A team member", mode: t.credential_mode, expires: typeof t.expires_at === "string" ? t.expires_at : "" })),
      };
    } catch (e) {
      if (cancelled(e)) return;
      tokens = { ...tokens, status: "error" };
    }
    onChange();
  }
  return {
    get state() { return st; },
    get tokens() { return tokens; },
    /** `again` is a runner's register_again data: its name, labels and repos are the form's starting values. */
    open(again) {
      sheet++;
      st = { path: again ? "token" : "code", mode: "api_key", name: again ? again.name : "", labels: again ? again.labels.join(", ") : "", repoIds: again ? [...again.repoIds] : [], ttl: 3600, phase: "form", error: "", made: null };
      loadTokens();
      onChange();
    },
    close() {
      sheet++;
      st = null; // the secret goes with it
      onChange();
    },
    /** Typing passes quiet, so the sheet is not rebuilt under the caret; the next repaint reads the state. */
    edit(patch, quiet) {
      if (!st || st.phase === "sending") return;
      if (quiet) st = { ...st, ...patch };
      else set({ ...st, ...patch, error: "" });
    },
    async submit() {
      if (!st || st.phase === "sending") return; // a double press is one request
      const labels = parseLabels(st.labels);
      if (st.repoIds.length === 0) return set({ ...st, error: "Pick at least one repo for it to work on." });
      if (st.path === "token" && labels === null) return set({ ...st, error: "Labels are lowercase letters, digits and dashes, up to 16, separated by commas." });
      const asked = st;
      const mine = sheet;
      set({ ...asked, phase: "sending", error: "" });
      try {
        const body = asked.path === "code" ? { credential_mode: asked.mode, allowed_repo_ids: asked.repoIds } : { credential_mode: asked.mode, allowed_repo_ids: asked.repoIds, labels, ttl_seconds: asked.ttl, ...(asked.name.trim() ? { name: asked.name.trim() } : {}) };
        const reply = await call("POST", asked.path === "code" ? CODES_URL : TOKENS_URL, body, signal);
        const secret = asked.path === "code" ? reply && reply.code : reply && reply.token;
        if (mine !== sheet) return; // the sheet closed while this was in flight: the secret is dropped here, unread
        if (typeof secret !== "string" || secret === "") throw new Error("no secret");
        set({ ...asked, phase: "made", error: "", made: { ...commandsFor({ secret, origin, mode: asked.mode, name: asked.path === "token" ? asked.name.trim() : "" }), secret, expires: reply && typeof reply.expires_at === "string" ? reply.expires_at : "" } });
        if (asked.path === "token") loadTokens();
      } catch (e) {
        if (cancelled(e) || mine !== sheet) return;
        set({ ...asked, phase: "form", error: addSentence(e).replace("{limit}", String(tokens.limit)) });
      }
    },
    async revoke(id) {
      try {
        await call("DELETE", tokenUrl(id), undefined, signal);
      } catch (e) {
        if (cancelled(e)) return "";
        if (statusOf(e) !== 404) {
          tokens = { ...tokens, error: "That token couldn't be revoked. Try again." };
          onChange();
          return tokens.error;
        }
      }
      tokens = { ...tokens, error: "" };
      await loadTokens();
      return "";
    },
  };
}

/** Every installed repo as { id, name }, following the cursor. The name is "owner/name", else the product, never an id. */
export async function loadRepoChoices(call = api, signal) {
  const out = [];
  let cursor = "";
  for (let i = 0; i < 50; i++) {
    const page = await call("GET", REPOS_URL + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""), undefined, signal);
    for (const r of page && Array.isArray(page.data) ? page.data : []) {
      if (r && r.install_state === "installed" && typeof r.id === "string") out.push({ id: r.id, name: text(r.full_name) || text(r.product) || "A repository" });
    }
    if (!page || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// D#845 MC-10a: the Machines tab's logic. It lives in this file so the app adds no boot request.

export const MACHINES_URL = "/api/machines";
export const MACHINES_UNAVAILABLE = "Machines couldn't be loaded";
export const NO_MACHINES = "No machines yet";
export const ONLY_ADMINS_ADD = "Only owners and admins can add a machine.";
export const SERVERS_UNAVAILABLE = "Hetzner Cloud servers aren't available right now";
export const TABS = [["machines", "Machines"], ["servers", "Servers"], ["fleet", "Fleet"]];

/**
 * The isolation chip. A machine that has not said what it can do reads as not reported, never as a guess. A standard machine says "(no KVM)" only when it reported
 * the KVM fact as absent; one that reported nothing (an older runner) says nothing about KVM.
 */
export const tierText = (tier, kvm) =>
  tier === "microvm" ? "MicroVM isolation" : tier === "standard" ? "Standard isolation" + (kvm === "absent" ? " (no KVM)" : "") : "Isolation not reported yet";

// D#845 FU-225: the vm-install hint a standard machine with KVM shows. The Onboarding app says the same words (onboarding-engine.js, microvm_helper_missing); a test pins that they match.
export const VM_INSTALL_COMMAND = "fx-runner vm install";
const VM_INSTALL_TAIL = " can run microVMs. Run " + VM_INSTALL_COMMAND + " on it. It asks for your password once.";
export const vmInstallLine = (name) => name + VM_INSTALL_TAIL;
/** The same hint as DOM children, for the app's DOM helper `h`: the machine's own name goes in <bdi>, so a right-to-left name cannot reorder the sentence (PH-1.13). */
export const vmInstallNodes = (h, name) => [h("bdi", null, name), VM_INSTALL_TAIL];
/** The derivation the Onboarding read uses (engineTrack.ts): KVM reported present on a machine running the standard engine. */
export const needsVmInstall = (tier, kvm) => kvm === "present" && tier === "standard";

/** One machine, or null when the row is not a machine. Every text is a string a person can read: no null, undefined or id reaches the screen. */
export function readMachine(m) {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || m.id === "") return null;
  return {
    id: m.id,
    name: typeof m.name === "string" && m.name.trim() !== "" ? m.name : "Unnamed machine (" + m.id.slice(0, 8) + ")", // a short id tells two nameless machines apart
    kind: "Computer",
    tier: m.tier === "microvm" || m.tier === "standard" ? m.tier : null,
    kvm: m.kvm === "present" || m.kvm === "absent" ? m.kvm : null,
    live: m.live === true,
    claude: m.claude === true,
    running: m.running && typeof m.running.name === "string" && m.running.name !== "" ? m.running.name : m.running ? "a project" : null,
    runningId: m.running && typeof m.running.repo_id === "string" && UUID_RE.test(m.running.repo_id) ? m.running.repo_id.toLowerCase() : null,
  };
}

/** The whole read, or null when the body is not a machine list. */
export const readMachines = (body) => (body && Array.isArray(body.machines) ? body.machines.map(readMachine).filter(Boolean) : null);

/** The commands the "A computer or server I have" choice shows, in order. `command` is null for a step that is words only. */
export function addSteps(origin) {
  return [
    { text: "Install the claude command, then run claude once and sign in.", command: null },
    { text: "Install the runner:", command: "curl -fsSL " + origin + "/install.sh | sh" },
    { text: "Link it to your account. It prints a code; open " + origin + "/link and type the code there:", command: "fx-runner setup --cloud-url " + origin },
  ];
}
// B-6-VMTOKEN: what a machine in virtual machine mode (engine microvm) with no Claude token shows. The Onboarding app says the same words (onboarding-engine.js); a test pins that they match.
export const VM_TOKEN_COMMAND = "fx-runner credentials set-vm-token";
export const VM_TOKEN_LINE = "Virtual machine mode needs a Claude token on this machine. On that machine run " + VM_TOKEN_COMMAND + ".";
export const VM_TOKEN_STAYS = "The token stays on that machine and is never sent to us.";
/** The notice is for a machine that reports the microvm engine and no usable model credential; any other engine, or one not reported, keeps the old copy. */
export const needsVmToken = (tier, claudePresent) => tier === "microvm" && claudePresent !== true;
export const KVM_NOTE = "On a server with KVM, add fx-runner vm install for microVM isolation. It asks for your password once.";

/** The machine list: one read at a time, and the last good list stays on screen when a later read fails. */
export function createMachines({ call = api, signal, onChange = () => {} } = {}) {
  let st = { status: "loading", list: [] };
  let gen = 0;
  async function load() {
    const mine = ++gen;
    try {
      const list = readMachines(await call("GET", MACHINES_URL, undefined, signal));
      if (mine !== gen) return;
      st = list ? { status: "ready", list } : { status: st.status === "ready" ? "ready" : "error", list: st.list };
    } catch (e) {
      if (mine !== gen || (e && e.name === "AbortError")) return;
      if (st.status !== "ready") st = { status: "error", list: [] };
    }
    onChange();
  }
  return { get state() { return st; }, load };
}

// ── D#845 MC-10b1: the Servers tab, the Hetzner credential and the create dialog ──────────────────────────────────────────────────────────────────────────────
// Every refusal is worded here from the status and the closed code; nothing the server wrote is shown. A price is never guessed: it is the live quote or nothing.
// The token is typed into one box, sent once and cleared; this file holds only its last four characters, which the cloud sends back.

export const CREDENTIAL_URL = "/api/v1/machine-credentials/hetzner";
export const SERVERS_URL = "/api/v1/machine-servers";
const enc = encodeURIComponent;
export const catalogUrl = (location) => SERVERS_URL + "/catalog" + (location ? "?location=" + enc(location) : "");
export const quoteUrl = (type, location) => SERVERS_URL + "/quote?server_type=" + enc(type) + "&location=" + enc(location);

/** The statement that comes before any price. They are the cloud's own words (the quote carries the same ones); a test pins that they match. */
export const TIER_NOTICE =
  "Hetzner Cloud servers can't run microVMs (Hetzner doesn't offer nested virtualization on cloud servers). This server will use Standard isolation and host one project. For microVM isolation, add a server you already have that has KVM (see 'A computer or server I have').";
export const BILLED_BY = "Hetzner bills you directly";
export const HETZNER_STEPS = [
  "Create a project named fulcrumaxe in the Hetzner Cloud Console.",
  "Open Security, then API tokens, and generate a token with Read & Write access.",
  "Paste it here.",
  "You can revoke it in Hetzner at any time. Removing it here deletes our copy.",
];
export const ONLY_ADMINS_HETZNER = "Only owners and admins can connect Hetzner.";
export const ONLY_ADMINS_SEE = "Only owners and admins can see servers.";
export const ONLY_ADMINS_CREATE = "Only owners and admins can create a server.";
export const CONNECT_FIRST = "Connect Hetzner first.";
export const HETZNER_REFUSED = "Hetzner refused this token. It may have been revoked";
export const HETZNER_DOWN = "Hetzner didn't answer. Try again in a minute";
export const PRICES_FAILED = "Prices couldn't be loaded";
export const PRICE_CHANGED = "The price changed. Check the new price and confirm again";
export const SLOW_DOWN = "That was too fast.";
export const SERVER_WORDS = {
  creating: "Creating", booting: "Starting up", installing: "Installing", registering: "Registering", needs_claude_login: "Needs a Claude sign-in", ready: "Ready",
  offline: "Offline", deleting: "Deleting…", failed: "Failed", orphaned: "A server we created that isn't linked any more",
  parking: "Stopping", parked: "Stopped", starting: "Starting", park_failed: "Stop failed", // D#845 ON-26
};

/** One plain sentence for the code a failed server carries (a delete that stopped, or a create that did). A code not listed gets the last one, never the code itself. */
export const FAILED_BY_CODE = {
  credential_changed: "The Hetzner token that made this server is no longer connected. Connect it again, then press Delete",
  credential_invalid: "Hetzner no longer accepts the stored token. Remove it, add a new one, then press Delete",
  hetzner_unauthorized: "Hetzner refused the stored token. Remove it, add a new one, then press Delete",
  hetzner_forbidden: "The Hetzner token is Read only. It needs Read & Write access. Replace it, then press Delete",
  delete_failed: "The delete didn't finish. Press Delete to try again",
  hetzner_locked: "Hetzner reports the server is busy. Wait a few minutes, then press Delete",
  hetzner_rate_limit_exceeded: "Hetzner asked us to slow down. Wait a few minutes, then press Delete",
  hetzner_invalid_input: "Hetzner refused the delete. Check the server in the Hetzner Console, then press Delete",
  hetzner_refused: "Hetzner refused the delete. Turn off delete protection in the Hetzner Console if it is on, then press Delete",
  hetzner_protected: "This server is protected at Hetzner. Turn delete protection off in the Hetzner Console, then press Delete",
  public_address_elsewhere: "This server's public address was made in another Cloudflare account or zone. Whoever runs this site has to set it back, or write those names off if it is gone, then press Delete",
  server_not_in_token_project: "This server isn't in the Hetzner project of the connected token. Connect the token for the project it was made in, or delete it in the Hetzner Console.",
  project_not_on_server: "The project moved to another machine, so nothing was removed. Check the project, then press Delete",
  projects_placed: "A project is still placed on this server. Remove it first, then press Delete",
  server_deleting: "This server is already being deleted. Wait for that to finish",
  workspaces_step_failed: "Setup didn't finish.",
  workspaces_silent: "We didn't hear from the server in time.",
  workspaces_unreachable: "The server finished setting up, but its public address never got a certificate or never answered. Delete the server and try again.",
};
export const FAILED_OTHER = "This server failed. Press Delete to try again";
export const failedWords = (code) => (typeof code === "string" && code !== "" ? (Object.hasOwn(FAILED_BY_CODE, code) ? FAILED_BY_CODE[code] : FAILED_OTHER) : "");

const CONNECT_BY_CODE = {
  token_read_only: "This token is Read only. Nothing was saved. Make a Read & Write token and try again",
  token_invalid: HETZNER_REFUSED,
  invalid_token_format: "That doesn't look like a Hetzner token. Check that you copied all of it",
  already_connected: "A token is already connected. Remove it first",
  provider_unreachable: HETZNER_DOWN,
  not_configured: SERVERS_UNAVAILABLE,
  machine_kek_unset: SERVERS_UNAVAILABLE,
};
/** The sentence for a refused connect, by closed code first and then by status. */
export const connectSentence = (e) =>
  statusOf(e) === 429 ? SLOW_DOWN
  : e && Object.hasOwn(CONNECT_BY_CODE, e.code) ? CONNECT_BY_CODE[e.code]
  : statusOf(e) === 403 ? ONLY_ADMINS_HETZNER
  : "That token couldn't be saved. Try again.";
export const removeSentence = (e) => (statusOf(e) === 403 ? ONLY_ADMINS_HETZNER : "That token couldn't be removed. Try again.");

const FULL = (where) => "That size isn't available in " + where + " right now. Choose another size or location";
const CREATE_BY_CODE = (where) => ({
  workspaces_not_set: "New servers can't be made here yet: the Workspaces download isn't set up.",
  workspaces_details_needed: "Fill in the number of people and the sign-in code.",
  licence_needed: "This account has no licence for a new server. Servers you already have keep working, and you can delete them.",
  licence_people: "This account's licence doesn't include that many people. Choose a smaller number.",
  licence_servers: "Every server this account's licence includes is in use. Delete a server to make another.",
  public_address_not_yet: "A public address isn't available here yet. Choose Private only.",
  tunnel_not_set: "A public address isn't set up here yet. Choose Private only.",
  public_address_failed: "The public address couldn't be made, so no server was kept. Close this and try again.",
  public_address_full: "No more public addresses are available here right now. Choose Private only.",
  public_address_account_full: "This account already holds as many servers with a public address as it may. Delete one first, or choose Private only.",
  public_address_daily_limit: "This account has asked for as many public addresses as it may in a day. Try again tomorrow, or choose Private only.",
  tailscale_key_invalid: "That isn't a Tailscale auth key. It starts with tskey-auth-.",
  owner_code_invalid: "The sign-in code wasn't made. Close this and try again.",
  server_too_small: "Choose a larger size: Workspaces needs at least 5 GB of memory.",
  server_wrong_kind: "Choose an x86 size: Workspaces doesn't run on Arm.",
  price_changed: PRICE_CHANGED,
  price_unavailable: PRICES_FAILED,
  hetzner_resource_limit_exceeded: "Hetzner's server limit for your Hetzner account was reached. Ask Hetzner to raise it, or delete a server",
  hetzner_resource_unavailable: FULL(where),
  hetzner_placement_error: FULL(where),
  ssh_key_not_found: "That SSH key isn't in your Hetzner project any more. Choose another key",
  hetzner_unauthorized: HETZNER_REFUSED + ". Remove it and add a new one",
  hetzner_forbidden: "The Hetzner token can't do that. It needs Read & Write access",
  hetzner_server_error: HETZNER_DOWN,
  hetzner_unavailable: HETZNER_DOWN,
  hetzner_locked: "Hetzner reports the item is busy. Try again in a minute",
  credential_invalid: HETZNER_REFUSED + ". Remove it and add a new one",
  not_connected: "Hetzner isn't connected. Connect it first",
  not_configured: SERVERS_UNAVAILABLE,
  machine_kek_unset: SERVERS_UNAVAILABLE,
});
/** The sentence for a refused create, or "" for a 429 (the page shows the countdown). `where` is the location as the person saw it. */
export function createSentence(e, where) {
  if (statusOf(e) === 429) return "";
  const table = CREATE_BY_CODE(where);
  return e && Object.hasOwn(table, e.code) ? table[e.code] : statusOf(e) === 403 ? ONLY_ADMINS_CREATE : "That server couldn't be created. Try again.";
}

// Money is a decimal string from Hetzner. It is added in whole millionths, never as a float, and drawn exactly, with two to six decimals.
const MONEY = /^[0-9]{1,6}(\.[0-9]+)?$/;
const millionths = (s) => {
  const [i, f = ""] = s.split(".");
  // Hetzner's own prices have 16 decimals; the cloud's answer is rounded to six, and anything longer is rounded half up here so a raw string still adds up.
  return BigInt(i) * 1000000n + BigInt(f.slice(0, 6).padEnd(6, "0")) + (f.length > 6 && f.charCodeAt(6) >= 53 ? 1n : 0n);
};
export function moneyText(currency, ...amounts) {
  const total = amounts.reduce((n, a) => n + millionths(a), 0n);
  const frac = String(total % 1000000n).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return (currency === "EUR" ? "€" : currency + " ") + String(total / 1000000n) + "." + frac;
}
/** The live quote's prices, or null when the answer is not a price for exactly this size and place. */
export function readQuote(b, type, location) {
  const p = b && typeof b === "object" ? [b.hourly_gross, b.monthly_gross, b.ipv4_monthly_gross] : [];
  if (!b || b.server_type !== type || b.location !== location || typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency) || !p.every((v) => typeof v === "string" && MONEY.test(v))) return null;
  return { available: b.available === true, price: { currency: b.currency, hourly_gross: p[0], monthly_gross: p[1], ipv4_monthly_gross: p[2] } };
}
export const priceLine = (p) => moneyText(p.currency, p.monthly_gross) + " a month for the server and " + moneyText(p.currency, p.ipv4_monthly_gross) + " a month for its IPv4";
/** What the Create button shows: the server and its IPv4, added. */
export const totalText = (p) => moneyText(p.currency, p.monthly_gross, p.ipv4_monthly_gross) + " a month";

/** The credential read: connected, invalid or none, with the last four characters of the token. */
export function readCredential(b) {
  if (!b || !["connected", "invalid", "none"].includes(b.status)) return null;
  return { status: b.status, hint: typeof b.token_hint === "string" ? b.token_hint.slice(-4) : "" };
}
export const connectedText = (c) => "Connected" + (c.hint ? " (token …" + c.hint + ")" : "");
export const unlabelledText = (n) => "This Hetzner project has " + n + (n === 1 ? " server" : " servers") + " we didn't create. We never change them.";

/** One server of the list, or null. Its status is words, never the stored word. */
export function readServer(s) {
  if (!s || typeof s !== "object" || typeof s.id !== "string" || s.id === "") return null;
  const str = (v) => (typeof v === "string" ? v : "");
  return { id: s.id, name: str(s.name).trim() || "Unnamed server", status: Object.hasOwn(SERVER_WORDS, s.status) ? SERVER_WORDS[s.status] : "Status not reported", size: str(s.server_type), location: str(s.location), created: str(s.created_at), why: s.status === "failed" && !(s.failure_code === "workspaces_unreachable" && s.boot && s.boot.stage === "ws-address") ? failedWords(s.failure_code) : "" };
}
/**
 * FU-536: the "Your server is being created" notice is over once a read of the list shows a server that was not in it when the create was accepted (`base`, the set of ids then),
 * whatever happens to that server afterwards. A list that is not freshly read says nothing, so a failed or pending read keeps the notice.
 */
export const createdNoticeOver = (list, base) => list.status === "ready" && list.items.some((x) => !base || !base.has(x.id));
export const readServers = (b) => (b && Array.isArray(b.servers) ? b.servers.map((s) => { const r = readServer(s); return r && { ...r, ...readServerMore(s) }; }).filter(Boolean) : null); // readServerMore: D#845 MC-10b2, below

/** The catalog: the locations, every type with where it is offered, and the cloud's own Small and Medium picks for the location asked for. */
export function readCatalog(b) {
  if (!b || !Array.isArray(b.locations) || !Array.isArray(b.server_types)) return null;
  const word = (v) => (typeof v === "string" ? v : "");
  const locations = b.locations.filter((l) => l && word(l.name)).map((l) => ({ name: l.name, label: [word(l.city) || l.name, word(l.country)].filter(Boolean).join(", ") + " (" + l.name + ")" }));
  const types = b.server_types
    .filter((t) => t && word(t.name) && Number.isFinite(t.cores) && Number.isFinite(t.memory_gb) && Number.isFinite(t.disk_gb) && Array.isArray(t.locations))
    .map((t) => ({
      name: t.name, label: word(t.description) || t.name, cores: t.cores, memory: t.memory_gb, disk: t.disk_gb, arch: t.architecture === "arm" ? "Arm" : t.architecture === "x86" ? "x86" : "",
      at: t.locations.filter((x) => x && word(x.location)).map((x) => ({ location: x.location, available: x.available === true })),
    }))
    .sort((a, z) => a.cores - z.cores || a.memory - z.memory || a.name.localeCompare(z.name));
  const pick = (n) => (typeof n === "string" && n ? n : null);
  return { locations, types, presets: { small: pick(b.presets && b.presets.small), medium: pick(b.presets && b.presets.medium) } };
}
export const offeredIn = (t, location) => t.at.some((x) => x.location === location);
export const availableIn = (t, location) => t.at.some((x) => x.location === location && x.available);
export const specsText = (t) => t.cores + " vCPU, " + t.memory + " GB memory, " + t.disk + " GB disk" + (t.arch ? ", " + t.arch : "");

/** The credential and the server list: two reads that keep their last good answer, and the connect and remove actions. */
export function createServers({ call = api, signal, onChange = () => {} } = {}) {
  let cred = { status: "loading", value: null, unlabelled: null };
  let list = { status: "loading", items: [] };
  let busy = false;
  let wait = 0;
  const gens = { c: 0, l: 0 };
  const gate = createRetryGate({ onChange: (n) => ((wait = n), onChange()) });
  async function loadCredential() {
    const mine = ++gens.c;
    try {
      const v = readCredential(await call("GET", CREDENTIAL_URL, undefined, signal));
      if (mine !== gens.c) return;
      cred = v ? { ...cred, status: "ready", value: v } : { ...cred, status: cred.status === "ready" ? "ready" : "error" };
    } catch (e) {
      if (mine !== gens.c || cancelled(e)) return;
      cred = statusOf(e) === 403 ? { status: "forbidden", value: null, unlabelled: null } : cred.status === "ready" ? cred : { ...cred, status: "error" };
    }
    onChange();
  }
  async function loadList() {
    const mine = ++gens.l;
    try {
      const items = readServers(await call("GET", SERVERS_URL, undefined, signal));
      if (mine !== gens.l) return;
      list = items ? { status: "ready", items } : { status: list.status === "ready" ? "ready" : "error", items: list.items };
    } catch (e) {
      if (mine !== gens.l || cancelled(e)) return;
      if (statusOf(e) === 403) list = { status: "forbidden", items: [] };
      else if (list.status !== "ready") list = { status: "error", items: [] };
    }
    onChange();
  }
  /** Sends the token once. It resolves to "" when saved, else the sentence to show. Nothing about the token is kept. */
  async function connect(token) {
    if (busy || wait > 0) return "";
    busy = true;
    const before = cred;
    cred = { ...cred, status: "checking" };
    onChange();
    let said = "";
    try {
      const b = await call("POST", CREDENTIAL_URL, { token }, signal);
      const n = b && Number.isInteger(b.unlabelled_server_count) && b.unlabelled_server_count > 0 ? b.unlabelled_server_count : null;
      cred = { status: "ready", value: { status: b && b.status === "ok" ? "connected" : "invalid", hint: String((b && b.token_hint) || "").slice(-4) }, unlabelled: n };
    } catch (e) {
      said = cancelled(e) ? "" : connectSentence(e);
      cred = before;
      if (statusOf(e) === 429) gate.start(waitSeconds(e));
    }
    busy = false;
    onChange();
    if (said) await loadCredential(); // the stored state may be what the refusal says (a token already there)
    return said;
  }
  /** Removes our copy of the token. Its servers stay. A token already gone counts as removed. */
  async function remove() {
    if (busy) return "";
    busy = true;
    let said = "";
    try {
      await call("DELETE", CREDENTIAL_URL, undefined, signal);
    } catch (e) {
      if (!cancelled(e) && !(statusOf(e) === 404 && e.code === "not_connected")) said = removeSentence(e);
    }
    busy = false;
    if (!said) cred = { status: "ready", value: { status: "none", hint: "" }, unlabelled: null };
    onChange();
    await loadList();
    return said;
  }
  return { loadCredential, loadList, connect, remove, stop: () => gate.cancel(), get cred() { return cred; }, get list() { return list; }, get wait() { return wait; } };
}

/** The one sentence for a create whose outcome nobody knows: the cloud may have made the server. The same words follow a reused key. */
export const UNKNOWN_OUTCOME = "We couldn't tell whether your last server was made. Check the Servers list; if a server appears there that you didn't expect, delete it.";
/** After an unknown outcome, answers that never reached the create (rate limit, session, anything in front of it) keep the key; these are their sentences. */
export const TOO_MANY_TRIES = "Too many tries, wait a moment, then press Create again.";
export const SIGN_IN_AGAIN = "Your session has ended. Sign in again, then press Create again.";
export const SERVER_BEING_CREATED = "A server is already being created for this account. Check the list below.";
/**
 * The answers that say nothing was made, and so end an attempt: the server's own clean refusals (its REFUSED set, as `hetzner_<code>` on the wire; a test pins the two lists
 * together) and the refusals the create handler writes before any Hetzner call. Everything else keeps the key and the lock: a 5xx, `hetzner_locked`, `hetzner_rate_limit_exceeded`,
 * any other `hetzner_*`, `server_outcome_unknown`, a code nobody here knows. An allowlist, never a denylist: a code added later is unknown until it is listed.
 */
export const CLEAN_REFUSALS = new Set([
  "hetzner_unauthorized", "hetzner_forbidden", "hetzner_resource_limit_exceeded", "hetzner_resource_unavailable", "hetzner_placement_error", "hetzner_invalid_input", "hetzner_uniqueness_error", "hetzner_not_found",
  "price_changed", "price_unavailable", "credential_invalid", "not_connected", "not_configured", "machine_kek_unset", "create_lock_lost", "ssh_key_not_found",
  "workspaces_not_set", "workspaces_details_needed", "tailscale_key_invalid", "owner_code_invalid", "server_too_small", "server_wrong_kind", "public_address_not_yet", "tunnel_not_set", "public_address_failed", "public_address_full", "public_address_account_full", "public_address_daily_limit",
  "licence_needed", "licence_people", "licence_servers",
]);

/**
 * The create dialog's state, null while it is closed. One read of the live catalog, one of the live quote for the size and place chosen, and the create.
 * The newest read wins, so a slow answer for an earlier choice is dropped. The button is live only for an available size with a quote in hand. A refused price
 * leaves the dialog open with the new quote and nothing created, so the next press is the second click.
 *
 * One attempt is one Idempotency-Key and one body. It lives until the cloud gives a definite answer: made (201), or a refusal that says nothing was made. While
 * its outcome is unknown (offline, timeout, 5xx, 409 idempotency_in_progress or 409 server_creating) the dialog is locked to that size, place and price, a press sends the same key and
 * body again, and the attempt survives Cancel and reopening. Only a 201 or a clean refusal (CLEAN_REFUSALS) ends an attempt, on the first press as on any later one:
 * a 429, a 401 or a 403 from in front of the create, `hetzner_locked`, `server_outcome_unknown`, or any other answer, keeps the key and the lock. A 422 idempotency_key_reused never gets a new key silently: the person chooses "Create a new one".
 * Each answer carries the generation of the dialog that sent it, so a late answer never changes or closes a newer dialog (the caller refreshes the list instead).
 */
export function createCreator({ call = api, signal, onChange = () => {}, uuid = () => crypto.randomUUID() } = {}) {
  let st = null;
  let seq = 0;
  let gen = 0; // one per open and per close: which dialog a create answer belongs to
  let attempt = null; // { key, body, where, inflight, unknown, reused, everUnknown, note }
  const gate = createRetryGate({ onChange: (n) => { if (st) st = { ...st, wait: n }; onChange(); } });
  const set = (patch) => {
    st = { ...st, ...patch };
    onChange();
  };
  const noCatalog = (status) => ({ status, locations: [], types: [], presets: { small: null, medium: null } });
  const chooseType = (c, location, current) => {
    const ok = (n) => (n ? c.types.find((t) => t.name === n && availableIn(t, location)) : undefined);
    return (ok(current) || ok(c.presets.small) || ok(c.presets.medium) || { name: "" }).name;
  };
  async function quote() {
    const my = ++seq;
    const { type, location } = st;
    set({ quote: { status: "loading" } });
    let q = null;
    try {
      q = readQuote(await call("GET", quoteUrl(type, location), undefined, signal), type, location);
    } catch (e) {
      if (cancelled(e)) return;
    }
    // After a refused create, a price unlike the one that was pressed on is not offered for creating until it has been reviewed.
    if (my === seq && st) set({ quote: q ? { status: "ready", ...q } : { status: "error" }, ...(q && st.pressed && JSON.stringify(q.price) !== JSON.stringify(st.pressed) ? { unseen: true } : {}) });
  }
  async function pick(location) {
    const my = ++seq;
    const current = st.type;
    set({ location, type: "", error: "", quote: { status: "idle" }, catalog: { ...st.catalog, status: "loading" } });
    let c = null;
    try {
      c = readCatalog(await call("GET", catalogUrl(location), undefined, signal));
    } catch (e) {
      if (cancelled(e)) return;
    }
    if (my !== seq || !st) return;
    if (!c) return set({ catalog: { ...st.catalog, status: "error" } });
    // A locked dialog shows the size, place and price that were sent, whatever the catalog says now.
    if (attempt) return set({ catalog: { ...c, status: "ready" }, type: attempt.body.server_type, quote: { status: "ready", available: true, price: attempt.body.quoted } });
    set({ catalog: { ...c, status: "ready" }, type: chooseType(c, location, current) });
    if (st.type) await quote();
  }
  /** The first read names the locations; the second, for the first of them (or the locked one), names Small and Medium there. */
  async function start() {
    const my = ++seq;
    set({ catalog: noCatalog("loading") });
    let c = null;
    try {
      c = readCatalog(await call("GET", catalogUrl(), undefined, signal));
    } catch (e) {
      if (cancelled(e)) return;
    }
    if (my !== seq || !st) return;
    if (!c || c.locations.length === 0) return set({ catalog: noCatalog("error") });
    set({ catalog: { ...c, status: "loading" } });
    await pick(attempt ? attempt.body.location : c.locations[0].name);
  }
  function open() {
    seq++;
    gen++;
    gate.cancel();
    st = { catalog: noCatalog("loading"), location: attempt ? attempt.body.location : "", type: "", keyId: attempt ? attempt.body.ssh_key_id : 0, all: false, quote: { status: "idle" }, error: "", wait: 0 };
    onChange();
    return start();
  }
  function close() {
    seq++;
    gen++;
    gate.cancel();
    st = null; // an attempt stays: its key is kept until the cloud answers for certain
  }
  /**
   * Sends the create. It resolves to { ok, code, unknown, stale }: the closed code of the refusal ("" when there was none), whether the outcome is unknown (the
   * list should be read again), and whether the dialog that sent it has gone (then nothing here was changed in the dialog now open).
   */
  async function submit(more = {}) {
    const s = st;
    if (!s || s.unseen || s.wait > 0 || (attempt && (attempt.inflight || attempt.reused))) return { ok: false, code: "", unknown: false, stale: false };
    if (!attempt) {
      // D#587: a server is always made with one of the person's SSH keys, so nothing is sent without one.
      if (s.quote.status !== "ready" || !s.quote.available || !s.type || !Number.isSafeInteger(s.keyId) || s.keyId < 1) return { ok: false, code: "", unknown: false, stale: false };
      const where = (s.catalog.locations.find((l) => l.name === s.location) || { label: s.location }).label;
      attempt = { key: uuid(), body: { server_type: s.type, location: s.location, ssh_key_id: s.keyId, quoted: s.quote.price, ...more }, where, inflight: false, unknown: false, reused: false, everUnknown: false, note: "" };
    }
    const mine = attempt;
    const sentIn = gen;
    mine.inflight = true;
    mine.unknown = false;
    st = { ...st, error: "" };
    onChange();
    let failure = null;
    try {
      await call("POST", SERVERS_URL, mine.body, signal, { idempotencyKey: mine.key });
    } catch (e) {
      failure = e || {};
    }
    const stale = sentIn !== gen;
    if (failure === null) {
      if (attempt === mine) attempt = null;
      // A dialog reopened while this was in the air is locked to this attempt, which is now made: it closes (the caller shows the notice) and never offers Create again.
      if (stale && st) close();
      onChange();
      return { ok: true, code: "", unknown: false, stale };
    }
    if (cancelled(failure) && signal && signal.aborted) return { ok: false, code: "", unknown: false, stale: true }; // the page itself is gone
    // An abort the page did not ask for is the write deadline: the cloud may still be working.
    const code = failure.code || "";
    const status = statusOf(failure);
    mine.inflight = false;
    if (code === "idempotency_key_reused") mine.reused = true;
    else if (status === 0 || status >= 500 || code === "idempotency_in_progress" || code === "server_creating") mine.unknown = mine.everUnknown = true;
    else if (!CLEAN_REFUSALS.has(code)) {
      // Not an answer the create gives when it made nothing: the outcome stays unknown, so the key and the lock stay, on the first press as on any later one.
      mine.unknown = mine.everUnknown = true;
      mine.note = status === 429 ? TOO_MANY_TRIES : status === 401 ? SIGN_IN_AGAIN : status === 403 ? ONLY_ADMINS_CREATE : "";
    } else if (attempt === mine) attempt = null; // the create answered and nothing was made under this key
    if (mine.reused || mine.unknown) {
      if (code === "server_creating") mine.note = SERVER_BEING_CREATED;
      else if (code === "idempotency_in_progress" || status === 0 || status >= 500) mine.note = "";
      if (status === 429 && mine.unknown && !stale) gate.start(waitSeconds(failure));
      onChange();
      return { ok: false, code, unknown: true, stale };
    }
    const requote = ["price_changed", "hetzner_resource_unavailable", "hetzner_placement_error"].includes(code) && statusOf(failure) !== 429;
    if (stale) {
      onChange();
      // A dialog reopened meanwhile shows the price that was sent: it gets the same review, and its price is read again.
      if (st && requote) {
        set({ unseen: code === "price_changed", pressed: mine.body.quoted });
        if (st.type) await quote();
      }
      return { ok: false, code, unknown: false, stale: true };
    }
    // Set before the new price is read: no paint between here and a review offers Create.
    set({ error: createSentence(failure, mine.where), unseen: code === "price_changed", pressed: requote ? mine.body.quoted : null });
    if (statusOf(failure) === 429) gate.start(waitSeconds(failure));
    else if (requote) await quote();
    return { ok: false, code, unknown: false, stale: false };
  }
  /** After a reused key: forget the old attempt on purpose and read the price again, so the next press is a new create with a new key. */
  function startOver() {
    if (!st || !attempt || !attempt.reused) return undefined;
    attempt = null;
    set({ error: "" });
    return st.type ? quote() : undefined;
  }
  const locked = () => attempt !== null;
  return {
    open, close, submit, startOver, requote: () => (st && !locked() ? quote() : undefined),
    retry: () => (st && st.location ? pick(st.location) : start()),
    // Choosing another place or size is the person asking for that price themselves, so it needs no review.
    pick: (location) => (st && !locked() && location !== st.location ? (set({ unseen: false, pressed: null }), pick(location)) : undefined),
    choose: (type) => (st && !locked() && type !== st.type ? (set({ type, error: "", unseen: false, pressed: null }), quote()) : undefined),
    /** The person has asked to go on with a price a refusal raised or changed: Create is offered again. */
    review: () => st && set({ unseen: false, pressed: null }),
    toggleAll: () => st && set({ all: !st.all }),
    /** D#587: the SSH key the server will accept. Not changed while an attempt is locked to the key it sent. */
    chooseKey: (keyId) => (st && !locked() && keyId !== st.keyId ? set({ keyId, error: "" }) : undefined),
    /** The dialog's state, with what the attempt says laid over it: sending, locked to the attempt, and the sentence for an unknown outcome. */
    get state() {
      if (!st) return null;
      const a = attempt;
      return { ...st, sending: !!(a && a.inflight), locked: a !== null, reused: !!(a && a.reused), error: a && (a.unknown || a.reused) ? a.note || UNKNOWN_OUTCOME : st.error };
    },
  };
}

// ── D#845 MC-10b2: the server actions, the Claude sign-in panel, move, and the elapsed-time states ───────────────────────────────────────────────────────────────
// Every sentence is chosen here by status and closed code; nothing the server wrote is shown. An id that is not a UUID is dropped, and every id in a path is encoded.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Minutes in one step after which it is "Taking longer than usual", counted from `status_at`: creating, booting, installing, registering. */
export const STUCK_MINS = { creating: 5, booting: 10, installing: 25, registering: 35 };
export const ONLY_ADMINS_ACT = "Only owners and admins can do this.";
/** The launch argument of the Machines app: { tab, runner_id, place }. Each part is used only when it has its shape; anything else is ignored. */
export function readLaunch(arg) {
  const a = arg && typeof arg === "object" ? arg : {};
  const id = (v) => (typeof v === "string" && UUID.test(v) ? v.toLowerCase() : "");
  return { tab: a.tab === "servers" || a.tab === "machines" ? a.tab : "", runner: id(a.runner_id), place: id(a.place) };
}
// D#845 ON-28a: the place and remove controls of a machine card (their sheets are in runners-place.js, loaded when one is used).
export const PLACE_ACTION = "Place a project";
export const REMOVE_ACTION = "Remove project from this machine";
/**
 * Whether "Place a project" can be pressed on a machine, and why not. A member and a machine that is offline each get the words that say it; while who the caller is
 * is still unknown (`adminKnown` false) the control is off and says nothing. `name` is the machine's own name.
 */
export function placeState({ name, live, admin, adminKnown }) {
  if (!adminKnown) return { allowed: false, reason: "" };
  if (!admin) return { allowed: false, reason: ONLY_ADMINS_ACT };
  if (!live) return { allowed: false, reason: name + " is offline" };
  return { allowed: true, reason: "" };
}
export const SLOW_WORDS = "Taking longer than usual";
// FU-471: the setup step a rented server last reported, in plain words. The cloud sends the closed stage name, `started` or `failed`, and `stalled` (derived there on each read,
// 20 minutes without a report while the server is still being set up). Only a stage in the table is read; nothing the server wrote is ever shown.
const BOOT_GROUP = { "01-metadata-drop": "prepare", "02-user": "prepare", "03-upgrades": "prepare", "04-packages": "prepare", "05-claude": "claude", "06-runner": "runner", "07-register": "register", "08-service": "finish", "09-ssh": "finish", "10-verify": "finish", "ws-kit": "kit", "ws-tools": "tools", "ws-network": "network", "ws-address": "address", "ws-setup": "setup", "ws-check": "check", "ws-done": "done" };
export const BOOT_STEP_WORDS = { prepare: "Preparing the server", claude: "Installing Claude", runner: "Installing the runner", register: "Registering", finish: "Finishing setup", kit: "Downloading Workspaces", tools: "Installing Node", network: "Setting up the network", address: "Waiting for its public address", setup: "Setting up Workspaces", check: "Checking Workspaces", done: "Finishing setup" };
const BOOT_FAILED_STEP = { prepare: "preparing the server", claude: "installing Claude", runner: "installing the runner", register: "registering", finish: "finishing setup", kit: "downloading Workspaces", tools: "installing Node", network: "setting up the network", address: "waiting for its public address", setup: "setting up Workspaces", check: "checking Workspaces", done: "finishing setup" };
const TIMED_STAGES = ["ws-address", "ws-setup", "ws-check", "ws-done"];
export const BOOT_FAILED_PREFIX = "Setup failed while ";
export const BOOT_STALLED_WORDS = "Setup stalled";
/** The server's last reported step as `{ group, failed, stalled }`, or null for no report, an unknown stage or any shape that is not the closed one. */
export function readBoot(b) {
  if (!b || typeof b !== "object" || typeof b.stage !== "string" || !Object.hasOwn(BOOT_GROUP, b.stage)) return null;
  if (b.status !== "started" && b.status !== "failed") return null;
  const failed = b.status === "failed";
  // The time is kept for a Workspaces server's later steps alone: the wait for its address and the first sign-in code are counted from it.
  return { group: BOOT_GROUP[b.stage], failed, stalled: !failed && b.stalled === true, ...(TIMED_STAGES.includes(b.stage) && typeof b.at === "string" ? { at: b.at } : {}) };
}
/** The row's `boot`, present only once the server has reported a step (an absent key, never a null on the row). */
const bootField = (b) => {
  const r = readBoot(b);
  return r ? { boot: r } : {};
};
export const notConnectedYet = (name) => name + " has not connected yet. Sign-in opens once it has.";
export const CODE_REFUSED = "Claude didn't accept that code. Start again";
export const LINK_EXPIRED = "That sign-in link expired. Start again";
export const SIGNIN_FAILED = "The sign-in didn't finish. Start again";
/** Bug 93: the sign-in finished in Claude but the server could not keep the result (no token came back, it was the wrong shape, or its file could not be written). */
export const TOKEN_NOT_SAVED = "Claude accepted the sign-in but the server couldn't keep the result. Start again";
/** Bug 93: what signing a server in to Claude enables, said beside the sign-in and the sign-out. */
export const SIGNIN_ENABLES = "Signing in lets this server run your jobs on your Claude subscription. The sign-in stays on the server and is never sent to us.";
/** Bug 93: a Standard server's engine runs on a second, separate Claude credential, made by a second sign-in. Shown only while the server is signed in for jobs and does not yet list the engine. */
export const ENGINE_TOKEN_ACTION = (name) => "Connect the engine to Claude on " + name;
export const ENGINE_TOKEN_WORDS = "This server is signed in to Claude for jobs, but its engine is not connected yet. Connecting is one more Claude sign-in that gives only the engine its own token. The token stays on the server and is never sent to us.";
export const REBOOT_SENTENCE = "Hetzner restarts this server now. Work running on it stops and starts again when it is back, usually within a few minutes. Nothing is deleted and the price doesn't change.";
export const LOGOUT_SENTENCE = "Claude is signed out on this server when it next checks in. Work that needs Claude waits until you sign in again. The Claude token the server kept for your project's engine is removed too.";
const COSTS = (cost) => (cost ? " It stops costing " + cost + "." : "");
export const deleteSentence = (cost) => "This deletes the server and its firewall at Hetzner, and everything on its disk. It can't be undone." + COSTS(cost);
export const orphanSentence = (cost) => "This deletes the server and its firewall at Hetzner, and everything on its disk. It can't be undone." + COSTS(cost);
/** The monthly cost of a server (the server and its IPv4), or "" when the cloud has no price for it (an orphan was never priced). */
const costOf = (p) => (p && typeof p === "object" && /^[A-Z]{3}$/.test(p.currency) && [p.monthly_gross, p.ipv4_monthly_gross].every((v) => typeof v === "string" && MONEY.test(v)) ? totalText(p) : "");
/** What a server row adds to readServer: its closed state, its runner, its times, and (owners and admins only) the projects placed on it. `placed` is null when the cloud sent none. */
export function readServerMore(s) {
  const t = (v) => (typeof v === "string" ? v : "");
  const known = Array.isArray(s.placed_projects);
  const placed = known ? s.placed_projects.filter((p) => p && typeof p.repo_id === "string" && UUID.test(p.repo_id)).map((p) => ({ id: p.repo_id, name: t(p.name).trim() || "Unnamed project" })) : [];
  return { state: Object.hasOwn(SERVER_WORDS, s.status) ? s.status : "", runnerId: typeof s.runner_id === "string" && UUID.test(s.runner_id) ? s.runner_id : "", statusAt: t(s.status_at), lastSeen: t(s.last_seen_at), kept: s.kept === true, ...jobField(s.job), failureCode: t(s.failure_code), ...bootField(s.boot), ghLogin: s.gh_login === true, engineToken: s.engine_token_login === true, ghSignedIn: typeof s.gh_signed_in_login === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(s.gh_signed_in_login) ? s.gh_signed_in_login : "", claudeIn: s.claude_signed_in === true ? "yes" : s.claude_signed_in === false ? "no" : "", placed, placedKnown: known, cost: costOf(s.price), keyId: Number.isSafeInteger(s.ssh_key_id) && s.ssh_key_id > 0 ? s.ssh_key_id : 0, ipv4: /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(t(s.public_ipv4)) ? s.public_ipv4 : "", ...(/^https:\/\/w[0-9a-f]{20}\.[a-z0-9.-]+$/.test(t(s.address)) ? { address: s.address } : {}), ...(s.address_wait && ["refused", "no_answer", "limit", "over"].includes(s.address_wait.why) && Date.parse(s.address_wait.next_at) >= 0 && Date.parse(s.address_wait.ends_at) >= 0 ? { addressWait: { why: s.address_wait.why, nextAt: Date.parse(s.address_wait.next_at), endsAt: Date.parse(s.address_wait.ends_at) } } : {}),...(/^[0-9]{1,20}$/.test(t(s.hetzner_number)) ? { number: s.hetzner_number } : {}), ...(s.remove_offered === true ? { removeOffered: true } : {}) };
}
const minutesSince = (iso, nowMs) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs - t) / 60000)) : null;
};
/** When the step being shown began: the status's own time, or the later time of a step the server reported (after a long wait for an address, the next step has only just started). */
const stepSince = (s) => (s.boot && s.boot.at && !(Date.parse(s.boot.at) <= Date.parse(s.statusAt)) ? s.boot.at : s.statusAt);
export const isStuck = (s, nowMs) => Object.hasOwn(STUCK_MINS, s.state) && (minutesSince(stepSince(s), nowMs) ?? -1) >= STUCK_MINS[s.state];
/** The lines under a server's name: where it is in its step, or when it was last heard from. `offline` is true only when the runner's own liveness (the machine list) says it is not live. */
/** FU-471: the one line a server being set up says about its last reported step, or "". A failure outranks a stall, and a stall outranks the step; only the four setup statuses show it. */
export function bootLine(s) {
  const b = s.boot;
  if (!b || !Object.hasOwn(STUCK_MINS, s.state)) return "";
  return b.failed ? BOOT_FAILED_PREFIX + BOOT_FAILED_STEP[b.group] : b.stalled ? BOOT_STALLED_WORDS : BOOT_STEP_WORDS[b.group];
}
export const bootFailedLine = (t) => typeof t === "string" && t.startsWith(BOOT_FAILED_PREFIX);
/** Whether a server being set up reported that a step failed (its card then offers Cancel and delete). */
export const bootFailed = (s) => Object.hasOwn(STUCK_MINS, s.state) && !!s.boot && s.boot.failed;
export function serverLines(s, offline, nowMs) {
  const ago = (iso) => agoText(iso, nowMs);
  if (Object.hasOwn(STUCK_MINS, s.state)) return [bootLine(s), ago(stepSince(s)) ? "This step started " + ago(stepSince(s)) : "", isStuck(s, nowMs) ? SLOW_WORDS : ""].filter(Boolean);
  if (s.state === "ready" && offline) return [ago(s.lastSeen) ? "Last seen " + ago(s.lastSeen) : "Not heard from yet"];
  return s.state === "orphaned" && s.kept ? ["You chose to keep it. We leave it alone."] : [];
}
// ── D#845 ON-26: Stop and Start (park and unpark) on a server's card ─────────────────────────────────────────────────────────────────────────────────────────
// The cloud reads `status` (parking, parked, starting, park_failed) and `job` (the open stop or start: its step, the step it failed at, whether a cancel is waiting). Every sentence is chosen
// here from those closed words and the closed `failure_code`; nothing the server wrote is shown. A start that failed reads `parked` with a job that has failed.
export const PARK_STEPS = ["pausing", "powering_off", "snapshotting", "verifying", "revoking", "deleting", "pruning"];
export const START_STEPS = ["creating", "booting", "registering", "running"];
/** A stop can be cancelled until the machine's access is removed (the `revoking` step). */
const PARK_CANCELLABLE = PARK_STEPS.slice(0, 4);
export const STEP_WORDS = {
  pausing: "pausing the engine at a safe point", powering_off: "powering the server off", snapshotting: "taking a snapshot", verifying: "checking the snapshot", revoking: "removing the server's access",
  deleting: "deleting the server", pruning: "removing older snapshots", creating: "creating a server from the snapshot", booting: "booting the server", registering: "waiting for the machine to register", running: "bringing the engine back",
};
export const STOP_START_LABELS = { stop: "Stop (keeps your engine, stops server billing)", "park-cancel": "Cancel", "park-retry": "Retry", start: "Start", "start-cancel": "Cancel", "start-retry": "Retry" };
export const STOP_SENTENCE = ["The engine stops at a safe point.", "A snapshot of this server is taken and checked.", "The server is deleted, so Hetzner stops billing for it. The snapshot stays in your Hetzner project and is billed to you by Hetzner.", "Press Start later to bring the server and your engine back."];
export const START_SENTENCE = "A new server is made from your snapshot in your Hetzner project, and your engine comes back on it. This needs a free engine on your plan.";
/** BUG 83: a pause that truly timed out is not a dead end: the two ways on are named. */
export const PAUSE_WAY_ON = "Press Retry to ask the engine to stop again, or Cancel to leave the server running as it was.";
export const DELETE_WAITS = "Delete isn't available while a stop or start is open. Cancel it or let it finish first.";
export const RETAIN_NOTE = "A server this start made may still exist. Hetzner keeps billing your Hetzner project for it until you press Retry or Cancel.";
export const ENGINE_FULL = "Every engine on your plan is in use";
export const ADD_ENGINE = "Add an engine";
function readJob(j) {
  if (!j || typeof j !== "object" || (j.direction !== "park" && j.direction !== "unpark")) return null;
  const known = (v) => (typeof v === "string" && Object.hasOwn(STEP_WORDS, v) ? v : "");
  return { direction: j.direction, step: known(j.step), failedStep: known(j.failed_step), cancelling: j.cancel_requested === true };
}
/** The row's `job`, present only while a stop or start is open (an absent key, never a null on the row). */
const jobField = (j) => {
  const r = readJob(j);
  return r ? { job: r } : {};
};
/** The ids of the buttons a stopping, stopped or starting server offers. */
export function stopStartActions(s) {
  const j = s.job;
  if (s.state === "parking") return j && j.direction === "park" && !j.failedStep && !j.cancelling && PARK_CANCELLABLE.includes(j.step) ? ["park-cancel"] : [];
  if (s.state === "park_failed") return ["park-retry", ...(j && !j.cancelling && PARK_CANCELLABLE.includes(j.failedStep || j.step) ? ["park-cancel"] : [])];
  if (s.state === "parked") return j && j.direction === "unpark" && j.failedStep ? ["start-retry", "start-cancel"] : j ? [] : keylessParked(s) ? [] : ["start"];
  return [];
}
const FAILURE_WORDS = {
  snapshot_missing: "The snapshot is missing at Hetzner.", snapshot_unavailable: "The snapshot isn't ready at Hetzner.", snapshot_mismatch: "The snapshot doesn't belong to this server.", snapshot_empty: "The snapshot was empty.", snapshot_not_ready: "The snapshot wasn't ready in time.",
  halt_not_applied: "The engine didn't stop in time.", park_timed_out: "The stop took too long.",
  boot_timed_out: "The new server didn't boot in time.", registration_timeout: "The new server didn't register in time.", engine_not_heard: "The engine didn't report back in time.", power_off_failed: "The server wouldn't power off.", delete_timed_out: "The server wasn't deleted in time.",
  credential_changed: "The Hetzner token that made this server isn't the connected one.", server_missing: "Hetzner no longer has the server.", server_gone: "Hetzner no longer has the server.", placement_conflict: "A project was placed on the machine meanwhile.",
};
const failureLine = (code) => (typeof code === "string" && Object.hasOwn(FAILURE_WORDS, code) ? FAILURE_WORDS[code] : typeof code === "string" && code.startsWith("hetzner_") ? HETZNER_DOWN + "." : "The step didn't finish.");
/** The lines a stopping, stopped, starting or failed server shows under its name. `failureCode` is the cloud's closed word for why it stopped. */
export function stopStartLines(s, failureCode) {
  const j = s.job;
  const at = (list, step) => (list.indexOf(step) >= 0 ? "step " + (list.indexOf(step) + 1) + " of " + list.length + ", " + STEP_WORDS[step] : "getting started");
  const waiting = j && j.cancelling ? " Cancelling…" : "";
  if (s.state === "parking") return ["Stopping: " + at(PARK_STEPS, j && j.step) + "." + waiting, DELETE_WAITS];
  if (s.state === "starting") return ["Starting: " + at(START_STEPS, j && j.step) + "." + waiting, DELETE_WAITS];
  if (s.state === "park_failed") {
    const step = (j && (j.failedStep || j.step)) || "";
    const verified = PARK_STEPS.indexOf(step) >= PARK_STEPS.indexOf("revoking");
    return ["Stopping failed" + (STEP_WORDS[step] ? " while " + STEP_WORDS[step] : "") + ". " + failureLine(failureCode), verified ? "Your snapshot is safe. The server may still exist, and Hetzner keeps billing for it until you press Retry." : "Your server still exists and is still billed.", ...(step === "pausing" ? [PAUSE_WAY_ON] : []), DELETE_WAITS];
  }
  if (s.state === "parked" && j && j.direction === "unpark" && j.failedStep) return ["Starting failed while " + STEP_WORDS[j.failedStep] + ". " + failureLine(failureCode), "Your snapshot is safe.", RETAIN_NOTE, DELETE_WAITS];
  if (keylessParked(s)) return [KEYLESS_WORDS, "Hetzner no longer bills for this server. Your snapshot stays in your Hetzner project and is billed to you by Hetzner."];
  if (s.state === "parked") return ["Stopped. Your engine is saved.", "Hetzner no longer bills for this server. Your snapshot stays in your Hetzner project and is billed to you by Hetzner."];
  return [];
}
const STOP_START_PATH = { stop: "/park", "park-cancel": "/park/cancel", "park-retry": "/park/retry", start: "/start", "start-cancel": "/start/cancel", "start-retry": "/start/retry" };
/** One Stop or Start button: resolves to { said: "" } when it was recorded (the queued job does the rest), else { said: <sentence>, engineFull } (engineFull: 402 engine_quantity, which offers Add an engine). */
export async function stopStartAct(kind, id, { call = api, signal } = {}) {
  if (!Object.hasOwn(STOP_START_PATH, kind)) return { said: actionSentence(null), engineFull: false };
  try {
    await call("POST", serverUrl(id, STOP_START_PATH[kind]), undefined, signal);
    return { said: "", engineFull: false };
  } catch (e) {
    return cancelled(e) ? { said: "", engineFull: false } : { said: actionSentence(e), engineFull: !!e && e.code === "engine_quantity" };
  }
}
export const ENGINE_ONLY_OWNER = "Only the account owner can add an engine.";
export const ENGINE_NO_PRICE = "We couldn't read the price of an engine, so nothing was added. Add an engine in Budget & Billing.";
const engineMoney = (n) => "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2));
const priceOf = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);
/** The sheet's sentence: the monthly price per engine, and that the change is prorated. */
export const engineSheetLine = (price) => "This adds one engine to your plan for " + engineMoney(price) + " a month. The charge is prorated, so you pay part of a month now, then " + engineMoney(price) + " every month until you lower it in Budget & Billing.";
/** What an engine costs and how many are paid for: { paid, price } or null. The price is plan data (the engine read Budget & Billing prints it from, else GET /api/plans), never a literal here. */
export async function readEnginePlan({ call = api, signal } = {}) {
  const now = await call("GET", "/api/v1/billing/engine", undefined, signal);
  if (!now || !Number.isInteger(now.paid_quantity) || now.paid_quantity < 0) return null;
  let price = priceOf(now.price_usd_month);
  if (price === null) {
    const plans = await call("GET", "/api/plans", undefined, signal);
    price = priceOf(plans && plans.engine_plan && plans.engine_plan.price_usd_month);
  }
  return price === null ? null : { paid: now.paid_quantity, price };
}
/** Adds one engine to the plan. Called only from the confirm sheet. It reads the plan again and refuses, without any POST, when the price can't be read or differs from the one the sheet showed. Resolves to "" when done, else the sentence. */
export async function addEngine({ call = api, signal, shownPrice } = {}) {
  try {
    const plan = await readEnginePlan({ call, signal });
    if (!plan) return ENGINE_NO_PRICE;
    if (shownPrice !== plan.price) return "The price of an engine changed. Close this and press Add an engine again.";
    await call("POST", "/api/v1/billing/engine-quantity", { quantity: plan.paid + 1 }, signal);
    return "";
  } catch (e) {
    return cancelled(e) ? "" : statusOf(e) === 403 ? ENGINE_ONLY_OWNER : "That didn't work. Add an engine in Budget & Billing.";
  }
}
const ACTION_LABELS = { "address-retry": "Try again", keep: "Keep it", "delete-orphan": "Delete it in Hetzner", retry: "Delete and retry", cancel: "Cancel and delete", delete: "Delete server", reboot: "Reboot", ...STOP_START_LABELS };
/** FU-410: the delete box accepts the name in any case, with spaces round it (the page shows names in capitals, so that is what a person copies). */
export const nameMatches = (typed, name) => String(typed).trim().toLowerCase() === String(name).trim().toLowerCase();
/** FU-408: a server that is still starting can be cancelled (it is the ordinary Delete; the cloud stops following the server and removes it at Hetzner). */
export const cancelSentence = (cost) => "This stops creating the server and deletes it and its firewall at Hetzner. It can't be undone." + COSTS(cost);
/** The buttons a server row offers, in order: [{ id, label, why }]. `why` is non-empty (and the button is disabled) for anyone but an owner or admin. */
export function serverActions(s, { stuck, isAdmin, waiting = false }) {
  // A server that waits for its certificate is not stuck: it can ask again, and it can still be cancelled.
  const ids = s.state === "orphaned" ? [s.kept ? "" : "keep", "delete-orphan"] : waiting ? ["address-retry", "cancel"] : bootFailed(s) ? ["cancel"] : stuck ? ["retry"] : Object.hasOwn(STUCK_MINS, s.state) ? ["cancel"] : s.state === "failed" ? ["delete"] : ["ready", "needs_claude_login"].includes(s.state) ? ["stop", "reboot", "delete"] : keylessParked(s) ? ["delete"] : stopStartActions(s);
  return ids.filter(Boolean).map((id) => ({ id, label: ACTION_LABELS[id], why: isAdmin ? "" : ONLY_ADMINS_ACT }));
}

/** D#845 ON-26: why a stop or start was refused (nothing was written). */
const STOP_START_REFUSALS = {
  machine_offline: "Can't stop cleanly while the machine is offline. Bring it online first",
  park_in_progress: "A stop or start is already open on this server. Cancel it or let it finish first",
  unpark_in_progress: "A start is already open on this server. Cancel it or let it finish first",
  server_not_parkable: "This server can't be stopped in its current state",
  server_not_parked: "This server isn't stopped. Refresh the list",
  server_not_startable: "This server can't be started in its current state. Refresh the list",
  snapshot_missing: "Your snapshot is missing at Hetzner. Delete the server instead",
  server_key_missing: KEYLESS_WORDS,
  park_too_late: "It's too late to cancel: the machine's access was already removed. Let the stop finish",
  no_park: "There's no stop to cancel. Refresh the list",
  no_unpark: "There's no start to cancel. Refresh the list",
  park_not_failed: "That stop hasn't failed. Refresh the list",
  unpark_not_failed: "That start hasn't failed. Refresh the list",
  engine_quantity: ENGINE_FULL,
  plan_required: "The engine needs the Engine plan. Choose it in Budget & billing",
  account_held: "Your account is on hold, so the engine can't start. Resolve the hold first",
};
const ACTION_BY_CODE = {
  ...STOP_START_REFUSALS,
  server_not_rebootable: "This server can't be restarted in its current state",
  server_gone: "Hetzner no longer has this server. Refresh the list",
  address_not_waiting: "This server isn't waiting for its public address. Refresh the list",
  address_retry_soon: "A new certificate was just asked for. Give it half an hour",
  address_busy: "This server's public address is being changed right now. Try again in a moment",
  address_refused_wait: "The last request for a certificate failed. Wait before asking again: the wait grows each time",
  address_refused_limit: "This account has sent as many certificate orders as it may in a day. The server goes on waiting; ask again later",
  address_no_more: "This server stops waiting before another certificate may be asked for. Delete it and make another later",
  address_no_certificate: "The earlier certificate was removed and no new one could be ordered, so this server has none right now",
  address_old_certificates: "Cloudflare hasn't let the earlier certificates be removed, so no new one was asked for",
  public_address_failed: "Cloudflare didn't do what was asked. Try again later",
  public_address_unnamed: "This server's public address was stored without its names. Whoever runs this site has to remove its records in Cloudflare and write the names off, then press Delete",
  not_an_orphan: "This server isn't an orphan any more. Refresh the list",
  credential_invalid: HETZNER_REFUSED + ". Remove it and add a new one",
  hetzner_unauthorized: HETZNER_REFUSED + ". Remove it and add a new one",
  hetzner_forbidden: "The Hetzner token can't do that. It needs Read & Write access",
  hetzner_locked: "Hetzner reports the item is busy. Try again in a minute",
  hetzner_invalid_input: "Hetzner refused the request. Check the server in the Hetzner Console, then try again",
  hetzner_refused: "Hetzner refused this. Check the server in the Hetzner Console (delete protection, for one), then try again",
  hetzner_protected: "Hetzner shows delete protection on this. Turn protection off in the Hetzner Console, then try again",
  public_address_elsewhere: "This server's public address was made in another Cloudflare account or zone. Whoever runs this site has to set it back, or write those names off if it is gone",
  credential_changed:"The Hetzner token that made this server isn't the connected one. Connect that token, then try again",
  server_creating: "This server is still being created. Try again in a minute",
  projects_placed: "Projects are placed on this server. Move them first, or tick the box to remove them with it",
  project_removal_unavailable: "Removing projects together with a server isn't available yet. Move them to another machine first",
  leases_not_failed: "Work on this server hasn't stopped yet. Try again in a minute",
  not_connected: "Hetzner isn't connected. Connect it first",
  not_configured: SERVERS_UNAVAILABLE,
  machine_kek_unset: SERVERS_UNAVAILABLE,
  not_managed_server: "We can only sign in to Claude for servers we made. Sign in in this machine's own terminal",
  login_in_progress: "Another Claude sign-in is already running on this server. Finish or cancel it first",
  not_supported: "This server's runner can't sign in to Claude from here yet. Update it first",
  runner_revoked: "This server's runner was removed",
  no_login_waiting: "No sign-in is waiting for a code. Start again",
  invalid_message: "That doesn't look like the code from the sign-in page. Check that you copied all of it",
  project_not_placed: "That project isn't placed on a machine any more. Refresh the list",
  project_already_placed: "That project already runs on a machine. Refresh the list",
  removal_pending: "This machine still has to finish removing that project. Try again when it is back online",
  repo_visibility_unknown: "GitHub didn't say whether that repository is public or private. Try again in a minute",
  operate_public_pending: "Operate isn't available for public repos yet. The engine can watch this repo, but won't act on it",
  machine_not_eligible: "That machine can't take this project right now",
  machine_single_project: "One project per machine: that machine is already running a project",
  placement_busy: "Another change to that machine is in progress. Try again in a moment",
  carry_pending: "The team's memory is still on its way from the last move. Wait for it, or choose Start without the memory on the Team page",
};
/** D#845 MC-9b2e: why a move with the team's memory was refused (the closed `reason` beside a 409 `state_carry_unavailable`). Nothing was moved; unticking the box moves the project without it. */
export const CARRY_REFUSALS = {
  runner_update_needed: "Update fx-runner on both machines to bring the team's memory along, or untick the box to move without it",
  machine_kek_unset: "The team's memory can't be carried right now. Untick the box to move without it, or try again later",
  no_session: "This project hasn't run on its machine yet, so there's no team memory to bring. Untick the box to move it",
  source_removed: "The old machine was removed, so it can't hand over the team's memory. Untick the box to move without it",
};
/** The sentence for a refused server action, sign-in step or move: by closed code, then by status, never the server's words. */
export function actionSentence(e) {
  const status = statusOf(e);
  if (status === 429) return SLOW_DOWN + " " + retryWords(waitSeconds(e));
  if (e && e.code === "state_carry_unavailable" && Object.hasOwn(CARRY_REFUSALS, e.reason)) return CARRY_REFUSALS[e.reason];
  if (e && Object.hasOwn(ACTION_BY_CODE, e.code)) return ACTION_BY_CODE[e.code];
  return status === 403 ? ONLY_ADMINS_ACT : status === 404 ? "That isn't on your account any more. Refresh the list" : e && typeof e.code === "string" && e.code.startsWith("hetzner_") ? HETZNER_DOWN : "That didn't work. Try again.";
}
const serverUrl = (id, tail) => SERVERS_URL + "/" + enc(id) + (tail || "");
const loginUrl = (runnerId, tail) => RUNNERS_URL + "/" + enc(runnerId) + "/claude-" + tail;
/** One action on a server: "reboot", "keep", "delete-orphan" or "delete" (`removeProjects` goes with the last only). Resolves to "" when done, else the sentence to show. */
export async function serverAct(kind, id, { call = api, signal, removeProjects = false, removeAnyway = false, onAnswer, onRefused } = {}) {
  const [method, url] = kind === "delete" ? ["DELETE", serverUrl(id, removeAnyway ? "?remove_anyway=true" : removeProjects ? "?remove_projects=true" : "")] : ["POST", serverUrl(id, "/" + kind)];
  try {
    const answer = await call(method, url, undefined, signal);
    if (onAnswer) onAnswer(answer);
    return "";
  } catch (e) {
    if (cancelled(e)) return "";
    if (onRefused && e && typeof e.code === "string") onRefused(e.code);
    return actionSentence(e);
  }
}
/** BUG 84: a delete of a real server answers only when Hetzner has finished (a minute or more), but a refusal comes back at once. Until a refusal could have come, the sheet waits. */
export const ACCEPT_GRACE_MS = 2500;
/** Runs `run` (it resolves to "" when done, else the sentence). Resolves to { said } when it answered within `graceMs`; when it did not, to { said: "", late: <promise of its answer> }, so the caller can close the sheet now and report a late refusal on the card. */
export async function answeredOrAccepted(run, graceMs = ACCEPT_GRACE_MS) {
  let timer;
  const call = Promise.resolve().then(run);
  const waited = new Promise((resolve) => { timer = setTimeout(() => resolve(null), graceMs); });
  try {
    const said = await Promise.race([call, waited]);
    return said === null ? { said: "", late: call } : { said };
  } finally {
    clearTimeout(timer);
  }
}
/** Moves a project to another machine; `carry` also brings the team's memory along (the start then waits for it). Resolves to "" when done, else the sentence. */
export async function moveProject(repoId, toRunnerId, { call = api, signal, carry = false } = {}) {
  try {
    await call("POST", RUNNERS_URL + "/repos/" + enc(repoId) + "/move", carry ? { to_runner_id: toRunnerId, carry_state: true } : { to_runner_id: toRunnerId }, signal);
    return "";
  } catch (e) {
    return cancelled(e) ? "" : actionSentence(e);
  }
}
/** D#845 FU-427: the repositories a machine may switch to: the account's installed ones from the picker, never the one it runs now, by name. */
export function switchTargets(body, currentId) {
  const repos = body && Array.isArray(body.repos) ? body.repos : null;
  if (!repos) return null;
  return repos.filter((r) => r && typeof r.id === "string" && UUID_RE.test(r.id) && r.id.toLowerCase() !== String(currentId).toLowerCase() && typeof r.name === "string" && r.name.trim() !== "")
    .map((r) => ({ id: r.id.toLowerCase(), name: r.name.trim() })).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}
/** The picker's repositories for the switch, or null when they could not be read. */
export async function loadSwitchTargets(currentId, { call = api, signal } = {}) {
  try {
    return switchTargets(await call("GET", RUNNERS_URL + "/repos/picker", undefined, signal), currentId);
  } catch {
    // fx-swallow-ok: the sheet says the list could not be loaded and offers nothing; no id or server text is shown.
    return null;
  }
}
export const SWITCH_ACTION = "Use this machine for another project";
/** The plain confirm: what stops running here and what is kept. */
export const switchSentence = (name) => name + " stops running here. Its plan and queued work are kept, and you can place it on a machine again later.";
export const jobRunningSentence = (name) => "A job for " + name + " is running. Try again when it finishes.";
/** Switches the machine's project to another repository. Resolves to "" when done, else the sentence to show (the running-job refusal names the repository it stops). */
export async function switchProject(repoId, runnerId, toRepoId, repoName, { call = api, signal } = {}) {
  try {
    await call("POST", RUNNERS_URL + "/repos/" + enc(repoId) + "/switch", { runner_id: runnerId, to_repo_id: toRepoId }, signal);
    return "";
  } catch (e) {
    if (cancelled(e)) return "";
    if (e && e.code === "project_job_running") return jobRunningSentence(repoName);
    return e && e.code === "invalid_message" ? "That didn't work. Try again." : actionSentence(e);
  }
}
/** The machines a project may move to: online, not the one it is on, and not a Standard machine that already runs a project. */
export const moveTargets = (machines, fromRunnerId) => machines.filter((m) => m.live && m.id !== fromRunnerId && !(m.tier === "standard" && m.running !== null));

/** The sign-in link is shown only when it is the one kind of address the cloud itself accepts from a machine (a test pins this to the protocol's pattern). */
export const CLAUDE_AUTH_URL = /^https:\/\/(claude\.com|claude\.ai)(?:\/cai)?\/oauth\/authorize\?[A-Za-z0-9/_\-.?=&%+]{1,2000}$/;
const LIVE_LOGIN = ["pending", "awaiting_code", "code_ready"];
const NO_LOGIN = { status: "idle", authUrl: "", words: "" };
/**
 * The newest sign-in request of a server's runner, as the panel shows it. A failure older than the server's current state is not shown again. A request that is `done` is shown only
 * when this page `watched` it (it saw the request live, or already done): a first read that finds `done` is history, as after a sign-out, when the old request is still the newest.
 */
export function readLogin(b, statusAt, watched = false) {
  const r = b && b.request;
  if (!r || typeof r !== "object" || ![...LIVE_LOGIN, "done", "failed", "expired"].includes(r.status)) return NO_LOGIN;
  if (r.status === "done" && !watched) return NO_LOGIN;
  if (!LIVE_LOGIN.includes(r.status) && Date.parse(r.expires_at) <= Date.parse(statusAt)) return NO_LOGIN; // an outcome older than the server's current state is history
  const words = r.status === "expired" || r.failure_code === "timeout" ? LINK_EXPIRED : r.failure_code === "invalid_code" ? CODE_REFUSED : ["no_token", "token_format", "token_unsaved"].includes(r.failure_code) ? TOKEN_NOT_SAVED : r.status === "failed" ? SIGNIN_FAILED : "";
  return { status: r.status, authUrl: r.status === "awaiting_code" && typeof r.auth_url === "string" && CLAUDE_AUTH_URL.test(r.auth_url) ? r.auth_url : "", words };
}
/**
 * The Claude sign-in of each server, keyed by the server's own runner id and never by a name. While a request is live it is read again every few seconds. The code is sent once
 * and not kept here. A refused step is a sentence in `error`; the panel starts again from its button.
 */
export function createSignIn({ call = api, signal, onChange = () => {}, every = 3000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const by = new Map();
  const since = new Map(); // the server's state time each runner's request is read against
  let timer = null;
  const get = (id) => by.get(id) || { ...NO_LOGIN, error: "", busy: false };
  const put = (id, patch) => {
    const was = get(id);
    const next = { ...was, ...patch };
    by.set(id, next);
    if (Object.keys(next).some((k) => next[k] !== was[k])) onChange(); // a read that finds nothing new repaints nothing, so a code being typed is never replaced
  };
  const arm = () => {
    if (timer !== null || ![...by.values()].some((v) => LIVE_LOGIN.includes(v.status))) return;
    timer = setTimer(async () => {
      timer = null;
      for (const [id, v] of [...by]) if (LIVE_LOGIN.includes(v.status)) await load(id);
      arm();
    }, every);
  };
  async function load(id, statusAt = since.get(id) || "") {
    since.set(id, statusAt);
    try {
      const was = get(id).status;
      put(id, { ...readLogin(await call("GET", loginUrl(id, "login"), undefined, signal), statusAt, LIVE_LOGIN.includes(was) || was === "done"), error: "" });
    } catch (e) {
      if (!cancelled(e)) put(id, { error: actionSentence(e) });
    }
    arm();
  }
  async function step(id, tail, body) {
    if (get(id).busy) return false;
    put(id, { busy: true, error: "" });
    try {
      await call("POST", loginUrl(id, tail), body, signal);
    } catch (e) {
      put(id, { busy: false, ...(cancelled(e) ? {} : { error: actionSentence(e) }) });
      return false;
    }
    put(id, { busy: false });
    return true;
  }
  return {
    get, load,
    /** The server list shows this runner signed in, so what this page saw of its request is spent: a later sign-out starts clean. Repaints nothing. */
    forget(id) { by.delete(id); since.delete(id); },
    async start(id, purpose) { if (await step(id, "login", purpose === undefined ? undefined : { purpose })) await load(id); },
    async sendCode(id, code) { if (await step(id, "login/code", { code })) await load(id); },
    logout: (id) => step(id, "logout"),
    stop() { if (timer !== null) clearTimer(timer); timer = null; },
  };
}

// ── D#845 ON-19c2: the GitHub sign-in of a managed server. The address and the code are shown only in the two exact shapes the cloud accepts; every sentence is chosen here by closed code. ──────────
/** The one address GitHub's device sign-in uses, and the shape of its code (a test pins both to the protocol's patterns). */
export const GH_DEVICE_URL = /^https:\/\/github\.com\/login\/device$/;
export const GH_USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
export const GH_LOGOUT_SENTENCE = "GitHub is signed out on this server when it next checks in. Work that needs GitHub waits until you sign in again.";
const GH_LINK_LOST = "GitHub's sign-in link didn't come through. Start again.";
const GH_UNFINISHED = "The GitHub sign-in didn't finish. Start again.";
export const GH_FAILURE_WORDS = {
  already_signed_in: "This machine is already signed in to GitHub. Sign out first, then try again.",
  setup_git_failed: "GitHub sign-in worked, but connecting git to it did not, so private repositories could not be fetched. The sign-in was undone. Try again.",
  signout_failed: "Signing out of GitHub didn't work. Try again, or sign out in this machine's own terminal.",
  start_failed: "GitHub sign-in couldn't start on this server. Try again.",
  busy: "This server is already working on a sign-in. Try again in a minute.",
  gh_missing: "GitHub's command line isn't installed on this server.",
  gh_untrusted: "GitHub's command line was found on this server but was not started, because it or a folder above it can be changed by other users. Remove group and other write permission from it and its folders (chmod g-w,o-w), or install it system-wide, then try again.",
  unsupported_platform: "GitHub sign-in isn't available on this server.",
  not_managed: "GitHub sign-in isn't available on this server.",
  bad_link: GH_LINK_LOST, no_link: GH_LINK_LOST, link_refused: GH_LINK_LOST, link_unsent: GH_LINK_LOST, invalid_relay: GH_LINK_LOST,
  login_failed: GH_UNFINISHED,
  timeout: "That sign-in code expired. Start again.",
  cancelled: "Sign-in cancelled.",
};
const GH_LIVE = ["pending", "awaiting_code"];
const NO_GH = { status: "idle", url: "", code: "", words: "" };
/** The newest GitHub sign-in request, as the panel shows it. A done is shown only when this page watched it; an outcome older than the server's state, or a failure whose request has lapsed and was not watched, is history. */
export function readGhLogin(b, statusAt, watched = false, nowMs = Date.now()) {
  const r = b && b.request;
  if (!r || typeof r !== "object" || ![...GH_LIVE, "done", "failed", "expired"].includes(r.status)) return NO_GH;
  if (r.status === "done" && !watched) return NO_GH;
  if (!GH_LIVE.includes(r.status) && Date.parse(r.expires_at) <= Date.parse(statusAt)) return NO_GH;
  // A failure is the newest outcome only while its own request could still be the live one. Older than that, a later sign-in (made at the machine's own terminal, or through a request this page never saw) may have succeeded without it, and an unwatched failure is history.
  if (r.status === "failed" && !watched && Date.parse(r.expires_at) <= nowMs) return NO_GH;
  const words = r.status === "expired" ? GH_FAILURE_WORDS.timeout : r.status === "failed" || r.failure_code === "invalid_relay" ? (Object.hasOwn(GH_FAILURE_WORDS, r.failure_code) ? GH_FAILURE_WORDS[r.failure_code] : GH_UNFINISHED) : "";
  const shown = r.status === "awaiting_code" && GH_DEVICE_URL.test(r.device_url) && GH_USER_CODE.test(r.user_code);
  return { status: r.status, url: shown ? r.device_url : "", code: shown ? r.user_code : "", words };
}
const ghUrl = (id, tail) => RUNNERS_URL + "/" + enc(id) + "/gh-" + tail;
const ghSentence = (e) => (e && ["not_managed_server", "not_supported"].includes(e.code) ? GH_FAILURE_WORDS.unsupported_platform : actionSentence(e));
/** The GitHub sign-in of each server by runner id: start, cancel, sign out, and a read that repeats every few seconds while a request is live. */
export function createGhSignIn({ call = api, signal, onChange = () => {}, every = 3000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const by = new Map();
  const since = new Map();
  let timer = null;
  const get = (id) => by.get(id) || { ...NO_GH, error: "", busy: false };
  const put = (id, patch) => {
    const was = get(id);
    const next = { ...was, ...patch };
    by.set(id, next);
    if (Object.keys(next).some((k) => next[k] !== was[k])) onChange();
  };
  const arm = () => {
    if (timer !== null || ![...by.values()].some((v) => GH_LIVE.includes(v.status))) return;
    timer = setTimer(async () => {
      timer = null;
      for (const [id, v] of [...by]) if (GH_LIVE.includes(v.status)) await load(id);
      arm();
    }, every);
  };
  async function load(id, statusAt = since.get(id) || "") {
    since.set(id, statusAt);
    try {
      const was = get(id).status;
      put(id, { ...readGhLogin(await call("GET", ghUrl(id, "login"), undefined, signal), statusAt, GH_LIVE.includes(was) || was === "done"), error: "" });
    } catch (e) {
      if (!cancelled(e)) put(id, { error: ghSentence(e) });
    }
    arm();
  }
  async function step(id, tail) {
    if (get(id).busy) return false;
    put(id, { busy: true, error: "" });
    try {
      await call("POST", ghUrl(id, tail), undefined, signal);
    } catch (e) {
      put(id, { busy: false, ...(cancelled(e) ? {} : { error: ghSentence(e) }) });
      return false;
    }
    put(id, { busy: false });
    return true;
  }
  return {
    get, load,
    async start(id) { if (await step(id, "login")) await load(id); },
    async cancel(id) { if (await step(id, "login/cancel")) await load(id); },
    logout: (id) => step(id, "logout"),
    stop() { if (timer !== null) clearTimer(timer); timer = null; },
  };
}
