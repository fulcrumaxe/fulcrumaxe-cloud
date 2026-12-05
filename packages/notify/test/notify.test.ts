import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newResendWorld, startStrictResend, type StrictResend } from "./helpers/strictResend.js";
import { loadNotifyConfig } from "../src/config.js";
import { codeForStatus, createResendTransport, type EmailMessage } from "../src/resend.js";
import { buildEmailText } from "../src/template.js";

const KEY = "re_test_key_fixed";
const MSG: EmailMessage = { from: "Fulcrumaxe <ask@verified.example>", to: ["owner@example.test"], subject: "A decision is waiting for you", text: "hello" };

describe("loadNotifyConfig", () => {
  const base = { RESEND_API_KEY: KEY, NOTIFY_FROM: "ask@verified.example", FX_APP_ORIGIN: "https://app.example/" };
  it("is on only with the key, the sender and the origin, and strips a trailing slash", () => {
    expect(loadNotifyConfig(base)).toEqual({ ok: true, apiKey: KEY, from: "ask@verified.example", appOrigin: "https://app.example" });
  });
  it("names the first missing setting by a fixed reason; blank counts as missing", () => {
    expect(loadNotifyConfig({ ...base, RESEND_API_KEY: undefined })).toEqual({ ok: false, reason: "no_resend_key" });
    expect(loadNotifyConfig({ ...base, RESEND_API_KEY: "  " })).toEqual({ ok: false, reason: "no_resend_key" });
    expect(loadNotifyConfig({ ...base, NOTIFY_FROM: undefined })).toEqual({ ok: false, reason: "no_from_address" });
    expect(loadNotifyConfig({ ...base, FX_APP_ORIGIN: undefined })).toEqual({ ok: false, reason: "no_app_origin" });
  });
});

describe("buildEmailText", () => {
  it("is fixed copy, counts and the app link, and nothing else", () => {
    const one = buildEmailText({ appOrigin: "https://app.example", first: 1, reminder: 0 });
    expect(one.subject).toBe("A decision is waiting for you");
    expect(one.text).toContain("Open Needs you to answer: https://app.example");
    const many = buildEmailText({ appOrigin: "https://app.example", first: 2, reminder: 1 });
    expect(many.subject).toBe("3 decisions are waiting for you");
    expect(many.text).toContain("2 decisions are waiting for your answer.");
    expect(many.text).toContain("1 decision is overdue.");
    expect(buildEmailText({ appOrigin: "https://app.example", first: 0, reminder: 2 }).subject).toBe("Reminder: a decision is overdue");
    for (const t of [one, many]) expect(`${t.subject}\n${t.text}`).not.toMatch(/undefined|null/);
  });
});

