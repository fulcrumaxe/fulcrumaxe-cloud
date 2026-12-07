import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readClientHello } from "../../../src/vm/egress/clientHello.js";
import { deriveSecretEgressHost } from "../../../src/vm/egress/secretHost.js";
import { newEgressUsage, startServiceEgressProxy, type EgressUsage, type ServiceDecision, type ServiceEgressProxy, type ServiceEgressRig } from "../../../src/vm/egress/serviceProxy.js";
import { generateSelfSignedCert } from "../../helpers/selfSignedCert.js";

const UID = process.getuid!();
const PUBLIC_A = "93.184.216.34";
const HOST = "pkg.example.com";
const cert = generateSelfSignedCert(HOST, 1, { dnsNames: [HOST, "other.example.com"] });

let root: string;
let proxies: ServiceEgressProxy[];
let sockets: Set<net.Socket>;
let upstream: https.Server;
let upstreamPort: number;

beforeEach(async () => {
  root = mkdtempSync(path.join("/tmp", "fx-svc-egress-"));
  chmodSync(root, 0o711);
  proxies = [];
  sockets = new Set();
  upstream = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (_req, res) => void res.end("service says hello"));
  upstream.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
});

afterEach(async () => {
  for (const p of proxies) await p.close();
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  proxy: ServiceEgressProxy;
  lookups: string[];
  connects: string[];
  /** Bytes the proxy wrote towards the upstream. */
  written: () => number;
  decisions: ServiceDecision[];
  usage: EgressUsage;
  capped: () => number;
}

async function start(hosts: string[], answers: Record<string, string[][]> = {}, rig: ServiceEgressRig = {}, id = "install1", usage = newEgressUsage()): Promise<Harness> {
  const dir = path.join(root, id);
  mkdirSync(dir, { mode: 0o700 });
  const seen: Record<string, number> = {};
  let bytes = 0;
  let caps = 0;
  const h = { lookups: [] as string[], connects: [] as string[], decisions: [] as ServiceDecision[], usage, written: () => bytes, capped: () => caps } as Harness;
  h.proxy = await startServiceEgressProxy(
    { dir, uid: UID, hosts, usage, onByteCap: () => void (caps += 1), onDecision: (d) => h.decisions.push(d) },
    {
      lookup: async (host) => {
        h.lookups.push(host);
        const list = answers[host.replace(/\.$/, "")];
        if (!list) throw new Error("ENOTFOUND");
        const n = seen[host] ?? 0;
        seen[host] = n + 1;
        return (list[Math.min(n, list.length - 1)] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
      },
      ownAddresses: () => new Set(["93.184.216.99"]),
      connect: (address) => {
        h.connects.push(address);
        const s = net.connect({ host: "127.0.0.1", port: upstreamPort });
        const write = s.write.bind(s) as (...a: unknown[]) => boolean;
        s.write = ((chunk: Buffer, ...rest: unknown[]) => ((bytes += chunk.length), write(chunk, ...rest))) as typeof s.write;
        return s;
      },
      ...rig,
    },
  );
  proxies.push(h.proxy);
  return h;
}

function connectVia(socketPath: string, authority: string): Promise<{ status: number; message: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: "CONNECT", path: authority });
    req.once("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, message: res.statusMessage ?? "", socket }));
    req.once("error", reject);
    req.end();
  });
}

async function refusal(h: Harness, authority: string): Promise<string> {
  const { message, socket } = await connectVia(h.proxy.socketPath, authority);
  socket.destroy();
  return message;
}

async function fetchThrough(socketPath: string, host: string, servername = host): Promise<string> {
  const { status, socket } = await connectVia(socketPath, `${host}:443`);
  expect(status).toBe(200);
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername, ca: cert.certPem }, () => secure.write(`GET / HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`));
    let body = "";
    secure.on("data", (c) => (body += String(c)));
    secure.once("end", () => resolve(body));
    secure.once("error", reject);
  });
}

