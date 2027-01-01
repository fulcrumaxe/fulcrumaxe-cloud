// D#6: the licences a machines-only deployment shows in Machines. The read against a fake call(), and the words. The DOM in the built shell is in e2e/machines-only.spec.ts.
import { describe, expect, it } from "vitest";
import { OWN_BAD, OWN_FAILED, OWN_HELP, OWN_LICENSED, OWN_NO_TEXT, OWN_OPEN, OWN_PERSONAL, OWN_REFUSED, BUY_FAILED, BUY_REFUSED, BUY_WORDS, LICENCES_URL, NO_LICENCE_YET, PAID_ONCE, RETURNED, WAIT_PAUSES, createLicences, licenceLine, licenceSection, readLicences, readReturn } from "../apps/runners/runners-workspaces.js";

const h = (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat(Infinity).filter(Boolean) });
const text = (node) => (typeof node === "string" ? node : node.kids.map(text).join(" "));
const NOW = Date.parse("2027-01-15T12:00:00Z");
const licence = (more) => ({ id: "l1", kind: "personal", people: 1, servers: 1, servers_used: 0, granted_at: "2027-01-01T00:00:00Z", expires_at: null, taken_back: false, ...more });
const answer = (data, personal = false) => ({ for_sale: { personal, business: false }, data });
const line = (more) => licenceLine(readLicences(answer([licence(more)])).items[0], NOW);

describe("a server of your own", () => {
  const NUMBER = "11111111-2222-4333-8444-555555555555";
  const owned = (more, data) => ({ ...answer(data || [licence(more)]), own_server: true, own_server_ask: true });
  const find = (node, id) => (typeof node === "string" ? null : node.props["data-testid"] === id ? node : node.kids.map((k) => find(k, id)).find(Boolean) || null);
  const show = (licences) => licenceSection(h, licences.state, NOW, () => {}, () => {}, licences);
  const store = async (post, list = () => owned({})) => {
    const calls = [];
    const licences = createLicences({ call: async (method, url, body) => { calls.push([method, url, body]); return method === "GET" ? list() : post(); } });
    await licences.load();
    return { licences, calls };
  };

  it("is offered only where the cloud says so, and only while a place is free", async () => {
    const off = await store(undefined, () => answer([licence({})]));
    expect(find(show(off.licences), "runners-own-open")).toBeNull();
    const full = await store(undefined, () => owned({ servers_used: 1 }));
    expect(find(show(full.licences), "runners-own-open")).toBeNull();
    const free = await store();
    expect(text(find(show(free.licences), "runners-own-open"))).toBe(OWN_OPEN);
    free.licences.open("l1");
    const form = text(show(free.licences));
    expect(form).toContain(OWN_HELP);
    expect(form).toContain(OWN_PERSONAL);
  });

  it("sends the number as typed, trimmed, shows the text from the list, and asks once at a time", async () => {
    let release;
    let signed = false;
    const { licences, calls } = await store(() => new Promise((r) => (release = r)),
      () => owned({ servers_used: signed ? 1 : 0, installations: signed ? [{ installation: NUMBER, text: "signed-text", added_at: "2027-01-15T12:00:00Z" }] : [] }));
    licences.open("l1");
    licences.type("l1", "  " + NUMBER.toUpperCase() + " ");
    const first = licences.ask("l1");
    await licences.ask("l1");
    signed = true;
    release({ installation: NUMBER, text: "signed-text" });
    await first;
    expect(calls.filter((c) => c[0] === "POST")).toEqual([["POST", LICENCES_URL + "/l1/installations", { installation: NUMBER }]]);
    expect(find(show(licences), "runners-own-text").props.value).toBe("signed-text");
    expect([licences.state.own.open, licences.state.own.said, licences.draft("l1")]).toEqual(["", "", ""]);
  });

  it("refuses what is no installation number without asking, and words a refusal by its code alone", async () => {
    const { licences, calls } = await store(async () => ({}));
    licences.open("l1");
    licences.type("l1", "my server");
    await licences.ask("l1");
    expect(licences.state.own.said).toBe(OWN_BAD);
    expect(calls.filter((c) => c[0] === "POST")).toEqual([]);
    for (const [code, words] of [...Object.entries(OWN_REFUSED), ["something_new", OWN_FAILED]]) {
      const refused = await store(async () => { throw Object.assign(new Error("server text that must never be shown"), { code }); });
      await refused.licences.ask("l1", NUMBER);
      expect(text(find(show(refused.licences), "runners-own-said")), code).toBe(words);
      expect(refused.calls.filter((c) => c[0] === "GET").length, code).toBe(2); // the place may be taken now
    }
  });

  it("offers no text under a licence with an end date, and says when it ends", async () => {
    const dated = await store(undefined, () => owned({ expires_at: "2031-01-05T12:00:00Z", servers: 2, servers_used: 1, installations: [{ installation: NUMBER, text: null, licensed: false, added_at: "2027-01-15T12:00:00Z" }] }));
    const shown = show(dated.licences);
    expect(text(find(shown, "runners-own-ends"))).toBe("This licence ends on 5 January 2031; it can't be used on a server you set up yourself.");
    for (const id of ["runners-own-again", "runners-own-text", "runners-own-open"]) expect(find(shown, id)).toBeNull();
  });

  it("tells a member that a server is licensed, with no text and nothing to ask for", async () => {
    const member = await store(undefined, () => ({ ...owned({ servers: 3, servers_used: 2, installations: [{ installation: NUMBER, text: null, licensed: true, added_at: "2027-01-15T12:00:00Z" }, { installation: NUMBER.replace(/.$/, "0"), text: null, licensed: false, added_at: "2027-01-15T12:00:00Z" }] }), own_server_ask: false }));
    const shown = show(member.licences);
    expect(find(shown, "runners-own-open")).toBeNull();
    expect(text(find(shown, "runners-own-licensed"))).toBe(OWN_LICENSED);
    for (const id of ["runners-own-again", "runners-own-text"]) expect(find(shown, id)).toBeNull();
  });

  it("shows the text it just received when the list cannot be read again", async () => {
    let reads = 0;
    const { licences } = await store(async () => ({ installation: NUMBER, text: "signed-text" }), () => {
      if (reads++) throw new Error("offline");
      return owned({});
    });
    await licences.ask("l1", NUMBER);
    expect(find(show(licences), "runners-own-text").props.value).toBe("signed-text");
  });

  it("asks again for a listed server that has no text, and gives no text under a taken back licence", async () => {
    const row = (more) => () => owned({ servers_used: 1, installations: [{ installation: NUMBER, text: null, added_at: "2027-01-15T12:00:00Z" }], ...more });
    const live = await store(async () => ({ installation: NUMBER, text: "t" }), row({}));
    expect(text(show(live.licences))).toContain(OWN_NO_TEXT);
    expect(find(show(live.licences), "runners-own-again")).not.toBeNull();
    const gone = await store(undefined, row({ taken_back: true }));
    const shown = show(gone.licences);
    expect(text(shown)).toContain(NUMBER);
    for (const id of ["runners-own-again", "runners-own-text", "runners-own-open"]) expect(find(shown, id)).toBeNull();
  });
});

