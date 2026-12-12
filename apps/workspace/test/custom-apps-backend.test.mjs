// D#473 FA-16b: the words and the derivation of the backend panel in the Apps window: the machine picker, the health tile and the sentences for a refusal. What a person
// sees and clicks (secret fields, stop, update, delete, a machine that is gone) runs in real Chromium: e2e/custom-apps-backend.spec.ts.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../shell/core/cloud-live.js", () => ({ onRefresh: () => () => undefined, on: () => () => undefined }));
vi.mock("../apps/_lib/api.js", () => ({ api: async () => ({ items: [] }) }));
const app = await import("../apps/custom-apps/custom-apps-app.js");

const R1 = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const R2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const st = (over = {}) => ({ runner_id: R1, desired: "running", generation: 1, state: "running", code: null, reported_at: "2026-12-12T10:00:00.000Z", machine_gone: false, isolation: "allowed", job: { kind: "app_backend_start", state: "done" }, ...over });

describe("the machine picker", () => {
  it("shows machine names, never ids, and marks a machine the app may not run on with the reason", () => {
    const o = app.machineOptions([{ runner_id: R1, isolation: "allowed" }, { runner_id: R2, isolation: "machine_not_isolated" }], [{ id: R1, name: "Studio laptop" }, { id: R2, name: "Build server" }]);
    expect(o.map((x) => [x.name, x.allowed])).toEqual([["Studio laptop", true], ["Build server", false]]);
    expect(o[1].note).toContain("engine projects");
    expect(JSON.stringify(o.map((x) => x.name))).not.toMatch(/[0-9a-f]{8}-/);
  });
  it("reads 'A machine' for a machine with no name, and nothing at all for junk", () => {
    expect(app.machineOptions([{ runner_id: R1, isolation: "allowed" }], [])[0].name).toBe("A machine");
    expect(app.machineOptions(null, null)).toEqual([]);
    expect(app.machineOptions([null, {}], [])).toEqual([]);
  });
});

describe("the health tile", () => {
  it("says the backend is not running before any start, and offers Start", () => {
    expect(app.tileModel(null, "", "Board")).toMatchObject({ kind: "none", actions: ["start"] });
  });
  it("running and starting name the machine; a start with no report yet is starting", () => {
    expect(app.tileModel(st(), "Studio laptop", "Board")).toMatchObject({ kind: "running", text: "Running on Studio laptop", actions: ["stop", "move", "replace"] });
    expect(app.tileModel(st({ state: null, job: { kind: "app_backend_start", state: "delivered" } }), "Studio laptop", "Board")).toMatchObject({ kind: "starting", text: "Starting on Studio laptop…" });
  });
  it("a stop that is waiting for an offline machine says so; a done stop offers Start, Move and Delete", () => {
    expect(app.tileModel(st({ desired: "stopped", job: { kind: "app_backend_stop", state: "issued" } }), "Studio laptop", "Board").text).toBe("Stopping when Studio laptop is back online");
    expect(app.tileModel(st({ desired: "stopped", state: "stopped", job: { kind: "app_backend_stop", state: "done" } }), "Studio laptop", "Board")).toMatchObject({ kind: "stopped", text: "Stopped", actions: ["start", "move", "delete"] });
  });
  it("a removed or revoked machine reads 'This app's machine is gone' with Reinstall", () => {
    expect(app.tileModel(st({ machine_gone: true }), "", "Board")).toEqual({ kind: "gone", text: "This app's machine is gone", actions: ["reinstall"] });
  });
  it("lost isolation reads as stopped by the rule, with Move and Delete, whatever the runner last reported", () => {
    const t = app.tileModel(st({ isolation: "machine_not_isolated" }), "Studio laptop", "Board");
    expect(t).toMatchObject({ kind: "isolation", text: "Board was stopped: its machine no longer meets the isolation rule", actions: ["move", "delete"] });
  });
  it("a failed or crashed report gives a fixed sentence per code and never the server's text", () => {
    for (const code of Object.keys(app.CODE_WORDS)) expect(app.tileModel(st({ state: "failed", code }), "Studio laptop", "Board").text).toContain(app.CODE_WORDS[code]);
    expect(app.tileModel(st({ state: "crashed", code: "something_new" }), "Studio laptop", "Board").text).toBe("Not running on Studio laptop");
  });
  it("no state puts null or undefined on the screen", () => {
    for (const s of [null, st(), st({ state: null }), st({ state: "failed", code: null }), st({ desired: "deleted" }), st({ machine_gone: true }), st({ job: null })]) {
      expect(app.tileModel(s, undefined, "Board").text).not.toMatch(/\bnull\b|undefined/);
    }
  });
});

describe("refusal sentences", () => {
  it("has words for each backend refusal, and none of them is the server's own text", () => {
    for (const code of ["machine_not_isolated", "secret_not_set", "secret_not_declared", "backend_not_in_plan", "scope_not_approved", "not_configured"]) {
      const t = app.failureText({ code, status: 409, message: "SECRET-SERVER-TEXT" });
      expect(t, code).not.toContain("SECRET-SERVER-TEXT");
      expect(t, code).not.toBe(app.failureText({ code: "unknown", status: 500 }));
    }
  });
});

// D#37 Correction (2026-12-12) conditions, audited on the window's source: the secret field is write-only and is not a sign-in surface.
describe("the secret field keeps the D#37 Correction's conditions", () => {
  const src = readFileSync(new URL("../apps/custom-apps/custom-apps-app.js", import.meta.url), "utf8");
  it("has one masked field kind with autocomplete new-password, and no username field", () => {
    expect(src.match(/type: "password"/g)).toHaveLength(1);
    expect(src).toContain('autocomplete: "new-password"');
    expect(src).not.toMatch(/autocomplete: "(username|email|current-password)"/);
    expect(src).not.toMatch(/type: "(text|email)"/);
  });
  it("never reads a value back out: no reveal, copy, storage or URL use anywhere in the window", () => {
    expect(src).not.toMatch(/clipboard|writeText|execCommand|localStorage|sessionStorage|location\.(hash|search)|history\.(push|replace)State|URLSearchParams/);
    expect(src).not.toMatch(/\.type\s*=\s*["']text["']|setAttribute\(\s*["']type["']/);
  });
  it("the field is emptied before the value is sent, and the value only goes into the one seal-route call", () => {
    expect(src).toMatch(/const value = input\.value;[\s\S]{0,120}input\.value = "";[\s\S]{0,200}post\(`\/api\/v1\/apps\/\$\{id\}\/backend\/secrets`, \{ name: x\.name, value \}\)/);
  });
});
