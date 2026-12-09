/**
 * Tells "the network is not there" from "the build is wrong", for tests that build a container image the first time they run.
 *
 * A build that cannot reach a registry or a package mirror says so in words Docker and the package managers choose (a DNS lookup that
 * fails, a connection that is refused or times out). Those are about the machine, not the code under test. Anything else (a package
 * that does not exist, a command that exits nonzero, a bad Dockerfile) is a real failure and must stay one.
 */
const NETWORK_FAILURE = [
  /dial tcp[^\n]*(lookup|i\/o timeout|connection refused|network is unreachable|no route to host)/i,
  /lookup [\w.-]+(?: on [\d.:[\]a-f]+)?: (no such host|server misbehaving|temporary failure|i\/o timeout)/i,
  /failed to do request:/i,
  /Temporary failure in name resolution/i,
  /Could not resolve (host|'|")/i,
  /TLS handshake timeout/i,
  /net\/http: request canceled while waiting for connection/i,
  /(network is unreachable|no route to host)/i,
  /temporary error \(try again later\)/i, // apk, when the mirror cannot be reached
  /Unable to connect to|Failed to fetch https?:\/\//i, // apt
];

/** True when a failed build's stderr is about the network being unreachable. */
export function isNetworkFailure(stderr: string): boolean {
  return NETWORK_FAILURE.some((pattern) => pattern.test(stderr));
}

export interface BuildAttempt {
  status: number | null;
  stderr: string;
}

export type BuildOutcome = { kind: "built" } | { kind: "network"; stderr: string } | { kind: "failed"; stderr: string };

/**
 * Runs `attempt` until it builds, up to `delaysMs.length + 1` times, waiting `delaysMs[i]` before retry i, and only for a network failure.
 * A real failure ends at once, on its first attempt. A network failure that outlasts every retry is reported as `network`, never as built.
 */
export function buildWithBackoff(attempt: () => BuildAttempt, delaysMs: readonly number[], wait: (ms: number) => void): BuildOutcome {
  for (let i = 0; ; i++) {
    const result = attempt();
    if (result.status === 0) return { kind: "built" };
    if (!isNetworkFailure(result.stderr)) return { kind: "failed", stderr: result.stderr };
    if (i >= delaysMs.length) return { kind: "network", stderr: result.stderr };
    wait(delaysMs[i] as number);
  }
}
