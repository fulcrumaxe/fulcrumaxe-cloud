import { describe, expect, it } from "vitest";
import { FILTER_ARCH_AUDIT, filterAnswer } from "../../src/sandbox/checkSeccomp.js";
import { SERVICE_FILTER_ARCHES, serviceCallNumbers, serviceDeniedCalls, serviceFilter } from "../../src/sandbox/serviceSeccomp.js";

/** Forge FA-12a section 2.5: the service filter, read by the same plain interpreter the check's filter is tested with. The kernel's own answer is S-6 and S-15 (service.bwrap.test.ts). */
const AF = { UNIX: 1, INET: 2, INET6: 10, NETLINK: 16, PACKET: 17, VSOCK: 40 };
const NEW_USER = 0x10000000;
const NEW_NET = 0x40000000;
const FILES = 0x400;

describe.each(SERVICE_FILTER_ARCHES)("the service filter on %s", (arch) => {
  const filter = serviceFilter(arch) as Buffer;
  const audit = FILTER_ARCH_AUDIT[arch] as number;
  const n = serviceCallNumbers(arch) as NonNullable<ReturnType<typeof serviceCallNumbers>>;
  const ask = (nr: number, arg0 = 0, arch0 = audit) => filterAnswer(filter, { arch: arch0, nr, arg0 });

  it("allows an ordinary call and refuses another architecture's numbers", () => {
    expect(ask(0)).toBe("allow");
    expect(ask(0, 0, 0x40000003)).toBe("eperm");
    expect(ask(435)).toBe("enosys");
  });
  it("allows Unix sockets and refuses every other family, for socket and socketpair", () => {
    expect(ask(n.socket, AF.UNIX)).toBe("allow");
    expect(ask(n.socketpair, AF.UNIX)).toBe("allow");
    for (const family of [AF.INET, AF.INET6, AF.NETLINK, AF.PACKET, AF.VSOCK, 0, 3]) {
      expect(ask(n.socket, family), `socket ${family}`).toBe("eperm");
      expect(ask(n.socketpair, family), `socketpair ${family}`).toBe("eperm");
    }
  });
  it("refuses clone and unshare that ask for a new namespace, and allows the rest", () => {
    for (const nr of [n.clone, n.unshare]) {
      expect(ask(nr, NEW_USER)).toBe("eperm");
      expect(ask(nr, NEW_NET)).toBe("eperm");
      expect(ask(nr, FILES)).toBe("allow");
    }
  });
  it("refuses sendmsg and sendmmsg (the only way to send a descriptor, FU-637) and still allows write, writev, send and sendto", () => {
    expect(ask(n.sendmsg)).toBe("eperm");
    expect(ask(n.sendmmsg)).toBe("eperm");
    for (const nr of [n.sendmsg, n.sendmmsg]) expect(ask(nr, AF.UNIX), `call ${nr}`).toBe("eperm");
    for (const nr of [n.write, n.writev, n.sendto]) expect(ask(nr), `call ${nr}`).toBe("allow");
  });
  it("refuses personality but for the query values", () => {
    expect(ask(n.personality, 0)).toBe("allow");
    expect(ask(n.personality, 0xffffffff)).toBe("allow");
    expect(ask(n.personality, 0x0008)).toBe("eperm");
  });
  it("refuses every call of the deny list", () => {
    const denied = serviceDeniedCalls(arch) as readonly number[];
    expect(denied.length).toBeGreaterThanOrEqual(29);
    for (const nr of denied) expect(ask(nr), `call ${nr}`).toBe("eperm");
    for (const nr of [425, 426, 427]) expect(denied).toContain(nr);
  });
  it("can be given more families, and refuses none or an unknown architecture", () => {
    const wide = serviceFilter(arch, [AF.UNIX, AF.INET]) as Buffer;
    expect(filterAnswer(wide, { arch: audit, nr: n.socket, arg0: AF.INET })).toBe("allow");
    expect(filterAnswer(wide, { arch: audit, nr: n.socket, arg0: AF.INET6 })).toBe("eperm");
    expect(serviceFilter(arch, [])).toBeUndefined();
    expect(serviceFilter("riscv64")).toBeUndefined();
  });
});

describe("the x86-64 x32 bit", () => {
  it("refuses a call with the x32 bit set", () => {
    const filter = serviceFilter("x64") as Buffer;
    expect(filterAnswer(filter, { arch: FILTER_ARCH_AUDIT["x64"] as number, nr: 0x40000000 | 41, arg0: AF.UNIX })).toBe("eperm");
  });
});
