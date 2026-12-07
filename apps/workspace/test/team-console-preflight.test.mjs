// apps/workspace/test/team-console-preflight.test.mjs
//
// The Console's repository settings check, no DOM: the fail-closed read of the route's answer, the link rule and the words for a failed ask. The page (button, rows, re-check, other repo)
// is in e2e/team-console-preflight.spec.ts.
import { describe, expect, it } from "vitest";
import { PWORDS, failureWords, githubLink, readPreflight } from "../apps/team/team-console-preflight.js";

const check = (id, status, over = {}) => ({ id, status, message: "A sentence for " + id + ".", link: "https://github.com/acme/site/settings", ...over });
const all = (s) => ({ checks: ["squash_merge", "discussions", "branch_rulesets", "classic_protection"].map((id) => check(id, s)) });

describe("readPreflight", () => {
  it("reads the four rows in the order the checks are listed, with the word for each status", () => {
    const r = readPreflight({ checks: [check("classic_protection", "unknown"), check("discussions", "fix"), check("squash_merge", "ok"), check("branch_rulesets", "ok")] });
    expect(r.rows.map((x) => [x.id, x.status, x.word])).toEqual([
      ["squash_merge", "ok", "OK"], ["discussions", "fix", "Change needed"], ["branch_rulesets", "ok", "OK"], ["classic_protection", "unknown", "Couldn't check"],
    ]);
  });
  it("summarises: a change needed first, then what could not be checked, then all in place", () => {
    expect(readPreflight(all("ok")).summary).toBe(PWORDS.allOk);
    expect(readPreflight(all("ok")).tone).toBe("ok");
    const one = { checks: [check("squash_merge", "fix"), check("discussions", "unknown")] };
    expect(readPreflight(one).summary).toBe("1 setting needs a change before the engine can work here.");
    expect(readPreflight(one).tone).toBe("fix");
    expect(readPreflight(all("fix")).summary).toBe("4 settings need a change before the engine can work here.");
    expect(readPreflight({ checks: [check("classic_protection", "unknown")] }).summary).toBe("1 setting could not be checked from here; open its page to confirm.");
    expect(readPreflight(all("unknown")).tone).toBe("unknown");
  });
  it("never reads a row it cannot place as ok: an unknown id, status or an empty sentence is dropped, and no row at all is a failed read", () => {
    const r = readPreflight({ checks: [check("squash_merge", "ok"), check("made_up", "ok"), check("discussions", "fine"), check("branch_rulesets", "ok", { message: "" }), 7, null] });
    expect(r.rows.map((x) => x.id)).toEqual(["squash_merge"]);
    expect(readPreflight({ checks: [check("made_up", "ok")] })).toBeNull();
    expect(readPreflight({ checks: [] })).toBeNull();
    expect(readPreflight({})).toBeNull();
    expect(readPreflight(null)).toBeNull();
    expect(readPreflight([])).toBeNull();
    expect(readPreflight("ok")).toBeNull();
  });
  it("keeps a link only when it is an https://github.com/ address", () => {
    expect(readPreflight({ checks: [check("squash_merge", "fix")] }).rows[0].link).toBe("https://github.com/acme/site/settings");
    for (const bad of ["http://github.com/acme/site", "https://github.com.evil.test/x", "https://evil.test/github.com/", "javascript:alert(1)", "//github.com/x", "https://user:pw@github.com/x", "", null, 5, {}]) {
      expect(githubLink(bad), String(bad)).toBe("");
    }
    expect(readPreflight({ checks: [check("squash_merge", "fix", { link: "javascript:alert(1)" })] }).rows[0].link).toBe("");
  });
  it("keeps a hostile sentence as the text it is (it is drawn as a text node)", () => {
    const hostile = '<img src=x onerror="window.__pwned=1"> **bold**';
    expect(readPreflight({ checks: [check("squash_merge", "fix", { message: hostile })] }).rows[0].message).toBe(hostile);
  });
});

describe("failureWords", () => {
  it("is a fixed sentence per refusal, whatever the server wrote", () => {
    expect(failureWords({ status: 409, code: "no_installation", message: "x" })).toBe(PWORDS.noInstall);
    expect(failureWords({ status: 429, code: "rate_limited", message: "x" })).toBe(PWORDS.limited);
    expect(failureWords({ status: 503, code: "github_unavailable", message: "<b>boom</b>" })).toBe(PWORDS.failed);
    expect(failureWords({ status: 404, code: "not_found", message: "x" })).toBe(PWORDS.failed);
    expect(failureWords(new Error("offline"))).toBe(PWORDS.failed);
    expect(failureWords(undefined)).toBe(PWORDS.failed);
  });
});
