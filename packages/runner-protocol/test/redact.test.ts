import { describe, expect, it } from "vitest";
import { HIGH_CONFIDENCE_NAMES, HIGH_CONFIDENCE_SHAPES, TELEMETRY_SHAPES, hasHighConfidenceSecret, redactDeep, redactShapes, redactText } from "../src/redact.js";

/** Fixtures that look like credentials are assembled at run time, so no literal token-shaped string sits in this tree. */
const t = (...parts: string[]): string => parts.join("");
const TAIL = t("Zq81", "XyPw", "0kLm", "N3");
const LONG_TAIL = t(TAIL, TAIL, TAIL);

describe("G2: redaction of credential shapes", () => {
  const cases: Array<[string, string]> = [
    ["sk-ant-oat01-", t("sk-ant-", "oat01-", LONG_TAIL)],
    ["sk-ant-api03-", t("sk-ant-", "api03-", LONG_TAIL)],
    ["sk-ant-admin01-", t("sk-ant-", "admin01-", LONG_TAIL)],
    ["invented sk-ant-zzz42-", t("sk-ant-", "zzz42-", LONG_TAIL)],
    ["invented sk-ant-zzz42- with a short tail", t("sk-ant-", "zzz42-", "AbCdEfGhIj")],
    ["sk-ant with a three-letter kind and no digits", t("sk-ant-", "xyz-", "AbCdEfGhIjK")],
    ["ghs_", t("gh", "s_", LONG_TAIL)],
    ["ghp_", t("gh", "p_", LONG_TAIL)],
    ["ghs_ with a short tail", t("gh", "s_", "AbCdEfGhIj")],
    ["github_pat_", t("github", "_pat_", LONG_TAIL, "_x")],
    ["fxrr_", t("fx", "rr_", LONG_TAIL)],
    ["fxrr_ with a short tail", t("fx", "rr_", "AbCdEfGhIj")],
    ["fxrp_ (a provisioning token)", t("fx", "rp_", LONG_TAIL)],
    ["fxrp_ with a short tail", t("fx", "rp_", "AbCdEfGhIj")],
    ["fxat_", t("fx", "at_", LONG_TAIL)],
    ["whsec_", t("wh", "sec_", LONG_TAIL)],
    ["a JWT-shaped string", t("ey", "J", "hbGciOiJFZERTQSJ9", ".", "ey", "J", "zdWIiOiJ4In0", ".", "c2ln", "bmF0dXJl")],
  ];

  for (const [name, secret] of cases) {
    it(`removes ${name}`, () => {
      for (const text of [secret, `value: ${secret} end`, `{"k":"${secret}"}`, `x=${secret}\nnext line`]) {
        const out = redactText(text, []);
        expect(out, text).not.toContain(secret);
        expect(out, text).not.toContain(TAIL);
        expect(out).toContain("[redacted]");
      }
    });
  }

  it("removes an Authorization: Bearer header value, and a bare Bearer value", () => {
    const token = t("opaque", "-", LONG_TAIL);
    const header = redactText(`Authorization: Bearer ${token}\nContent-Type: text/plain`, []);
    expect(header).not.toContain(token);
    expect(header).toContain("Content-Type: text/plain");
    const bare = redactText(`curl -H 'x' then Bearer ${token} was sent`, []);
    expect(bare).not.toContain(token);
    expect(redactText(`Authorization: ${token}`, [])).not.toContain(token);
  });

  it("leaves ordinary prose and short identifiers alone", () => {
    for (const text of ["the task-force met", "sk-ant is a prefix", "branch fx/abc-g1", "Bearer of good news and glad tidings", "ghs is short", "fxrr was a code name"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });

  it("redacts every string inside a nested structure, and exact known values", () => {
    const secret = t("sk-ant-", "zzz42-", "AbCdEfGhIj");
    const out = redactDeep({ a: [secret, { b: `x ${secret}` }], c: "exact-known-value-123" }, ["exact-known-value-123"]);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(JSON.stringify(out)).not.toContain("exact-known-value-123");
  });

  it("applies to a very long string without dropping anything around the secret", () => {
    const secret = t("fx", "rr_", LONG_TAIL);
    const filler = "word ".repeat(40_000);
    const out = redactShapes(`${filler}${secret} ${filler}`);
    expect(out).not.toContain(secret);
    expect(out.length).toBeGreaterThan(filler.length * 2 - 10);
  });
});

describe("PH-4.1 F7: the high-confidence subset", () => {
  it("is picked out of the shape list by name, and sees tokens, a JWT and URL userinfo but not prose or a 64-character id", () => {
    for (const shape of HIGH_CONFIDENCE_SHAPES) expect(TELEMETRY_SHAPES).toContain(shape);
    expect(HIGH_CONFIDENCE_SHAPES.map((s) => s.name).sort()).toEqual([...HIGH_CONFIDENCE_NAMES].sort()); // a renamed shape cannot silently drop out
    expect(hasHighConfidenceSecret(t("gh", "p_", LONG_TAIL))).toBe(true);
    expect(hasHighConfidenceSecret(t("sk-ant-", "oat01-", LONG_TAIL))).toBe(true);
    expect(hasHighConfidenceSecret("see https://alice:hunter2pass@h.example/p")).toBe(true);
    for (const prose of ["API key: rotate monthly", "password: see the vault entry", "The secret: never commit .env files.", "wire the token = refresh loop", "id " + "a1B2c3D4".repeat(8)]) {
      expect(hasHighConfidenceSecret(prose), prose).toBe(false);
    }
  });
});

describe("PH-4.1 F8: a bare PEM private-key block is redacted", () => {
  const begin = (kind: string): string => ["-----BEGIN", kind, "PRIVATE KEY-----"].filter((p) => p !== "").join(" ");
  const end = (kind: string): string => ["-----END", kind, "PRIVATE KEY-----"].filter((p) => p !== "").join(" ");
  const body = ["MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC7", "Zq81XyPw0kLmN3Zq81XyPw0kLmN3Zq81XyPw0kLmN3abcd", "0123456789+/0123456789+/0123456789+/=="].join("\n");

  for (const kind of ["", "RSA", "EC", "OPENSSH", "ENCRYPTED", "DSA"]) {
    it(`a ${kind || "plain"} key with no credential name in front, between prose, is gone whole`, () => {
      const out = redactShapes(`$ cat deploy_key\n${begin(kind)}\n${body}\n${end(kind)}\ndone`);
      expect(out).toBe("$ cat deploy_key\n[redacted]\ndone");
    });
  }

  it("keeps PEM headers inside the block, and a JSON-escaped block", () => {
    const withHeaders = `${begin("RSA")}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${body}\n${end("RSA")}`;
    expect(redactShapes(`x ${withHeaders} y`)).toBe("x [redacted] y");
    const escaped = `{"out":"${begin("RSA")}\\n${body.replaceAll("\n", "\\n")}\\n${end("RSA")}\\n"}`;
    const out = redactShapes(escaped);
    expect(out).not.toContain("Zq81XyPw0kLmN3");
    expect(out).not.toContain("BEGIN");
  });

  it("a block that was cut off before its END line is redacted to the end of its body", () => {
    const out = redactShapes(`log: ${begin("RSA")}\n${body}`);
    expect(out).toBe("log: [redacted]");
  });

  it("leaves a public key and a certificate alone, and stops at the END line", () => {
    const pub = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQ\n-----END PUBLIC KEY-----";
    expect(redactShapes(pub)).toBe(pub);
    expect(redactShapes(`${begin("")}\n${body}\n${end("")} AFTERTEXT123`)).toBe("[redacted] AFTERTEXT123");
  });

  it("is linear on pathological input (64 KiB of repeated BEGIN lines, of body, and of dashes)", () => {
    for (const input of [`${begin("RSA")}\n`.repeat(2000), `${begin("RSA")}\n${"A".repeat(64 * 1024)}`, "-".repeat(64 * 1024), `${begin("RSA")}${"-".repeat(64 * 1024)}`]) {
      const start = performance.now();
      redactShapes(input);
      expect(performance.now() - start).toBeLessThan(200);
    }
  });
});
