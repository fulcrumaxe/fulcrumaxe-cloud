import { createServer, request, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseBase } from "../../src/verifyBrowser/pin.js";
import { startOriginProxy, type OriginProxy } from "../../src/verifyBrowser/proxy.js";

/**
 * D#749 V2c-2a: the origin proxy, driven with raw requests the way a browser sends them. A strict fake of what a forward proxy must refuse: the exact base origin passes,
 * every other port, host, alias and tunnel is refused and counted, a redirect is passed back unfollowed, and a large body is streamed.
 */
let app: Server;
let echo: TcpServer;
let spy: Server;
let appPort = 0;
let spyPort = 0;
let echoPort = 0;
let proxy: OriginProxy;
const spyHits: string[] = [];

const listen = (s: Server | TcpServer): Promise<number> => new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));

beforeAll(async () => {
  spy = createServer((req, res) => {
    spyHits.push(`${req.method} ${req.url}`);
    res.writeHead(200).end("spy");
  });
  spyPort = await listen(spy);
  app = createServer((req, res) => {
    if (req.url === "/redir") return void res.writeHead(302, { location: `http://127.0.0.1:${spyPort}/landed` }).end();
    if (req.url === "/big") {
      res.writeHead(200);
      const chunk = Buffer.alloc(1 << 20, 97);
      let sent = 0;
      const pump = (): void => {
        while (sent < 50) {
          sent++;
          if (!res.write(chunk)) return void res.once("drain", pump);
        }
        res.end();
      };
      return pump();
    }
    res.writeHead(200, { "x-seen-proxy-headers": String(req.headers["proxy-authorization"] ?? ""), "x-seen-host": String(req.headers.host) }).end(`hello ${req.method} ${req.url}`);
  });
  appPort = await listen(app);
  echo = createTcpServer((socket) => socket.pipe(socket));
  echoPort = await listen(echo);
  proxy = await startOriginProxy(parseBase(`http://127.0.0.1:${appPort}`)!);
});
afterAll(async () => {
  await proxy.close();
  app.close();
  spy.close();
  echo.close();
});

