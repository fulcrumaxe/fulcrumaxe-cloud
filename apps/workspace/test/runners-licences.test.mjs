// D#6: the licences a machines-only deployment shows in Machines. The read against a fake call(), and the words. The DOM in the built shell is in e2e/machines-only.spec.ts.
import { describe, expect, it } from "vitest";
import { BUY_FAILED, BUY_REFUSED, BUY_WORDS, LICENCES_URL, NO_LICENCE_YET, PAID_ONCE, createLicences, licenceLine, licenceSection, readLicences, readReturn } from "../apps/runners/runners-workspaces.js";

const h = (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat(Infinity).filter(Boolean) });
const text = (node) => (typeof node === "string" ? node : node.kids.map(text).join(" "));
const NOW = Date.parse("2027-01-15T12:00:00Z");
const licence = (more) => ({ id: "l1", kind: "personal", people: 1, servers: 1, servers_used: 0, granted_at: "2027-01-01T00:00:00Z", expires_at: null, taken_back: false, ...more });
const answer = (data, personal = false) => ({ for_sale: { personal, business: false }, data });
const line = (more) => licenceLine(readLicences(answer([licence(more)])).items[0], NOW);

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
