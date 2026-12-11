/**
 * Forge FA-12b1: the only daemon module allowed to import `net`. The runner never opens a TCP or other network listener; this module can only listen on, or connect to, a UNIX socket path, and
 * every function here takes a filesystem path, never a port or a host. A path must be absolute, normalised, free of NUL bytes and inside the runner's state directory.
 */
import { lstatSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { connectToSocket, listenAtSocket } from "../unixSocketPath.js";

/** Returns the path when it is a plain absolute path under `root`; throws otherwise. A number, "host:port" or a relative path is refused. */
export function validateSocketPath(candidate: unknown, root: string): string {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) throw new Error("a socket path must be a non-empty string path");
  if (!path.isAbsolute(candidate) || !path.isAbsolute(root)) throw new Error("a socket path must be absolute");
  if (path.normalize(candidate) !== candidate) throw new Error("a socket path must be normalised");
  const relative = path.relative(path.normalize(root), candidate);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("a socket path must be inside the runner state directory");
  refuseSymlinks(path.normalize(root), path.dirname(candidate));
  return candidate;
}

/** Refuses when any existing component between `root` and `dir` is a symlink, so a link cannot move the socket out of the state directory. A component that does not exist yet is fine. */
function refuseSymlinks(root: string, dir: string): void {
  let current = root;
  for (const part of path.relative(root, dir).split(path.sep).filter((segment) => segment !== "")) {
    current = path.join(current, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (isLink) throw new Error("a socket path must not pass through a symlink");
  }
}

export interface BoundSocket {
  server: net.Server;
  fd: number;
}

/** Listens on a UNIX socket at `socketPath` and returns the server and its descriptor. */
export async function listenOnSocketPath(socketPath: unknown, stateRoot: string): Promise<BoundSocket> {
  const validated = validateSocketPath(socketPath, stateRoot);
  const server = net.createServer();
  await listenAtSocket(server, validated);
  const fd = (server as unknown as { _handle: { fd: number } })._handle.fd;
  return { server, fd };
}

/** One connect attempt to a UNIX socket path; true when it connects. */
export function connectToSocketPath(socketPath: unknown, stateRoot: string): Promise<boolean> {
  const validated = validateSocketPath(socketPath, stateRoot);
  return new Promise((resolve) => {
    let socket: net.Socket;
    try {
      socket = connectToSocket(validated);
    } catch {
      // fx-swallow-ok: a name that cannot be reached (too long to shorten) is "does not connect", as it was before the guard
      return resolve(false);
    }
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/**
 * One request over a UNIX socket path and the start of the reply: writes `request` once connected, and returns what arrived, latin1, as soon as it holds a CRLF or `maxBytes` bytes. The wait is bounded
 * by `timeoutMs` from the start. Anything else (a refused connection, a close before a line, the timeout) returns an empty string. Nothing is kept past the first `maxBytes`.
 */
export function askSocketPath(socketPath: unknown, stateRoot: string, request: string, timeoutMs: number, maxBytes: number): Promise<string> {
  const validated = validateSocketPath(socketPath, stateRoot);
  return new Promise((resolve) => {
    let socket: net.Socket;
    try {
      socket = connectToSocket(validated);
    } catch {
      // fx-swallow-ok: a name that cannot be reached answers nothing, as before the guard
      return resolve("");
    }
    let head = "";
    const finish = (text: string): void => (clearTimeout(timer), socket.destroy(), resolve(text));
    const timer = setTimeout(() => finish(""), timeoutMs);
    socket.once("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (/\r\n/.test(head) || head.length >= maxBytes) finish(head.slice(0, maxBytes));
    });
    socket.once("error", () => finish(""));
    socket.once("close", () => finish(""));
  });
}
