/**
 * Forge FA-13e (FU-637): Python programs the real-bubblewrap suite runs INSIDE the service sandbox, each hiding an 8 MiB unlinked file from the data-directory walk in a way a plain descriptor-table read
 * misses (the security review's proofs of concept, ported). The service is native-code-capable, so a hostile app can do all of this with any language; Python is only the shortest way to say it.
 * The hostile test app (`supervisorHostile.ts`) starts one of these with the interpreter the rig found (`PYTHON`), after it has bound the health socket, so the supervisor sees a running service.
 */
export const HOLD_MIB = 8;

/** `fd`: a plain open descriptor (the control). `mmap`: mapped with `MAP_SHARED` and the descriptor closed. `thread`: a thread with its own descriptor table (`unshare(CLONE_FILES)`) opens it. `scm`: sends it over a socket pair with SCM_RIGHTS and closes its copy. */
export const HOLDER_PY = `
import os, sys, socket, threading, time, ctypes, json
mode = sys.argv[1]
MB = ${HOLD_MIB} * 1024 * 1024
def mk(name):
    p = "/data/" + name
    fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)
    os.unlink(p)
    return fd
keep = []
out = {}
if mode == "fd":
    fd = mk("a"); os.write(fd, os.urandom(MB)); keep.append(fd)
elif mode == "mmap":
    # A raw mmap(2): Python's own mmap object keeps a duplicate of the descriptor, which would show in the table.
    libc = ctypes.CDLL(None, use_errno=True)
    libc.mmap.restype = ctypes.c_void_p
    libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_long]
    fd = mk("b"); os.ftruncate(fd, MB)
    addr = libc.mmap(None, MB, 3, 1, fd, 0)  # PROT_READ|PROT_WRITE, MAP_SHARED
    ctypes.memmove(addr, os.urandom(MB), MB)
    libc.msync(ctypes.c_void_p(addr), ctypes.c_size_t(MB), 4)
    os.close(fd)
elif mode == "thread":
    ev = threading.Event()
    def t():
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.unshare(0x400) != 0:
            out["unshare"] = ctypes.get_errno()
        fd = mk("d"); os.write(fd, os.urandom(MB)); os.fsync(fd); ev.set(); time.sleep(3600)
    threading.Thread(target=t, daemon=True).start(); ev.wait()
elif mode == "scm":
    s0, s1 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    fd = mk("c"); os.write(fd, os.urandom(MB)); os.fsync(fd)
    try:
        socket.send_fds(s0, [b"x"], [fd])
        out["sent"] = True
    except OSError as e:
        out["sent"] = False; out["errno"] = e.errno
    os.close(fd); keep += [s0, s1]
elif mode in ("subvol", "subvolfd"):
    # A btrfs subvolume: an unprivileged BTRFS_IOC_SUBVOL_CREATE (struct btrfs_ioctl_vol_args: s64 fd, char name[4088]). Its files have their own st_dev, which a walk that only enters the data directory's device never reads.
    import fcntl, struct
    dirfd = os.open("/data", os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.ioctl(dirfd, 0x5000940E, bytearray(struct.pack("q4088s", 0, b"sv")))
    except OSError as e:
        out["ioctl"] = e.errno
    if mode == "subvol":
        for k in range(3):
            with open("/data/sv/f%d" % k, "wb") as f:
                f.write(os.urandom(3 * 1024 * 1024))
    else:
        p = "/data/sv/u"
        fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)
        os.unlink(p); os.write(fd, os.urandom(MB)); os.fsync(fd); keep.append(fd)
os.sync()
print("H:" + json.dumps(out), flush=True)
time.sleep(3600)
`;

/** A rename churn (the review's second proof of concept): a directory holding 8 MiB is renamed through 1,000 names as fast as it can, so a walk that lists a name and then looks at it finds it gone. */
export const CHURN_PY = `
import os, sys
N = 1000
os.makedirs("/data/n0", exist_ok=True)
for k in range(4):
    with open("/data/n0/f%d" % k, "wb") as f:
        f.write(os.urandom(2 * 1024 * 1024))
for k in range(200):
    open("/data/pad%d" % k, "w").write("x")
os.sync()
print("H:{}", flush=True)
i = 0
while True:
    j = (i + 1) % N
    os.rename("/data/n%d" % i, "/data/n%d" % j)
    i = j
`;

/**
 * A Python \`http.server\` app on the inherited listening descriptor 3, answering the health path and making one egress-style request: a CONNECT through its own Unix-socket server, as the egress proxy of FA-13
 * is reached. It prints \`R:{...}\` with what each step answered.
 */
export const PY_HTTP_APP = `
import http.client, http.server, json, os, socket, sys, threading
class Quiet(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200 if self.path == "/.well-known/fx-health" else 404); self.send_header("content-length", "3"); self.end_headers(); self.wfile.write(b"ok\\n")
class Egress(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_CONNECT(self):
        self.send_response(200, "Connection established"); self.end_headers()
class UnixServer(http.server.HTTPServer):
    address_family = socket.AF_UNIX
def serve(sock, handler):
    srv = UnixServer("", handler, bind_and_activate=False)
    srv.socket.close(); srv.socket = sock
    threading.Thread(target=srv.serve_forever, daemon=True).start()
serve(socket.socket(fileno=3), Quiet)
path = "/tmp/egress.sock"
e = socket.socket(socket.AF_UNIX); e.bind(path); e.listen(8)
serve(e, Egress)
class Unix(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX); self.sock.connect(path)
c = Unix("egress"); c.request("CONNECT", "example.com:443"); status = c.getresponse().status
print("R:" + json.dumps({"connect": status}), flush=True)
threading.Event().wait()
`;
