// apps/workspace/test/apps-window-host.test.mjs
//
// D#473 FA-07: the app window host. FA-07.1 (the frame's sandbox, the shell-drawn chrome, the preview placeholder) and FA-07.2 (every state has its sentence
// and its button) against a small fake DOM. jsdom is not used and would not enforce the sandbox anyway; the real-Chromium probes are in e2e/apps-window-host.spec.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BADGE_TEXT, SURFACE_OFF_COPY, appFrameUrl, createAppWindowHost } from "../shell/core/apps-window-host.js";

const ID = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const NEW_HASH = "b".repeat(64);
const REC = { installId: ID, bundleSha256: HASH, entry: "index.html", usercontentOrigin: `https://${ID}.apps.example` };
const APP = { name: "Triage board", version: "1.0.0" };

class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.handlers = {}; this.parent = null; this.className = ""; this.textContent = ""; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { this.handlers[t] = f; }
  append(...n) { n.forEach((c) => { c.parent = this; this.children.push(c); }); }
  replaceChildren(...n) { this.children = []; this.append(...n); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  replaceWith(n) { const i = this.parent.children.indexOf(this); n.parent = this.parent; this.parent.children[i] = n; }
  walk() { return this.children.flatMap((c) => [c, ...c.walk()]); }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  get classList() { return { add() {}, remove() {} }; }
  querySelectorAll(sel) { const m = /^(\w+)\[([\w-]+)\]$/.exec(sel); return m ? this.walk().filter((n) => n.tag === m[1] && m[2] in n.attrs) : []; }
  find(pred) { return this.walk().find(pred); }
  button(kind) { return this.find((n) => n.attrs["data-app-action"] === kind); }
  get frame() { return this.find((n) => n.tag === "iframe"); }
  get panel() { return this.find((n) => "data-app-state" in n.attrs); }
}
const doc = { createElement: (t) => new El(t) };
const tick = () => new Promise((r) => setTimeout(r, 0));

function world({ ticket, record = REC, refreshRecord = null, confirm = null } = {}) {
  const log = { attached: [], detached: 0, uninstalled: 0, closed: 0, timers: [], cleared: 0, tickets: 0 };
  let handlers = null;
  const bridge = { attach: (o) => { handlers = o; log.attached.push({ installId: o.installId, bundleSha256: o.bundleSha256, hadSrc: o.iframe.getAttribute("src") !== null }); return { detach() { log.detached += 1; } }; } };
  const host = createAppWindowHost({
    doc, bridge, record, app: APP, refreshRecord, confirm,
    actions: { uninstall: async () => { log.uninstalled += 1; }, close: () => { log.closed += 1; } },
    getTicket: async () => { log.tickets += 1; return typeof ticket === "function" ? ticket() : ticket ?? { status: 200, body: { ticket: "tk", bundle_sha256: record.bundleSha256 } }; },
    setTimer: (f, ms) => { log.timers.push({ f, ms }); return log.timers.length; }, clearTimer: () => { log.cleared += 1; },
  });
  return { host, log, bridge: () => handlers };
}
const code = (status, c) => ({ status, body: { error: { code: c } } });

