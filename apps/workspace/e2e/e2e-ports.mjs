// apps/workspace/e2e/e2e-ports.mjs
//
// Which ports the Playwright fixture servers use, and whether a server already listening there may be reused.
// A stray server (left by a killed run or serving another checkout's dist) used to be reused silently, so a run could
// test the wrong code. Now: no port set -> pick free ones; a port set -> it must be free; a listener already there is a
// refusal with a message, unless E2E_REUSE_SERVER=1 is set on purpose.
//
// Playwright loads the config again in every worker process. The first load records its choice in the environment
// (E2E_PORTS_RESOLVED=1) and later loads trust it, since by then our own servers are listening on those ports.

import { spawnSync } from "node:child_process";

const PROBE_FREE = `const s=require("node:net").createServer();s.once("error",()=>process.exit(1));s.listen(0,()=>{process.stdout.write(String(s.address().port));s.close(()=>process.exit(0))})`;
const PROBE_BUSY = `const s=require("node:net").createServer();s.once("error",()=>process.exit(1));s.listen(Number(process.argv[1]),()=>s.close(()=>process.exit(0)))`;

/** True when something already listens on the port (on any interface). */
export function isPortInUse(port) {
  const r = spawnSync(process.execPath, ["-e", PROBE_BUSY, String(port)], { timeout: 10_000 });
  return r.status !== 0;
}

/** Asks the OS for a free port. */
export function pickFreePort() {
  const r = spawnSync(process.execPath, ["-e", PROBE_FREE], { encoding: "utf8", timeout: 10_000 });
  const port = Number(r.stdout);
  if (r.status !== 0 || !Number.isInteger(port) || port <= 0) throw new Error("e2e: could not find a free port");
  return port;
}

function parsePort(name, raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`e2e: ${name}=${raw} is not a port number`);
  return port;
}

/**
 * Returns { port, firstPartyPort, reuse }. Throws when a chosen port already has a listener and reuse is not opted into.
 * `probe` and `pick` are injectable for the unit tests.
 */
export function resolveE2ePorts(env = process.env, { probe = isPortInUse, pick = pickFreePort } = {}) {
  const reuse = env.E2E_REUSE_SERVER === "1";
  if (env.E2E_PORTS_RESOLVED === "1" && env.E2E_PORT && env.E2E_FIRST_PARTY_PORT) {
    return { port: Number(env.E2E_PORT), firstPartyPort: Number(env.E2E_FIRST_PARTY_PORT), reuse };
  }
  const choose = (name, other) => {
    if (env[name] === undefined || env[name] === "") {
      let p = pick();
      while (p === other) p = pick();
      return p;
    }
    const p = parsePort(name, env[name]);
    if (!reuse && probe(p)) {
      throw new Error(
        `e2e: ${name}=${p} already has a listener. Refusing to reuse it, because it may serve another checkout or a killed run's build. ` +
          `Stop it, choose another port, leave ${name} unset to get a free one, or set E2E_REUSE_SERVER=1 to reuse it on purpose.`,
      );
    }
    return p;
  };
  const port = choose("E2E_PORT", -1);
  const firstPartyPort = choose("E2E_FIRST_PARTY_PORT", port);
  if (port === firstPartyPort) throw new Error("e2e: E2E_PORT and E2E_FIRST_PARTY_PORT must differ");
  return { port, firstPartyPort, reuse };
}

/** Resolves the ports, records them (and the resolved marker) in `env` for workers and specs, and returns them. */
export function applyE2ePorts(env = process.env, deps) {
  const r = resolveE2ePorts(env, deps);
  env.E2E_PORT = String(r.port);
  env.E2E_FIRST_PARTY_PORT = String(r.firstPartyPort);
  env.E2E_PORTS_RESOLVED = "1";
  return r;
}