/** A plain forward-proxy request: the request line carries the whole address. */
function viaProxy(address: string, method = "GET", host?: string): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, method, path: address, headers: { host: host ?? (address.startsWith("http") ? new URL(address).host : "x"), "proxy-authorization": "secret" } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A CONNECT request: the status line the proxy answers with, and then whether the tunnel carries bytes. */
function tunnel(authority: string): Promise<{ status: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxy.port, "127.0.0.1", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`));
    let seen = "";
    let sent = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      seen += chunk;
      if (!sent && seen.includes("\r\n\r\n") && seen.startsWith("HTTP/1.1 200")) {
        sent = true;
        seen = "";
        socket.write("ping");
      } else if (sent && seen.includes("ping")) {
        socket.destroy();
        resolve({ status: "200", echoed: seen });
      }
    });
    socket.on("close", () => resolve({ status: seen.split("\r\n")[0] ?? "", echoed: "" }));
    socket.on("error", reject);
    setTimeout(() => socket.destroy(), 3_000).unref();
  });
}

describe("the origin proxy", () => {
  // D#749 V2c-2b (from the 2a review): a raw local client can send a Host header that names another virtual host on the base's address. The proxy puts the base's own in its place.
  it("overwrites the Host header with the base's own, whatever the client sent", async () => {
    const out = await viaProxy(`http://127.0.0.1:${appPort}/h`, "GET", "evil.example");
    expect(out.status).toBe(200);
    expect(out.headers["x-seen-host"]).toBe(`127.0.0.1:${appPort}`);
    expect((await viaProxy(`http://127.0.0.1:${appPort}/h`, "GET", "127.0.0.1:1")).headers["x-seen-host"]).toBe(`127.0.0.1:${appPort}`);
  });

  it("passes a request to the exact base origin, without the proxy's own headers", async () => {
    const out = await viaProxy(`http://127.0.0.1:${appPort}/x?y=1`);
    expect(out.status).toBe(200);
    expect(out.body).toBe("hello GET /x?y=1");
    expect(out.headers["x-seen-proxy-headers"]).toBe("");
  });

  it("refuses another port of the base host, another host, a localhost alias, another scheme and a bad request line, and counts each", async () => {
    const before = proxy.refused();
    for (const address of [`http://127.0.0.1:${spyPort}/a`, `http://127.0.0.2:${appPort}/b`, `http://localhost:${appPort}/c`, `https://127.0.0.1:${appPort}/d`, "http://example.test/e", "/relative"]) {
      expect((await viaProxy(address)).status, address).toBe(403);
    }
    expect(proxy.refused() - before).toBe(6);
    expect(spyHits).toEqual([]);
  });

  it("refuses a method-changing POST to another origin just the same", async () => {
    expect((await viaProxy(`http://127.0.0.1:${spyPort}/post`, "POST")).status).toBe(403);
    expect(spyHits).toEqual([]);
  });

  it("does not follow a redirect: it hands the 302 back and nothing reaches the target", async () => {
    const out = await viaProxy(`http://127.0.0.1:${appPort}/redir`);
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe(`http://127.0.0.1:${spyPort}/landed`);
    expect(spyHits).toEqual([]);
  });

  it("tunnels to the base host and port, and refuses a tunnel to another port, another host or a localhost alias", async () => {
    const base = await startOriginProxy(parseBase(`http://127.0.0.1:${echoPort}`)!);
    const prior = proxy;
    proxy = base;
    try {
      expect((await tunnel(`127.0.0.1:${echoPort}`)).echoed).toBe("ping");
      const before = base.refused();
      for (const authority of [`127.0.0.1:${spyPort}`, `127.0.0.1:${appPort}`, `localhost:${echoPort}`, `127.0.0.2:${echoPort}`, "example.test:443", "127.0.0.1"]) {
        const out = await tunnel(authority);
        expect(out.status, authority).toContain("403");
        expect(out.echoed, authority).toBe("");
      }
      expect(base.refused() - before).toBe(6);
    } finally {
      proxy = prior;
      await base.close();
    }
    expect(spyHits).toEqual([]);
  });

  // A browser that gives up on a refused tunnel resets the connection. With no error listener on that socket the reset was an uncaught exception that crashed the process.
  it("a refused tunnel whose client then resets the connection does not raise an uncaught error", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (e: Error): void => void uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      for (let i = 0; i < 20; i += 1) {
        await new Promise<void>((resolve, reject) => {
          const socket = connect(proxy.port, "127.0.0.1", () => socket.write("CONNECT example.test:443 HTTP/1.1\r\nhost: example.test:443\r\n\r\n"));
          socket.once("data", () => {
            socket.once("close", () => resolve());
            socket.resetAndDestroy();
          });
          socket.on("error", reject);
        });
      }
      // The server's side of the reset is read on a later turn of the event loop; give it a few.
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught.map((e) => e.message)).toEqual([]);
  });

  it("streams a large body: it does not hold it", { timeout: 60_000 }, async () => {
    const before = process.memoryUsage().rss;
    let peak = before;
    const timer = setInterval(() => void (peak = Math.max(peak, process.memoryUsage().rss)), 10);
    const out = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: proxy.port, path: `http://127.0.0.1:${appPort}/big`, headers: { host: `127.0.0.1:${appPort}` } }, (res) => {
        let total = 0;
        res.on("data", (c: Buffer) => (total += c.length));
        res.on("end", () => resolve(total));
      });
      req.on("error", reject);
      req.end();
    });
    clearInterval(timer);
    expect(out).toBe(50 * (1 << 20));
    expect(peak - before).toBeLessThan(150 * 1024 * 1024);
  });
});

/**
 * How a CONNECT tunnel ends, on plain sockets. The proxy's side of the client socket is half-open (an http server socket), so it is gone only once the proxy has read the client's
 * end: a tunnel whose upstream ended first used to leave the client paused, and `close()` then waited for ever.
 */
