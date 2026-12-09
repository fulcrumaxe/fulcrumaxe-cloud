import { spawn } from "node:child_process";
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dialChannel } from "../../src/engineSession/standardChannel.js";
import { tempDir } from "../helpers/tempTree.js";

/**
 * D#587 bug 21: the checked dial of the supervisor's socket. Real sockets in a temporary directory; the socket's far end is a plain server that counts the bytes it receives, so "the decoy got 0 bytes" is observed.
 */
const uid = process.getuid!();
const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function listen(socketPath: string): Promise<{ received: () => number }> {
  let bytes = 0;
  const server = net.createServer((sock) => sock.on("data", (d) => void (bytes += d.length)));
  servers.push(server);
  return new Promise((resolve) => server.listen(socketPath, () => resolve({ received: () => bytes })));
}
const stateDir = (): string => {
  const dir = path.join(tempDir("fx-dial-"), ".fx-engine");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
};
const refused = async (dir: string, as: number = uid): Promise<void> => {
  await expect(dialChannel(dir, as)).rejects.toThrow("unreachable");
};

describe("the dial of a session's channel", () => {
  it("connects to a socket of the runner's own user in a 0700 directory, and bytes written arrive", async () => {
    const dir = stateDir();
    const far = await listen(path.join(dir, "channel.sock"));
    const conn = await dialChannel(dir, uid);
    await new Promise<void>((resolve) => conn.write("hello", () => resolve()));
    await new Promise((r) => setTimeout(r, 50));
    expect(far.received()).toBe(5);
    conn.destroy();
  });

  it("refuses a symlink at the socket's name, and the socket it points at receives 0 bytes", async () => {
    const dir = stateDir();
    const decoyDir = tempDir("fx-decoy-");
    const decoy = await listen(path.join(decoyDir, "decoy.sock"));
    symlinkSync(path.join(decoyDir, "decoy.sock"), path.join(dir, "channel.sock"));
    await refused(dir);
    await new Promise((r) => setTimeout(r, 50));
    expect(decoy.received()).toBe(0);
  });

  it("refuses a regular file at the socket's name", async () => {
    const dir = stateDir();
    writeFileSync(path.join(dir, "channel.sock"), "");
    await refused(dir);
  });

  it("refuses a missing socket", async () => {
    await refused(stateDir());
  });

  it("refuses a socket owned by another user (the runner's uid is taken as another one)", async () => {
    const dir = stateDir();
    const far = await listen(path.join(dir, "channel.sock"));
    await refused(dir, uid + 1);
    expect(far.received()).toBe(0);
  });

  it("refuses a directory whose mode lets the group or others in (0770, 0705, 0750)", async () => {
    for (const mode of [0o770, 0o705, 0o750, 0o755]) {
      const dir = stateDir();
      const far = await listen(path.join(dir, "channel.sock"));
      chmodSync(dir, mode);
      await refused(dir);
      expect(far.received(), mode.toString(8)).toBe(0);
    }
  });

  it("refuses a state directory that is itself a symlink to a good one, and the socket in it receives 0 bytes", async () => {
    const real = stateDir();
    const far = await listen(path.join(real, "channel.sock"));
    const link = path.join(tempDir("fx-dirlink-"), ".fx-engine");
    symlinkSync(real, link);
    await refused(link);
    expect(far.received()).toBe(0);
  });

  it("refuses a state directory that is a regular file or is missing", async () => {
    const file = path.join(tempDir("fx-dirfile-"), ".fx-engine");
    closeSync(openSync(file, "w"));
    await refused(file);
    await refused(path.join(tempDir("fx-nodir-"), ".fx-engine"));
  });

  it("a swap of the entry while it is dialled (a child renames a link to a decoy in and out of the name) never reaches the decoy: 0 connections, 0 bytes", async () => {
    const dir = stateDir();
    const sock = path.join(dir, "channel.sock");
    const keep = path.join(dir, "keep.sock");
    const decoyDir = tempDir("fx-race-decoy-");
    const decoyPath = path.join(decoyDir, "decoy.sock");
    await listen(sock);
    linkSync(sock, keep); // a second name for the real socket, to put back
    let decoyConnections = 0;
    let decoyBytes = 0;
    const decoy = net.createServer((c) => {
      decoyConnections++;
      c.on("data", (d) => void (decoyBytes += d.length));
    });
    servers.push(decoy);
    await new Promise<void>((resolve) => decoy.listen(decoyPath, () => resolve()));
    const swapper = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); const [sock, keep, decoy, tmp] = process.argv.slice(1);
         for (;;) { try { fs.symlinkSync(decoy, tmp); fs.renameSync(tmp, sock); fs.linkSync(keep, tmp); fs.renameSync(tmp, sock); } catch {} }`,
        sock,
        keep,
        decoyPath,
        path.join(dir, "swap.tmp"),
      ],
      { stdio: "ignore" },
    );
    try {
      let reached = 0;
      const until = Date.now() + 6000;
      for (let i = 0; Date.now() < until; i++) {
        const conn = await dialChannel(dir, uid).catch(() => undefined);
        if (conn !== undefined) {
          reached++;
          conn.destroy();
        }
        if (i % 50 === 0) await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(reached, "some dials did reach the real socket (the race ran)").toBeGreaterThan(0);
      expect(decoyConnections).toBe(0);
      expect(decoyBytes).toBe(0);
    } finally {
      swapper.kill("SIGKILL");
    }
  }, 20_000);

  it("a refusal's message is the one word, with no path in it", async () => {
    const dir = stateDir();
    const error = await dialChannel(dir, uid).catch((e: Error) => e);
    expect((error as Error).message).toBe("unreachable");
    expect(String((error as Error).stack)).not.toContain(dir);
  });
});
