import { lstatSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { hostAddresses } from "./address.js";
import { readClientHello, MAX_HELLO_BYTES } from "./clientHello.js";
import { decideConnect, defaultLookup, parseAuthority, plainHost, reachValidated, type Lookup, type Refusal } from "./connectCore.js";
import { parseEgressPolicy } from "./policy.js";
import { listenOnSocket } from "./proxy.js";

/**
 * The egress door of ONE running app-backend install. The service sandbox has an empty network namespace and a seccomp filter that allows `AF_UNIX`
 * only, so the only way out is the Unix socket this proxy listens on (bound read-only into the sandbox by the supervisor). The proxy holds that
 * install's exact-host policy for its whole life, and attributes every request to the install by the socket it arrived on, never by anything the app
 * sends. It runs the shared CONNECT decision (`connectCore.ts`) with the service-only additions:
 *  - the lookup is of the absolute name (`host.`), and two more addresses are refused (Azure's platform endpoint, the Alibaba metadata address);
 *  - after `200` the client's first bytes must be a TLS ClientHello whose single SNI equals the CONNECT host, with no ECH/ESNI (a shared front such as
 *    the Neon proxy or a CDN edge routes by SNI, so this keeps a consented name from reaching a different tenant behind the same front);
 *  - per-install caps: concurrent tunnels, CONNECT rate, and bytes per UTC day (crossing it calls `onByteCap` once and ends every tunnel);
 *  - every refusal is counted by reason.
 * The production caller passes no `rig`: the lookup, the connect and the clock are test seams only.
 */
export const SERVICE_EGRESS_SOCKET = "proxy.sock";
export const SERVICE_EGRESS_LIMITS = Object.freeze({ tunnels: 32, perSecond: 5, burst: 20, dayBytes: 2 * 1024 ** 3, handshakeMs: 10_000 });
/** Addresses a service may never reach beyond the shared blocked ranges. Kept here so the parity corpus with the cloud's net-guard is untouched. */
const SERVICE_BLOCKED: ReadonlySet<string> = new Set(["168.63.129.16", "100.100.100.200"]);

export type ServiceRefusal = Refusal | "sni_refused" | "tunnel_cap" | "rate_limited";
export interface ServiceDecision {
  outcome: "allow" | ServiceRefusal;
  /** The requested host when it is a plain DNS name; "-" otherwise. */
  host: string;
}
/** Bytes carried today, kept by the caller per install (not per generation), so a restart does not reset it. */
export interface EgressUsage {
  day: string;
  bytes: number;
}
export const newEgressUsage = (): EgressUsage => ({ day: "", bytes: 0 });

export interface ServiceEgressOptions {
  /** `<state>/app-backends/<install>/egress`: made by the runner, a real directory of this user, mode 0700. */
  dir: string;
  uid: number;
  /** The install's exact hosts: declared ones plus any derived from a secret. */
  hosts: readonly string[];
  usage: EgressUsage;
  /** Called once when the day's byte cap is crossed; the supervisor stops the service (`resource_abuse` / `egress_abuse`). */
  onByteCap: () => void;
  onDecision?: (decision: ServiceDecision) => void;
}
/** Test seams. Never passed in production. */
export interface ServiceEgressRig {
  lookup?: Lookup;
  connect?: (address: string, port: number) => net.Socket;
  ownAddresses?: () => Set<string>;
  now?: () => number;
  dayBytes?: number;
  tunnels?: number;
}
export interface ServiceEgressProxy {
  socketPath: string;
  /** Refusals so far, by reason. */
  counters(): Readonly<Partial<Record<ServiceRefusal, number>>>;
  close(): Promise<void>;
}

export function assertEgressDir(dir: string, uid: number): void {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || dir !== path.normalize(dir) || dir.includes("\0")) throw new TypeError("service egress: the directory is not a normalised absolute path");
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) throw new TypeError("service egress: the directory is not a real directory of this user, mode 0700");
}

