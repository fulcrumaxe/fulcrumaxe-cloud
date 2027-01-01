// PH-3.13 H6c-2: the shell-wide deletion banner, with a tiny fake document and a fake apiFetch.
// States: not pending, pending (owner, admin, member), cancelled, API error, re-auth needed.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { LICENCES_UNKNOWN, licenceWarning } from "../apps/account/licences-go.js";
import { CHANGED_EVENT, createDeletionBanner, dueWords } from "../shell/core/deletion-banner.js";

function fakeEl(tag) {
  const el = { tag, children: [], attrs: {}, className: "", textContent: "", handlers: {}, disabled: false, removed: false };
  el.setAttribute = (k, v) => { el.attrs[k] = v; };
  el.appendChild = (c) => { el.children.push(c); return c; };
  el.addEventListener = (t, f) => { el.handlers[t] = f; };
  el.remove = () => { el.removed = true; if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); };
  return el;
}
function world(account) {
  const body = fakeEl("body");
  body.insertBefore = (c) => { c.parent = body; body.children.unshift(c); };
  const dl = new Map();
  const doc = { createElement: fakeEl, body, hidden: false, addEventListener: (t, f) => dl.set(t, f), removeEventListener: (t) => dl.delete(t), dl };
  const listeners = new Map();
  const win = {
    CustomEvent: class { constructor(t) { this.type = t; } },
    addEventListener: (t, f) => listeners.set(t, f),
    removeEventListener: (t) => listeners.delete(t),
    dispatchEvent: (e) => listeners.get(e.type)?.(e),
    listeners,
  };
  const w = { account, cancels: 0, cancelAnswer: null, fail: false };
  const apiFetch = vi.fn(async (path) => {
    if (w.fail) throw new TypeError("offline");
    if (path === "/api/v1/account/delete/cancel") {
      w.cancels++;
      if (w.cancelAnswer) return w.cancelAnswer;
      w.account.deletion_due_at = null;
      return { ok: true, json: async () => ({ subscription: "none", still_paused: false }) };
    }
    return { ok: true, json: async () => w.account };
  });
  return { w, doc, win, dl, body, apiFetch, banner: createDeletionBanner({ doc, win, apiFetch }) };
}
const text = (el, id) => {
  const walk = (n) => (n.attrs?.["data-testid"] === id ? n : n.children?.map(walk).find(Boolean));
  return walk(el);
};
const DUE = "2027-01-19T12:00:00.000Z";
const flush = () => new Promise((r) => setTimeout(r, 0));
const err = (status, code) => ({ ok: false, status, json: async () => ({ error: { code, message: "SECRET-SERVICE-TEXT" } }) });