describe("licences", () => {
  it("words a licence by its places, and says when no new server can be made under it", () => {
    expect(line({})).toEqual({ text: "Personal licence: 0 of 1 server in use.", bad: false });
    expect(line({ kind: "business", people: 5, servers: 2, servers_used: 2 }).text).toBe("Business licence for up to 5 people: 2 of 2 servers in use.");
    expect(line({ taken_back: true })).toEqual({ text: "Personal licence: taken back. No new server can be made under it; servers you already have keep working.", bad: true });
    expect(line({ expires_at: "2027-01-15T11:00:00Z" }).text).toContain(": ended.");
    expect(line({ expires_at: "2027-02-01T00:00:00Z" }).text).toContain("in use");
  });

  it("leaves out a licence with a fact missing, and takes nothing else for a list", () => {
    expect(readLicences(answer([licence({ servers: undefined }), licence({ kind: "other" })])).items).toEqual([]);
    for (const not of [null, {}, { data: [] }, { for_sale: {} }]) expect(readLicences(not)).toBeNull();
  });

  it("reads the list, keeps the last good answer when a later read fails, and says so when there never was one", async () => {
    const calls = [];
    let fail = true;
    const licences = createLicences({ call: async (method, url) => { calls.push(method + " " + url); if (fail) throw new Error("no"); return answer([licence({})]); } });
    await licences.load();
    expect(licences.state.status).toBe("error");
    fail = false;
    await licences.load();
    fail = true;
    await licences.load();
    expect([licences.state.status, licences.state.items.length]).toEqual(["ready", 1]);
    expect(calls).toEqual(Array(3).fill("GET " + LICENCES_URL));
  });

  it("shows a sentence for none, a line for each, and no null or price", async () => {
    const show = (data) => text(licenceSection(h, { status: "ready", ...readLicences(answer(data, true)) }, NOW, () => {}));
    expect(show([])).toBe(["Licences", NO_LICENCE_YET, PAID_ONCE, BUY_WORDS.personal].join(" "));
    const two = show([licence({}), licence({ id: "l2", taken_back: true })]);
    expect(two).toContain("0 of 1 server in use.");
    expect(two).toContain("taken back.");
    expect(two).not.toMatch(/null|undefined|NaN|[$€£]/);
  });
});

