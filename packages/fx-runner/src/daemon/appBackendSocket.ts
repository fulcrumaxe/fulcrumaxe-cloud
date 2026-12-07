/**
 * Forge FA-12b1: the only daemon module allowed to import `net`. The runner never opens a TCP or other network listener; this module can only listen on, or connect to, a UNIX socket path, and
 * every function here takes a filesystem path, never a port or a host. A path must be absolute, normalised, free of NUL bytes and inside the runner's state directory.
 */
import { lstatSync } from "node:fs";
import net from "node:net";
import path from "node:path";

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
  await new Promise<void>((resolve, reject) => (server.once("error", reject), server.listen(validated, resolve)));
  const fd = (server as unknown as { _handle: { fd: number } })._handle.fd;
  return { server, fd };
}

/** One connect attempt to a UNIX socket path; true when it connects. */
export function connectToSocketPath(socketPath: unknown, stateRoot: string): Promise<boolean> {
  const validated = validateSocketPath(socketPath, stateRoot);
  return new Promise((resolve) => {
    const socket = net.connect(validated);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}
