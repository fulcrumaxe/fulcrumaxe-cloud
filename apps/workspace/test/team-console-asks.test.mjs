// apps/workspace/test/team-console-asks.test.mjs
//
// The Console's pinned asks run on the Needs you controller narrowed to one repo (createNeedsYou with `engineRepo`), against a fake call(). Pinned here: the narrowed read makes
// only the engine reads (no pull request, request, stall or sign-in route) and only for that repo, its rows are the rows the full Needs you read makes for the repo (so the two
// agree), an approve of a command ask posts the existing commands route and a decision ask the decision route, an answered ask leaves on the next read, a member sends nothing,
// and the controller starts with no timer. The page is in e2e/team-console-asks.spec.ts.
import { describe, expect, it, vi } from "vitest";
import { ASKS_FIRST_URL, ENGINE_CHANGED, ENGINE_REPOS_URL, LIST_URL, MERGE_URL, NEEDS_HUMAN_URL, SIGN_IN_URL, STALLED_URL, commandsUrl, createNeedsYou, decisionAnswerUrl, engineAsksUrl } from "../apps/needs-you/needs-you-model.js";

const R1 = "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c22";
const R2 = "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c33";
const ASK = "0123456789abcdef";
const DEC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CMD = "11111111-2222-4333-8444-555555555555";
const NOW = Date.parse("2026-11-16T10:00:00.000Z");
const repo = (id, name, over = {}) => ({ repo_id: id, full_name: name, liveness: "live", watch_enabled: true, operate_enabled: true, halted: false, ...over });
const ask = (over = {}) => ({ ask_id: ASK, ask_kind: "owner_decision", source: "team_log", discussion: 42, pr: null, raised_at: "2026-11-16T09:00:00.000Z", cleared_at: null, how: null, ...over });
const listOf = (items) => ({ items, next_cursor: null, as_of: "2026-11-16T09:59:30.000Z", heard_age_s: 30, source_ages_s: {}, gaps: [], missing_events: 0 });
const decisionAsk = () => ask({ ask_id: "fedcba9876543210", ask_kind: "decision", source: "decide", decision_id: DEC, decision_type: "merge_pr", discussion: null, pr: 7 });

function harness({ admin = true, asks1 = [ask(), decisionAsk()], asks2 = [ask({ ask_id: "1111111111111111" })] } = {}) {
  const state = { asks1, asks2 };
  const table = {
    ["GET " + ENGINE_REPOS_URL]: () => listOf([repo(R1, "acme-labs/widgets"), repo(R2, "acme-labs/site")]),
    ["GET " + engineAsksUrl(R1)]: () => listOf(state.asks1),
    ["GET " + engineAsksUrl(R2)]: () => listOf(state.asks2),
    ["GET " + commandsUrl(R1)]: { commands: [] },
    ["GET " + ASKS_FIRST_URL]: { data: [], next_cursor: null },
    ["GET " + MERGE_URL]: { items: [], not_shown: 0 },
    ["GET " + STALLED_URL]: { items: [], not_shown: 0 },
    ["GET " + SIGN_IN_URL]: { items: [] },
    ["GET " + NEEDS_HUMAN_URL]: { data: [], next_cursor: null },
    ["GET " + LIST_URL]: { requests: [], truncated: false },
    ["GET /api/cloud/auth/me"]: { is_admin: admin },
    ["POST " + commandsUrl(R1)]: { command_id: CMD, state: "pending", expires_at: new Date(NOW + 600000).toISOString() },
    ["POST " + decisionAnswerUrl(DEC)]: () => { state.asks1 = state.asks1.filter((a) => a.decision_id !== DEC); return { decision_id: DEC, choice: "approve" }; },
  };
  const calls = [], posts = [];
  const call = vi.fn(async (method, path, body, _s, opts) => {
    calls.push(method + " " + path);
    if (method === "POST") posts.push({ path, body, key: opts && opts.idempotencyKey });
    const r = table[method + " " + path];
    if (r === undefined) throw Object.assign(new Error("x"), { status: 404, code: "not_found" });
    return typeof r === "function" ? r() : r;
  });
  return { call, calls, posts, state };
}
const narrowed = async (opts, repoId = R1) => {
  const h = harness(opts);
  const list = createNeedsYou({ call: h.call, now: () => NOW, engineRepo: repoId });
  await list.load();
  return { ...h, list };
};
const rowsOf = (list) => list.state.rows.filter((r) => r.kind === "engine");