describe("buying a licence", () => {
  const STRIPE = "https://checkout.stripe.com/c/pay/cs_test_1";
  const ready = async (post) => {
    const calls = [];
    const gone = [];
    const licences = createLicences({
      call: async (method, url, body) => {
        calls.push([method, url, body]);
        return method === "GET" ? answer([], true) : post();
      },
      go: (url) => gone.push(url),
      origin: "https://app.example",
    });
    await licences.load();
    return { licences, calls, gone };
  };
  const find = (node, id) => (typeof node === "string" ? null : node.props["data-testid"] === id ? node : node.kids.map((k) => find(k, id)).find(Boolean) || null);

  it("has a button only for what is for sale", () => {
    const show = (forSale) => licenceSection(h, { status: "ready", forSale, items: [], busy: false, said: "", returned: "" }, NOW, () => {}, () => {});
    const none = show({ personal: false, business: false });
    expect([find(none, "runners-buy-personal"), find(none, "runners-buy-business")]).toEqual([null, null]);
    expect(text(none)).not.toContain("checkout");
    expect(find(show({ personal: true, business: false }), "runners-buy-business")).toBeNull();
    expect(text(find(show({ personal: false, business: true }), "runners-buy-business"))).toBe(BUY_WORDS.business);
  });

  it("goes to Stripe's page with paths on this app, and takes one press at a time", async () => {
    let release;
    const { licences, calls, gone } = await ready(() => new Promise((resolve) => (release = resolve)));
    const first = licences.buy("personal");
    await licences.buy("business");
    release({ url: STRIPE });
    await first;
    expect(calls.filter((c) => c[0] === "POST")).toEqual([["POST", LICENCES_URL + "/checkout", { kind: "personal", success_path: "/?licence=done", cancel_path: "/?licence=cancelled" }]]);
    expect(gone).toEqual([STRIPE]);
    await licences.load();
    expect(licences.state.busy).toBe(false);
  });

  it("goes nowhere else, and words a refusal by its code alone", async () => {
    for (const url of ["https://evil.example/pay", "http://checkout.stripe.com/x", "javascript:alert(1)", undefined]) {
      const { licences, gone } = await ready(async () => ({ url }));
      await licences.buy("personal");
      expect([gone, licences.state.said, licences.state.busy]).toEqual([[], BUY_FAILED, false]);
    }
    for (const [code, words] of [...Object.entries(BUY_REFUSED), ["something_new", BUY_FAILED], ["toString", BUY_FAILED]]) {
      const { licences } = await ready(async () => { throw Object.assign(new Error("server text that must never be shown"), { code }); });
      await licences.buy("personal");
      expect(licences.state.said, code).toBe(words);
    }
  });

  it("reads which way the person came back, and nothing else from the address", () => {
    expect([readReturn("?licence=done"), readReturn("?a=1&licence=cancelled"), readReturn("?licence=paid"), readReturn("?licence=done<script>"), readReturn("")]).toEqual(["done", "cancelled", "", "", ""]);
  });
});

