import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import pathMod from "node:path";
import { describe, expect, it } from "vitest";
import { USER_DATA_MAX_BYTES, hashBootReportSecret, newBootReportSecret, renderUserData, type UserDataInput } from "../src/index.js";

const SECRET = "fxrp_" + "AbCdEfGhIj".repeat(4);
const ORIGIN = "https://cloud.example.test";
const REPORT = "fxbr_" + "Qw3Er5Ty7U".repeat(4);
const BYPASS = "Zq9Xw7Lm3Np5Rt1Vb8Kd2Hs6Jf4Gc0Ya";
const input = (over: Partial<UserDataInput> = {}): UserDataInput => ({ origin: ORIGIN, credentialMode: "subscription", token: { secret: SECRET, ttlSeconds: 1800, repoCount: 0 }, ...over });

interface WriteFile { path: string; owner: string; permissions: string; content: string }
const parse = (text: string): { write_files: WriteFile[]; runcmd: string[][] } => JSON.parse(text.slice("#cloud-config\n".length));
const bootstrap = (text: string): string => parse(text).write_files.find((w) => w.path === "/usr/local/sbin/fx-bootstrap")!.content;

/** FU-471 (D#587): the boot report. Absent unless a report secret is handed in; present, every stage reports its start and its failure, and a report can never fail or block a stage. */
describe("renderUserData: boot report", () => {
  it("absent: no report file, no helper and no call", () => {
    const text = renderUserData(input());
    expect(text).not.toMatch(/fx-boot-report|fxbr_|REPORT_FILE|machine-boot/);
    expect(bootstrap(text)).not.toMatch(/report/);
    expect(renderUserData(input({ bootReportSecret: undefined }))).toBe(text);
  });

  it("set: the secret is in one root-only 0600 file, in no script, unit or command, and the file is removed on every exit", () => {
    const text = renderUserData(input({ bootReportSecret: REPORT }));
    expect(text.split(REPORT)).toHaveLength(2);
    expect(parse(text).write_files.filter((w) => w.content.includes(REPORT))).toEqual([{ path: "/root/.fx-boot-report", owner: "root:root", permissions: "0600", content: REPORT }]);
    expect(JSON.stringify(parse(text).runcmd)).not.toContain(REPORT);
    expect(bootstrap(text)).not.toContain(REPORT);
    expect(bootstrap(text)).toContain("REPORT_FILE=/root/.fx-boot-report");
    expect(bootstrap(text)).toContain("trap 'rm -f \"$TOKEN_FILE\" \"$REPORT_FILE\"' EXIT");
    expect(bootstrap(renderUserData(input({ bootReportSecret: REPORT, protectionBypass: BYPASS })))).toContain("trap 'rm -f \"$TOKEN_FILE\" \"$REPORT_FILE\" \"$BYPASS_SRC\"' EXIT");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(USER_DATA_MAX_BYTES);
  });

  it("set: every stage reports its start before it runs and its failure before the script exits, and the done marker reports nothing", () => {
    const script = bootstrap(renderUserData(input({ bootReportSecret: REPORT })));
    const wrapper = script.split("\n").find((l) => l.startsWith("stage()"))!;
    expect(wrapper).toContain('[ "$name" = done ] || report "$name" started; if "$@"; then');
    expect(wrapper).toContain('echo "stage failed: $name"; report "$name" failed stage_failed; exit 1; fi');
    expect([...script.matchAll(/^stage (\S+) /gm)]).toHaveLength(11);
  });

  it("set: the request carries the secret only in a header read from a file, the body only a stage, a status and a fixed word, and the call is cut off after 5 seconds", () => {
    const lines = bootstrap(renderUserData(input({ bootReportSecret: REPORT }))).split("\n");
    const start = lines.findIndex((l) => l.startsWith("report()"));
    const block = lines.slice(start, lines.indexOf("}", start) + 1).join("\n");
    expect(block).toContain('printf "x-fx-boot-report: %s\\n" "$(cat "$REPORT_FILE")"');
    expect(block).toContain('-H @"$h"');
    expect(block).toContain("curl -m 5 --proto =https --tlsv1.2 -fsS -o /dev/null");
    expect(block).toContain(`${ORIGIN}/api/machine-boot/report`);
    expect(block).not.toMatch(/-H\s+["']?x-fx-boot-report/);
    expect(block).not.toMatch(/--data[^\n]*REPORT_FILE/);
    expect(block).toContain(") >/dev/null 2>&1 </dev/null || true");
    expect(block).toContain("return 0");
  });

  it("the whole script parses with and without the bypass", () => {
    for (const over of [{ bootReportSecret: REPORT }, { bootReportSecret: REPORT, protectionBypass: BYPASS }]) {
      const dir = mkdtempSync(pathMod.join(tmpdir(), "fu471b-parse-"));
      try {
        writeFileSync(pathMod.join(dir, "script.sh"), bootstrap(renderUserData(input(over))));
        expect(spawnSync("bash", ["-n", pathMod.join(dir, "script.sh")]).status).toBe(0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it("refuses a report secret of the wrong shape without naming it", () => {
    for (const bad of ["", "short", "fxbr_" + "a".repeat(39), "fxbr_" + "a".repeat(41), "fxrp_" + "a".repeat(40), "fxbr_" + "a".repeat(39) + "$", "fxbr_" + "a".repeat(39) + "\n"]) {
      let message = "";
      try { renderUserData(input({ bootReportSecret: bad })); } catch (e) { message = String((e as Error).message); }
      expect(message, JSON.stringify(bad)).toMatch(/boot report secret is not in the expected form/);
      if (bad.length > 4) expect(message).not.toContain(bad);
    }
  });

  it("mints a secret in the right form, never twice, and hashes it to 64 hex; a value of the wrong form has no hash", () => {
    const a = newBootReportSecret();
    const b = newBootReportSecret();
    expect(a).toMatch(/^fxbr_[A-Za-z0-9]{40}$/);
    expect(a).not.toBe(b);
    expect(hashBootReportSecret(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashBootReportSecret(a)).toBe(hashBootReportSecret(a));
    expect(hashBootReportSecret(a)).not.toBe(hashBootReportSecret(b));
    expect(hashBootReportSecret("nope")).toBeNull();
    expect(() => renderUserData(input({ bootReportSecret: a }))).not.toThrow();
  });

  describe("run for real, with stand-in tools on a private PATH", () => {
    const real = (n: string): string => spawnSync("sh", ["-c", `command -v ${n}`], { encoding: "utf8" }).stdout.trim();
    const bash = real("bash");

    interface Run { status: number | null; out: string; argv: string; header: string | null; headerPath: string | null; body: string | null; marker: boolean; failed: string | null; headerGone: boolean }
    /** One run of the helper and the stage wrapper (their own lines, cut from the rendered script) with a stand-in curl. */
    function run(opts: { curl: string | null; bypass?: boolean; reportFile?: boolean; stage?: string; stageOk?: boolean; bypassFile?: boolean }): Run {
      const dir = mkdtempSync(pathMod.join(tmpdir(), "fu471b-boot-"));
      try {
        const script = bootstrap(renderUserData(input({ bootReportSecret: REPORT, ...(opts.bypass ? { protectionBypass: BYPASS } : {}) })));
        const lines = script.split("\n");
        const from = lines.findIndex((l) => l.startsWith("report()"));
        const helper = lines.slice(from, lines.indexOf("}", from) + 1).join("\n").replaceAll("/home/fx/.fx-runner/bypass", pathMod.join(dir, "bypass"));
        const wrapper = lines.find((l) => l.startsWith("stage()"))!;
        const bin = pathMod.join(dir, "bin");
        mkdirSync(bin);
        if (opts.curl !== null) writeFileSync(pathMod.join(bin, "curl"), opts.curl.replaceAll("@DIR@", dir).replaceAll("@BASH@", bash), { mode: 0o755 });
        for (const n of ["mktemp", "rm", "cat", "mkdir"]) symlinkSync(real(n), pathMod.join(bin, n));
        // The real claude, gh and git credential helpers must be unreachable from this PATH.
        for (const n of ["claude", "gh", "git-credential-store", "git-credential-manager"]) expect(spawnSync(real("sh"), ["-c", `command -v ${n}`], { env: { PATH: bin }, encoding: "utf8" }).stdout.trim(), n).toBe("");
        if (opts.reportFile !== false) writeFileSync(pathMod.join(dir, "report"), REPORT, { mode: 0o600 });
        if (opts.bypassFile) writeFileSync(pathMod.join(dir, "bypass"), BYPASS, { mode: 0o600 });
        const stage = opts.stage ?? "05-claude";
        const harness = [
          "set -u -o pipefail",
          `STAGE=${pathMod.join(dir, "stage")}`,
          `REPORT_FILE=${pathMod.join(dir, "report")}`,
          'mkdir -p "$STAGE"',
          helper,
          wrapper,
          opts.stageOk === false ? "s_x() { false; }" : "s_x() { true; }",
          `stage ${stage} s_x`,
          'echo "after stage"',
        ].join("\n");
        const r = spawnSync(bash, ["-c", harness], { env: { PATH: bin, TMPDIR: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
        const read = (n: string): string | null => (existsSync(pathMod.join(dir, n)) ? readFileSync(pathMod.join(dir, n), "utf8") : null);
        const headerPath = read("header-path.txt")?.trim() ?? null;
        return {
          status: r.status, out: r.stdout + r.stderr, argv: read("argv.txt") ?? "", header: read("header-seen.txt"), headerPath, body: read("body-seen.txt"),
          marker: existsSync(pathMod.join(dir, "stage", stage)), failed: read("stage/failed"), headerGone: headerPath === null ? true : !existsSync(headerPath),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    /** A stand-in curl: records its argv, the header file's content and the data, then exits `code`. */
    const curlExiting = (code: number): string =>
      `#!@BASH@\necho "$*" >>@DIR@/argv.txt\nprev=""\nfor a in "$@"; do case "$a" in @*) cat "\${a#@}" >@DIR@/header-seen.txt; echo "\${a#@}" >@DIR@/header-path.txt;; esac; [ "$prev" = --data ] && printf %s "$a" >@DIR@/body-seen.txt; prev=$a; done\nexit ${code}\n`;

    it("a started stage sends the secret in a header file and no argument, a body of stage and status only, and leaves no header file behind", () => {
      const r = run({ curl: curlExiting(0) });
      expect(r.status).toBe(0);
      expect(r.header).toBe(`x-fx-boot-report: ${REPORT}\n`);
      expect(r.body).toBe('{"stage":"05-claude","status":"started"}');
      expect(r.argv).not.toContain(REPORT);
      expect(r.body).not.toContain(REPORT);
      expect(r.argv).toContain("-m 5");
      expect(r.argv).toContain(`${ORIGIN}/api/machine-boot/report`);
      expect(r.out).not.toContain(REPORT);
      expect(r.marker).toBe(true);
      expect(r.headerGone).toBe(true);
    });

    it("a failing stage reports the failure with the fixed word, and still exits 1 with its marker", () => {
      const r = run({ curl: curlExiting(0), stageOk: false });
      expect(r.status).toBe(1);
      expect(r.argv.trim().split("\n")).toHaveLength(2);
      expect(r.body).toBe('{"stage":"05-claude","status":"failed","class":"stage_failed"}');
      expect(r.failed).toBe("05-claude\n");
      expect(r.out).toContain("stage failed: 05-claude");
      expect(r.out).not.toContain("after stage");
    });

    it("the done marker reports nothing", () => {
      const r = run({ curl: curlExiting(0), stage: "done" });
      expect(r.status).toBe(0);
      expect(r.argv).toBe("");
      expect(r.marker).toBe(true);
    });

    it("a report that fails for any reason never fails the stage: curl exits non-zero, curl is missing, the report file is missing", () => {
      for (const [name, opts] of [
        ["curl exits 22", { curl: curlExiting(22) }],
        ["curl exits 28 (timed out)", { curl: curlExiting(28) }],
        ["curl exits 127", { curl: curlExiting(127) }],
        ["curl is missing", { curl: null }],
        ["no report file", { curl: curlExiting(0), reportFile: false }],
      ] as const) {
        const ok = run(opts);
        expect(ok.status, name).toBe(0);
        expect(ok.marker, name).toBe(true);
        expect(ok.out, name).toContain("after stage");
        const bad = run({ ...opts, stageOk: false });
        // The stage's own failure is the only reason it exits 1, with its own marker.
        expect(bad.status, name).toBe(1);
        expect(bad.failed, name).toBe("05-claude\n");
      }
      expect(run({ curl: curlExiting(0), reportFile: false }).argv).toBe("");
    });

    it("on staging, the bypass header goes in the same header file when its file exists, and the secret is still in no argument", () => {
      const withFile = run({ curl: curlExiting(0), bypass: true, bypassFile: true });
      expect(withFile.status).toBe(0);
      expect(withFile.header).toBe(`x-fx-boot-report: ${REPORT}\nx-vercel-protection-bypass: ${BYPASS}\n`);
      expect(withFile.argv).not.toContain(REPORT);
      expect(withFile.argv).not.toContain(BYPASS);
      // Before the file exists (stage 01 on staging) the report goes without it, and nothing fails.
      const without = run({ curl: curlExiting(0), bypass: true, bypassFile: false });
      expect(without.status).toBe(0);
      expect(without.header).toBe(`x-fx-boot-report: ${REPORT}\n`);
      // Production never mentions the bypass.
      expect(run({ curl: curlExiting(0) }).header).toBe(`x-fx-boot-report: ${REPORT}\n`);
    });
  });
});
