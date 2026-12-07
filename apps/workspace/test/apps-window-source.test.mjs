// apps/workspace/test/apps-window-source.test.mjs
//
// D#473 FA-07b: the shell passes the owner list's install record into the window host. Strict fakes: the list rows have exactly the shape of the real
// listApps answer (packages/api/src/routes/apps.ts), and the fake DOM is the host test's.
import { describe, expect, it } from "vitest";
import { mountAppWindow, recordFromRows } from "../shell/core/apps-window-source.js";

const ID = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const NEW_HASH = "b".repeat(64);
const row = (o = {}) => ({ appId: "app-1", appName: "Triage board", version: "1.0.0", displayName: "Triage board 1.0.0", status: "approved", requestedScopes: [], approvedScopes: [], installed: true, uploaderName: "Unknown", bundleSha256: HASH, installId: ID, entry: "index.html", usercontentOrigin: `https://${ID}.apps.example`, ...o });
const pendingRow = row({ status: "pending", installed: false, bundleSha256: NEW_HASH, installId: null, entry: null, usercontentOrigin: null, version: "2.0.0" });

class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.handlers = {}; this.parent = null; this.textContent = ""; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.handlers[t] = f; }
  append(...n) { n.forEach((c) => { c.parent = this; this.children.push(c); }); }
  replaceChildren(...n) { this.children = []; this.append(...n); }
  remove() {}
  walk() { return this.children.flatMap((c) => [c, ...c.walk()]); }
  find(pred) { return this.walk().find(pred); }
  get frame() { return this.find((n) => n.tag === "iframe"); }
  get sentence() { return this.find((n) => n.tag === "p")?.textContent; }
  button(kind) { return this.find((n) => n.attrs["data-app-action"] === kind); }
}
const doc = { createElement: (t) => new El(t) };
const tick = () => new Promise((r) => setTimeout(r, 0));
const ok = (items) => ({ status: 200, body: { items } });

async function mount(o = {}) {
  const log = { attached: [], closed: 0, uninstalled: [] };
  const container = new El("div");
  const host = await mountAppWindow({
    doc, container, appId: "app-1", appName: "Triage board", closeWindow: () => { log.closed += 1; },
    fetchRows: async () => ok([row(), pendingRow]), uninstall: async (id) => { log.uninstalled.push(id); }, confirm: async () => true,
    bridge: { attach: (a) => { log.attached.push({ installId: a.installId, bundleSha256: a.bundleSha256 }); return { detach() {} }; } },
    getTicket: async () => ({ status: 200, body: { ticket: "tk", bundle_sha256: HASH } }), ...o,
  });
  await host.ready;
  return { host, log, container };
}

describe("recordFromRows", () => {
  it("takes the installed row's four fields and the name and version, never a pending row's", () => {
    expect(recordFromRows([pendingRow, row()], "app-1")).toEqual({ record: { installId: ID, bundleSha256: HASH, entry: "index.html", usercontentOrigin: `https://${ID}.apps.example` }, app: { name: "Triage board", version: "1.0.0" } });
    expect(recordFromRows([pendingRow], "app-1")).toBeNull();
    expect(recordFromRows([row()], "another-app")).toBeNull();
    expect(recordFromRows(null, "app-1")).toBeNull();
    expect(recordFromRows([row({ entry: null })], "app-1")).toBeNull();
  });
});

describe("mountAppWindow", () => {
  it("builds the window from the list: the frame is that install's address and the bridge gets the row's own ids", async () => {
    const w = await mount();
    expect(w.container.children[0]).toBe(w.host.el);
    expect(w.host.el.frame.getAttribute("src")).toBe(`https://${ID}.apps.example/${HASH}/index.html?t=tk`);
    expect(w.log.attached).toEqual([{ installId: ID, bundleSha256: HASH }]);
  });
  it("an app with no installed row draws the uninstalled state with its name, and never asks for a ticket or builds a frame", async () => {
    const w = await mount({ fetchRows: async () => ok([pendingRow]), getTicket: () => { throw new Error("no ticket for a gone app"); } });
    expect([w.host.state(), w.host.el.sentence, w.host.el.frame]).toEqual(["removed", "Triage board was uninstalled", undefined]);
    w.host.el.button("close").handlers.click();
    expect(w.log.closed).toBe(1);
  });
  it("a list answered with surface_off draws the surface-off state; an unreadable list draws the broken one", async () => {
    const off = await mount({ fetchRows: async () => ({ status: 404, body: { error: { code: "surface_off", message: "x" } } }) });
    expect(off.host.state()).toBe("surface_off");
    for (const bad of [async () => { throw new Error("net"); }, async () => ({ status: 500, body: null })]) expect((await mount({ fetchRows: bad })).host.state()).toBe("broken");
  });
  it("an installed row whose origin is null (apps not set up) draws that state from the ticket route's answer", async () => {
    const w = await mount({ fetchRows: async () => ok([row({ usercontentOrigin: null })]), getTicket: async () => ({ status: 409, body: { error: { code: "app_not_configured" } } }) });
    expect([w.host.state(), w.host.el.sentence]).toEqual(["not_set_up", "Custom apps are not set up on this deployment"]);
  });
  it("a taken-down answer offers Uninstall, which calls the same uninstall as the Apps window and then closes the window", async () => {
    const w = await mount({ getTicket: async () => ({ status: 410, body: { error: { code: "app_taken_down" } } }) });
    expect(w.host.el.sentence).toBe("This app was taken down and can't be opened.");
    w.host.el.button("uninstall").handlers.click();
    await tick();
    expect([w.log.uninstalled, w.log.closed]).toEqual([["app-1"], 1]);
  });
  it("an approved update: the window says the new version, and Reload re-reads the list and runs the new hash", async () => {
    let rows = [row(), pendingRow];
    const w = await mount({ fetchRows: async () => ok(rows), getTicket: async () => ({ status: 200, body: { ticket: "tk", bundle_sha256: rows[0].installed ? HASH : NEW_HASH } }) });
    rows = [row({ installed: false }), row({ version: "2.0.0", bundleSha256: NEW_HASH })];
    w.host.reload();
    await tick();
    await tick();
    expect(w.host.state()).toBe("updated");
    expect(w.host.el.sentence).toBe("Updated, reload to use version 2.0.0");
    w.host.el.button("reload").handlers.click();
    await tick();
    expect([w.host.state(), w.log.attached.at(-1)]).toEqual(["running", { installId: ID, bundleSha256: NEW_HASH }]);
  });
});