/** A hand-built ClientHello (no ciphers worth offering): the proxy reads it, it is never answered. */
function ext(type: number, body: Buffer): Buffer {
  const h = Buffer.alloc(4);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(body.length, 2);
  return Buffer.concat([h, body]);
}
const sniExt = (...names: string[]): Buffer => {
  const entries = Buffer.concat(names.map((n) => Buffer.concat([Buffer.from([0, n.length >> 8, n.length & 255]), Buffer.from(n)])));
  const len = Buffer.alloc(2);
  len.writeUInt16BE(entries.length);
  return ext(0, Buffer.concat([len, entries]));
};
function hello(extensions: Buffer[], records = 1): Buffer {
  const exts = Buffer.concat(extensions);
  const extLen = Buffer.alloc(2);
  extLen.writeUInt16BE(exts.length);
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32, 7), Buffer.from([0]), Buffer.from([0, 2, 0x13, 0x01]), Buffer.from([1, 0]), extLen, exts]);
  const hs = Buffer.concat([Buffer.from([1, 0, body.length >> 8, body.length & 255]), body]);
  const size = Math.ceil(hs.length / records);
  const out: Buffer[] = [];
  for (let at = 0; at < hs.length; at += size) {
    const part = hs.subarray(at, at + size);
    out.push(Buffer.concat([Buffer.from([0x16, 3, 1, part.length >> 8, part.length & 255]), part]));
  }
  return Buffer.concat(out);
}
const sniHello = (name: string): Buffer => hello([sniExt(name)]);

/** CONNECT HOST, then send `bytes`; resolves what the proxy did to the connection. */
async function sendAfterConnect(h: Harness, bytes: Buffer, authority = `${HOST}:443`): Promise<"closed" | "open"> {
  const { status, socket } = await connectVia(h.proxy.socketPath, authority);
  expect(status).toBe(200);
  socket.write(bytes);
  return new Promise((resolve) => {
    socket.once("close", () => resolve("closed"));
    setTimeout(() => (socket.destroy(), resolve("open")), 300);
  });
}

describe("service proxy: an allowed host", () => {
  it("tunnels real TLS, looks up the absolute name once, and connects to the validated address", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
    expect(await fetchThrough(h.proxy.socketPath, HOST)).toContain("service says hello");
    expect(h.lookups).toEqual([`${HOST}.`]);
    expect(h.connects).toEqual([PUBLIC_A]);
    expect(h.decisions).toEqual([{ outcome: "allow", host: HOST }]);
    expect(h.proxy.counters()).toEqual({});
  });
  it("accepts an upper case CONNECT host and SNI for the declared lower case name", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
    expect(await sendAfterConnect(h, sniHello("PKG.Example.COM"), "PKG.Example.COM:443")).toBe("open");
    expect(h.written()).toBeGreaterThan(0);
  });
  it("carries a hello that arrives in pieces and in several records", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
    const { socket } = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    const bytes = hello([sniExt(HOST)], 3);
    socket.write(bytes.subarray(0, 7));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.written()).toBe(0);
    socket.write(bytes.subarray(7));
    await new Promise((r) => setTimeout(r, 100));
    expect(h.written()).toBe(bytes.length);
    socket.destroy();
  });
});

describe("service proxy: refused before any lookup", () => {
  const CORPUS: Array<[string, string]> = [
    ["other.example.com:443", "not_allowed"],
    ["*.example.com:443", "bad_host"],
    ["169.254.169.254:443", "address_literal"],
    ["127.0.0.1:443", "address_literal"],
    ["[::1]:443", "bad_authority"],
    ["::ffff:7f00:1:443", "bad_authority"],
    ["127.1:443", "bad_host"],
    ["0x7f000001:443", "bad_host"],
    ["2130706433:443", "bad_host"],
    ["0177.0.0.1:443", "bad_host"],
    ["pkg.example.com.:443", "bad_host"],
    ["user@pkg.example.com:443", "bad_authority"],
    ["localhost:443", "bad_host"],
    ["pkg.example.com:80", "port_refused"],
    ["pkg.example.com:22", "port_refused"],
    ["pkg.example.com:5432", "port_refused"],
    ["pkg.example.com:0", "port_refused"],
    ["pkg.example.com:65536", "port_refused"],
    ["pkg.example.com", "bad_authority"],
  ];
  it.each(CORPUS)("%s is %s, counted, with no lookup and no connect", async (authority, reason) => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]], "other.example.com": [[PUBLIC_A]] });
    expect(await refusal(h, authority)).toBe(reason);
    expect(h.lookups).toEqual([]);
    expect(h.connects).toEqual([]);
    expect(h.proxy.counters()).toEqual({ [reason]: 1 });
    expect(h.decisions.every((d) => d.outcome === reason)).toBe(true);
  });
});

