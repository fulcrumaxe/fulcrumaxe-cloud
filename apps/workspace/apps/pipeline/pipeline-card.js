/**
 * Two sections of an item's card: what the reviewers found, and the panel discussion. pipeline-insight.js loads this when a card has one of them to show, so it costs
 * nothing at boot. Every model text is drawn as text only; the server has redacted and cut the reviewers' findings.
 */
import { h } from "../_lib/dom.js";

/** The panel discussion of the card model, built with the card's own `fold`. */
export function panelBlock(m, { fold, sentences }) {
  const row = (c) => fold(c.key, false, { class: "pl-ins-comment", "data-testid": "pl-comment" }, [h("strong", null, c.who), " — ", h("span", { class: "pl-muted" }, c.preview)], h("pre", { class: "pl-ins-text" }, c.body));
  const round = (title, rows) => (rows.length ? h("div", { class: "pl-ins-round", "data-testid": "pl-round" }, h("h4", { class: "pl-ins-round-title" }, title + " (" + rows.length + ")"), rows.map(row)) : null);
  return fold("panel", false, { class: "pl-ins-panel", "data-testid": "pl-panel" }, [h("strong", null, "Panel discussion"), " · " + m.commentCount + " comment" + (m.commentCount === 1 ? "" : "s")], m.commentsTruncated ? h("p", { class: "pl-muted" }, sentences.olderComments) : [], round("Round 1", m.rounds.round1), round("Challenge round", m.rounds.challenge));
}

const VERDICT_WORDS = { pass: "passed", unproven: "said needs fix, without proof", "not-counted": "passed, but it did not count", "needs-fix": "asked for changes", fail: "could not approve this", unverifiable: "could not check everything", running: "is still reviewing", none: "gave no verdict" };

const words = (v) => (typeof v === "string" ? v : "");
const lines = (v) => (Array.isArray(v) ? v.filter((l) => typeof l === "string" && l !== "") : []);
const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
const andMore = (n) => (n ? "and " + n + " more" : "");
const cannotShow = (n, whose = "") => (n ? n + (n === 1 ? " finding" : " findings") + whose + " cannot be shown here." : "");

/** The model of the list. `open` is true while someone on the newest commit did not pass, or an earlier run there asked for changes. Null when there is nothing to show. */
export function reviewRounds(list, roleWord) {
  const rounds = (Array.isArray(list) ? list : [])
    .filter((r) => r && Array.isArray(r.reviewers) && r.reviewers.length > 0)
    .map((r, i) => ({
      title: (i === 0 ? "Latest review" : "Earlier review") + (/^[0-9a-f]{7,40}$/.test(words(r.head)) ? " of commit " + r.head.slice(0, 7) : ""),
      reviewers: r.reviewers.map((p) => {
        const findings = lines(p.findings);
        const verdict = Object.hasOwn(VERDICT_WORDS, words(p.verdict)) ? p.verdict : "none";
        const passed = verdict === "pass" || verdict === "unproven";
        // The second reviewer's unproven points are notes: they are listed and hold nothing back.
        const notes = p.role === "debater" && passed ? findings.length + count(p.findings_more) + count(p.findings_unshown) : 0;
        const unshown = count(p.findings_unshown);
        const unverified = lines(p.unverified);
        return {
          title: roleWord(p.role) + " " + VERDICT_WORDS[verdict] + (notes ? (verdict === "pass" ? " with " : "; ") + notes + (notes === 1 ? " note" : " notes") : ""),
          passed,
          findings,
          more: andMore(count(p.findings_more)),
          unshown: cannotShow(unshown),
          uncounted: verdict === "not-counted" ? "The project's dependencies did not install, or could not be checked, where it ran." : "",
          // Said only of a reviewer that answered and gave nothing at all: never of one with no verdict, one still at work, or one whose findings cannot be shown.
          none: (verdict === "needs-fix" || verdict === "fail") && findings.length + unshown === 0 ? "No findings listed." : "",
          unverified,
          earlier: p.earlier_asked_changes === true ? "An earlier run on the same commit asked for changes." : "",
          earlierFindings: lines(p.earlier_findings),
          earlierMore: andMore(count(p.earlier_findings_more)),
          // With nothing to list, the line says why: they cannot be shown, or there were none.
          earlierRest: cannotShow(count(p.earlier_findings_unshown), " from that run") || (lines(p.earlier_findings).length + count(p.earlier_findings_more) === 0 ? "That run listed no findings." : ""),
          notChecked: words(p.not_checked) === "" ? "" : "Did not check: " + p.not_checked,
          summary: words(p.summary),
        };
      }),
    }));
  return rounds.length === 0 ? null : { rounds, open: rounds[0].reviewers.some((p) => !p.passed || p.earlier !== "") };
}

/** The foldable section, built with the card's own `fold`. */
export function reviewsBlock(list, { fold, roleWord }) {
  const model = reviewRounds(list, roleWord);
  if (model === null) return [];
  const bullets = (id, items) => h("ul", { class: "pl-ins-feed" }, items.map((f) => h("li", { "data-testid": id }, f)));
  const reviewer = (r) =>
    h(
      "div",
      { "data-testid": "pl-reviewer" },
      h("strong", null, r.title),
      r.uncounted ? h("p", { "data-testid": "pl-not-counted" }, r.uncounted) : [],
      r.findings.length ? bullets("pl-finding", r.findings) : [],
      r.more ? h("p", { class: "pl-muted" }, r.more) : [],
      r.unshown ? h("p", { "data-testid": "pl-findings-unshown" }, r.unshown) : [],
      r.none ? h("p", { class: "pl-muted" }, r.none) : [],
      r.unverified.length ? [h("p", null, "Could not check:"), bullets("pl-unverified", r.unverified)] : [],
      r.earlier
        ? [
            h("p", { "data-testid": "pl-earlier-needs-fix" }, r.earlier),
            r.earlierFindings.length ? bullets("pl-earlier-finding", r.earlierFindings) : [],
            r.earlierMore ? h("p", { class: "pl-muted" }, r.earlierMore) : [],
            r.earlierRest ? h("p", { "data-testid": "pl-earlier-rest" }, r.earlierRest) : [],
          ]
        : [],
      r.notChecked ? h("p", { "data-testid": "pl-not-checked" }, r.notChecked) : [],
      r.summary ? h("p", { class: "pl-muted" }, r.summary) : []
    );
  const round = (x) => h("div", { class: "pl-ins-round", "data-testid": "pl-review-round" }, h("h4", { class: "pl-ins-round-title" }, x.title), x.reviewers.map(reviewer));
  return fold("reviews", model.open, { class: "pl-ins-panel", "data-testid": "pl-reviews" }, [h("strong", null, "What the reviewers found")], model.rounds.map(round));
}
