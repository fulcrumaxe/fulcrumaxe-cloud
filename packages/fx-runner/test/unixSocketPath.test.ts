import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dialChannel } from "../src/engineSession/standardChannel.js";
import { askSocketPath, connectToSocketPath } from "../src/daemon/appBackendSocket.js";
import { egressServeCommand } from "../src/setup/egressServe.js";
import { unixRequest } from "../src/appRelay/unixHttp.js";
import { listenOnSocket } from "../src/vm/egress/proxy.js";
import { SOCKET_PATH_LIMIT, SocketPathTooLong, assertSocketPathFits, connectToSocket, listenAtSocket, socketAddress } from "../src/unixSocketPath.js";
import { tempDir } from "./helpers/tempTree.js";
import { tmpRoot } from "./helpers/tmpRoot.js";

/**
 * D#587: a Unix socket's name over `sun_path` (107 bytes) is cut by Node, so `listen` succeeded on the wrong name and the next `chmod` found nothing. These tests run REAL sockets in a directory whose own path is
 * well over the limit (the way a customer's long home directory makes the engine session's `channel.sock`), prove the old call fails there (the control), and that every listener and connector now works or says why.
 */
const LONG_DIR_PART = "a-home-directory-name-that-is-fairly-long";
function longDir(): string {
  let dir = tempDir("fx-long-", tmpRoot());
  while (Buffer.byteLength(path.join(dir, "channel.sock")) < SOCKET_PATH_LIMIT + 40) dir = path.join(dir, LONG_DIR_PART);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe("the guard", () => {
  it("passes 107 bytes, refuses 108, and names the length", () => {
    expect(SOCKET_PATH_LIMIT).toBe(process.platform === "darwin" ? 104 : 108);
    const fits = `/${"x".repeat(SOCKET_PATH_LIMIT - 2)}`;
    expect(Buffer.byteLength(fits)).toBe(SOCKET_PATH_LIMIT - 1);
    expect(assertSocketPathFits(fits)).toBe(fits);
    const over = `/${"x".repeat(SOCKET_PATH_LIMIT - 1)}`;
    expect(() => assertSocketPathFits(over)).toThrow(SocketPathTooLong);
    expect(() => assertSocketPathFits(over)).toThrow(new RegExp(`is ${String(SOCKET_PATH_LIMIT)} bytes`));
  });
  it("counts bytes, not characters", () => {
    const wide = `/${"é".repeat(60)}`; // 61 characters, 121 bytes
    expect(() => assertSocketPathFits(wide)).toThrow(SocketPathTooLong);
  });
});

describe("a socket name over sun_path", () => {
  it("control: the plain Node listen on the long name does not put a socket at that name (it is cut or refused)", async () => {
    const dir = longDir();
    const full = path.join(dir, "channel.sock");
    expect(Buffer.byteLength(full)).toBeGreaterThanOrEqual(SOCKET_PATH_LIMIT);
    const server = net.createServer();
    servers.push(server);
    const outcome = await new Promise<string>((resolve) => {
      server.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "ERR"));
      server.listen(full, () => resolve("listening"));
    });
    expect(lstatSync(full, { throwIfNoEntry: false })).toBeUndefined(); // nothing at the real name: the old code's chmod of it was the ENOENT
    expect(["listening", "EINVAL", "ENAMETOOLONG", "ENOENT"]).toContain(outcome);
  });

  it("listens at the real name, owner-only, and a runner dial and a connector reach it; close removes the entry", async () => {
    const dir = longDir();
    const full = path.join(dir, "channel.sock");
    const server = net.createServer((sock) => sock.end("pong"));
    await listenAtSocket(server, full);
    chmodSync(full, 0o600);
    expect(lstatSync(full).isSocket()).toBe(true);
    expect(statSync(full).mode & 0o777).toBe(0o600);
    const answer = (conn: net.Socket): Promise<string> =>
      new Promise((resolve, reject) => {
        let text = "";
        conn.on("data", (d: Buffer) => void (text += d.toString("utf8")));
        conn.once("end", () => resolve(text));
        conn.once("error", reject);
      });
    expect(await answer(connectToSocket(full))).toBe("pong");
    expect(await answer(await dialChannel(dir, process.getuid!()))).toBe("pong"); // the runner's own checked dial: unchanged, and fd-relative already
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(lstatSync(full, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("a name that fits is passed through unchanged", () => {
    const short = path.join(tempDir("fx-s-", tmpRoot()), "s.sock");
    const address = socketAddress(short);
    expect(address.path).toBe(short);
    address.release();
  });

  it("refuses a name that cannot be shortened, with its length, and never listens", async () => {
    const dir = tempDir("fx-s-", tmpRoot());
    const name = `${"n".repeat(120)}.sock`;
    expect(() => socketAddress(path.join(dir, name))).toThrow(SocketPathTooLong);
    await expect(listenAtSocket(net.createServer(), path.join(dir, name))).rejects.toThrow(/bytes; the limit is/);
    const missing = path.join(dir, "no-such", "x".repeat(130), "s.sock");
    expect(() => socketAddress(missing)).toThrow(SocketPathTooLong);
  });

  it("the egress proxy's listener (owner-only) binds at the long name and keeps the owner's mode", async () => {
    const dir = longDir();
    const full = path.join(dir, "v.sock_5252");
    const server = http.createServer((_req, res) => res.end("ok"));
    servers.push(server);
    await listenOnSocket(server, full, process.getuid!(), true);
    expect(lstatSync(full).isSocket()).toBe(true);
    const reply = await unixRequest({ socketPath: full, method: "GET", path: "/", headers: { host: "x" }, body: null, maxBytes: 100, timeoutMs: 5000 });
    expect(reply.kind).toBe("reply");
  });

  it("the app relay's request reaches a backend socket at a long name", async () => {
    const dir = longDir();
    const full = path.join(dir, "app.conn");
    const server = http.createServer((_req, res) => res.end("hello"));
    servers.push(server);
    await listenAtSocket(server, full);
    const reply = await unixRequest({ socketPath: full, method: "GET", path: "/", headers: { host: "x" }, body: null, maxBytes: 100, timeoutMs: 5000 });
    expect(reply.kind === "reply" && reply.body.toString()).toBe("hello");
  });

  it("closing a server bound through a long name never unlinks a same-named entry in another directory that reuses the descriptor number", async () => {
    const dir = longDir();
    const full = path.join(dir, "channel.sock");
    const server = net.createServer();
    await listenAtSocket(server, full);
    // the kernel hands out the lowest free number: with the directory descriptor released early, this open gets the number the server was bound through
    const other = tempDir("fx-other-", tmpRoot());
    const keep = path.join(other, "channel.sock");
    writeFileSync(keep, "mine");
    const held = openSync(other, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(existsSync(keep)).toBe(true);
      expect(lstatSync(full, { throwIfNoEntry: false })).toBeUndefined(); // and the server's own entry is gone
    } finally {
      closeSync(held);
    }
  });

  it("releases the directory descriptor when the listen fails", async () => {
    const dir = longDir();
    const full = path.join(dir, "channel.sock");
    const first = net.createServer();
    await listenAtSocket(first, full);
    const openFds = (): number => readdirSync("/proc/self/fd").length;
    const before = openFds();
    const second = net.createServer();
    await expect(listenAtSocket(second, full)).rejects.toBeDefined(); // address in use
    expect(openFds()).toBe(before);
    await new Promise<void>((resolve) => first.close(() => resolve()));
  });

  it("the app backend probes answer false and empty for a name that cannot be reached, as before", async () => {
    const root = tempDir("fx-ab-", tmpRoot());
    const missing = path.join(root, "x".repeat(150), "app.conn"); // no such directory, so it cannot be shortened
    expect(await connectToSocketPath(missing, root)).toBe(false);
    expect(await askSocketPath(missing, root, "GET / HTTP/1.1\r\n\r\n", 500, 100)).toBe("");
  });

  it("the egress forwarder ends only the client whose socket name cannot be reached, and keeps serving", async () => {
    const root = tempDir("fx-fw-", tmpRoot());
    const missing = path.join(root, "x".repeat(150), "v.sock_5252");
    const ended = egressServeCommand(missing, undefined, { err: () => undefined });
    let settled = false;
    void ended.then(() => void (settled = true));
    const client = (): Promise<string> =>
      new Promise((resolve) => {
        const c = net.connect(5253, "127.0.0.1");
        c.once("close", () => resolve("closed"));
        c.once("error", () => resolve("error"));
      });
    await new Promise((r) => setTimeout(r, 200));
    expect(await client()).toBe("closed");
    expect(await client()).toBe("closed"); // the forwarder is still listening after the first
    expect(settled).toBe(false);
  });
});
