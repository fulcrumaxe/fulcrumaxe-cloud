// apps/workspace/test/team-link.test.mjs
//
// The Console deep link of an engine email: the Team app's strict parser (apps/team/team-link.js), the shell's keep-and-restore across the sign-in redirect (core/deep-link.js),
// the linked item's lookup (apps/team/team-console-item.js, against a fake call()), and the halt refusal that asks for a new sign-in. The page is in e2e/team-console-link.spec.ts.
import { describe, expect, it, vi } from "vitest";
import { LINK_KEY, linkHash, parseLink, returnHash, stashLink } from "../apps/team/team-link.js";
import { TEAM_LINK_KEY, isTeamLink, openTeamLinkWhenReady, stashTeamLink, takeTeamLink } from "../shell/core/deep-link.js";
import { IWORDS, itemUrls, resolveItem } from "../apps/team/team-console-item.js";
import { HALT_WORDS, haltFailure } from "../apps/team/team-operate.js";

const REPO = "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c22";
const ASK = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CMD = "11111111-2222-4333-8444-555555555555";
const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), m }; };

describe("parseLink", () => {
  it("reads a repo link and an item link", () => {
    expect(parseLink("#/team/console?repo=" + REPO)).toEqual({ repo: REPO, item: null, valid: true });
    expect(parseLink("#/team/console?repo=" + REPO + "&item=ask:" + ASK)).toEqual({ repo: REPO, item: { kind: "ask", id: ASK }, valid: true });
    expect(parseLink("#/team/console?repo=" + REPO + "&item=command:" + CMD).item).toEqual({ kind: "command", id: CMD });
  });
  it("is null for anything that is not a Console link, and never partly follows a bad one", () => {
    for (const bad of ["", "#/other", "#/team/console/x?repo=" + REPO, 5, null, undefined, "#/team/console?" + "a".repeat(400)]) expect(parseLink(bad)).toBeNull();
    // A bad repo, a second repo, an unknown key, a kind that has no card, or an id that is not a uuid: the link is invalid and names no item.
    expect(parseLink("#/team/console?repo=nope").valid).toBe(false);
    expect(parseLink("#/team/console")).toEqual({ repo: "", item: null, valid: false });
    expect(parseLink("#/team/console?repo=" + REPO + "&repo=" + REPO).valid).toBe(false);
    expect(parseLink("#/team/console?repo=" + REPO + "&x=1").valid).toBe(false);
    for (const item of ["halt:" + ASK, "ask:123", "ask:", "ask", "ask:" + ASK + "x", "ASK:" + ASK]) expect(parseLink("#/team/console?repo=" + REPO + "&item=" + item)).toMatchObject({ valid: false, item: null });
  });
  it("linkHash is what parseLink reads back", () => {
    for (const item of [null, { kind: "ask", id: ASK }, { kind: "command", id: CMD }]) expect(parseLink(linkHash(REPO, item))).toEqual({ repo: REPO, item, valid: true });
  });
});

describe("returnHash", () => {
  it("keeps the item only while the repo it was linked in is still selected", () => {
    const linked = { repo: REPO, item: { kind: "ask", id: ASK } };
    expect(returnHash(REPO, linked)).toBe(linkHash(REPO, linked.item));
    expect(returnHash("6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c33", linked)).toBe(linkHash("6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c33", null));
    expect(returnHash(REPO, null)).toBe(linkHash(REPO, null));
  });
});