describe("service proxy: refused after the lookup", () => {
  const BLOCKED = [
    "10.0.0.1", "172.16.0.5", "192.168.1.1", "127.0.0.1", "100.64.0.1", "100.100.100.200", "169.254.169.254", "168.63.129.16", "93.184.216.99",
    "fd00:ec2::254", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::", "fe80::1", "::1",
  ];
  it.each(BLOCKED)("a declared name that resolves to %s is blocked_address", async (address) => {
    const h = await start([HOST], { [HOST]: [[address]] });
    expect(await refusal(h, `${HOST}:443`)).toBe("blocked_address");
    expect(h.connects).toEqual([]);
    expect(h.proxy.counters()).toEqual({ blocked_address: 1 });
  });
  it("refuses a name with one public and one private answer whole", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A, "10.0.0.1"]] });
    expect(await refusal(h, `${HOST}:443`)).toBe("blocked_address");
    expect(h.connects).toEqual([]);
  });
  it("refuses a name that does not resolve", async () => {
    const h = await start([HOST], {});
    expect(await refusal(h, `${HOST}:443`)).toBe("dns_failed");
  });
  it("judges each CONNECT afresh: rebinding from public to private is caught on the second", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A], ["10.0.0.1"]] });
    expect(await sendAfterConnect(h, sniHello(HOST))).toBe("open");
    expect(h.connects).toEqual([PUBLIC_A]);
    expect(await refusal(h, `${HOST}:443`)).toBe("blocked_address");
    expect(h.connects).toEqual([PUBLIC_A]);
  });
  it("judges the follow-up of a redirect as a new CONNECT: an undeclared host is not_allowed", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
    expect(await sendAfterConnect(h, sniHello(HOST))).toBe("open");
    expect(await refusal(h, "evil.example.org:443")).toBe("not_allowed");
    expect(h.lookups).toEqual([`${HOST}.`]);
  });
});

