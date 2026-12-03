import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import https from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedLookup } from "@fulcrumaxe/release-verify/pinnedFetcher";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";

/** PH-4.1b F8: the connection of a redirect hop goes to the checked address, through Node's real https path (a local TLS server, no DNS). */

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});

async function up(): Promise<{ port: number; certPem: string }> {
  const cert = generateSelfSignedCert("pinned.example.test", 1, { dnsNames: ["pinned.example.test"] });
  server = createServer({ cert: cert.certPem, key: cert.keyPem }, (_req, res) => res.end("pinned body"));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, certPem: cert.certPem };
}

function get(host: string, port: number, ca: string, addresses: readonly string[]): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = https.get({ host, port, path: "/", ca, agent: false, lookup: pinnedLookup(addresses), timeout: 5000 }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
  });
}

describe("the pinned lookup through the real https connection path", () => {
  it("connects a name to the pinned address (no DNS) and validates the certificate for that name", async () => {
    const { port, certPem } = await up();
    expect(await get("pinned.example.test", port, certPem, ["127.0.0.1"])).toEqual({ status: 200, body: "pinned body" });
  });

  it("a different name pinned to the same address fails the certificate check", async () => {
    const { port, certPem } = await up();
    await expect(get("other.example.test", port, certPem, ["127.0.0.1"])).rejects.toMatchObject({ code: expect.stringMatching(/ERR_TLS_CERT_ALTNAME_INVALID/) });
  });

  it("answers both call shapes: { all: true } gets the list, the single form gets the first address", () => {
    const lookup = pinnedLookup(["127.0.0.1", "::1"]) as unknown as (host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => void;
    let all: unknown[] = [];
    lookup("x.example.test", { all: true }, (...args) => (all = args));
    expect(all).toEqual([null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]]);
    let single: unknown[] = [];
    lookup("x.example.test", {}, (...args) => (single = args));
    expect(single).toEqual([null, "127.0.0.1", 4]);
  });
});

describe("production constructors never set the test-only redirect option", () => {
  const root = path.join(__dirname, "..", "..", "..");
  const files = [
    path.join(root, "fx-runner", "bin", "fx-runner.mjs"),
    path.join(root, "fx-runner", "src", "commands", "update.ts"),
    path.join(root, "release-verify", "src", "installRoute.ts"),
  ];
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? (name === "node_modules" ? [] : walk(full)) : /\.(ts|mjs|tsx)$/.test(name) ? [full] : [];
    });

  it("names the option only where it is defined", () => {
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toContain("allowNonPublicRedirects");
    const users = [...walk(path.join(root, "fx-runner", "src")), ...walk(path.join(root, "release-verify", "src"))]
      .filter((file) => readFileSync(file, "utf8").includes("allowNonPublicRedirects"))
      .map((file) => path.basename(file))
      .sort();
    expect(users).toEqual(["pinnedFetcher.ts", "tuf.ts"]);
  });
});
