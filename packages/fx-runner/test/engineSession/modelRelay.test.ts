import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODEL_HOST, MODEL_PATHS, MODEL_PLACEHOLDER, createModelRelay } from "../../src/engineSession/modelRelay.js";
import { engineSessionPolicy } from "../../src/engineSession/sessionPolicy.js";
import type { Lookup } from "../../src/vm/egress/proxy.js";
import { startReverseEndpoint, TEST_HOOKS, type ReverseDecision, type ReverseEndpoint } from "../../src/vm/egress/reverse.js";
import { createEgressPolicyPort, type EgressStartOptions } from "../../src/vm/sandboxd/policyPort.js";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";

/**
 * PH-4.1-F3: the engine session's model credential stays on the host. The credential below is an obviously synthetic string; the upstream is a
 * local TLS server that checks the certificate the way the real relay does.
 */
const CREDENTIAL = `fake-synthetic-${"c".repeat(24)}`;
const UID = process.getuid!();
const PUBLIC_A = "93.184.216.34";
const cert = generateSelfSignedCert(MODEL_HOST, 1, { dnsNames: [MODEL_HOST, "github.com"] });
const relayOf = (token: () => Buffer = () => Buffer.from(CREDENTIAL, "latin1")) => createModelRelay({ readToken: token, idOf: (name) => `id-${name}` });

