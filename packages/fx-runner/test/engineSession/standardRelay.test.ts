import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODEL_HOST, MODEL_PATHS, MODEL_PLACEHOLDER } from "../../src/engineSession/modelRelay.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import { createStandardRelay, STANDARD_MODEL_URL } from "../../src/engineSession/standardRelay.js";
import type { Lookup } from "../../src/vm/egress/proxy.js";
import { startReverseEndpoint, TEST_HOOKS, type ReverseEndpoint } from "../../src/vm/egress/reverse.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";

/** D#587 bug 21, PR 3: the standard tier's model relay. The token below is an obviously synthetic string; the upstream is a local TLS server that checks the certificate as the real relay does. */
const TOKEN = `sk-ant-oat-synthetic-${"t".repeat(24)}`;
const UID = process.getuid!();
const cert = generateSelfSignedCert(MODEL_HOST, 1, { dnsNames: [MODEL_HOST] });
const relayOf = (read: () => Buffer = () => Buffer.from(TOKEN, "latin1")) => createStandardRelay({ readToken: read });

describe("the standard relay", () => {
  it("attaches the stored token only for the model host on the model paths, and for nothing else", () => {
    const { inject } = relayOf();
    for (const ok of [...MODEL_PATHS, "/v1/messages?beta=true"]) expect({ ok, got: inject(MODEL_HOST, ok) }).toEqual({ ok, got: { authorization: `Bearer ${TOKEN}` } });
    for (const other of ["/v1/organizations", "/api/oauth/profile", "/v1/files", "/v1/messages/batches", "/v1/messages/", "/v1/%6Dessages", ""]) expect({ other, got: inject(MODEL_HOST, other) }).toEqual({ other, got: undefined });
    for (const host of ["github.com", "api.github.com", "api.anthropic.com.evil.test", "127.0.0.1"]) expect(inject(host, "/v1/messages")).toBeUndefined();
    expect(inject(MODEL_HOST)).toBeUndefined();
  });

  it("refuses at check() when no token is stored (missing, unreadable, empty or not printable), with one fixed word and nothing of the source", () => {
    for (const bad of [() => { throw new Error(`vm_token_missing ${TOKEN}`); }, () => Buffer.alloc(0), () => Buffer.from("two words"), () => Buffer.alloc(4097, 0x61)]) {
      const relay = relayOf(bad);
      let message = "";
      try {
        relay.check();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe("no_credential");
      expect(relay.inject(MODEL_HOST, "/v1/messages")).toBeUndefined(); // and no request gets a credential either
    }
    expect(() => relayOf().check()).not.toThrow();
  });

  it("hands the sandbox only the placeholder: a fresh buffer each time, never equal to, or containing, the token", () => {
    const relay = relayOf();
    const a = relay.placeholder();
    expect(a.toString("latin1")).toBe(MODEL_PLACEHOLDER);
    expect(relay.placeholder()).not.toBe(a);
    expect(a.toString("latin1")).not.toBe(TOKEN);
    expect(TOKEN).not.toContain(MODEL_PLACEHOLDER);
    expect(MODEL_PLACEHOLDER).not.toContain(TOKEN);
    expect(STANDARD_MODEL_URL).toBe("http://127.0.0.1:5254");
  });

  it("reads the token on each request and zeroes every buffer (it keeps nothing)", () => {
    const issued: Buffer[] = [];
    const relay = relayOf(() => (issued.push(Buffer.from(TOKEN, "latin1")), issued[issued.length - 1] as Buffer));
    relay.check();
    relay.inject(MODEL_HOST, "/v1/messages");
    relay.inject(MODEL_HOST, "/v1/messages");
    expect(issued).toHaveLength(3);
    for (const b of issued) expect(b.every((x) => x === 0)).toBe(true);
  });
});

describe("on the real reverse relay, bound to the model host", () => {
  let root: string;
  let endpoint: ReverseEndpoint;
  let upstream: https.Server;
  let upstreamPort: number;
  let sockets: Set<net.Socket>;
  let seen: Array<{ path: string | undefined; authorization: string | undefined }>;
  beforeEach(async () => {
    root = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : os.tmpdir(), "fx-std-relay-"));
    chmodSync(root, 0o711);
    sockets = new Set();
    seen = [];
    upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => (seen.push({ path: req.url, authorization: req.headers.authorization }), res.end("ok")));
    upstream.on("connection", (s: net.Socket) => (sockets.add(s), s.once("close", () => sockets.delete(s))));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    const dir = path.join(root, "s");
    mkdirSync(dir, { mode: 0o1770 });
    chmodSync(dir, 0o1770);
    const lookup: Lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    endpoint = await startReverseEndpoint({
      uid: UID, vsockDir: dir, sandboxId: "s", policy: engineSessionPolicy(), lookup, ownAddresses: () => new Set(), inject: relayOf().inject, fixedHost: MODEL_HOST, ownerOnly: true,
      [TEST_HOOKS]: { target: () => ({ address: "127.0.0.1", port: upstreamPort }), ca: cert.certPem },
    });
  });
  afterEach(async () => {
    await endpoint.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const ask = (line: string, host = "127.0.0.1:5254"): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(endpoint.socketPath);
      let data = "";
      socket.on("data", (c) => (data += String(c)));
      socket.once("error", reject);
      socket.once("close", () => resolve(data));
      socket.write(`GET ${line} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${MODEL_PLACEHOLDER}\r\nConnection: close\r\n\r\n`);
    });

  it("a request that names only the loopback address reaches the model host with the token on a model path, and with the placeholder (never the token) on any other", async () => {
    expect(await ask("/v1/messages")).toContain("200");
    expect(await ask("/v1/models")).toContain("200");
    expect(await ask("/v1/organizations")).toContain("200");
    expect(seen).toEqual([
      { path: "/v1/messages", authorization: `Bearer ${TOKEN}` },
      { path: "/v1/models", authorization: `Bearer ${TOKEN}` },
      { path: "/v1/organizations", authorization: `Bearer ${MODEL_PLACEHOLDER}` },
    ]);
  });

  it("is bound to the model host: a Host header naming another host changes nothing, and a request line naming another host is refused", async () => {
    expect(await ask("/v1/messages", "github.com")).toContain("200");
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKEN}`); // still the model host: the header is not what picks it
    expect(await ask("http://github.com/v1/messages")).toContain("400");
    expect(seen).toHaveLength(1);
  });

  it("refuses every host but the model host when the policy does not list it", async () => {
    const dir = path.join(root, "t");
    mkdirSync(dir, { mode: 0o1770 });
    chmodSync(dir, 0o1770);
    const closed = await startReverseEndpoint({ uid: UID, vsockDir: dir, sandboxId: "t", policy: { allow: ["github.com"] }, inject: relayOf().inject, fixedHost: MODEL_HOST, ownerOnly: true });
    try {
      const reply: string = await new Promise((resolve, reject) => {
        const socket = net.connect(closed.socketPath);
        let data = "";
        socket.on("data", (c) => (data += String(c)));
        socket.once("error", reject);
        socket.once("close", () => resolve(data));
        socket.write("GET /v1/messages HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      });
      expect(reply).toContain("403");
      expect(seen).toHaveLength(0);
    } finally {
      await closed.close();
    }
  });
});
