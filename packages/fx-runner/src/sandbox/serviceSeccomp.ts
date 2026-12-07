/**
 * The seccomp filter a persistent app backend runs under. It is built with the generator the job check uses (checkSeccomp.ts: the same architectures, the same
 * refusal of x32 and foreign-architecture calls, the same `clone3` ENOSYS answer), but the policy is the reverse of the check's. The check has loopback TCP and no
 * Unix sockets; a service has no network at all and its one channel is the Unix socket the runner hands it, so:
 *  - `socket` and `socketpair` are allowed only for the families given (default: `AF_UNIX`); `AF_INET`, `AF_INET6`, `AF_NETLINK`, `AF_PACKET`, `AF_VSOCK` and every other family answer EPERM;
 *  - `clone` and `unshare` that ask for any new namespace answer EPERM, as does `setns`;
 *  - `personality` answers EPERM for any value other than 0 and 0xffffffff (the query);
 *  - `sendmsg` and `sendmmsg` answer EPERM: they are the only calls that can send a descriptor (`SCM_RIGHTS`), and one in flight in a socket queue is in no descriptor table the runner can count;
 *  - every call below in `DENIED` answers EPERM: io_uring (a ring can open sockets without going through `socket`), ptrace and cross-process memory access, the kernel keyring,
 *    bpf, perf and userfaultfd, mounting in all its forms (old and new API), handle-based opens, and loading or replacing kernel code;
 *  - every other call is allowed.
 * Linux x86-64 and arm64 only; any other machine gets `undefined`, and there the capability is not advertised.
 * FA-13 will give services egress by its own design and must re-review this file; it must not widen `families` to `AF_INET` without a control of its own.
 */
import os from "node:os";
import { AF_UNIX, ALLOW, CLONE3, DENY, JEQ_K, JGE_K, JSET_K, LD_W_ABS, NEW_NAMESPACE_FLAGS, NO_SUCH_CALL, RET_K, X32_BIT, assemble, type Step } from "./checkSeccomp.js";

type Numbers = { audit: number; socket: number; socketpair: number; clone: number; unshare: number; personality: number; sendmsg: number; sendmmsg: number; write: number; writev: number; sendto: number; x32: boolean; denied: readonly number[] };

// Numbers shared by both architectures (the unified table): io_uring_setup/enter/register, and the new mount API (open_tree .. fspick, mount_setattr).
const SHARED_DENIED = [425, 426, 427, 428, 429, 430, 431, 432, 433, 442];
const ARCHES: Readonly<Record<string, Numbers>> = Object.freeze({
  x64: {
    audit: 0xc000003e, socket: 41, socketpair: 53, clone: 56, unshare: 272, personality: 135, sendmsg: 46, sendmmsg: 307, write: 1, writev: 20, sendto: 44, x32: true,
    // ptrace, process_vm_readv/writev, add_key, request_key, keyctl, bpf, perf_event_open, userfaultfd, mount, umount2, pivot_root, name_to_handle_at, open_by_handle_at, setns,
    // kexec_load, kexec_file_load, init_module, finit_module, delete_module
    denied: [101, 310, 311, 248, 249, 250, 321, 298, 323, 165, 166, 155, 303, 304, 308, 246, 320, 175, 313, 176, ...SHARED_DENIED],
  },
  arm64: {
    audit: 0xc00000b7, socket: 198, socketpair: 199, clone: 220, unshare: 97, personality: 92, sendmsg: 211, sendmmsg: 269, write: 64, writev: 66, sendto: 206, x32: false,
    denied: [117, 270, 271, 217, 218, 219, 280, 241, 282, 40, 39, 41, 264, 265, 268, 104, 294, 105, 273, 106, ...SHARED_DENIED],
  },
});

/** Every architecture this filter can be built for. */
export const SERVICE_FILTER_ARCHES: readonly string[] = Object.keys(ARCHES);

/** The numbers refused outright on an architecture (for the tests that walk the list), or undefined for an unknown one. */
export function serviceDeniedCalls(arch: string = os.arch()): readonly number[] | undefined {
  return ARCHES[arch]?.denied;
}

/** The numbers of the calls the policy treats by argument, for the tests. */
export function serviceCallNumbers(arch: string = os.arch()): { socket: number; socketpair: number; clone: number; unshare: number; personality: number; sendmsg: number; sendmmsg: number; write: number; writev: number; sendto: number } | undefined {
  const known = ARCHES[arch];
  return known === undefined ? undefined : { socket: known.socket, socketpair: known.socketpair, clone: known.clone, unshare: known.unshare, personality: known.personality, sendmsg: known.sendmsg, sendmmsg: known.sendmmsg, write: known.write, writev: known.writev, sendto: known.sendto };
}

/** The filter for an architecture name as `os.arch()` gives it (default: this machine's), allowing sockets of exactly these families; undefined for an architecture this file does not know. */
export function serviceFilter(arch: string = os.arch(), families: readonly number[] = [AF_UNIX]): Buffer | undefined {
  const known = ARCHES[arch];
  if (known === undefined || families.length === 0) return undefined;
  const familySteps = (label: string): Step[] => [
    { label, code: LD_W_ABS, k: 16 }, // the first argument (the domain), low half
    ...families.map((family, i): Step => (i === families.length - 1 ? { code: JEQ_K, k: family, jt: "allow", jf: "deny" } : { code: JEQ_K, k: family, jt: "allow" })),
  ];
  return assemble([
    { code: LD_W_ABS, k: 4 }, // the architecture
    { code: JEQ_K, k: known.audit, jf: "deny" },
    { code: LD_W_ABS, k: 0 }, // the system call number
    ...(known.x32 ? [{ code: JGE_K, k: X32_BIT, jt: "deny" } as Step] : []),
    { code: JEQ_K, k: CLONE3, jt: "nosys" },
    { code: JEQ_K, k: known.clone, jt: "namespaces" },
    { code: JEQ_K, k: known.unshare, jt: "namespaces" },
    { code: JEQ_K, k: known.socket, jt: "family" },
    { code: JEQ_K, k: known.socketpair, jt: "family" },
    { code: JEQ_K, k: known.personality, jt: "persona" },
    // sendmsg and sendmmsg are the only way to pass a descriptor over a socket (SCM_RIGHTS), and a descriptor in flight is in no process's table (FU-637). Streams are written with write/writev and send/sendto, which stay allowed.
    { code: JEQ_K, k: known.sendmsg, jt: "deny" },
    { code: JEQ_K, k: known.sendmmsg, jt: "deny" },
    ...known.denied.map((nr): Step => ({ code: JEQ_K, k: nr, jt: "deny" })),
    { code: RET_K, k: ALLOW },
    ...familySteps("family"),
    { label: "persona", code: LD_W_ABS, k: 16 }, // the persona, low half: 0 and 0xffffffff (only a query) are allowed
    { code: JEQ_K, k: 0, jt: "allow" },
    { code: JEQ_K, k: 0xffffffff, jt: "allow", jf: "deny" },
    { label: "namespaces", code: LD_W_ABS, k: 16 }, // the flags (the first argument of both calls), low half
    { code: JSET_K, k: NEW_NAMESPACE_FLAGS, jt: "deny", jf: "allow" },
    { label: "allow", code: RET_K, k: ALLOW },
    { label: "deny", code: RET_K, k: DENY },
    { label: "nosys", code: RET_K, k: NO_SUCH_CALL },
  ]);
}