describe("deletion banner: every state", () => {
  it("not pending: nothing is shown", async () => {
    const t = world({ deletion_due_at: null, your_role: "owner" });
    await t.banner.refresh();
    expect(t.body.children).toHaveLength(0);
  });

  it("pending: shows a formatted date, never the raw timestamp, with Cancel deletion for an owner and an admin", async () => {
    for (const role of ["owner", "admin"]) {
      const t = world({ deletion_due_at: DUE, your_role: role });
      await t.banner.refresh();
      const bar = t.body.children[0];
      const words = text(bar, "deletion-banner-text").textContent;
      expect(words).toBe(`This account will be deleted on ${dueWords(DUE)}.`);
      expect(words).not.toMatch(/T12:00|2027-01|undefined|null|NaN/);
      expect(text(bar, "deletion-banner-cancel").textContent).toBe("Cancel deletion");
    }
  });

  it("pending: a member sees the date and no Cancel button", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "member" });
    await t.banner.refresh();
    expect(text(t.body.children[0], "deletion-banner-text")).toBeTruthy();
    expect(text(t.body.children[0], "deletion-banner-cancel")).toBeFalsy();
  });

  it("an unreadable date is not shown as a banner", async () => {
    const t = world({ deletion_due_at: "not a date", your_role: "owner" });
    await t.banner.refresh();
    expect(t.body.children).toHaveLength(0);
  });

  it("cancelled: Cancel removes the bar, tells the rest of the shell, and a later refresh agrees", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "owner" });
    t.banner.start();
    await flush();
    text(t.body.children[0], "deletion-banner-cancel").handlers.click();
    await flush();
    expect(t.w.cancels).toBe(1);
    expect(t.body.children).toHaveLength(0);
    await t.banner.refresh();
    expect(t.body.children).toHaveLength(0);
  });

  it("the Account window's announcement re-reads the account (pending appears, then goes)", async () => {
    const t = world({ deletion_due_at: null, your_role: "owner" });
    t.banner.start();
    await flush();
    t.w.account.deletion_due_at = DUE;
    t.win.dispatchEvent(new t.win.CustomEvent(CHANGED_EVENT));
    await flush();
    expect(t.body.children).toHaveLength(1);
    t.w.account.deletion_due_at = null;
    t.win.dispatchEvent(new t.win.CustomEvent(CHANGED_EVENT));
    await flush();
    expect(t.body.children).toHaveLength(0);
  });

  it("API error on cancel: the bar stays and says so in our words, never the server's", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "owner" });
    await t.banner.refresh();
    t.w.cancelAnswer = err(502, "internal_error");
    text(t.body.children[0], "deletion-banner-cancel").handlers.click();
    await flush();
    const note = text(t.body.children[0], "deletion-banner-note").textContent;
    expect(note).toBe("We could not cancel the deletion. Try again.");
    expect(note).not.toContain("SECRET");
    expect(text(t.body.children[0], "deletion-banner-cancel")).toBeTruthy();
  });

  it("a late Cancel answer after the bar was cleared never brings it back (error, 409 or success)", async () => {
    for (const answer of [err(502, "internal_error"), err(409, "no_deletion_pending"), { ok: true, json: async () => ({}) }]) {
      const t = world({ deletion_due_at: DUE, your_role: "owner" });
      t.banner.start();
      await flush();
      let release;
      t.w.cancelAnswer = new Promise((r) => { release = r; });
      text(t.body.children[0], "deletion-banner-cancel").handlers.click();
      t.w.account.deletion_due_at = null;
      t.win.dispatchEvent(new t.win.CustomEvent(CHANGED_EVENT));
      await flush();
      expect(t.body.children).toHaveLength(0);
      release(answer);
      await flush();
      expect(t.body.children).toHaveLength(0);
    }
  });

  it("a network failure on cancel keeps the bar and says so; a failing read keeps what is on screen", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "owner" });
    await t.banner.refresh();
    t.w.fail = true;
    text(t.body.children[0], "deletion-banner-cancel").handlers.click();
    await flush();
    expect(text(t.body.children[0], "deletion-banner-note").textContent).toBe("We could not cancel the deletion. Try again.");
    await t.banner.refresh();
    expect(t.body.children).toHaveLength(1);
  });

  it("re-auth needed: says to sign in again", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "admin" });
    await t.banner.refresh();
    t.w.cancelAnswer = err(403, "reauth_required");
    text(t.body.children[0], "deletion-banner-cancel").handlers.click();
    await flush();
    expect(text(t.body.children[0], "deletion-banner-note").textContent).toMatch(/sign in again/);
  });

  it("someone else already changed it: says so and re-reads the account", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "owner" });
    await t.banner.refresh();
    t.w.cancelAnswer = err(409, "no_deletion_pending");
    t.w.account.deletion_due_at = null;
    text(t.body.children[0], "deletion-banner-cancel").handlers.click();
    await flush();
    await flush();
    expect(t.body.children).toHaveLength(0);
  });

  it("destroy removes the bar and the listener", async () => {
    const t = world({ deletion_due_at: DUE, your_role: "owner" });
    t.banner.start();
    await flush();
    t.banner.destroy();
    expect(t.body.children).toHaveLength(0);
    expect(t.win.listeners.size).toBe(0);
    expect(t.dl.size).toBe(0);
  });

  it("re-reads when the tab becomes visible or focused again", async () => {
    const t = world({ deletion_due_at: null, your_role: "owner" });
    t.banner.start();
    await flush();
    t.w.account.deletion_due_at = DUE;
    t.dl.get("visibilitychange")();
    await flush();
    expect(t.body.children).toHaveLength(1);
    t.w.account.deletion_due_at = null;
    t.win.listeners.get("focus")();
    await flush();
    expect(t.body.children).toHaveLength(0);
  });

  it("does not subscribe to the live client", () => {
    expect(readFileSync(new URL("../shell/core/deletion-banner.js", import.meta.url), "utf8")).not.toMatch(/onRefresh|\bon\(/);
  });
});

describe("Account window deletion section", () => {
  const src = readFileSync(new URL("../apps/account/account-app.js", import.meta.url), "utf8");
  it("warns that the keys are disconnected now and not reconnected by cancelling", () => {
    expect(src).toContain("Requesting deletion disconnects your model key, Vercel token and Hetzner token now; cancelling will not reconnect them.");
  });
  it("tells the shell banner after a request and after a cancel", () => {
    expect(src.match(/fulc:account-deletion-changed/g)).toHaveLength(2);
  });
  it("says before the confirmation how many Machines licences go with the account, and nothing when there are none", async () => {
    const held = { taken_back: false, expires_at: null };
    const answer = (data) => async () => ({ data });
    expect(await licenceWarning(answer([]))).toBe("");
    expect(await licenceWarning(answer([{ ...held, taken_back: true }, { ...held, expires_at: "2020-01-01T00:00:00.000Z" }]))).toBe("");
    expect(await licenceWarning(answer([held]))).toBe("This account has 1 Machines licence. It goes with the account and can't be got back.");
    expect(await licenceWarning(answer([held, held, { ...held, taken_back: true }]))).toBe("This account has 2 Machines licences. They go with the account and can't be got back.");
    expect(await licenceWarning(async () => Promise.reject(Object.assign(new Error("x"), { status: 404 })))).toBe("");
    expect(await licenceWarning(async () => Promise.reject(new Error("offline")))).toBe(LICENCES_UNKNOWN);
    expect(src).toContain("ac-delete-licences");
    // The warning sits above the confirmation, and the button waits for the answer.
    expect(src.indexOf("role === \"owner\" ? licenceBox")).toBeGreaterThan(0);
    expect(src.indexOf("role === \"owner\" ? licenceBox")).toBeLessThan(src.indexOf("deleteLabel, deleteInput, deleteButton"));
    expect(src).toContain("deleting || !licencesKnown ||");
  });
  it("types the server's confirm text (GitHub login, else name, else the phrase), not a local guess", () => {
    expect(src).toContain("deletion_confirm_text");
  });
});
