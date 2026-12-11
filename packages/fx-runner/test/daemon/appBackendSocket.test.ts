import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { connectToSocketPath, listenOnSocketPath, validateSocketPath } from "../../src/daemon/appBackendSocket.js";
import { listenViolations } from "../helpers/listenGuard.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

const ROOT = "/home/runner/state";

describe("the app backend socket module only takes a path inside the state directory", () => {
  it("accepts an absolute path under the state directory", () => {
    expect(validateSocketPath(`${ROOT}/apps/a/run/app.sock`, ROOT)).toBe(`${ROOT}/apps/a/run/app.sock`);
  });

  it("refuses a numeric port, a host:port and a relative path", async () => {
    for (const bad of [8080, "8080", "127.0.0.1:8080", "localhost:3000", "app.sock", "./app.sock", "run/app.sock", undefined, null, {}]) {
      expect(() => validateSocketPath(bad, ROOT), String(bad)).toThrow();
      await expect(listenOnSocketPath(bad, ROOT), String(bad)).rejects.toThrow();
      expect(() => connectToSocketPath(bad, ROOT), String(bad)).toThrow();
    }
  });

  it("refuses a path outside the state directory, a traversal, a sibling prefix and a NUL byte", () => {
    for (const bad of ["/tmp/app.sock", `${ROOT}/../app.sock`, `${ROOT}-other/app.sock`, ROOT, `${ROOT}/a\0b`, `${ROOT}//run/app.sock`]) {
      expect(() => validateSocketPath(bad, ROOT), bad).toThrow();
    }
  });

  it("refuses a path that passes through a symlinked directory under the state directory", () => {
    const root = mkdtempSync(path.join(tmpRoot(), "fxsock-"));
    try {
      const outside = path.join(root, "outside");
      const state = path.join(root, "state");
      mkdirSync(outside);
      mkdirSync(path.join(state, "real"), { recursive: true });
      symlinkSync(outside, path.join(state, "link"));
      expect(validateSocketPath(path.join(state, "real", "app.sock"), state)).toBe(path.join(state, "real", "app.sock"));
      expect(validateSocketPath(path.join(state, "not-yet", "run", "app.sock"), state)).toBe(path.join(state, "not-yet", "run", "app.sock"));
      expect(() => validateSocketPath(path.join(state, "link", "app.sock"), state)).toThrow(/symlink/);
      expect(() => validateSocketPath(path.join(state, "link", "run", "app.sock"), state)).toThrow(/symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("the daemon listen guard exempts only the exact top-level file, and only for net", () => {
    const NET_SOCKET = 'import net from "node:net";\nnet.createServer().listen("/x");\n';
    const HTTP_LISTEN = 'import http from "node:http";\nhttp.createServer().listen(8080, "0.0.0.0");\n';
    const withTree = (files: Record<string, string>, check: (dir: string) => void): void => {
      const dir = mkdtempSync(path.join(tmpRoot(), "fxguard-"));
      try {
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
          writeFileSync(path.join(dir, name), text);
        }
        check(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("lets the top-level appBackendSocket.ts use net", () => {
      withTree({ "appBackendSocket.ts": NET_SOCKET, "other.ts": "export {};\n" }, (dir) => expect(listenViolations(dir)).toEqual([]));
    });

    it("does not exempt a same-named file in a subfolder", () => {
      withTree({ "appBackendSocket.ts": NET_SOCKET, "sub/appBackendSocket.ts": HTTP_LISTEN }, (dir) => expect(listenViolations(dir).join("\n")).toContain(path.join("sub", "appBackendSocket.ts")));
      withTree({ "sub/appBackendSocket.ts": NET_SOCKET }, (dir) => expect(listenViolations(dir)).toHaveLength(2));
    });

    it("keeps http, https, http2, tls and dgram banned in the exempt file itself", () => {
      for (const mod of ["http", "https", "http2", "tls", "dgram"]) {
        withTree({ "appBackendSocket.ts": `import x from "node:${mod}";\n${NET_SOCKET}` }, (dir) => expect(listenViolations(dir), mod).toHaveLength(1));
      }
    });
  });

  it("listens exactly once, through listenAtSocket, and only with the validated path", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "src", "daemon", "appBackendSocket.ts"), "utf8");
    const calls = [...text.matchAll(/\blistenAtSocket\s*\(([^)]*)\)/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]?.split(",").map((a) => a.trim())).toEqual(["server", "validated"]);
    // no direct listen call that could bind a port, a host, a handle or an unvalidated path
    expect(text).not.toMatch(/\.listen\s*\(/);
    expect(text).toMatch(/const validated = validateSocketPath\(socketPath, stateRoot\);\s*\n\s*const server = net\.createServer\(\)/);
  });
});
