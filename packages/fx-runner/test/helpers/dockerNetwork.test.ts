import { describe, expect, it } from "vitest";
import { buildWithBackoff, isNetworkFailure } from "./dockerNetwork.js";

// The first string is what `docker build` printed on a build host for a name that does not resolve; the second for a package that does not exist.
const DNS = 'ERROR: failed to build: failed to solve: alpine:3: failed to resolve source metadata for docker.io/library/alpine:3: failed to do request: Head "https://registry-1.docker.io/v2/library/alpine/manifests/3": dial tcp: lookup registry-1.docker.io: no such host';
const NO_PACKAGE = 'Dockerfile:2\n--------------------\n   2 | >>> RUN apk add --no-cache nonexistent-pkg\nERROR: failed to build: failed to solve: process "/bin/sh -c apk add --no-cache nonexistent-pkg" did not complete successfully: exit code: 1';

describe("isNetworkFailure", () => {
  it("is true for an unreachable registry or mirror, in the words Docker, apk and apt use", () => {
    for (const text of [DNS, "dial tcp 1.2.3.4:443: i/o timeout", "fetch https://dl-cdn.alpinelinux.org/alpine/v3/main/APKINDEX.tar.gz: temporary error (try again later)", "Temporary failure in name resolution", "Could not resolve host: deb.debian.org", "TLS handshake timeout"]) {
      expect(isNetworkFailure(text), text).toBe(true);
    }
  });

  it("is false for a build that failed for its own reasons, so a real failure still fails", () => {
    for (const text of [NO_PACKAGE, "unknown instruction: RUNN", "ERROR: unable to select packages:\n  curl (no such package)", "exit code: 127", ""]) {
      expect(isNetworkFailure(text), text).toBe(false);
    }
  });
});

describe("buildWithBackoff", () => {
  const run = (results: Array<{ status: number; stderr: string }>, delays: number[]) => {
    const waits: number[] = [];
    let calls = 0;
    const outcome = buildWithBackoff(() => results[Math.min(calls++, results.length - 1)] as never, delays, (ms) => void waits.push(ms));
    return { outcome, waits, calls };
  };

  it("retries a network failure with the given waits and builds when the network comes back", () => {
    const r = run([{ status: 1, stderr: DNS }, { status: 1, stderr: DNS }, { status: 0, stderr: "" }], [5, 15]);
    expect(r.outcome).toEqual({ kind: "built" });
    expect(r.waits).toEqual([5, 15]);
    expect(r.calls).toBe(3);
  });

  it("reports network, not built, when the network never comes back", () => {
    const r = run([{ status: 1, stderr: DNS }], [5, 15]);
    expect(r.outcome).toEqual({ kind: "network", stderr: DNS });
    expect(r.calls).toBe(3);
  });

  it("does not retry a real failure: one attempt, no waiting, reported as failed", () => {
    const r = run([{ status: 1, stderr: NO_PACKAGE }, { status: 0, stderr: "" }], [5, 15]);
    expect(r.outcome).toEqual({ kind: "failed", stderr: NO_PACKAGE });
    expect(r.waits).toEqual([]);
    expect(r.calls).toBe(1);
  });
});
