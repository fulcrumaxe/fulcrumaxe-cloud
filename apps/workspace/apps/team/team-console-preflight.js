// The Console's repository settings check: whether the settings of the repo the Team app is showing would stop the engine (squash merge, Discussions, branch rules that need an
// approving review or named status checks). One button asks the cloud's `POST /api/v1/repos/{id}/preflight` and the answer is listed as one row per check with a plain sentence and a link
// to the GitHub page where it is changed; "Check again" asks once more after the person has changed something. Lazily imported by team-console.js with import(); not a boot file.
//  - Rules, as in team-console.js: every string is a text node (h() children), never markup. The sentence is the cloud's own fixed text, but it is still drawn as text, and a link is drawn only
//    when it is an https://github.com/ address. Nothing is read until the button is pressed: no timer, no notice, no read on open. A result belongs to the repo it was asked for: choosing
//    another repo drops it (an answer that arrives late for a repo no longer shown is dropped too).
//  - A check the cloud could not see is "Couldn't check", never "OK". A failed ask says so and keeps whatever was shown before.
import { api } from "../_lib/api.js";
import { h } from "../_lib/dom.js";

export const PWORDS = {
  heading: "Repository settings", intro: "Checks that this repository's GitHub settings let the engine open Discussions and pull requests and squash-merge them.",
  check: "Check settings", again: "Check again", running: "Checking the settings",
  ok: "OK", fix: "Change needed", unknown: "Couldn't check", open: "Open on GitHub", opens: " (opens in a new tab)",
  allOk: "Everything the engine needs from this repository's settings is in place.",
  fixes: (n) => (n === 1 ? "1 setting needs a change before the engine can work here." : n + " settings need a change before the engine can work here."),
  unknowns: (n) => (n === 1 ? "1 setting could not be checked from here; open its page to confirm." : n + " settings could not be checked from here; open their pages to confirm."),
  failed: "The settings could not be checked. Try again.",
  noInstall: "The GitHub App is not installed on this repository, so its settings can't be read. Install it from the Repos app first.",
  limited: "Too many checks in a row. Wait a minute and try again.",
};
const IDS = ["squash_merge", "discussions", "branch_rulesets", "classic_protection"];
const STATUSES = ["ok", "fix", "unknown"];
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** An https://github.com/ address as given, or "" for anything else (a link is drawn only when it is one). */
export function githubLink(v) {
  if (typeof v !== "string") return "";
  try { const u = new URL(v); return u.protocol === "https:" && u.hostname === "github.com" && u.username === "" && u.password === "" ? u.href : ""; } catch { return ""; } // fx-swallow-ok: text that is not an address is no link
}

/** The route's body as rows, or null when it does not have the documented shape (a failed read, never an empty list). Rows come in the order the check list names them. */
export function readPreflight(raw) {
  if (!isObj(raw) || !Array.isArray(raw.checks)) return null;
  const rows = raw.checks.filter((c) => isObj(c) && IDS.includes(c.id) && STATUSES.includes(c.status) && typeof c.message === "string" && c.message !== "")
    .map((c) => ({ id: c.id, status: c.status, word: PWORDS[c.status], message: c.message, link: githubLink(c.link) }));
  if (!rows.length) return null;
  rows.sort((a, b) => IDS.indexOf(a.id) - IDS.indexOf(b.id));
  const fix = rows.filter((r) => r.status === "fix").length, unknown = rows.filter((r) => r.status === "unknown").length;
  return { rows, summary: fix ? PWORDS.fixes(fix) : unknown ? PWORDS.unknowns(unknown) : PWORDS.allOk, tone: fix ? "fix" : unknown ? "unknown" : "ok" };
}

/** The sentence for a failed ask: a fixed word per code, nothing the server wrote. */
export function failureWords(e) {
  if (e && e.status === 409 && e.code === "no_installation") return PWORDS.noInstall;
  if (e && e.status === 429) return PWORDS.limited;
  return PWORDS.failed;
}

/** Draws the check into `host`. `deps.call` is api() by default; `deps.signal` ends everything when the Team app closes. */
export function mountPreflight(host, { signal, call = api } = {}) {
  let repoId = "", ver = 0, result = null, busy = false, error = "";
  const status = h("p", { class: "tm-muted", role: "status", "data-testid": "tc-pre-status" });
  const summary = h("p", { class: "tc-pre-summary", "data-testid": "tc-pre-summary" });
  const list = h("ul", { class: "tm-list", role: "list", "data-testid": "tc-pre-list" });
  const button = h("button", { type: "button", class: "tc-pre-btn", "data-testid": "tc-pre-run", onClick: () => run() }, PWORDS.check);
  const heading = h("h3", { class: "tm-sub", id: "tc-pre-h" }, PWORDS.heading);
  const section = h("section", { class: "tm-panel tc-pre", "aria-labelledby": "tc-pre-h", "data-testid": "tc-pre" }, heading, h("p", { class: "tm-muted" }, PWORDS.intro), button, status, summary, list);
  section.hidden = true;
  host.replaceChildren(section);

  const row = (r) => h("li", { class: "tm-item tc-pre-row", "data-testid": "tc-pre-row", "data-check": r.id, "data-status": r.status },
    h("span", { class: "tm-state", "data-testid": "tc-pre-word" }, r.word), " ", h("span", { "data-testid": "tc-pre-message" }, r.message),
    r.link ? h("p", { class: "tc-pre-link" }, h("a", { class: "tc-pre-a", href: r.link, target: "_blank", rel: "noopener noreferrer", "data-testid": "tc-pre-open" }, PWORDS.open, h("span", { class: "tc-sr" }, PWORDS.opens))) : null);

  function paint() {
    section.hidden = repoId === "";
    const text = busy ? PWORDS.running : error;
    status.textContent = text; status.hidden = text === "";
    button.textContent = result ? PWORDS.again : PWORDS.check;
    button.disabled = busy;
    summary.textContent = result ? result.summary : ""; summary.hidden = !result;
    if (result) summary.setAttribute("data-tone", result.tone);
    list.replaceChildren(...(result ? result.rows.map(row) : []));
    list.hidden = !result;
  }
  async function run() {
    if (repoId === "" || busy) return;
    const id = repoId, mine = ++ver;
    busy = true; error = "";
    paint();
    try {
      const body = readPreflight(await call("POST", "/api/v1/repos/" + encodeURIComponent(id) + "/preflight", undefined, signal));
      if (mine !== ver) return;
      if (body) result = body; else error = PWORDS.failed;
    } catch (e) {
      if ((signal && signal.aborted) || (e && e.name === "AbortError") || mine !== ver) return;
      error = failureWords(e);
    }
    busy = false;
    paint();
  }
  return {
    /** The repo the Console is showing; "" when it is not shown. Another repo starts clean: its answer is not this one's. */
    show(id) {
      if (id === repoId) return;
      repoId = id; ver += 1; result = null; busy = false; error = "";
      paint();
    },
    destroy() { ver += 1; repoId = ""; host.replaceChildren(); },
  };
}
