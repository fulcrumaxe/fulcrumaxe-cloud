import { createModelRelay, type Inject, type ModelRelay } from "./modelRelay.js";

/**
 * D#587 bug 21: the model credential of a standard-tier engine session stays on the host, as the microVM's does (`modelRelay.ts`). The engine host runs as the same user as every tool shell and repository program in its sandbox, so a token in its
 * environment could be read and pushed out through the one open door. The sandbox is given `MODEL_PLACEHOLDER` and the base URL below; a second loopback forwarder (`__egress-serve <socket> 5254`) carries the CLI's plain-HTTP calls to a socket the
 * runner serves with the reverse relay (`vm/egress/reverse.ts`, bound to `MODEL_HOST`). The relay reads the runner's stored subscription token (`credentials set-vm-token`, never the CLI's own login file) on each request and attaches it for the three
 * model paths only (`MODEL_PATHS`); every other path goes out with whatever the sandbox sent, which is the placeholder. The token is never kept, logged or part of an error.
 */
export const STANDARD_MODEL_URL = "http://127.0.0.1:5254";

export interface StandardRelay {
  // `check` and `placeholder` are the lifecycle's (a `ModelRelay`'s); `inject` is the host guest's.
  /** Throws a fixed error when the runner has no usable credential to attach. */
  check(): ReturnType<ModelRelay["check"]>;
  /** A fresh buffer holding `MODEL_PLACEHOLDER`: the only model value that goes into the sandbox. */
  placeholder(): Buffer;
  /** The reverse relay's host-side header hook: the credential for `MODEL_HOST` on `MODEL_PATHS`, nothing for any other host or path. */
  inject: Inject;
}

/** `readToken` is the runner's own credential path (a fresh buffer on each call, zeroed here after use). */
export function createStandardRelay(deps: { readToken: () => Buffer }): StandardRelay {
  const id = "standard-session";
  const base = createModelRelay({ readToken: deps.readToken, idOf: () => id });
  base.enroll(id);
  return { check: () => base.check(), placeholder: () => base.placeholder(), inject: base.inject(id) as Inject }; // enrolled just above
}