describe("waiting for a payment to be confirmed", () => {
  // A page whose clock the test winds: one timer at a time, and a tab it can hide.
  function tab({ hidden = false, before } = {}) {
    const page = { pauses: [], timers: [], shown: null, isHidden: hidden };
    page.later = (fn, ms) => { page.pauses.push(ms); page.timers.push(fn); return fn; };
    page.cancel = (t) => { page.timers = page.timers.filter((x) => x !== t); };
    page.hidden = () => page.isHidden;
    page.whenShown = (fn) => { page.shown = fn; return () => (page.shown = null); };
    const kept = new Map(before ? [["fx.licences.before", JSON.stringify({ account: "ns-a", ids: before })]] : []);
    const store = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
    const tick = async () => { page.timers.shift()(); await new Promise((r) => setTimeout(r)); };
    return { page, store, kept, tick };
  }
  function waiting(options, rows = () => []) {
    const t = tab(options);
    const seen = { reads: 0 };
    const ac = new AbortController();
    const licences = createLicences({ call: async () => { seen.reads += 1; return answer(rows(seen.reads)); }, returned: "done", page: t.page, store: t.store, now: () => NOW, signal: ac.signal, who: async () => (options && "who" in options ? options.who : "ns-a") });
    return { ...t, seen, ac, licences };
  }
  const shows = (licences) => text(licenceSection(h, licences.state, NOW, () => {}));

  it("reads again with growing pauses, for two minutes at most, then stops and says what to do", async () => {
    const w = waiting();
    await w.licences.load();
    expect(shows(w.licences)).toContain(RETURNED.done);
    while (w.page.timers.length) await w.tick();
    expect(w.page.pauses).toEqual(WAIT_PAUSES);
    expect(WAIT_PAUSES.every((p, i) => i === 0 || p >= WAIT_PAUSES[i - 1])).toBe(true);
    expect(WAIT_PAUSES.reduce((a, b) => a + b)).toBeLessThanOrEqual(120000);
    expect(w.seen.reads).toBe(WAIT_PAUSES.length + 1);
    expect(shows(w.licences)).toContain(RETURNED.unconfirmed);
    await w.licences.load(); // Refresh after that reads once and starts no new waiting
    expect(w.page.timers).toEqual([]);
  });

  it("stops as soon as a licence that was not there before appears, and not for an old one", async () => {
    const old = licence({ id: "old", granted_at: "2027-01-15T11:59:00Z" });
    const w = waiting({ before: ["old"] }, (n) => (n < 3 ? [old] : [licence({ id: "new" }), old]));
    await w.licences.load();
    await w.tick();
    expect(w.licences.state.returned).toBe("done");
    await w.tick();
    expect([w.licences.state.returned, w.page.timers.length, w.kept.size]).toEqual(["arrived", 0, 0]);
  });

  it("says nothing about a payment when another account, or one that can't be told, comes back in the tab", async () => {
    for (const who of ["ns-b", "", undefined]) {
      const theirs = licence({ id: "theirs", granted_at: "2027-01-15T11:59:00Z" });
      const w = waiting({ before: ["mine"], who }, () => [theirs]);
      await w.licences.load();
      await w.licences.load();
      expect([w.licences.state.returned, w.page.timers.length, w.kept.size], String(who)).toEqual(["", 0, 0]);
      expect(shows(w.licences)).not.toMatch(/payment/i);
    }
  });

  it("without the kept list, takes only a licence made within the hour, and never a taken back one", async () => {
    const w = waiting({}, (n) => (n === 1 ? [licence({}), licence({ id: "b", granted_at: "2027-01-15T11:59:00Z", taken_back: true })] : [licence({ id: "c", granted_at: "2027-01-15T11:59:00Z" })]));
    await w.licences.load();
    expect(w.licences.state.returned).toBe("done");
    await w.tick();
    expect(w.licences.state.returned).toBe("arrived");
  });

  it("reads nothing while the tab is hidden, and once when it is shown again", async () => {
    const w = waiting({ hidden: true });
    await w.licences.load();
    await w.tick();
    expect([w.seen.reads, w.page.timers.length]).toEqual([1, 0]);
    w.page.isHidden = false;
    w.page.shown();
    await new Promise((r) => setTimeout(r));
    expect([w.seen.reads, w.page.timers.length]).toEqual([2, 1]);
  });

  it("leaves no timer behind when the window closes, and waits only after a paid checkout", async () => {
    const w = waiting();
    await w.licences.load();
    await w.licences.load(); // a second read adds no second timer
    expect(w.page.timers.length).toBe(1);
    w.ac.abort();
    expect(w.page.timers).toEqual([]);
    for (const returned of ["", "cancelled"]) {
      const t = tab();
      await createLicences({ call: async () => answer([]), returned, page: t.page, store: t.store }).load();
      expect(t.page.timers, returned).toEqual([]);
    }
  });

  it("keeps which licences there were when the browser leaves for Stripe", async () => {
    const t = tab();
    const licences = createLicences({ call: async (method) => (method === "GET" ? answer([licence({})], true) : { url: "https://checkout.stripe.com/c/pay/x" }), page: t.page, store: t.store, go: () => {}, who: async () => "ns-a" });
    await licences.load();
    await licences.buy("personal");
    expect(JSON.parse(t.kept.get("fx.licences.before"))).toEqual({ account: "ns-a", ids: ["l1"] });
  });
});