describe("service proxy: the ClientHello rule", () => {
  const CASES: Array<[string, Buffer]> = [
    ["a different SNI", sniHello("other.example.com")],
    ["a longer SNI that only starts with the host", sniHello("pkg.example.com.evil.test")],
    ["no SNI at all", hello([])],
    ["two SNI entries", hello([sniExt(HOST, "other.example.com")])],
    ["two server_name extensions", hello([sniExt(HOST), sniExt(HOST)])],
    ["an ECH extension beside the right SNI", hello([sniExt(HOST), ext(0xfe0d, Buffer.from([1, 2, 3]))])],
    ["an ECH draft extension (0xfe08)", hello([sniExt(HOST), ext(0xfe08, Buffer.alloc(4))])],
    ["an ECH draft extension (0xfe0c)", hello([sniExt(HOST), ext(0xfe0c, Buffer.alloc(4))])],
    ["a hello dripped in one-byte records", hello([sniExt(HOST)], 1000)],
    ["the old ESNI extension", hello([sniExt(HOST), ext(0xffce, Buffer.alloc(4))])],
    ["plain HTTP bytes", Buffer.from("GET / HTTP/1.1\r\nhost: pkg.example.com\r\n\r\n")],
    ["a hello cut short by a bad length", Buffer.from([0x16, 3, 1, 0, 0])],
  ];
  it.each(CASES)("closes both legs and counts sni_refused for %s, writing nothing upstream", async (_name, bytes) => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
    expect(await sendAfterConnect(h, bytes)).toBe("closed");
    expect(h.written()).toBe(0);
    expect(h.proxy.counters()).toEqual({ sni_refused: 1 });
  });
  it("refuses a hello spread over more than 64 records without reading the rest", () => {
    const drip = hello([sniExt(HOST)], 1000);
    expect(readClientHello(drip).status).toBe("bad");
    expect(readClientHello(drip.subarray(0, 65 * 6)).status).toBe("bad");
  });
  it("refuses a client that sends nothing for 10 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = await start([HOST], { [HOST]: [[PUBLIC_A]] });
      const { status, socket } = await connectVia(h.proxy.socketPath, `${HOST}:443`);
      expect(status).toBe(200);
      let closed = false;
      socket.once("close", () => void (closed = true));
      await vi.advanceTimersByTimeAsync(9_900);
      await new Promise((r) => setImmediate(r));
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(closed).toBe(true);
      expect(h.proxy.counters()).toEqual({ sni_refused: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
  it("reads a hello byte by byte: every prefix needs more, the whole is read", () => {
    const bytes = hello([sniExt(HOST)], 2);
    for (let n = 0; n < bytes.length; n += 1) expect(readClientHello(bytes.subarray(0, n)).status).toBe("need_more");
    expect(readClientHello(bytes)).toEqual({ status: "ok", sni: HOST });
  });
});

describe("service proxy: caps", () => {
  it("refuses the connection over the tunnel cap, counted, and frees a slot when one closes", async () => {
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] }, { tunnels: 2 });
    const a = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    const b = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    expect(await refusal(h, `${HOST}:443`)).toBe("tunnel_cap");
    a.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const c = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    expect(c.status).toBe(200);
    b.socket.destroy();
    c.socket.destroy();
    expect(h.proxy.counters()).toEqual({ tunnel_cap: 1 });
  });
  it("refuses CONNECTs past the burst of 20 as rate_limited, and refills 5 a second", async () => {
    let clock = 1_000_000;
    const h = await start([HOST], {}, { now: () => clock });
    for (let i = 0; i < 20; i += 1) expect(await refusal(h, "other.example.com:443")).toBe("not_allowed");
    expect(await refusal(h, "other.example.com:443")).toBe("rate_limited");
    clock += 1000;
    for (let i = 0; i < 5; i += 1) expect(await refusal(h, "other.example.com:443")).toBe("not_allowed");
    expect(await refusal(h, "other.example.com:443")).toBe("rate_limited");
    expect(h.proxy.counters()).toEqual({ not_allowed: 25, rate_limited: 2 });
  });
  it("stops at the day's byte cap once, ends the tunnel, refuses new ones, and keeps the count across a proxy restart and resets on a new UTC day", async () => {
    let clock = Date.UTC(2026, 11, 7, 12);
    const sink = net.createServer((s) => void s.resume());
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    const sinkPort = (sink.address() as net.AddressInfo).port;
    const rig = { now: () => clock, dayBytes: 4000, connect: () => net.connect({ host: "127.0.0.1", port: sinkPort }) };
    const usage = newEgressUsage();
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] }, rig, "install1", usage);
    const { socket } = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    socket.write(sniHello(HOST));
    await new Promise((r) => setTimeout(r, 50));
    expect(h.capped()).toBe(0);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.write(Buffer.alloc(5000, 1));
    await closed;
    expect(h.capped()).toBe(1);
    expect(usage.bytes).toBeGreaterThanOrEqual(4000);
    expect(await refusal(h, `${HOST}:443`)).toBe("rate_limited");
    await h.proxy.close();
    // A new proxy for the same install (a crash-restart) sees the same count, so it is still capped.
    const again = await start([HOST], { [HOST]: [[PUBLIC_A]] }, rig, "install1b", usage);
    expect(await refusal(again, `${HOST}:443`)).toBe("rate_limited");
    clock += 24 * 3600 * 1000;
    expect(await sendAfterConnect(again, sniHello(HOST))).toBe("open");
    await new Promise<void>((resolve) => sink.close(() => resolve()));
  });
});

describe("service proxy: bytes from the upstream count toward the day cap", () => {
  it("stops the service when the upstream alone sends past the cap", async () => {
    const mine = new Set<net.Socket>();
    const talker = net.createServer((s) => {
      mine.add(s);
      s.on("error", () => {});
      s.write(Buffer.alloc(6000, 2));
    });
    await new Promise<void>((resolve) => talker.listen(0, "127.0.0.1", resolve));
    const port = (talker.address() as net.AddressInfo).port;
    const usage = newEgressUsage();
    const h = await start([HOST], { [HOST]: [[PUBLIC_A]] }, { dayBytes: 4000, connect: () => net.connect({ host: "127.0.0.1", port }) }, "install1", usage);
    const { socket } = await connectVia(h.proxy.socketPath, `${HOST}:443`);
    socket.resume();
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.write(sniHello(HOST));
    await closed;
    expect(h.capped()).toBe(1);
    expect(usage.bytes).toBeGreaterThanOrEqual(4000);
    for (const s of mine) s.destroy();
    await new Promise<void>((resolve) => talker.close(() => resolve()));
  });
});

