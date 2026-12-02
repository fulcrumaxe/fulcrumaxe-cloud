/** Types for e2e-ports.mjs. */
type Env = Record<string, string | undefined>;
export interface E2ePorts {
  port: number;
  firstPartyPort: number;
  reuse: boolean;
}
export interface E2ePortDeps {
  probe?: (port: number) => boolean;
  pick?: () => number;
}
export function isPortInUse(port: number): boolean;
export function pickFreePort(): number;
export function resolveE2ePorts(env?: Env, deps?: E2ePortDeps): E2ePorts;
export function applyE2ePorts(env?: Env, deps?: E2ePortDeps): E2ePorts;