describe("FA-07.1 the frame and the chrome", () => {
  it("the frame is sandboxed with allow-scripts and nothing else, and carries no allow attribute", async () => {
    const w = world();
    await w.host.ready;
    const f = w.host.el.frame;
    expect(f.getAttribute("sandbox")).toBe("allow-scripts");
    expect(f.getAttribute("allow")).toBeNull();
    for (const bad of ["allow-same-origin", "allow-top-navigation", "allow-popups", "allow-forms", "allow-modals"]) expect(f.getAttribute("sandbox")).not.toContain(bad);
    expect(f.getAttribute("src")).toBe(`https://${ID}.apps.example/${HASH}/index.html?t=tk`);
  });
  it("the bridge is attached with the record's own ids before the frame has a src, and the handshake clock starts at 10 s", async () => {
    const w = world();
    await w.host.ready;
    expect(w.log.attached).toEqual([{ installId: ID, bundleSha256: HASH, hadSrc: false }]);
    expect(w.log.timers.map((t) => t.ms)).toEqual([10_000]);
    w.bridge().onHello();
    expect(w.log.cleared).toBeGreaterThan(0);
  });
  it("the window's bridge gets an engine command handler, and the confirmation region is a sibling of the frame's region, never inside it", async () => {
    const w = world();
    await w.host.ready;
    expect(typeof w.bridge().engineCommand).toBe("function");
    const region = w.host.el.children.find((n) => "data-app-confirm-region" in n.attrs);
    expect(region).toBeDefined();
    expect(region.find((n) => n.tag === "iframe")).toBeUndefined();
  });
  it("the badge and the app's name are in chrome that is a sibling above the frame's region, never inside it", async () => {
    const w = world();
    await w.host.ready;
    const [chrome, , body] = w.host.el.children;
    expect(chrome.attrs["data-app-chrome"]).toBe("");
    expect(chrome.find((n) => "data-app-badge" in n.attrs).textContent).toBe(BADGE_TEXT);
    expect(chrome.walk().some((n) => n.tag === "iframe")).toBe(false);
    expect(body.walk().some((n) => n.tag === "iframe")).toBe(true);
    expect(chrome.children[1].textContent).toBe("Triage board");
  });
  it("an app name is user text: it is set as text, and the host never writes markup", () => {
    const evil = { name: "<img src=x onerror=alert(1)>", version: "1" };
    const host = createAppWindowHost({ doc, bridge: { attach: () => ({ detach() {} }) }, record: REC, app: evil, actions: { uninstall() {}, close() {} }, getTicket: async () => code(404, "app_not_installed") });
    expect(host.el.children[0].children[1].textContent).toBe(evil.name);
    expect(readFileSync(fileURLToPath(new URL("../shell/core/apps-window-host.js", import.meta.url)), "utf8")).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });
  it("a record that does not name this install's own origin, or an entry that escapes, draws the broken state and never a frame", async () => {
    for (const bad of [{ usercontentOrigin: "https://other.apps.example" }, { usercontentOrigin: `https://${ID}.apps.example/x` }, { usercontentOrigin: `http://${ID}.apps.example` }, { entry: "../x.js" }, { entry: "/x.js" }, { entry: "a//b.js" }]) {
      const w = world({ record: { ...REC, ...bad } });
      await w.host.ready;
      expect(w.host.state(), JSON.stringify(bad)).toBe("broken");
      expect(w.host.el.frame).toBeUndefined();
    }
    expect(appFrameUrl({ ...REC, usercontentOrigin: `http://${ID}.localhost:8080`, entry: "a b/c.js" }, "t")).toBe(`http://${ID}.localhost:8080/${HASH}/a%20b/c.js?t=t`);
  });
});

describe("FA-07.1 the Dock and Alt+Tab copy (item 24)", () => {
  // window-manager.js needs a page, so the real function is cut out of its source and run against the fake DOM.
  const wm = readFileSync(fileURLToPath(new URL("../shell/core/window-manager.js", import.meta.url)), "utf8");
  const src = wm.slice(wm.indexOf("function sanitizePreviewClone"), wm.indexOf("// ── Alt+Tab Switcher"));
  const sanitize = new Function("document", `${src}; return sanitizePreviewClone;`)(doc);
  it("an app frame in the copy becomes the app's name and the badge, with no iframe left", async () => {
    const w = world();
    await w.host.ready;
    const clone = new El("div");
    clone.append(w.host.el);
    sanitize(clone);
    const ph = clone.find((n) => "data-app-placeholder" in n.attrs);
    expect(ph.children.map((c) => c.textContent)).toEqual([BADGE_TEXT, "Triage board"]);
    expect(clone.walk().some((n) => n.tag === "iframe")).toBe(false);
  });
  it("the badge text in the manager is the host's", () => { expect(src).toContain(`'${BADGE_TEXT}'`); });
  it("the host is not imported at boot (the boot budget counts every static import)", () => { expect(wm).not.toMatch(/import[^\n]*apps-window-host/); });
});

