import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APP_BACKEND_CEILINGS, AppBackendJob, MACHINE_JOB_KINDS, RUNNER_CAPABILITIES, appBackendJobOffered, canonicalJson, isAppBackendHost, isAppBackendPath, AppBackendSecretsReply, isAppBackendSecretName, HOST_TOOL_SECRET_NAME, signAppBackendJob } from "../src/index.js";

/** Forge FA-11a: the closed schema of an app backend job (C3, C4) and the offer rule (C1). */
const sha = "a".repeat(64);
const start = (over: Record<string, unknown> = {}) => ({
  v: 1, job_id: randomUUID(), runner_id: randomUUID(), install_id: randomUUID(), generation: 1, origin: "authored", requires_engine: "any",
  issued_at: "2026-12-05T10:00:00.000Z", expires_at: "2026-12-05T10:10:00.000Z", kind: "app_backend_start", runtime: "node22", entry: "server-dist/main.js",
  limits: { memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 100 }, egress_hosts: ["api.example.com"], egress_from_secret: ["DATABASE_URL"], secret_names: ["DATABASE_URL"],
  files: [{ path: "server-dist/main.js", sha256: sha, size: 10 }], ...over,
});

describe("AppBackendJob (C3, C4)", () => {
  it("takes a well-formed start, stop and delete", () => {
    expect(AppBackendJob.safeParse(start()).success).toBe(true);
    const base = { v: 1, job_id: randomUUID(), runner_id: randomUUID(), install_id: randomUUID(), generation: 2, origin: "marketplace", requires_engine: "any", issued_at: "2026-12-05T10:00:00.000Z", expires_at: "2026-12-05T10:10:00.000Z" };
    expect(AppBackendJob.safeParse({ ...base, kind: "app_backend_stop", reason: "takedown" }).success).toBe(true);
    expect(AppBackendJob.safeParse({ ...base, kind: "app_backend_delete" }).success).toBe(true);
  });

  it.each([
    ["a runtime other than node22", { runtime: "node20" }],
    ["an entry with .. in it", { entry: "server-dist/../x.js", files: [{ path: "server-dist/../x.js", sha256: sha, size: 1 }] }],
    ["an absolute entry", { entry: "/etc/passwd" }],
    ["an entry outside server-dist", { entry: "dist/main.js" }],
    ["an entry with a leading dash", { entry: "server-dist/-r", files: [{ path: "server-dist/-r", sha256: sha, size: 1 }] }],
    ["an entry with a control character", { entry: "server-dist/a\nb.js", files: [{ path: "server-dist/a\nb.js", sha256: sha, size: 1 }] }],
    ["an entry that is not one of the listed files", { entry: "server-dist/other.js" }],
    ["memory over 256 MB", { limits: { memory_mb: 257, tasks: 128, cpu_percent: 50, disk_mb: 100 } }],
    ["tasks over 128", { limits: { memory_mb: 256, tasks: 129, cpu_percent: 50, disk_mb: 100 } }],
    ["cpu over 50 percent", { limits: { memory_mb: 256, tasks: 128, cpu_percent: 51, disk_mb: 100 } }],
    ["disk over 1 GB", { limits: { memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 1025 } }],
    ["a wildcard egress host", { egress_hosts: ["*.example.com"] }],
    ["an IP literal egress host", { egress_hosts: ["10.0.0.1"] }],
    ["an egress host with a port", { egress_hosts: ["api.example.com:5432"] }],
    ["an upper-case egress host", { egress_hosts: ["API.example.com"] }],
    ["more than 20 egress hosts", { egress_hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) }],
    ["an egress_from_secret that names no declared secret", { egress_from_secret: ["OTHER"] }],
    ["a host in egress_from_secret", { egress_from_secret: ["db.example.com"], secret_names: ["DATABASE_URL"] }],
    ["a reserved secret name", { secret_names: ["NODE_OPTIONS"], egress_from_secret: [] }],
    ["an unknown field (a command line)", { argv: ["--inspect"] }],
    ["a limit that is not a number", { limits: { memory_mb: "256", tasks: 128, cpu_percent: 50, disk_mb: 100 } }],
    ["a life over 30 minutes", { expires_at: "2026-12-05T10:31:00.000Z" }],
    ["more than 20 secret names", { secret_names: Array.from({ length: 21 }, (_, i) => `S${i}`), egress_from_secret: [] }],
  ])("refuses %s", (_name, over) => {
    expect(AppBackendJob.safeParse(start(over)).success).toBe(false);
  });

  it("refuses a delete that carries a path and a job over 8 KiB", () => {
    const base = { v: 1, job_id: randomUUID(), runner_id: randomUUID(), install_id: randomUUID(), generation: 3, origin: "authored", requires_engine: "any", issued_at: "2026-12-05T10:00:00.000Z", expires_at: "2026-12-05T10:10:00.000Z", kind: "app_backend_delete" };
    expect(AppBackendJob.safeParse({ ...base, path: "/var/data" }).success).toBe(false);
    const files = Array.from({ length: 150 }, (_, i) => ({ path: `server-dist/${"d".repeat(60)}${i}.js`, sha256: sha, size: 1 }));
    expect(AppBackendJob.safeParse(start({ files, entry: files[0]!.path })).success).toBe(false);
  });

  it("holds the same name rules the database applies at issue", () => {
    for (const bad of ["PATH", "home", "TMPDIR", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_X", "FX_TOKEN", "HTTP_PROXY", "https_proxy", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "NPM_CONFIG_X", "1ABC", "A-B", "a"]) expect(isAppBackendSecretName(bad), bad).toBe(false);
    for (const good of ["DATABASE_URL", "API_KEY", "X"]) expect(isAppBackendSecretName(good), good).toBe(true);
    expect(isAppBackendHost("xn--e1afmkfd.example.com")).toBe(true);
    expect(isAppBackendHost("пример.example.com")).toBe(false);
    expect(isAppBackendPath("server-dist/a/b.js")).toBe(true);
    expect(isAppBackendPath("server-dist//b.js")).toBe(false);
    expect(APP_BACKEND_CEILINGS).toEqual({ memory_mb: 256, tasks: 128, cpu_percent: 50, disk_mb: 1024 });
  });

  it("refuses the host-tool names the runner refuses, by prefix and by exact name, in a job's secret lists", () => {
    const prefixed = ["SYSTEMD_LOG_LEVEL", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_DIRS", "LC_ALL", "MALLOC_PERTURB_", "LD_LIBRARY_PATH", "BASH_XTRACEFD", "PYTHONSTARTUP", "PYTHONINSPECT", "PYTHONPATH"];
    const exact = ["GLIBC_TUNABLES", "GCONV_PATH", "LOCPATH", "LANG", "LANGUAGE", "TZDIR", "HOSTALIASES", "RESOLV_HOST_CONF", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "GLOBIGNORE", "POSIXLY_CORRECT", "CDPATH", "EXECIGNORE", "NODE_OPTIONS"];
    for (const bad of [...prefixed, ...exact]) {
      expect(isAppBackendSecretName(bad), bad).toBe(false);
      expect(HOST_TOOL_SECRET_NAME.test(bad), bad).toBe(true);
      const parsed = AppBackendSecretsReply.safeParse({ secrets: [{ name: bad, value: "v" }] });
      expect(parsed.success, bad).toBe(false);
      expect(JSON.stringify(parsed.error?.issues), bad).toContain("not an allowed secret name");
    }
    // near misses stay allowed: a prefix must be at the start, an exact name must match whole
    for (const good of ["MY_LANG", "LANGUAGES", "LANG2", "LOCPATHS", "XDGX", "SYSTEMD", "DATABASE_URL"]) expect(isAppBackendSecretName(good), good).toBe(true);
  });

  it("signs with the cloud's key over the canonical bytes, and is not a machine job kind", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const job = AppBackendJob.parse(start());
    const signedJob = signAppBackendJob(job, "k1", privateKey);
    expect(verify(null, Buffer.from(canonicalJson(job), "utf8"), publicKey, Buffer.from(signedJob.signature, "base64url"))).toBe(true);
    expect(MACHINE_JOB_KINDS as readonly string[]).not.toContain("app_backend_start");
    expect(() => signAppBackendJob({ ...job, entry: "../x" } as never, "k1", privateKey)).toThrow();
  });
});

describe("appBackendJobOffered (C1)", () => {
  const cases: Array<[string, { protocol_version: number; capabilities: string[] }, boolean]> = [
    ["capability absent", { protocol_version: 22, capabilities: ["project_setup_v1"] }, false],
    ["protocol 21 with the capability", { protocol_version: 21, capabilities: ["app_backend_v1"] }, false],
    ["capability present at protocol 22", { protocol_version: 22, capabilities: ["app_backend_v1"] }, true],
    ["no hello at all", { protocol_version: 0, capabilities: [] }, false],
  ];
  it.each(cases)("%s", (_name, runner, expected) => {
    expect(appBackendJobOffered(runner)).toBe(expected);
  });
  it("is a capability the hello may carry", () => {
    expect(RUNNER_CAPABILITIES).toContain("app_backend_v1");
  });
});