describe("the origin proxy's tunnels end", () => {
  const within = async <T>(work: Promise<T>, what: string, ms = 5_000): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error(`not within ${ms} ms: ${what}`)), ms)))]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** An upstream of its own, a proxy pinned to it, and a client that does not end its side until told to (as a browser's socket may not). */
  async function tunnelTo(onUpstream: (socket: Socket) => void, closeGraceMs: number) {
    const sockets: Socket[] = [];
    const server = createTcpServer({ allowHalfOpen: true }, (socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      onUpstream(socket);
    });
    const port = await listen(server);
    const pinned = await startOriginProxy(parseBase(`http://127.0.0.1:${port}`)!, { closeGraceMs });
    const client = connect({ port: pinned.port, host: "127.0.0.1", allowHalfOpen: true });
    const parts: Buffer[] = [];
    client.on("error", () => undefined);
    const ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
    const open = new Promise<void>((resolve) => {
      client.on("data", (c: Buffer) => {
        parts.push(c);
        if (Buffer.concat(parts).includes("\r\n\r\n")) resolve();
      });
    });
    client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n\r\n`);
    await within(open, "the tunnel opens");
    const body = (): Buffer => {
      const all = Buffer.concat(parts);
      return all.subarray(all.indexOf("\r\n\r\n") + 4);
    };
    const done = (): void => {
      client.destroy();
      for (const socket of sockets) socket.destroy();
      server.close();
    };
    return { pinned, client, ended, body, sockets, done };
  }

  it("the upstream ends first: the client's later end is still read, so close needs to cut nothing", async () => {
    const t = await tunnelTo((socket) => socket.end("bye"), 30_000);
    try {
      await within(t.ended, "the tunnel's end reaches the client");
      expect(t.body().toString()).toBe("bye");
      // The client says something more into a tunnel that has no far side, and only then ends.
      t.client.end("late");
      expect(await within(t.pinned.close(), "close")).toBe(false);
    } finally {
      t.done();
    }
  });

  it("the client ends first: what the upstream still has to say arrives", async () => {
    const t = await tunnelTo((socket) => {
      socket.resume();
      socket.on("end", () => setTimeout(() => socket.end("after your end"), 50));
    }, 30_000);
    try {
      t.client.end();
      await within(t.ended, "the upstream's answer and end");
      expect(t.body().toString()).toBe("after your end");
      expect(await within(t.pinned.close(), "close")).toBe(false);
    } finally {
      t.done();
    }
  });

  it("a slow reader gets every byte, also when close is called while they are on their way", async () => {
    const size = 8 * (1 << 20);
    const t = await tunnelTo((socket) => socket.end(Buffer.alloc(size, 98)), 30_000);
    try {
      t.client.pause();
      await new Promise((r) => setTimeout(r, 100));
      const closed = t.pinned.close();
      await new Promise((r) => setTimeout(r, 100));
      t.client.resume();
      await within(t.ended, "all the bytes and the end");
      expect(t.body().length).toBe(size);
      t.client.end();
      expect(await within(closed, "close")).toBe(false);
    } finally {
      t.done();
    }
  });

  it("a client that never ends does not hold close: after the grace time the connection is cut, and close says so", async () => {
    const t = await tunnelTo((socket) => socket.end("bye"), 200);
    try {
      await within(t.ended, "the tunnel's end reaches the client");
      expect(await within(t.pinned.close(), "close")).toBe(true);
    } finally {
      t.done();
    }
  });

  it("an idle open tunnel is cut on both sides at close", async () => {
    const gone: Promise<unknown>[] = [];
    const t = await tunnelTo((socket) => {
      socket.resume();
      gone.push(new Promise((resolve) => socket.once("close", resolve)));
      socket.on("end", () => socket.end());
    }, 200);
    try {
      for (let i = 0; i < 100 && t.sockets.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(await within(t.pinned.close(), "close")).toBe(true);
      await within(Promise.all([...gone, t.ended]), "both sides see the end");
    } finally {
      t.done();
    }
  });

  it("an error on either side ends the other, and close cuts nothing", async () => {
    for (const side of ["upstream", "client"] as const) {
      const gone: Promise<unknown>[] = [];
      const t = await tunnelTo((socket) => {
        socket.resume();
        socket.on("end", () => socket.end());
        gone.push(new Promise((resolve) => socket.once("close", resolve)));
      }, 30_000);
      try {
        for (let i = 0; i < 100 && t.sockets.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
        const clientGone = new Promise((resolve) => t.client.once("close", resolve));
        if (side === "upstream") t.sockets[0]!.resetAndDestroy();
        else t.client.resetAndDestroy();
        if (side === "upstream") {
          await within(t.ended.then(() => t.client.end()), "the client sees the end");
        }
        await within(Promise.all([...gone, clientGone]), `both sides are gone after an error on the ${side} side`);
        expect(await within(t.pinned.close(), "close")).toBe(false);
      } finally {
        t.done();
      }
    }
  });

  it("a refused tunnel reads the client's end, so close needs to cut nothing", async () => {
    const pinned = await startOriginProxy(parseBase(`http://127.0.0.1:${appPort}`)!, { closeGraceMs: 30_000 });
    const client = connect({ port: pinned.port, host: "127.0.0.1", allowHalfOpen: true });
    client.on("error", () => undefined);
    try {
      const parts: Buffer[] = [];
      client.on("data", (c: Buffer) => parts.push(c));
      const ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
      client.write("CONNECT example.test:443 HTTP/1.1\r\nhost: example.test:443\r\n\r\n");
      await within(ended, "the refusal and the proxy's end");
      expect(Buffer.concat(parts).toString()).toContain("403");
      // Bytes sent into the refused tunnel and then the end: unread, they would hide the end behind them.
      client.end("late");
      expect(await within(pinned.close(), "close")).toBe(false);
    } finally {
      client.destroy();
    }
  });

  it("a refused tunnel whose client never ends does not hold close", async () => {
    const pinned = await startOriginProxy(parseBase(`http://127.0.0.1:${appPort}`)!, { closeGraceMs: 200 });
    const client = connect({ port: pinned.port, host: "127.0.0.1", allowHalfOpen: true });
    client.on("error", () => undefined);
    try {
      const answer = new Promise<string>((resolve) => client.once("data", (c: Buffer) => resolve(c.toString())));
      client.write("CONNECT example.test:443 HTTP/1.1\r\nhost: example.test:443\r\n\r\n");
      expect(await within(answer, "the refusal")).toContain("403");
      await within(pinned.close(), "close");
    } finally {
      client.destroy();
    }
  });
});
