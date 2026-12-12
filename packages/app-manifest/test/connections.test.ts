import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { manifestSchema, validateBundle, type BundleErrorCode } from "../src/index.js";

const fixture = (p: string): Record<string, unknown> => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${p}.json`, import.meta.url)), "utf8"));
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const FILES = [
  { path: "dist/index.html", bytes: bytes("<html></html>") },
  { path: "server-dist/main.js", bytes: bytes("1") },
];

describe("FA-21.1 a connection the catalogue does not offer is refused, one fixture per defect", () => {
  const cases: [string, BundleErrorCode][] = [
    ["connection-unknown-provider", "manifest_unknown_provider"],
    ["connection-unknown-scope", "manifest_unknown_connection_scope"],
    ["connection-duplicate-provider", "manifest_invalid"],
    ["connection-client-outside-set", "manifest_invalid"],
    ["connection-duplicate-scope", "manifest_invalid"],
    ["connection-no-scopes", "manifest_invalid"],
    ["connection-without-backend", "connections_need_backend"],
  ];
  for (const [name, code] of cases) {
    it(name, () => {
      const doc = fixture(`invalid/${name}`);
      expect(manifestSchema.safeParse(doc).success).toBe(false);
      const r = validateBundle(doc, FILES);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(code);
    });
  }

  it("accepts the valid fixture and an app with no connections", () => {
    expect(manifestSchema.safeParse(fixture("valid/with-connections")).success).toBe(true);
    expect(manifestSchema.safeParse(fixture("valid/with-backend")).success).toBe(true);
  });
});

describe("FA-21.2 the implied API hosts join the effective egress and come with the consent summary", () => {
  it("lists the author's hosts first, then the catalogue's, each once", () => {
    const doc = fixture("valid/with-connections");
    (doc.backend as { egress: string[] }).egress = ["api.example.com", "gmail.googleapis.com"];
    const r = validateBundle(doc, FILES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.effectiveEgress).toEqual(["api.example.com", "gmail.googleapis.com", "slack.com"]);
  });

  it("leaves what the author wrote in the stored manifest alone", () => {
    const r = validateBundle(fixture("valid/with-connections"), FILES);
    if (!r.ok) throw new Error(r.detail);
    expect(r.manifest.backend!.egress).toEqual(["api.example.com"]);
    expect(r.effectiveEgress).toEqual(["api.example.com", "gmail.googleapis.com", "slack.com"]);
  });

  it("carries one readable summary per connection, flagging restricted scopes", () => {
    const r = validateBundle(fixture("valid/with-connections"), FILES);
    if (!r.ok) throw new Error(r.detail);
    expect(r.connections).toEqual([
      { provider: "google", providerName: "Google", client: "publisher", restricted: true, scopes: [{ id: "gmail.readonly", label: "read your email", restricted: true }, { id: "gmail.send", label: "send email as you", restricted: true }] },
      { provider: "slack", providerName: "Slack", client: "installer", restricted: false, scopes: [{ id: "chat:write", label: "post messages as the app", restricted: false }] },
    ]);
  });

  it("an app with no connections has effective egress equal to its own hosts", () => {
    const r = validateBundle(fixture("valid/with-backend"), FILES);
    if (!r.ok) throw new Error(r.detail);
    expect(r.effectiveEgress).toEqual(["api.example.com"]);
    expect(r.connections).toEqual([]);
  });
});
