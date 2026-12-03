/**
 * The Claude sign-in of an engine session stays on the host (PH-4.1-F3). The long-lived engine host in the session's guest runs as the same user as
 * every tool shell it starts, and the guest has no in-guest sandbox around the engine, so anything it held in its environment could be read by a
 * tool call. It now holds only `MODEL_PLACEHOLDER`, and the reverse relay (the host side of the guest's `api.anthropic.com`) puts the real
 * credential on each request itself, through the `inject` hook the relay already has.
 *
 *  - Only a sandbox this runner enrolled as an engine session is given a credential, and only for `MODEL_HOST` on `MODEL_PATHS`: every other host, and every
 *    other sandbox (a job's own VM keeps its own path), gets nothing from here.
 *  - The credential is read from the runner's own source on each request and is never kept, logged or part of an error. A source that is empty
 *    or holds anything but printable ASCII is "no credential": the request goes on with the placeholder and the model API refuses it.
 *  - The relay replaces whatever `authorization` the guest sent (a host-side value is applied after the guest's headers).
 */
export const MODEL_HOST = "api.anthropic.com";
/** What the guest's CLI is given in place of the sign-in. Printable ASCII, so the channel's `token_put` accepts it; it is worth nothing to anyone. */
export const MODEL_PLACEHOLDER = "fx-relayed-placeholder-not-a-credential";
const MAX_CREDENTIAL = 4096;

/**
 * The only paths on `MODEL_HOST` that get the credential: the calls the Claude CLI makes to run a turn (`/v1/messages`, with or without its query
 * such as `?beta=true`) and to size a prompt (`/v1/messages/count_tokens`), and the model list it reads (`/v1/models`). Every other path (the batch,
 * file and admin APIs, the OAuth account endpoints) is the CLI's optional extras or something an engine session never needs; a tool that reaches
 * them from the guest gets no credential and the API refuses it. A path is compared as the guest sent it, once the query is cut off.
 */
export const MODEL_PATHS: readonly string[] = Object.freeze(["/v1/messages", "/v1/messages/count_tokens", "/v1/models"]);
const pathAllowed = (path: string | undefined): boolean => {
  if (path === undefined) return false;
  const cut = path.indexOf("?");
  return MODEL_PATHS.includes(cut === -1 ? path : path.slice(0, cut));
};

export type Inject = (host: string, path?: string) => Record<string, string> | undefined;

export interface ModelRelay {
  /** Marks a session's VM (by registry name) as one the credential may be attached for. Called before its network policy goes in force. */
  enroll(name: string): void;
  /** Takes a session's VM out again (its session was deleted): the credential is never attached for it afterwards. */
  unenroll(name: string): void;
  /** Throws a fixed error when the runner has no usable credential to attach (nothing is read into the guest either way). */
  check(): void;
  /** A fresh buffer holding `MODEL_PLACEHOLDER`: the only model value that goes into a guest. */
  placeholder(): Buffer;
  /** The relay's `inject` for one sandbox id: undefined for a sandbox that is not an enrolled session. */
  inject(sandboxId: string): Inject | undefined;
}

export interface ModelRelayDeps {
  /** The runner's own credential path: a fresh buffer on each call. Zeroed here after use. */
  readToken: () => Buffer;
  /** The registry-name to sandbox-id map the live stack makes ids with. */
  idOf: (name: string) => string;
}

export function createModelRelay(deps: ModelRelayDeps): ModelRelay {
  const enrolled = new Set<string>();
  /** The credential as a header value, or undefined when there is none or it is not a clean token. */
  const bearer = (): string | undefined => {
    let buffer: Buffer | undefined;
    try {
      buffer = deps.readToken();
      if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_CREDENTIAL) return undefined;
      for (const byte of buffer) if (byte < 0x21 || byte > 0x7e) return undefined;
      return `Bearer ${buffer.toString("latin1")}`;
    } catch {
      // fx-swallow-ok: no credential is the answer; nothing about the source or the cause may travel
      return undefined;
    } finally {
      buffer?.fill(0);
    }
  };
  return {
    enroll: (name) => void enrolled.add(deps.idOf(name)),
    unenroll: (name) => void enrolled.delete(deps.idOf(name)),
    check() {
      if (bearer() === undefined) throw new Error("no_credential");
    },
    placeholder: () => Buffer.from(MODEL_PLACEHOLDER, "latin1"),
    inject(sandboxId) {
      if (!enrolled.has(sandboxId)) return undefined;
      return (host, path) => {
        if (host !== MODEL_HOST || !pathAllowed(path)) return undefined;
        const value = bearer();
        return value === undefined ? undefined : { authorization: value };
      };
    },
  };
}