describe("the model relay", () => {
  it("gives a session's VM a credential for the model host and nothing for any other host", () => {
    const relay = relayOf();
    relay.enroll("session-1");
    const inject = relay.inject("id-session-1")!;
    expect(inject(MODEL_HOST, "/v1/messages")).toEqual({ authorization: `Bearer ${CREDENTIAL}` });
    for (const host of ["github.com", "api.github.com", "registry.npmjs.org", "sub.api.anthropic.com", "api.anthropic.com.evil.test", "", "API.ANTHROPIC.COM"]) expect({ host, got: inject(host, "/v1/messages") }).toEqual({ host, got: undefined });
  });

  it("attaches the credential only on the CLI's model paths (a query is allowed), and nothing on any other path of the model host", () => {
    const relay = relayOf();
    relay.enroll("session-1");
    const inject = relay.inject("id-session-1")!;
    for (const ok of [...MODEL_PATHS, "/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]) expect({ ok, got: inject(MODEL_HOST, ok) }).toEqual({ ok, got: { authorization: `Bearer ${CREDENTIAL}` } });
    const refused = ["/", "", "/v1", "/v1/messages/", "/v1/messages/batches", "/v1/messages/batches/x/results", "/v1/files", "/v1/organizations/x/api_keys", "/api/oauth/profile", "/v1/messages/../files", "/v1/%6Dessages", "//v1/messages", "/v1/messagesX", "/V1/messages", "/x?/v1/messages", "v1/messages"];
    for (const path of refused) expect({ path, got: inject(MODEL_HOST, path) }).toEqual({ path, got: undefined });
    expect(inject(MODEL_HOST)).toBeUndefined(); // no path known: no credential
    expect(MODEL_PATHS).toEqual(["/v1/messages", "/v1/messages/count_tokens", "/v1/models"]);
  });

  it("takes an unenrolled VM out of the relay: a session that was deleted gets no inject any more", () => {
    const relay = relayOf();
    relay.enroll("session-1");
    expect(relay.inject("id-session-1")).toBeDefined();
    relay.unenroll("session-1");
    expect(relay.inject("id-session-1")).toBeUndefined();
    relay.unenroll("never-enrolled");
  });

  it("gives a VM that was never enrolled (a job's own VM) no inject at all", () => {
    const relay = relayOf();
    relay.enroll("session-1");
    expect(relay.inject("id-job-9")).toBeUndefined();
    expect(relay.inject("session-1")).toBeUndefined(); // the id, not the name
  });

  it("hands a guest only the placeholder, fresh each time, and the placeholder is not the credential", () => {
    const relay = relayOf();
    const a = relay.placeholder();
    expect(a.toString("latin1")).toBe(MODEL_PLACEHOLDER);
    expect(relay.placeholder()).not.toBe(a);
    expect(MODEL_PLACEHOLDER).not.toContain(CREDENTIAL);
    expect(/^[\x21-\x7e]{1,4096}$/.test(MODEL_PLACEHOLDER)).toBe(true);
  });

  it("zeroes every buffer it read, and reads again on each request (it keeps nothing)", () => {
    const issued: Buffer[] = [];
    const relay = relayOf(() => {
      const fresh = Buffer.from(CREDENTIAL, "latin1");
      issued.push(fresh);
      return fresh;
    });
    relay.enroll("s");
    const inject = relay.inject("id-s")!;
    relay.check();
    inject(MODEL_HOST, "/v1/messages");
    inject(MODEL_HOST, "/v1/messages");
    expect(issued).toHaveLength(3);
    for (const b of issued) expect(b.every((x) => x === 0)).toBe(true);
  });

  it("treats an empty, unreadable, over-long or non-printable credential as no credential: no header, a fixed error, no text of the source", () => {
    for (const bad of [() => Buffer.alloc(0), () => { throw new Error(`boom ${CREDENTIAL}`); }, () => Buffer.alloc(4097, 0x61), () => Buffer.from("two words", "latin1"), () => Buffer.from("line\nbreak", "latin1"), () => Buffer.from([0xff, 0x41])]) {
      const relay = relayOf(bad);
      relay.enroll("s");
      expect(relay.inject("id-s")!(MODEL_HOST, "/v1/messages")).toBeUndefined();
      let message = "";
      try {
        relay.check();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toBe("no_credential");
    }
  });
});

describe("the policy port with the relay", () => {
  const helper = { list: async () => [{ sandboxId: "id-session-1", vsockDir: "/srv/fixture", sandboxGid: 1234 }, { sandboxId: "id-job-9", vsockDir: "/srv/fixture", sandboxGid: 1234 }] } as never;
  async function injectSeen(relay: ReturnType<typeof relayOf>, id: string): Promise<unknown> {
    let got: unknown = "unset";
    const close = async (): Promise<void> => undefined;
    const port = createEgressPolicyPort({
      helper,
      uid: UID,
      inject: (sandboxId) => relay.inject(sandboxId),
      egress: { startProxy: async () => ({ close }), startReverse: async (o: EgressStartOptions & { inject?: unknown }) => ((got = o.inject), { close }) },
    });
    await port.apply(id, engineSessionPolicy());
    return got;
  }
  it("starts an enrolled session's reverse relay with the inject, and a job's VM exactly as before (no inject key)", async () => {
    const relay = relayOf();
    relay.enroll("session-1");
    expect(typeof (await injectSeen(relay, "id-session-1"))).toBe("function");
    expect(await injectSeen(relay, "id-job-9")).toBeUndefined();
  });
});

describe("on the real reverse relay", () => {
  let root: string;
  let endpoints: ReverseEndpoint[];
  let sockets: Set<net.Socket>;
  let upstream: https.Server;
  let upstreamPort: number;
  let seen: Array<{ host: string | undefined; headers: http.IncomingHttpHeaders }>;
  beforeEach(async () => {
    root = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : os.tmpdir(), "fx-model-relay-"));
    chmodSync(root, 0o711);
    endpoints = [];
    sockets = new Set();
    seen = [];
    upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
      seen.push({ host: req.headers.host, headers: req.headers });
      res.end("ok");
    });
    upstream.on("connection", (s: net.Socket) => (sockets.add(s), s.once("close", () => sockets.delete(s))));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
  });
  afterEach(async () => {
    for (const e of endpoints) await e.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  async function start(enrolled: boolean): Promise<{ endpoint: ReverseEndpoint; decisions: ReverseDecision[] }> {
    const relay = relayOf();
    if (enrolled) relay.enroll("session-1");
    const sandbox = enrolled ? "s" : "j";
    const dir = path.join(root, sandbox);
    mkdirSync(dir, { mode: 0o1770 });
    chmodSync(dir, 0o1770);
    const decisions: ReverseDecision[] = [];
    const lookup: Lookup = async () => [{ address: PUBLIC_A, family: 4 }];
    const inject = relay.inject(enrolled ? "id-session-1" : "id-job-9");
    const endpoint = await startReverseEndpoint({
      uid: UID, vsockDir: dir, sandboxId: sandbox, policy: engineSessionPolicy(), lookup, ownAddresses: () => new Set(["198.51.100.9"]),
      ...(inject === undefined ? {} : { inject }),
      [TEST_HOOKS]: { target: () => ({ address: "127.0.0.1", port: upstreamPort }), ca: cert.certPem },
      onDecision: (d) => decisions.push(d),
    });
    endpoints.push(endpoint);
    return { endpoint, decisions };
  }
  const get = (endpoint: ReverseEndpoint, host: string, extra = "", urlPath = "/v1/messages"): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(endpoint.socketPath);
      let data = "";
      socket.on("data", (c) => (data += String(c)));
      socket.once("error", reject);
      socket.once("close", () => resolve(data));
      socket.write(`GET ${urlPath} HTTP/1.1\r\nHost: ${host}\r\n${extra}Connection: close\r\n\r\n`);
    });

  it("an enrolled session's call to the model host carries the credential, in place of whatever the guest sent", async () => {
    const h = await start(true);
    expect(await get(h.endpoint, MODEL_HOST, `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\nx-api-key: guest-key\r\n`)).toContain("200");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${CREDENTIAL}`);
    expect(seen[0]!.headers["x-api-key"]).toBeUndefined();
  });

  it("the same session's call to github.com never carries it, and neither does a call that names the model host another way", async () => {
    const h = await start(true);
    await get(h.endpoint, "github.com", `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\n`);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${MODEL_PLACEHOLDER}`);
    const refusedReply = await get(h.endpoint, "api.anthropic.com.evil.test", `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\n`);
    expect(refusedReply).toContain("403");
    expect(seen).toHaveLength(1);
    for (const s of seen) expect(JSON.stringify(s.headers)).not.toContain(CREDENTIAL);
  });

  it("through the real relay, an enrolled session's call to another path of the model host gets no credential, and the one to count_tokens does", async () => {
    const h = await start(true);
    await get(h.endpoint, MODEL_HOST, `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\n`, "/v1/messages/count_tokens?beta=true");
    await get(h.endpoint, MODEL_HOST, `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\n`, "/v1/files");
    await get(h.endpoint, MODEL_HOST, `Authorization: Bearer ${MODEL_PLACEHOLDER}\r\n`, "/api/oauth/profile");
    expect(seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${CREDENTIAL}`, `Bearer ${MODEL_PLACEHOLDER}`, `Bearer ${MODEL_PLACEHOLDER}`]);
  });

  it("a job's VM on the same policy gets no credential from the runner: the guest's own authorization goes through, as before", async () => {
    const h = await start(false);
    await get(h.endpoint, MODEL_HOST, "Authorization: Bearer guest-own\r\n");
    expect(seen[0]!.headers.authorization).toBe("Bearer guest-own");
  });

  it("never writes the credential into a decision the relay reports", async () => {
    const h = await start(true);
    await get(h.endpoint, MODEL_HOST);
    await get(h.endpoint, "uploads.github.com");
    expect(JSON.stringify(h.decisions)).not.toContain(CREDENTIAL);
    expect(h.decisions.map((d) => d.outcome)).toEqual(["allow", "not_allowed"]);
  });
});

describe("the guest never gets the credential", () => {
  it("lifecycle, the live stack and the run command give the guest only the relay's placeholder (no read of the credential source reaches `tokenPut`)", () => {
    const lifecycle = readFileSync(path.join(__dirname, "../../src/engineSession/lifecycle.ts"), "utf8");
    expect(lifecycle).not.toMatch(/deps\.readToken|readToken\(/);
    expect(lifecycle).toContain("relay.placeholder()"); // `relay` is `deps.modelRelay` (microVM) or `deps.standardRelay` (unit tier): never a token source
    const run = readFileSync(path.join(__dirname, "../../src/commands/run.ts"), "utf8");
    expect(run).toContain("modelRelay: vm.modelRelay");
    expect(run).not.toMatch(/createEngineSessionHandlers\(\{[^}]*readToken: vm\.readToken/);
  });
});