describe("service proxy: the directory and the policy", () => {
  it("refuses a directory that is not a real 0700 directory of this user", async () => {
    const dir = path.join(root, "loose");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    await expect(startServiceEgressProxy({ dir, uid: UID, hosts: [HOST], usage: newEgressUsage(), onByteCap: () => {} })).rejects.toThrow(/0700/);
  });
  it("refuses a host that is not a plain DNS name, so a wildcard or literal cannot enter the policy", async () => {
    for (const bad of ["*.example.com", "10.0.0.1", "pkg.example.com:443", "localhost"]) {
      const dir = mkdtempSync(path.join(root, "p-"));
      chmodSync(dir, 0o700);
      await expect(startServiceEgressProxy({ dir, uid: UID, hosts: [bad], usage: newEgressUsage(), onByteCap: () => {} })).rejects.toThrow();
    }
  });
  it("one install's proxy knows nothing of another's hosts", async () => {
    const a = await start([HOST], { [HOST]: [[PUBLIC_A]], "other.example.com": [[PUBLIC_A]] }, {}, "a");
    const b = await start(["other.example.com"], { [HOST]: [[PUBLIC_A]], "other.example.com": [[PUBLIC_A]] }, {}, "b");
    expect(await refusal(a, "other.example.com:443")).toBe("not_allowed");
    expect(await refusal(b, `${HOST}:443`)).toBe("not_allowed");
    expect(os.platform()).toBe("linux");
  });
});

describe("egress_from_secret: the host of the value, and nothing else", () => {
  it("derives the lowercased host of a postgres URL and ignores the port", () => {
    expect(deriveSecretEgressHost("postgres://u:p%40@EP-Abc.neon.example:5432/db")).toEqual({ host: "ep-abc.neon.example" });
    expect(deriveSecretEgressHost("https://API.Example.com:8443/x")).toEqual({ host: "api.example.com" });
    expect(deriveSecretEgressHost("https://пример.example.com/")).toEqual({ host: "xn--e1afmkfd.example.com" });
    expect(deriveSecretEgressHost("wss://Live.Example.com/socket")).toEqual({ host: "live.example.com" });
  });
  it("derives the host the parser sees, never the name in the userinfo", () => {
    expect(deriveSecretEgressHost("postgres://ok.test@evil.test/")).toEqual({ host: "evil.test" });
  });
  const REFUSED: Array<[string, string]> = [
    ["postgres://u:p@10.0.0.1:5432/db", "host_refused"],
    ["postgres://u:p@[::1]:5432/db", "host_refused"],
    ["postgres://u:p@localhost/db", "host_refused"],
    ["postgres://u:p@nodot/db", "host_refused"],
    ["postgres://u:p@h1.example.com,h2.example.com/db", "host_refused"],
    ["postgres://u:p@/db", "not_a_url"],
    ["postgres://u:p@host.example.com./db", "host_refused"],
    ["postgres://u:p@%65xample.com/db", "host_refused"],
    ["https://127.1/x", "host_refused"],
    ["file:///etc/passwd", "scheme_refused"],
    ["javascript:alert(1)", "scheme_refused"],
    ["http://plain.example.com/", "scheme_refused"],
    ["not a url", "not_a_url"],
    ["", "not_a_url"],
  ];
  it.each(REFUSED)("refuses %j as %s, and the refusal names neither the value nor a host", (value, reason) => {
    const out = deriveSecretEgressHost(value);
    expect(out).toEqual({ refused: reason });
  });
  it("lets only the derived host through a service proxy, on 443: not its parent, a sibling or an extension", async () => {
    const derived = deriveSecretEgressHost("postgres://u:p%40@EP-Abc.neon.example:5432/db");
    if (!("host" in derived)) throw new Error("not derived");
    const answers = { "ep-abc.neon.example": [[PUBLIC_A]], "neon.example": [[PUBLIC_A]], "api.neon.example": [[PUBLIC_A]], "ep-abc.neon.example.evil.test": [[PUBLIC_A]] };
    const h = await start([derived.host], answers);
    expect(await refusal(h, "ep-abc.neon.example:5432")).toBe("port_refused");
    for (const other of ["neon.example", "api.neon.example", "ep-abc.neon.example.evil.test"]) expect(await refusal(h, `${other}:443`)).toBe("not_allowed");
    expect(h.lookups).toEqual([]);
    expect(await sendAfterConnect(h, sniHello(derived.host), `${derived.host}:443`)).toBe("open");
  });
});