describe("FA-07.2 every state shows its sentence and its button", () => {
  const sentences = (p) => [p.find((n) => n.tag === "p").textContent, p.walk().filter((n) => n.tag === "button").map((b) => b.textContent)];
  it.each([
    ["broken (load never says hello)", async () => { const w = world(); await w.host.ready; w.log.timers[0].f(); return w; }, "Triage board did not start", ["Reload", "Uninstall"]],
    ["broken (the ticket request fails)", async () => { const w = world({ ticket: () => { throw new Error("net"); } }); await w.host.ready; return w; }, "Triage board did not start", ["Reload", "Uninstall"]],
    ["paused", async () => { const w = world(); await w.host.ready; w.bridge().onRefusal("workspace_paused"); return w; }, "Workspace paused, apps resume when it does", ["Try again"]],
    ["updated (a call is refused)", async () => { const w = world(); await w.host.ready; w.bridge().onRefusal("version_not_approved"); return w; }, "Updated, reload to use the new version", ["Reload"]],
    ["updated (the approved hash moved)", async () => { const w = world({ ticket: { status: 200, body: { ticket: "t", bundle_sha256: NEW_HASH } } }); await w.host.ready; return w; }, "Updated, reload to use the new version", ["Reload"]],
    ["removed", async () => { const w = world({ ticket: code(404, "app_not_installed") }); await w.host.ready; return w; }, "Triage board was uninstalled", ["Close"]],
    ["removed (a call finds no install)", async () => { const w = world(); await w.host.ready; w.bridge().onRefusal("app_not_installed"); return w; }, "Triage board was uninstalled", ["Close"]],
    ["taken down (injected)", async () => { const w = world({ ticket: code(410, "app_taken_down") }); await w.host.ready; return w; }, "This app was taken down and can't be opened.", ["Uninstall"]],
    ["taken down (a call says so)", async () => { const w = world(); await w.host.ready; w.bridge().onRefusal("app_taken_down"); return w; }, "This app was taken down and can't be opened.", ["Uninstall"]],
    ["surface off", async () => { const w = world({ ticket: code(404, "surface_off") }); await w.host.ready; return w; }, SURFACE_OFF_COPY, []],
    ["not set up", async () => { const w = world({ ticket: code(409, "app_not_configured") }); await w.host.ready; return w; }, "Custom apps are not set up on this deployment", ["Close"]],
  ])("%s", async (_n, make, sentence, buttons) => {
    const w = await make();
    expect(sentences(w.host.el.panel)).toEqual([sentence, buttons]);
    expect(w.host.el.frame).toBeUndefined();
    expect(w.log.detached).toBeLessThanOrEqual(1);
  });
  it("the surface-off sentence is the server's own", () => {
    expect(readFileSync(fileURLToPath(new URL("../../web/lib/surfaces/routeGates.ts", import.meta.url)), "utf8")).toContain(`SURFACE_OFF_MESSAGE = "${SURFACE_OFF_COPY}"`);
  });
  it("a refusal that does not end the session leaves the running window alone", async () => {
    const w = world();
    await w.host.ready;
    w.bridge().onRefusal("forbidden_role");
    expect(w.host.state()).toBe("running");
  });
});

describe("FA-07.2 the way out of each state", () => {
  it("taken down: Uninstall asks the shell's own modal first, a No changes nothing, a Yes uninstalls once", async () => {
    let answer = false;
    const asked = [];
    const w = world({ ticket: code(410, "app_taken_down"), confirm: async (m) => { asked.push(m); return answer; } });
    await w.host.ready;
    w.host.el.button("uninstall").handlers.click();
    await tick();
    expect(w.log.uninstalled).toBe(0);
    answer = true;
    w.host.el.button("uninstall").handlers.click();
    await tick();
    expect(w.log.uninstalled).toBe(1);
    expect(asked).toEqual(["Uninstall Triage board?", "Uninstall Triage board?"]);
  });
  it("closing a removed window goes to the window manager", async () => {
    const w = world({ ticket: code(404, "app_not_installed") });
    await w.host.ready;
    w.host.el.button("close").handlers.click();
    expect(w.log.closed).toBe(1);
  });
  it("paused: Try again asks for a new ticket and, once the workspace is active, the frame comes back with the bridge re-attached", async () => {
    const w = world();
    await w.host.ready;
    w.bridge().onRefusal("workspace_paused");
    expect(w.host.el.frame).toBeUndefined();
    w.host.el.button("retry").handlers.click();
    await tick();
    expect(w.host.state()).toBe("running");
    expect(w.log.tickets).toBe(2);
    expect(w.log.attached).toHaveLength(2);
  });
  it("updated: Reload adopts the newly approved record, so the window runs the new hash and says the new version", async () => {
    const next = { record: { ...REC, bundleSha256: NEW_HASH }, app: { name: "Triage board", version: "2.0.0" } };
    let approved = HASH;
    const w = world({ refreshRecord: async () => next, ticket: () => ({ status: 200, body: { ticket: "t", bundle_sha256: approved } }) });
    await w.host.ready;
    approved = NEW_HASH;
    w.bridge().onRefusal("version_not_approved");
    await tick();
    expect(w.host.el.panel.find((n) => n.tag === "p").textContent).toBe("Updated, reload to use version 2.0.0");
    w.host.el.button("reload").handlers.click();
    await tick();
    expect(w.host.state()).toBe("running");
    expect(w.log.attached.at(-1).bundleSha256).toBe(NEW_HASH);
    expect(w.host.el.frame.getAttribute("src")).toContain(`/${NEW_HASH}/`);
  });
});