describe("buildEmailText links", () => {
  const origin = "https://app.example/";
  const repo = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const ask = "33333333-3333-4333-8333-333333333333";
  const cmd = "44444444-4444-4444-8444-444444444444";
  it("gives a repo link and one link per ask or command, with no double slash after the origin", () => {
    const t = buildEmailText({ appOrigin: origin, first: 1, reminder: 0, engine: [{ kind: "command_not_confirmed", count: 1 }], links: [{ repoId: repo, items: [{ kind: "ask", id: ask }, { kind: "command", id: cmd }] }] });
    expect(t.text).toContain(`https://app.example/#/team/console?repo=${repo}\n`);
    expect(t.text).toContain(`https://app.example/#/team/console?repo=${repo}&item=ask:${ask}`);
    expect(t.text).toContain(`https://app.example/#/team/console?repo=${repo}&item=command:${cmd}`);
    expect(t.text).not.toContain("example//");
  });
  it("a repo with no ask or command gets the repo link only", () => {
    const t = buildEmailText({ appOrigin: origin, first: 0, reminder: 0, engine: [{ kind: "halt_applied", count: 1 }], links: [{ repoId: other }] });
    expect(t.text).toContain(`#/team/console?repo=${other}`);
    expect(t.text).not.toContain("item=");
  });
  it("drops anything that is not a uuid, so no text can ride in, and caps repos and items", () => {
    const t = buildEmailText({ appOrigin: origin, first: 1, reminder: 0, links: [{ repoId: "my-secret-repo" }, { repoId: repo, items: [{ kind: "ask", id: "not a uuid" }] }] });
    expect(t.text).not.toContain("my-secret-repo");
    expect(t.text).not.toContain("not a uuid");
    expect(t.text).not.toContain("item=");
    const many = buildEmailText({ appOrigin: origin, first: 12, reminder: 0, links: [{ repoId: repo, items: Array.from({ length: 12 }, (_, i) => ({ kind: "ask" as const, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` })) }] });
    expect(many.text.match(/item=/g)).toHaveLength(10);
  });
  it("with no links the text is what it was", () => {
    expect(buildEmailText({ appOrigin: origin, first: 1, reminder: 0, links: [] })).toEqual(buildEmailText({ appOrigin: origin, first: 1, reminder: 0 }));
  });
});

describe("buildEmailText with engine kinds", () => {
  const origin = "https://app.example";
  it("names each kind in fixed words with counts, and only whole numbers for a halt or a failed gate", () => {
    const t = buildEmailText({
      appOrigin: origin,
      first: 0,
      reminder: 0,
      engine: [
        { kind: "machine_quiet", count: 2 },
        { kind: "gate_failed", count: 2, nums: [12, 14] },
        { kind: "halt_applied", count: 1, nums: [3] },
      ],
    });
    expect(t.subject).toBe("The engine needs a look");
    expect(t.text.split("\n").slice(0, 3)).toEqual(["1 halt was applied by the engine. Halt epoch: 3.", "2 gates failed. Pull requests: #12, #14.", "2 engines have gone quiet."]);
    expect(t.text).toContain(`Open the Team app: ${origin}`);
  });
  it("a single kind has its own subject; with asks the subject covers both", () => {
    expect(buildEmailText({ appOrigin: origin, first: 0, reminder: 0, engine: [{ kind: "command_not_confirmed", count: 1 }] }).subject).toBe("A command was not confirmed");
    const both = buildEmailText({ appOrigin: origin, first: 1, reminder: 0, engine: [{ kind: "agent_blocked", count: 1 }] });
    expect(both.subject).toBe("Decisions and engine events are waiting for you");
    expect(both.text).toContain(`Open Needs you to answer: ${origin}`);
  });
  it("drops anything that is not a positive whole number, so no string or negative can ride in, and caps the list at five", () => {
    const t = buildEmailText({ appOrigin: origin, first: 0, reminder: 0, engine: [{ kind: "gate_failed", count: 7, nums: ["x" as unknown as number, -1, 1.5, 1, 2, 3, 4, 5, 6, 7] }] });
    expect(t.text).toContain("Pull requests: #1, #2, #3, #4, #5.");
    expect(t.text).not.toMatch(/undefined|null|NaN|#-1|1\.5/);
  });
  it("with no engine items the text is exactly the ask text", () => {
    expect(buildEmailText({ appOrigin: origin, first: 1, reminder: 0, engine: [] })).toEqual(buildEmailText({ appOrigin: origin, first: 1, reminder: 0 }));
  });
});

describe("codeForStatus", () => {
  it("maps 2xx to success, 429 and 5xx to retryable codes, 401/403 to auth and other 4xx to rejected", () => {
    expect([200, 202, 429, 500, 503, 401, 403, 400, 422].map(codeForStatus)).toEqual([null, null, "rate_limited", "server_error", "server_error", "auth", "auth", "rejected", "rejected"]);
  });
});

describe("the Resend transport against the strict fake (real TLS, no mail leaves the machine)", () => {
  let fake: StrictResend;
  const transport = (apiKey = KEY, timeoutMs?: number) =>
    createResendTransport({ apiKey, ...(timeoutMs ? { timeoutMs } : {}), testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  beforeEach(async () => {
    fake = await startStrictResend(newResendWorld([KEY], ["verified.example"]));
  });
  afterEach(async () => {
    await fake.close();
  });

  it("sends with the bearer key, a User-Agent and a JSON body, verifying the certificate for api.resend.com", async () => {
    expect(await transport().send(MSG)).toEqual({ ok: true });
    expect(fake.world.sent).toEqual([{ from: MSG.from, to: MSG.to, subject: MSG.subject, text: "hello" }]);
    const seen = fake.requests[0]!;
    expect(seen.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(seen.headers["user-agent"]).toBeTruthy();
    expect(seen.headers["content-type"]).toBe("application/json");
  });
  it("an unknown key is the fixed code auth; an unverified sending domain is auth too; a malformed recipient is rejected", async () => {
    expect(await transport("re_wrong").send(MSG)).toEqual({ ok: false, code: "auth" });
    expect(await transport().send({ ...MSG, from: "ask@unverified.example" })).toEqual({ ok: false, code: "auth" });
    expect(await transport().send({ ...MSG, to: ["not-an-address"] })).toEqual({ ok: false, code: "rejected" });
    expect(fake.world.sent).toEqual([]);
  });
  it("429 and 5xx are the fixed retryable codes, then the next send is accepted", async () => {
    fake.world.failNext.push(429, 503);
    expect(await transport().send(MSG)).toEqual({ ok: false, code: "rate_limited" });
    expect(await transport().send(MSG)).toEqual({ ok: false, code: "server_error" });
    expect(await transport().send(MSG)).toEqual({ ok: true });
  });
  it("a certificate that does not match is refused (network), not accepted", async () => {
    const other = await startStrictResend(newResendWorld([KEY], ["verified.example"]));
    try {
      const t = createResendTransport({ apiKey: KEY, testTarget: { lookup: fake.lookup, port: fake.port, ca: other.ca } });
      expect(await t.send(MSG)).toEqual({ ok: false, code: "network" });
    } finally {
      await other.close();
    }
  });
  it("a receiver that never answers ends at the timeout with the fixed code", async () => {
    fake.world.gate = new Promise<void>(() => undefined);
    expect(await transport(KEY, 300).send(MSG)).toEqual({ ok: false, code: "timeout" });
  });
  it("refuses the test target outside NODE_ENV=test", async () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(await transport().send(MSG)).toEqual({ ok: false, code: "blocked" });
      expect(fake.requests).toEqual([]);
    } finally {
      process.env.NODE_ENV = was;
    }
  });
});

describe("where the Resend address and key are read (criterion 8)", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".next" || name === "dist" || name === ".git") continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(p);
    }
    return out;
  };
  it("only packages/notify/src names the Resend host or reads RESEND_API_KEY (tests, the fake and the settings manifests aside)", () => {
    const hits = [...walk(path.join(root, "packages")), ...walk(path.join(root, "apps"))]
      .filter((f) => !/[\\/](test|tests|e2e)[\\/]|\.test\.|env-manifest|strictResend/.test(f))
      .filter((f) => /api\.resend\.com|process\.env\.RESEND_API_KEY|env\.RESEND_API_KEY/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(root, f).split(path.sep).join("/"));
    expect(hits.every((f) => f.startsWith("packages/notify/src/")), hits.join(",")).toBe(true);
    expect(hits.length).toBeGreaterThan(0);
  });
});
