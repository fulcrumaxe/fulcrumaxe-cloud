import { describe, expect, it } from "vitest";
import { PROVIDERS, PROVIDER_IDS, effectiveEgress, impliedHosts, providerById, summarize } from "../src/index.js";

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

describe("the catalogue", () => {
  it("holds exactly Google, Microsoft, GitHub and Slack", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual([...PROVIDER_IDS]);
    expect([...PROVIDER_IDS].sort()).toEqual(["github", "google", "microsoft", "slack"]);
  });

  it("every endpoint is https on a host with no port, user info or query", () => {
    for (const p of PROVIDERS) {
      for (const raw of [p.authorizeUrl, p.tokenUrl, ...(p.revoke ? [p.revoke.url.replace("{client_id}", "x")] : [])]) {
        const u = new URL(raw);
        expect(u.protocol, raw).toBe("https:");
        expect(u.port, raw).toBe("");
        expect(u.username + u.password + u.search, raw).toBe("");
      }
    }
  });

  it("scope ids are unique per provider and every implied host is a valid manifest host name", () => {
    for (const p of PROVIDERS) {
      expect(new Set(p.scopes.map((s) => s.id)).size, p.id).toBe(p.scopes.length);
      for (const s of p.scopes) {
        expect(s.label.length, `${p.id}/${s.id}`).toBeGreaterThan(0);
        expect(s.hosts.length, `${p.id}/${s.id}`).toBeGreaterThan(0);
        for (const h of s.hosts) expect(HOST.test(h), h).toBe(true);
      }
    }
  });

  it("the Gmail scopes are restricted and the Calendar scopes are not", () => {
    expect(providerById("google")!.scopes.filter((s) => s.restricted).map((s) => s.id)).toEqual(["gmail.readonly", "gmail.send", "gmail.modify"]);
  });
});

describe("helpers", () => {
  it("impliedHosts is sorted, unique and ignores names the catalogue lacks", () => {
    expect(impliedHosts([{ provider: "google", scopes: ["gmail.send", "gmail.readonly"] }, { provider: "nope", scopes: ["x"] }, { provider: "github", scopes: ["repo"] }])).toEqual(["api.github.com", "gmail.googleapis.com"]);
  });
  it("effectiveEgress keeps the author's order and does not repeat a host", () => {
    expect(effectiveEgress(["z.example.com", "slack.com"], [{ provider: "slack", scopes: ["chat:write"] }])).toEqual(["z.example.com", "slack.com"]);
  });
  it("summarize shows labels, not ids alone", () => {
    expect(summarize({ provider: "microsoft", scopes: ["mail.send"], client: "installer" })).toEqual({ provider: "microsoft", providerName: "Microsoft", client: "installer", restricted: false, scopes: [{ id: "mail.send", label: "send email as you", restricted: false }] });
  });
});
