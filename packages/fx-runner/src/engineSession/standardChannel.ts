/**
 * D#587 bug 21: the runner's dial of the engine session supervisor's unix socket on the standard tier. The directory holding `channel.sock` is inside the session root, which the sandboxed engine can write (it runs
 * as the same user), so the dial never trusts a name. It opens the directory once with `O_NOFOLLOW` and checks the open directory; it opens the entry through that directory with `O_PATH|O_NOFOLLOW` (a link
 * opens as the link itself) and checks the open entry, which must be a socket of the runner's own user; and it connects through the process table's name for that open entry, so the connect reaches exactly the
 * inode that was checked. A rename or a link put in either name afterwards changes nothing: there is no second lookup of a name between the check and the connect.
 *
 * The checks of the owner and the mode stop other users, not the engine (it has the runner's uid). Against the engine the boundary is that it cannot make a socket (its seccomp filter allows only AF_INET and
 * AF_INET6), so the entry is either the supervisor's socket or something that is not a socket (refused). It can remove or move the entry, which ends in `unreachable`.
 *
 * Every refusal is the one word `unreachable`: a path, an errno or a mode never travels out of here.
 */
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import net from "node:net";
import { CHANNEL_SOCKET } from "../engineHost/guestSession.js";

export class ChannelDialRefused extends Error {
  constructor() {
    super("unreachable");
    this.name = "ChannelDialRefused";
  }
}

/** Linux `O_PATH`: an open that names the inode without reading it; `node:fs` does not export it. */
const O_PATH = 0o10000000;

/** Connects to `<dir>/channel.sock` after the checks above. `uid` is the runner's own user. Rejects with `ChannelDialRefused`; resolves with the connected stream (the caller closes it). */
export async function dialChannel(dir: string, uid: number): Promise<net.Socket> {
  let fd: number | undefined;
  let sfd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const held = fstatSync(fd);
    if (!held.isDirectory() || held.uid !== uid || (held.mode & 0o077) !== 0) throw new ChannelDialRefused();
    sfd = openSync(`/proc/self/fd/${fd}/${CHANNEL_SOCKET}`, O_PATH | constants.O_NOFOLLOW);
    const entry = fstatSync(sfd);
    if (!entry.isSocket() || entry.uid !== uid) throw new ChannelDialRefused();
    const through = `/proc/self/fd/${sfd}`;
    return await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect({ path: through });
      socket.once("connect", () => resolve(socket));
      socket.once("error", () => reject(new ChannelDialRefused()));
    });
  } catch {
    // fx-swallow-ok: the one fixed word is the whole answer; the cause could name a path or a mode
    throw new ChannelDialRefused();
  } finally {
    if (sfd !== undefined) closeSync(sfd);
    if (fd !== undefined) closeSync(fd);
  }
}
