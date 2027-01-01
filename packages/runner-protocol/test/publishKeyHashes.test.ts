import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { publishKeyShape } from "../src/redact.js";

/** The places a line of `text` that would stop a publish, by number and kind. */
const refused = (lines: readonly string[]): string[] => lines.flatMap((line, i) => (publishKeyShape(line) === null ? [] : [`${i + 1} ${publishKeyShape(line)}`]));

const hash = (algorithm: string, n: number, encoding: "base64" | "hex" = "base64"): string => createHash(algorithm).update(`case ${n}`).digest(encoding);

/** A made-up token of the bare 64-character form, put together from parts. */
const token = ["Zq7", "w".repeat(29), "K".repeat(29), "4mT"].join("");

describe("publishing takes a hash for a hash", () => {
  it("finds nothing in this repository's own lock file", () => {
    const lock = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8").split("\n");
    expect(lock.length).toBeGreaterThan(1000);
    expect(refused(lock)).toEqual([]);
  });

  it("finds nothing in 20,000 integrity lines of each hash a lock file writes", () => {
    const lines: string[] = [];
    for (let n = 0; n < 20_000; n++) lines.push(`    resolution: {integrity: sha512-${hash("sha512", n)}}`);
    for (let n = 0; n < 2_000; n++) {
      lines.push(`  "integrity": "sha384-${hash("sha384", n)}",`);
      lines.push(`  integrity sha256-${hash("sha256", n)}`);
      lines.push(`example.com/some/module v1.2.3 h1:${hash("sha256", n)}`);
      lines.push(`example.com/some/module v1.2.3/go.mod h1:${hash("sha256", n)}`);
      lines.push(`checksum = "${hash("sha256", n, "hex")}"`);
      lines.push(`            "shasum": "${hash("sha1", n, "hex")}",`);
      lines.push(`  resolved "https://registry.example.com/a/-/a-1.0.0.tgz#${hash("sha1", n, "hex")}"`);
      lines.push(`  checksum: 10c0/${hash("sha512", n, "hex")}`);
    }
    expect(refused(lines)).toEqual([]);
  });

  it("passes a 64-character piece of a base64 value as long as a hash, and the whole of an integrity value", () => {
    const rest = "b".repeat(21);
    expect(refused([`a: ${token}+${rest}==`, `a: ${token}/${rest}==`, `a: "${rest}+${token}"`, `a: ${rest}/${token}`, `sha384-${token}`])).toEqual([]);
  });

  it("refuses a token next to a slash or an equals sign in anything shorter", () => {
    const places = [
      `sed -i "s/TOKEN/${token}/" .env`,
      `sed -i s/x/${token}/g .env`,
      `https://api.example.com/v1/${token}`,
      `https://console.example.com/api/v1/projects/tokens/${token}`,
      `http://127.0.0.1:8080/api/v1/projects/current/tokens/${token}`,
      `${token}/`,
      `${token}=`,
      `//${token}`,
      `+${token}`,
    ];
    expect(places.filter((line) => publishKeyShape(line) === null)).toEqual([]);
  });

  it("reads a long hostile line in time", () => {
    const size = 400_000;
    const lines = ["a".repeat(size), `.${"a".repeat(size)}`, "a/".repeat(size / 2), `${"a".repeat(79)} `.repeat(size / 80), "sha512-".repeat(size / 7), "+/=".repeat(size / 3), `GH_TOKEN=$(${"a".repeat(199)} `.repeat(size / 210), "npg_".repeat(size / 4)];
    const started = performance.now();
    for (const line of lines) publishKeyShape(line);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("still refuses a token that stands alone", () => {
    const places = [
      token,
      `const key = "${token}";`,
      `const key = '${token}';`,
      `HCLOUD_TOKEN=${token}`,
      `export HCLOUD_TOKEN=${token}`,
      `HCLOUD_TOKEN="${token}"`,
      `  token: ${token}`,
      `{"token":"${token}"}`,
      `Authorization: Bearer ${token}`,
      `curl -H "Auth-API-Token: ${token}" https://api.example.com/v1`,
      `sha512-abc== ${token}`,
    ];
    expect(places.filter((line) => publishKeyShape(line) === null)).toEqual([]);
  });
});

describe("publishing reads GH_TOKEN, shell defaults and hosts", () => {
  const hex = "0123456789".repeat(4);
  const password = ["s3cr", "etPass9"].join("");

  it("passes the two generated lines that only write the shape's own source, and other names and commands", () => {
    const generated = readFileSync(new URL("../../runner/src/verifyServerScript.ts", import.meta.url), "utf8").split("\n");
    expect(generated.filter((line) => line.includes("GH_TOKEN=")).length).toBe(2);
    expect(refused(generated.filter((line) => line.includes("GH_TOKEN=")))).toEqual([]);
    expect(refused([
      'source: "GH_TOKEN=[^\\\\s\\"\']+",',
      "GH_TOKEN=$t",
      'export GH_TOKEN="$(gh auth token -u someone)"',
      "GH_TOKEN=${{ secrets.GITHUB_TOKEN }}",
      "GH_TOKEN=${INSTALLATION_TOKEN}",
      "GH_TOKEN=[redacted]",
      "set GH_TOKEN=<your token>",
      "GH_TOKEN=${{ secrets.Release2027PublishingTokenName }}",
      'GH_TOKEN="$(cat /run/secrets/releasepublisher2027token)"',
    ])).toEqual([]);
  });

  it("lets a web app's Firebase and Maps keys and an ordinary npg_ name through", () => {
    const webKey = ["AI", "za", "b".repeat(35)].join("");
    expect(refused([
      `  apiKey: "${webKey}",`,
      `<script src="https://maps.googleapis.com/maps/api/js?key=${webKey}&callback=init"></script>`,
      "select npg_dropindexconcurrently from t;",
    ])).toEqual([]);
  });

  it("refuses a token written after GH_TOKEN=, in quotes, as a shell default or as a command's argument", () => {
    const places = [`GH_TOKEN=${hex}`, `GH_TOKEN="${hex}"`, `GH_TOKEN=v1.${hex}`, `GH_TOKEN=\${X:-${hex}}`, `GH_TOKEN="\${X:=${hex}}"`, `GH_TOKEN=$(echo ${hex})`, `GH_TOKEN=$(echo "${hex}")`];
    expect(places.filter((line) => publishKeyShape(line) === null)).toEqual([]);
  });

  it("refuses a password written as a shell default or a quoted part of a variable", () => {
    const places = [":-", ":=", ":+", "-", "="].map((op) => `postgres://app:\${PGPASSWORD${op}${password}}@db.real-host.net/app`);
    places.push(...[":-", ":+"].map((op) => `https://app:\${PASSWORD${op}${password}}@git.real-host.net/r.git`));
    places.push(`https://app:\${token||"${password}"}@git.real-host.net/r.git`);
    expect(places.filter((line) => publishKeyShape(line) === null)).toEqual([]);
    expect(refused(["postgres://app:${PGPASSWORD}@db.real-host.net/app", "https://x:${encodeURIComponent(token)}@git.real-host.net/r.git"])).toEqual([]);
  });

  it("takes a host as harmless only when it is one name", () => {
    const address = (host: string): string => `https://app:${password}@${host}`;
    expect(["real.host,replica.test", "real.host\\.test", "real.host%2f.test", "real.host;x.localhost", "[::2]"].filter((h) => publishKeyShape(address(h)) === null)).toEqual([]);
    expect(refused(["localhost:5432/x", "127.0.0.1", "[::1]:80", "db.test", "git.example.com/r.git).", "db.invalid:${PORT}"].map(address))).toEqual([]);
  });

  it("refuses the formats that carry a prefix of their own", () => {
    const made: Array<[string, string]> = [
      ["sendgrid_key", ["SG", "a".repeat(22), "b".repeat(43)].join(".")],
      ["digitalocean_token", ["dop", "v1", "a1".repeat(32)].join("_")],
      ["openai_service_key", ["sk", "svcacct", "c".repeat(40)].join("-")],
      ["slack_app_token", ["xapp", "1", "A0123456789", "1234567890123", "d4".repeat(32)].join("-")],
      ["neon_password", ["npg", "Ab3dEf6hIj9k"].join("_")],
    ];
    for (const [name, value] of made) expect(publishKeyShape(`KEY="${value}"`), name).toBe(name);
  });
});
