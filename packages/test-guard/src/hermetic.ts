/**
 * Runs before every rehearsal file. The shell's environment is cut to an allow list, so no key that happens to be exported there reaches the product; model
 * calls are forbidden; and a connection to anything but this machine fails the case that made it, even when the product swallows the error.
 */
import net from "node:net";
import { afterEach, expect, vi } from "vitest";

const ALLOWED = /^(?:PATH|HOME|USER|LOGNAME|SHELL|TERM|TZ|LANG|LANGUAGE|LC_[A-Z_]+|LOCALE_ARCHIVE|TMPDIR|TMP|TEMP|XDG_RUNTIME_DIR|CI|GITHUB_ACTIONS|NODE_ENV|NODE_OPTIONS|FORCE_COLOR|NO_COLOR|VITEST[A-Z_]*|TEST|MODE|DEV|PROD|SSR|BASE_URL|REHEARSAL_[A-Z_]+|FX_REHEARSAL_[A-Z_]+)$/;
const kept = globalThis as { fxShell?: Readonly<Record<string, string | undefined>> };
/** The shell as it was. Only record mode uses it, to hand the person's sign-in variable on to `claude`. */
export const shellEnv = (kept.fxShell ??= { ...process.env });
for (const name of Object.keys(process.env)) if (!ALLOWED.test(name)) vi.stubEnv(name, undefined);
vi.stubEnv("FX_FORBID_MODEL_CALLS", "1");
vi.stubEnv("GIT_TERMINAL_PROMPT", "0");

const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3}|localhost)$/;
const outside: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // The shapes Node takes: (options), (port, host), (path); net.connect hands them on as one array.
  const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; path?: string } | number | string;
  const host = typeof first === "object" ? (first.path ? undefined : (first.host ?? "localhost")) : typeof first === "number" ? (typeof args[1] === "string" ? args[1] : "localhost") : undefined;
  if (host !== undefined && !LOOPBACK.test(host)) {
    outside.push(host);
    // After the caller has had the chance to listen for the error.
    process.nextTick((socket: net.Socket) => socket.destroy(new Error(`the rehearsal has no network: a connection to ${host}`)), this);
    return this;
  }
  return connect.apply(this, args as never);
} as typeof connect;

afterEach(() => {
  expect(outside.splice(0), "connections that left this machine").toEqual([]);
});