export async function startServiceEgressProxy(o: ServiceEgressOptions, rig: ServiceEgressRig = {}): Promise<ServiceEgressProxy> {
  assertEgressDir(o.dir, o.uid);
  const policy = parseEgressPolicy({ allow: [...o.hosts] });
  const lookup = rig.lookup ?? defaultLookup;
  const open = rig.connect ?? ((address, port) => net.connect({ host: address, port }));
  const own = rig.ownAddresses ?? hostAddresses;
  const now = rig.now ?? Date.now;
  const maxTunnels = rig.tunnels ?? SERVICE_EGRESS_LIMITS.tunnels;
  const dayBytes = rig.dayBytes ?? SERVICE_EGRESS_LIMITS.dayBytes;
  const socketPath = path.join(o.dir, SERVICE_EGRESS_SOCKET);
  const counts: Partial<Record<ServiceRefusal, number>> = {};
  const sockets = new Set<net.Socket>();
  let active = 0;
  let tokens: number = SERVICE_EGRESS_LIMITS.burst;
  let refilled = now();
  let capped = false;

  const takeToken = (): boolean => {
    const t = now();
    tokens = Math.min(SERVICE_EGRESS_LIMITS.burst, tokens + ((t - refilled) / 1000) * SERVICE_EGRESS_LIMITS.perSecond);
    refilled = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
  const carried = (n: number): void => {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (o.usage.day !== day) {
      o.usage.day = day;
      o.usage.bytes = 0;
    }
    o.usage.bytes += n;
    if (o.usage.bytes >= dayBytes && !capped) {
      capped = true;
      for (const s of sockets) s.destroy();
      o.onByteCap();
    }
  };
  const overToday = (): boolean => capped || (o.usage.day === new Date(now()).toISOString().slice(0, 10) && o.usage.bytes >= dayBytes);

  const server = http.createServer({ maxHeaderSize: 8 * 1024 }, (_req, res) => {
    res.writeHead(405, { connection: "close" });
    res.end();
  });
  server.headersTimeout = SERVICE_EGRESS_LIMITS.handshakeMs;
  server.maxConnections = maxTunnels * 4;
  server.on("connect", (req, client: net.Socket, head: Buffer) => {
    sockets.add(client);
    client.on("error", () => client.destroy());
    const authority = parseAuthority(req.url);
    const logged = authority && plainHost(authority.host) ? authority.host : "-";
    let counted = false;
    const refuse = (reason: ServiceRefusal, answer = true): void => {
      counts[reason] = (counts[reason] ?? 0) + 1;
      o.onDecision?.({ outcome: reason, host: logged });
      if (answer) client.end(`HTTP/1.1 ${reason === "dns_failed" || reason === "connect_failed" ? 502 : reason === "tunnel_cap" || reason === "rate_limited" ? 429 : 403} ${reason}\r\nconnection: close\r\n\r\n`);
      else client.destroy();
    };
    client.once("close", () => {
      sockets.delete(client);
      if (counted) active -= 1;
    });
    // A caller over a cap is refused before any decision work (and so before any lookup).
    if (overToday() || !takeToken()) return refuse("rate_limited");
    if (active >= maxTunnels) return refuse("tunnel_cap");
    active += 1;
    counted = true;
    void (async () => {
      const verdict = await decideConnect(authority, policy.hosts, lookup, own, { absolute: true, extraBlocked: SERVICE_BLOCKED });
      if ("refusal" in verdict) return refuse(verdict.refusal);
      const upstream = await reachValidated(verdict.addresses, open);
      if (!upstream) return refuse("connect_failed");
      if (client.destroyed) return void upstream.destroy();
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // The first bytes must be a ClientHello for exactly this host; they are held until then and nothing reaches the upstream before.
      let seen = head;
      const timer = setTimeout(() => refuse("sni_refused", false), SERVICE_EGRESS_LIMITS.handshakeMs);
      client.once("close", () => clearTimeout(timer));
      // A client that gives up before its hello frees its slot at once (the socket is half-open by default).
      const onEnd = (): void => void client.destroy();
      client.once("end", onEnd);
      const judge = (): void => {
        if (client.destroyed) return;
        const hello = readClientHello(seen);
        if (hello.status === "need_more" && seen.length <= MAX_HELLO_BYTES) return;
        clearTimeout(timer);
        client.off("data", onData);
        client.off("end", onEnd);
        if (hello.status !== "ok" || hello.sni !== authority!.host) return refuse("sni_refused", false);
        client.pause();
        o.onDecision?.({ outcome: "allow", host: logged });
        upstream.write(seen);
        client.on("data", (c: Buffer) => carried(c.length));
        upstream.on("data", (c: Buffer) => carried(c.length));
        client.pipe(upstream);
        upstream.pipe(client);
      };
      const onData = (chunk: Buffer): void => {
        carried(chunk.length);
        seen = Buffer.concat([seen, chunk]);
        judge();
      };
      client.on("data", onData);
      if (head.length > 0) {
        carried(head.length);
        judge();
      }
    })().catch(() => client.destroy());
  });

  await listenOnSocket(server, socketPath, o.uid, true);
  return {
    socketPath,
    counters: () => ({ ...counts }),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
      }),
  };
}
