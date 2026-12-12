// D#473 FA-08a: the Apps window's words and grouping. The window itself (every state, every click) runs in real Chromium: e2e/custom-apps-window.spec.ts, and on the
// built server with a real database in apps/web/test/apps-window.built.test.ts. This file holds what needs no browser.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { APP_SCOPES } from "../../../packages/app-manifest/src/manifest.ts";

vi.mock("../shell/core/cloud-live.js", () => ({ onRefresh: () => () => undefined, on: () => () => undefined }));
vi.mock("../apps/_lib/api.js", () => ({ api: async () => ({ items: [] }) }));
const app = await import("../apps/custom-apps/custom-apps-app.js");

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const row = (over = {}) => ({ appId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", appName: "Board", version: "1.0.0", status: "pending", requestedScopes: ["repos:read"], approvedScopes: [], installed: false, uploaderName: "Olive", uploadedAt: "2026-12-05T10:00:00.000Z", bundleSha256: "a".repeat(64), backend: { declared: false, egress: [], egressFromSecret: [] }, ...over });

describe("the consent says everything the owner is agreeing to", () => {
  it("has plain words for every scope the system offers, except usage:read, which no operation serves and is never offered", () => {
    for (const s of APP_SCOPES) {
      if (s === "usage:read") expect(app.SCOPE_WORDS[s]).toBeUndefined();
      else expect(app.SCOPE_WORDS[s], s).toMatch(/^[A-Z][^_:]+$/); // a sentence, not a scope name
    }
    expect(app.consentModel(row({ requestedScopes: ["usage:read", "repos:read"] })).scopes.map((s) => s.scope)).toEqual(["repos:read"]);
  });

  it("names every egress host, the secrets whose own host is allowed, and that the backend runs on one of the owner's machines chosen at install", () => {
    const m = app.consentModel(row({ backend: { declared: true, egress: ["api.example.com", "hooks.example.org"], egressFromSecret: ["DB_URL"] } }));
    const text = m.backend.join(" ");
    expect(text).toContain("It runs on one of your machines, chosen when you install it.");
    expect(text).toContain("api.example.com, hooks.example.org");
    expect(text).toContain("DB_URL");
    expect(app.consentModel(row({ backend: { declared: true, egress: [], egressFromSecret: [] } })).backend.join(" ")).toContain("can reach no hosts");
    expect(app.consentModel(row()).backend).toEqual(["This app has no backend of its own."]);
  });

  it("FA-21.2: shows the connections in words and the hosts the catalogue adds, apart from the author's", () => {
    const connections = [{ provider: "google", providerName: "Google", client: "publisher", restricted: true, scopes: [{ id: "gmail.readonly", label: "read your email", restricted: true }] }];
    const text = app.consentModel(row({ backend: { declared: true, egress: ["api.example.com"], egressFromSecret: [], impliedEgress: ["gmail.googleapis.com"], connections } })).backend.join(" ");
    expect(text).toContain("service hosts: gmail.googleapis.com");
    expect(text).toContain("Connects to your Google account: read your email.");
    expect(text).toContain("restricted");
    expect(text).not.toMatch(/undefined|null/);
  });

  it("always carries the line that an app can send on what it can read", () => {
    expect(app.consentModel(row()).residual).toBe("This app can see the data its permissions allow, and could send it elsewhere.");
  });

  it("shows exactly the scopes the server offers: with the pipeline off the listing carries none of the pipeline scopes, so none is listed, ticked or shown as dropped (FA-06.4 b)", () => {
    // what GET /api/v1/apps sends for an app that asked for both kinds while the pipeline is off: the pipeline scopes are left out of both lists
    const offered = row({ requestedScopes: ["repos:read", "engine:repos:read"], approvedScopes: ["repos:read"] });
    const m = app.consentModel(offered, offered.approvedScopes, true);
    expect(m.scopes.map((s) => s.scope)).toEqual(["repos:read", "engine:repos:read"]);
    expect(m.dropped).toEqual([]);
    expect([...app.initialPicked(offered)].sort()).toEqual(["engine:repos:read", "repos:read"]);
    for (const s of ["runs:read", "runs:cancel", "work_items:read", "work_items:write", "discussions:read", "comments:write"]) expect(JSON.stringify(m)).not.toContain(s);
  });

  it("an update marks the scopes it adds and lists the ones it drops", () => {
    const m = app.consentModel(row({ requestedScopes: ["repos:read", "runs:read"] }), ["repos:read", "work_items:read"], true);
    expect(m.scopes).toEqual([{ scope: "repos:read", words: app.SCOPE_WORDS["repos:read"], isNew: false }, { scope: "runs:read", words: app.SCOPE_WORDS["runs:read"], isNew: true }]);
    expect(m.dropped.map((d) => d.scope)).toEqual(["work_items:read"]);
  });

  it("an update after the owner revoked every permission still marks every asked scope as new, and starts none of them ticked", () => {
    const r = row({ requestedScopes: ["repos:read", "runs:read"] });
    const m = app.consentModel(r, [], true);
    expect(m.scopes.map((s) => s.isNew)).toEqual([true, true]);
    expect([...app.initialPicked(r, [], true)]).toEqual([]);
  });

  it("an update starts ticked only what was already approved; a new scope starts unticked", () => {
    const r = row({ requestedScopes: ["repos:read", "runs:read"] });
    expect([...app.initialPicked(r, ["repos:read", "work_items:read"], true)]).toEqual(["repos:read"]);
  });

  it("a fresh install marks nothing as new and starts everything asked ticked", () => {
    const r = row({ requestedScopes: ["repos:read", "runs:read"] });
    expect(app.consentModel(r).scopes.map((s) => s.isNew)).toEqual([false, false]);
    expect([...app.initialPicked(r)].sort()).toEqual(["repos:read", "runs:read"]);
  });
});

describe("the list", () => {
  it("makes one card per app, and two uploads of one name read differently", () => {
    const b = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const cards = app.groupApps([row(), row({ appId: b, version: "1.1.0", uploaderName: "" })]);
    expect(cards).toHaveLength(2);
    const lines = cards.map((c) => app.identityLine(c.current));
    expect(new Set(lines).size).toBe(2);
    expect(lines[0]).toBe("Version 1.0.0 · uploaded 2026-12-05 · by Olive · id 11111111");
    expect(lines[1]).toContain("by Unknown"); // a missing uploader is a word, never null
    for (const l of lines) expect(l).not.toMatch(/null|undefined/);
  });

  it("keeps the installed version as the card's own and the waiting one as its update", () => {
    const [card] = app.groupApps([row({ status: "approved", installed: true, approvedScopes: ["repos:read"] }), row({ version: "2.0.0", bundleSha256: "b".repeat(64) })]);
    expect(card.installed).toBe(true);
    expect(card.current.version).toBe("1.0.0");
    expect(card.pending.version).toBe("2.0.0");
  });

  it("survives a list that is not one", () => {
    expect(app.groupApps(null)).toEqual([]);
    expect(app.groupApps([null, {}, { appId: 3 }])).toEqual([]);
  });
});

describe("failures are said in the window's own words", () => {
  it("never shows what the server wrote", () => {
    expect(app.failureText({ status: 409, code: "app_limit_reached", message: "SELECT secret FROM x" })).toBe(app.NOT_IN_PLAN);
    expect(app.failureText({ status: 404, code: "surface_off" })).toBe("This feature is not part of your workspace yet.");
    expect(app.failureText({ status: 403, code: "forbidden_role" })).toBe("Only an owner or an admin can manage apps.");
    expect(app.failureText({ status: 0, code: "offline" })).toContain("offline");
    expect(app.failureText({ status: 500, code: "internal_error", message: "relation apps does not exist" })).toBe("That did not work. Try again.");
    expect(app.failureText(undefined)).toBe("You're offline. Check your connection and try again.");
  });
});

describe("the source", () => {
  const src = read("apps/custom-apps/custom-apps-app.js");
  it("sets no markup and keeps nothing in web storage", () => {
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|indexedDB|document\.write|\beval\(/);
  });
  it("is registered in the cloud profile, the dock and the e2e list, and ships as a script with no stylesheet of its own", () => {
    const p = JSON.parse(read("profiles/cloud.json"));
    expect(p.app_modules).toContain("custom-apps");
    expect(p.dock_order).toContain("custom-apps");
    expect(JSON.parse(read("e2e/apps-under-test.json"))).toContain("custom-apps");
    expect(JSON.parse(read("apps/custom-apps/manifest.json"))).toEqual({ id: "custom-apps", entry: "custom-apps-app.js" });
    expect(readdirSync(new URL("../apps/custom-apps/", import.meta.url)).sort()).toEqual(["custom-apps-app.js", "manifest.json"]);
  });
  it("opens every app in the one window registered at load, because an app registered later falls outside the shell's narrowed scope", () => {
    expect(src).toContain('WINDOW_ID = "custom-app"');
    expect(src).not.toMatch(/FULCApps\.register|apps\.register/);
  });
});