describe("keeping the link across the sign-in", () => {
  it("the app keeps only a well-formed link, in canonical form", () => {
    const s = store();
    expect(stashLink("#/team/console?repo=nope", s)).toBe(false);
    expect(s.m.size).toBe(0);
    expect(stashLink(linkHash(REPO, { kind: "ask", id: ASK }), s)).toBe(true);
    expect(s.m.get(LINK_KEY)).toBe("#/team/console?repo=" + REPO + "&item=ask:" + ASK);
    expect(stashLink(linkHash(REPO, null), { setItem() { throw new Error("full"); } })).toBe(false); // storage refused: nothing thrown
  });
  it("the shell and the app use one key and one shape of link", () => {
    expect(TEAM_LINK_KEY).toBe(LINK_KEY);
    for (const h of [linkHash(REPO, null), linkHash(REPO, { kind: "command", id: CMD })]) expect(isTeamLink(h)).toBe(true);
    for (const h of ["#/team/other", "#/team/console?repo=<script>", "", "#/team/console?" + "a".repeat(400), 3]) expect(isTeamLink(h)).toBe(false);
  });
  it("stashTeamLink keeps the page's own link; takeTeamLink returns it once and removes it", () => {
    const s = store();
    const win = { location: { hash: linkHash(REPO, { kind: "ask", id: ASK }) }, sessionStorage: s };
    expect(stashTeamLink(win)).toBe(true);
    expect(takeTeamLink(win)).toBe(win.location.hash);
    expect(takeTeamLink(win)).toBe("");
    expect(stashTeamLink({ ...win, location: { hash: "#/x" } })).toBe(false);
    s.setItem(TEAM_LINK_KEY, "#/team/console?repo=<b>");
    expect(takeTeamLink(win)).toBe(""); // a value that is not a link is dropped, not restored
  });
  it("after the sign-in the stashed link is put back in the address and the Team app is opened on it; a link in the address wins over the stash", () => {
    vi.useFakeTimers();
    const mk = (hash, stashed) => {
      const s = store();
      if (stashed) s.setItem(TEAM_LINK_KEY, stashed);
      const win = { location: { hash, pathname: "/", search: "" }, sessionStorage: s, history: { replaceState: vi.fn((_a, _b, url) => { win.location.hash = url.slice(1 + url.indexOf("#") - 1); }) }, currentStep: "DESKTOP", FULCWM: { open: vi.fn() }, setTimeout, addEventListener: vi.fn() };
      return win;
    };
    const a = mk("", linkHash(REPO, { kind: "ask", id: ASK }));
    openTeamLinkWhenReady(a);
    vi.runAllTimers();
    expect(a.history.replaceState).toHaveBeenCalledTimes(1);
    expect(a.FULCWM.open).toHaveBeenCalledWith("team", { link: linkHash(REPO, { kind: "ask", id: ASK }) });
    const b = mk(linkHash(REPO, null), linkHash(REPO, { kind: "ask", id: ASK }));
    openTeamLinkWhenReady(b);
    vi.runAllTimers();
    expect(b.history.replaceState).not.toHaveBeenCalled();
    expect(b.FULCWM.open).toHaveBeenCalledWith("team", { link: linkHash(REPO, null) });
    const c = mk("#/something-else");
    openTeamLinkWhenReady(c);
    vi.runAllTimers();
    expect(c.FULCWM.open).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("the linked item", () => {
  const ago = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const ask = (over = {}) => ({ ask_id: "0123456789abcdef", ask_kind: "owner_decision", source: "team_log", discussion: 42, pr: null, raised_at: ago(30), cleared_at: null, how: null, decision_id: null, decision_type: null, ...over });
  const fake = (table) => vi.fn(async (_m, url) => { const v = table[url]; if (v instanceof Error) throw v; if (v === undefined) throw Object.assign(new Error("x"), { status: 404 }); return v; });
  it("an open ask is found by its decision id or its ask id", async () => {
    const call = fake({ [itemUrls.asks(REPO)]: { items: [ask({ source: "decide", decision_id: ASK, decision_type: "engine_merge", pr: 7 })] } });
    expect(await resolveItem(call, REPO, { kind: "ask", id: ASK })).toMatchObject({ kind: "open", askId: "0123456789abcdef" });
    const byAsk = fake({ [itemUrls.asks(REPO)]: { items: [ask({ ask_id: ASK })] } });
    expect((await resolveItem(byAsk, REPO, { kind: "ask", id: ASK })).kind).toBe("open");
  });
  it("a settled ask opens read-only with when it was settled and how, and no name the read does not carry", async () => {
    const call = fake({ [itemUrls.asks(REPO)]: { items: [ask({ source: "decide", decision_id: ASK, decision_type: "engine_merge", cleared_at: ago(5), how: "answered_cloud" })] } });
    const r = await resolveItem(call, REPO, { kind: "ask", id: ASK });
    expect(r).toMatchObject({ kind: "settled", cloud: true });
    expect(r.at).toMatch(/^\d\d:\d\d$/);
    expect(Object.keys(r)).not.toContain("by");
    expect(IWORDS.cleared(r.at)).toContain(r.at);
  });
  it("a decision waiting in Needs you is offered there; an id nobody has, in any read, is missing", async () => {
    const call = fake({ [itemUrls.asks(REPO)]: { items: [] }, [itemUrls.decisions()]: { data: [{ id: ASK, label: "Merge a pull request" }], next_cursor: null } });
    expect(await resolveItem(call, REPO, { kind: "ask", id: ASK })).toEqual({ kind: "decision", label: "Merge a pull request" });
    const none = fake({ [itemUrls.asks(REPO)]: { items: [] }, [itemUrls.decisions()]: { data: [], next_cursor: null } });
    expect(await resolveItem(none, REPO, { kind: "ask", id: ASK })).toEqual({ kind: "missing" });
  });
  it("another account's repo or a refused read is missing (the person cannot see it), and a server failure is failed, never missing", async () => {
    for (const status of [404, 403]) expect(await resolveItem(fake({ [itemUrls.asks(REPO)]: Object.assign(new Error("x"), { status }) }), REPO, { kind: "ask", id: ASK })).toEqual({ kind: "missing" });
    expect(await resolveItem(fake({ [itemUrls.asks(REPO)]: Object.assign(new Error("x"), { status: 500 }) }), REPO, { kind: "ask", id: ASK })).toEqual({ kind: "failed" });
    expect(await resolveItem(fake({ [itemUrls.commands(REPO)]: Object.assign(new Error("x"), { status: 0, name: "AbortError" }) }), REPO, { kind: "command", id: CMD })).toEqual({ kind: "aborted" });
  });
  it("a command is drawn from its closed kind and state, and an unknown id is missing", async () => {
    const call = fake({ [itemUrls.commands(REPO)]: { commands: [{ id: CMD, kind: "pause_loop", state: "not_confirmed", note: "<b>x</b>" }] } });
    expect(await resolveItem(call, REPO, { kind: "command", id: CMD })).toEqual({ kind: "command", label: "Pause loop", state: "not confirmed by the machine" });
    expect(await resolveItem(call, REPO, { kind: "command", id: ASK })).toEqual({ kind: "missing" });
    const odd = fake({ [itemUrls.commands(REPO)]: { commands: [{ id: CMD, kind: "<script>", state: "x" }] } });
    expect(await resolveItem(odd, REPO, { kind: "command", id: CMD })).toEqual({ kind: "command", label: IWORDS.command, state: "" });
  });
});

describe("clearing a halt with an old sign-in", () => {
  it("says to sign in again, only for a clear and only for the route's own code", () => {
    expect(haltFailure({ status: 403, code: "reauth_required" }, true)).toBe(HALT_WORDS.reauth);
    expect(HALT_WORDS.reauth).toBe("Sign in again to clear the halt");
    expect(haltFailure({ status: 403, code: "insufficient_role" }, true)).toBe(HALT_WORDS.clearForbidden);
    expect(haltFailure({ status: 403, code: "reauth_required" }, false)).toBe(HALT_WORDS.haltForbidden);
  });
});