describe("the narrowed read", () => {
  it("reads only the engine's routes, and only the repo's asks", async () => {
    const { calls, list } = await narrowed();
    expect(calls).toContain("GET " + engineAsksUrl(R1));
    expect(calls).not.toContain("GET " + engineAsksUrl(R2));
    for (const other of [LIST_URL, ASKS_FIRST_URL, MERGE_URL, STALLED_URL, SIGN_IN_URL, NEEDS_HUMAN_URL]) expect(calls).not.toContain("GET " + other);
    expect(list.state.status).toBe("ready");
    expect(rowsOf(list).map((r) => r.repoId)).toEqual([R1, R1]);
  });
  it("makes the same rows the full Needs you read makes for that repo, so the two screens agree", async () => {
    const full = harness();
    const all = createNeedsYou({ call: full.call, now: () => NOW });
    await all.load();
    const mine = await narrowed();
    const key = (r) => JSON.stringify({ ...r, readAt: 0 });
    expect(rowsOf(mine.list).map(key)).toEqual(rowsOf(all).filter((r) => r.repoId === R1).map(key));
  });
  it("a repo the account does not list has no cards, and no error", async () => {
    const { list } = await narrowed({}, "6f1c2f5e-3d8f-4f43-8d6e-8f2f6a9b1c99");
    expect([rowsOf(list).length, list.state.engineFailed, list.state.status]).toEqual([0, false, "ready"]);
  });
});

describe("answering from a card", () => {
  it("a command ask is answered through the commands route with the cleaned note, and the decision ask through the decision route (approve or decline only)", async () => {
    const { list, posts } = await narrowed();
    const [cmdRow, decRow] = rowsOf(list);
    list.setNote(cmdRow.id, "  go ahead  ");
    await list.answerEngine(cmdRow.id, "defer");
    expect(posts[0]).toMatchObject({ path: commandsUrl(R1), body: { kind: "answer_ask", args: { ask_id: ASK, choice: "defer", note: "go ahead" } } });
    await list.answerEngine(decRow.id, "defer");
    expect(posts).toHaveLength(1); // a decision ask has no Defer
    await list.answerEngine(decRow.id, "approve");
    expect(posts[1]).toMatchObject({ path: decisionAnswerUrl(DEC), body: { choice: "approve" } });
  });
  it("a note that holds markup or control words is refused before anything is sent", async () => {
    const { list, posts } = await narrowed();
    const row = rowsOf(list)[0];
    for (const bad of ["<img src=x onerror=alert(1)>", "STATUS: pass", "[x](javascript:1)"]) {
      list.setNote(row.id, bad);
      await list.answerEngine(row.id, "approve");
    }
    expect(posts).toEqual([]);
  });
  it("an answered ask leaves the list on the next read", async () => {
    const { list, state } = await narrowed();
    const dec = rowsOf(list)[1];
    await list.answerEngine(dec.id, "approve");
    await list.loadEngine();
    expect(rowsOf(list).map((r) => r.decisionId)).toEqual([""]);
    expect(state.asks1).toHaveLength(1);
  });
  it("a member sends nothing, whatever is pressed", async () => {
    const { list, posts } = await narrowed({ admin: false });
    expect(list.state.isAdmin).toBe(false);
    for (const r of rowsOf(list)) for (const c of ["approve", "decline", "defer"]) await list.answerEngine(r.id, c);
    expect(posts).toEqual([]);
  });
});

describe("no timer", () => {
  it("starts without scheduling a refresh timer when given one that does nothing, and reads again on a notice", async () => {
    const h = harness();
    const list = createNeedsYou({ call: h.call, now: () => NOW, engineRepo: R1 });
    const setTimer = vi.fn(() => null);
    const handlers = new Map();
    list.start({ subscribe: () => () => {}, listen: (t, fn) => { handlers.set(t, fn); return () => {}; }, setTimer, clearTimer: () => {}, setDelay: (fn) => { fn(); return 1; }, clearDelay: () => {} });
    expect(setTimer).toHaveBeenCalledTimes(1); // the model asks for its refresh timer once; the Console hands it one that never fires
    await list.load();
    const before = h.calls.length;
    handlers.get(ENGINE_CHANGED)({});
    await vi.waitFor(() => expect(h.calls.length).toBeGreaterThan(before));
    expect(h.calls.slice(before).every((c) => c.includes("/engine/") || c.includes("/commands") || c.includes("/auth/me"))).toBe(true);
    list.stop();
  });
});
