/**
 * D#587: the length of a Unix socket's path. `sun_path` holds 108 bytes on Linux (104 on macOS) including the closing NUL, and Node does not refuse a longer name: it cuts it, so `listen` succeeds on the WRONG path (a
 * different, shorter name in the same directory chain, or none at all) and the next `chmod` or `lstat` of the real name fails with ENOENT. A customer whose home directory is longer than about 25 characters hit it with the
 * engine session's `channel.sock` (`<cache>/engine-sessions/roots/g-<16 hex>/.fx-engine/channel.sock`).
 *
 * Every listener and connector the runner makes goes through here:
 *  - A name that fits is used exactly as given, so nothing changes for it.
 *  - A name that is too long, on Linux, is reached through the directory it sits in: the directory is opened once (`O_DIRECTORY | O_NOFOLLOW`) and the socket is named by that descriptor's entry in the process table plus the file name, which the kernel resolves to the
 *    same directory entry. The socket file stays where the runner and the sandbox expect it (same directory, same 0700 directory and 0600 socket, the same read-only binds), nothing needs a new directory or a new bind, and no
 *    abstract socket (which has no file mode and no owner) is involved.
 *  - A name that cannot be shortened (no `/proc`, another platform, a directory name that is itself too long to open) is refused with `SocketPathTooLong`, which names the length. It is never cut.
 */
import { closeSync, constants, openSync } from "node:fs";
import net from "node:net";
import { platform } from "node:os";
import path from "node:path";

/** Bytes a socket path must stay under: `sizeof(sun_path)` (the closing NUL included) on this platform. */
export const SOCKET_PATH_LIMIT = platform() === "darwin" ? 104 : 108;

export class SocketPathTooLong extends Error {
  readonly bytes: number;
  constructor(bytes: number, limit: number, why = "") {
    super(`unix socket path is ${String(bytes)} bytes; the limit is ${String(limit - 1)} (sun_path holds ${String(limit)} including the NUL)${why === "" ? "" : `: ${why}`}. Use a shorter home or cache directory.`);
    this.name = "SocketPathTooLong";
    this.bytes = bytes;
  }
}

/** Throws `SocketPathTooLong` when `socketPath` would not fit `sun_path`. Returns the path when it does. */
export function assertSocketPathFits(socketPath: string, limit: number = SOCKET_PATH_LIMIT): string {
  const bytes = Buffer.byteLength(socketPath);
  if (bytes >= limit) throw new SocketPathTooLong(bytes, limit);
  return socketPath;
}

export interface SocketAddress {
  /** What to hand to `listen` or `connect`: at most 107 bytes, and the entry `full` names. */
  path: string;
  /** Closes the directory descriptor a long name was reached through (a no-op for a name that fit). Idempotent. */
  release(): void;
}

/** The address of the socket entry `full` (an absolute path), whatever its length. Throws `SocketPathTooLong` when it cannot be reached through a short one. */
export function socketAddress(full: string, limit: number = SOCKET_PATH_LIMIT): SocketAddress {
  const bytes = Buffer.byteLength(full);
  if (bytes < limit) return { path: full, release: () => undefined };
  if (platform() !== "linux") throw new SocketPathTooLong(bytes, limit, "a name this long is only reachable through /proc on Linux");
  let fd: number;
  try {
    fd = openSync(path.dirname(full), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    // fx-swallow-ok: the one error below is the whole answer; it names the length and not the directory
    throw new SocketPathTooLong(bytes, limit, "its directory could not be opened to shorten it");
  }
  const fdName = String(fd);
  const entryName = path.basename(full);
  const via = `/proc/self/fd/${fdName}/${entryName}`;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    closeSync(fd);
  };
  if (Buffer.byteLength(via) >= limit) {
    release();
    throw new SocketPathTooLong(bytes, limit, "its file name is too long");
  }
  return { path: via, release };
}

/**
 * `server.listen` on the socket entry `full`. Resolves once it listens. A long name is bound through its directory (see above), and the directory's descriptor is held until the server closes, so the unlink libuv does on close
 * resolves to the entry that was bound.
 */
export async function listenAtSocket(server: net.Server, full: string): Promise<void> {
  const address = socketAddress(full); // throws inside this async function: a rejection, never a sync throw
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error): void => {
      address.release();
      reject(error);
    };
    server.once("error", failed);
    try {
      // The descriptor stays open for the server's whole life: libuv remembers the bound name (through this descriptor's number) and unlinks it when the server closes, so a number
      // already reused by another directory would have that directory's same-named entry removed. It is released on the server's `close` event, after that unlink.
      server.once("close", address.release);
      server.listen(address.path, () => {
        server.off("error", failed);
        resolve();
      });
    } catch (error) {
      // fx-swallow-ok: the promise rejects with it
      failed(error as Error);
    }
  });
}

/** `net.connect` to the socket entry `full`, whatever its length. */
export function connectToSocket(full: string): net.Socket {
  const address = socketAddress(full);
  const socket = net.connect(address.path);
  socket.once("connect", address.release);
  socket.once("error", address.release);
  socket.once("close", address.release);
  return socket;
}
