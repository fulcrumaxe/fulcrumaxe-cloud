// The Developer app's Webhooks and API reference tabs load when first opened. While a tab's module is on its way, and when it cannot be loaded, the tab says so in
// its own panel, and the API tokens tab is untouched.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    Object.assign(this, { tag, kids: [], attrs: {}, listeners: {}, className: "", hidden: false, tabIndex: 0, disabled: false });
  }
  appendChild(c) {
    this.kids.push(c);
    return c;
  }
  replaceChildren(...c) {
    this.kids = c.flat();
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  focus() {}
  get textContent() {
    return this.kids.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.kids = v === "" ? [] : [{ textContent: v }];
  }
}
const find = (root, id) => (root.attrs?.["data-testid"] === id ? root : (root.kids ?? []).map((c) => find(c, id)).find(Boolean));
const handle = () => ({ destroy: vi.fn(), revealOpen: () => false, refresh: vi.fn() });

const state = { broken: true, loads: 0, mounted: [] };
let app;

beforeAll(async () => {
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("document", { createElement: (t) => new FakeEl(t), createTextNode: (textContent) => ({ textContent }) });
  vi.stubGlobal("window", { FULC: { register: (a) => (app = a) }, addEventListener() {} });
  vi.doMock("../core/cloud-live.js", () => ({ on: () => () => {}, onRefresh: () => () => {} }));
  vi.doMock("../apps/developer/developer-tokens.js", () => ({ mountTokens: () => handle() }));
  vi.doMock("../apps/developer/developer-webhooks.js", () => {
    state.loads++;
    if ((state.failed ||= state.broken)) throw new Error("404");
    return { mountWebhooks: (panel) => (panel.replaceChildren({ textContent: "the webhooks" }), state.mounted.push("webhooks"), handle()) };
  });
  vi.doMock("../apps/developer/developer-apiref.js", () => ({ mountApiRef: () => (state.mounted.push("apiref"), handle()) }));
  await import("../apps/developer/developer-app.js");
});
afterAll(() => vi.unstubAllGlobals());

const open = () => {
  const contentEl = new FakeEl("div");
  app.onOpen({ contentEl });
  return { contentEl, panel: (id) => find(contentEl, "dev-tab-" + id), press: (id) => find(contentEl, "dev-tab-" + id).listeners.click() };
};
const panelOf = (root, id) => (root.attrs?.id === "dev-panel-" + id ? root : (root.kids ?? []).map((c) => panelOf(c, id)).find(Boolean));

describe("the Developer app's later tabs", () => {
  it("loads nothing until a tab is opened, and when a load fails says to reload the page, also on a second look", async () => {
    const said = "This tab could not be loaded. Reload the page to see it.";
    const { contentEl, press } = open();
    expect(state.loads).toBe(0);
    press("webhooks");
    const panel = panelOf(contentEl, "webhooks");
    expect(panel.textContent).toBe("Loading this tab.");
    await vi.waitFor(() => expect(panel.textContent).toBe(said));
    // Chrome keeps a failed module import: the stand-in fails from then on, although the server would answer now.
    state.broken = false;
    press("tokens");
    press("webhooks");
    await vi.waitFor(() => expect(panel.textContent).toBe(said));
    expect(state.mounted).toEqual([]);
    app.onClose();
  });

  it("mounts a tab once its module is there", async () => {
    state.mounted = [];
    const { press } = open();
    press("apiref");
    await vi.waitFor(() => expect(state.mounted).toEqual(["apiref"]));
    press("tokens");
    press("apiref");
    expect(state.mounted).toEqual(["apiref"]);
    app.onClose();
  });

  it("mounts nothing into a window that was closed while the tab was loading", async () => {
    state.mounted = [];
    const { press } = open();
    press("apiref");
    app.onClose();
    await vi.dynamicImportSettled();
    expect(state.mounted).toEqual([]);
  });
});
